import { getDefaultServiceLogger, type StructuredLogger } from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient, SourceDefinition } from '../generated/prisma/client.js';
import { AppError, BadRequestError, ConflictError, NotFoundError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';
import { sourceConfigSchema } from '../validators/opportunity.validator.js';
import { executeSourceAdapter, type ExecuteAdapterOptions } from './executor.js';
import { IngestionHttpClient } from './httpClient.js';
import { PerHostRateLimiter } from './rateLimiter.js';
import {
  adapterRegistry as defaultAdapterRegistry,
  type ReadonlyAdapterRegistry,
} from './registry/adapterRegistry.js';
import {
  classifyIngestionError,
  classifyIngestionFailureCategory,
  sanitizeIngestionErrorMessage,
} from './runErrors.js';
import {
  claimSourceExecution,
  failUnstartedClaimedRun,
  isIngestionLeaseLostError,
} from './sourceExecutionCoordinator.js';
import type {
  AdapterExecutionContext,
  IngestionHttpClientLike,
  OpportunitySourceAdapter,
  SourceIngestionSummary,
  SourceMetadata,
  SourceProvider,
} from './types.js';

export const DEFAULT_INGESTION_CONCURRENCY = 3;
export const MAX_INGESTION_CONCURRENCY = 10;

export type OrchestratableSource = Pick<
  SourceDefinition,
  'id' | 'sourceKey' | 'name' | 'provider' | 'baseUrl' | 'boardUrl' | 'enabled' | 'pollIntervalMinutes'
> & {
  config: unknown;
};

export type ExecuteAdapterFn = <TRaw = unknown>(
  adapter: OpportunitySourceAdapter<TRaw>,
  source: SourceMetadata,
  ctx: AdapterExecutionContext,
  options?: ExecuteAdapterOptions,
) => Promise<SourceIngestionSummary>;

export interface SourceIngestionOrchestratorDeps {
  db?: PrismaClient;
  registry?: ReadonlyAdapterRegistry;
  executeAdapter?: ExecuteAdapterFn;
  httpClient?: IngestionHttpClientLike;
  rateLimiter?: PerHostRateLimiter;
  activeSourceIds?: Set<string>;
  logger?: StructuredLogger;
}

export interface RunSingleSourceOptions {
  db?: PrismaClient;
  dryRun?: boolean;
  now?: Date;
  signal?: AbortSignal;
  missingThreshold?: number;
  httpClient?: IngestionHttpClientLike;
  preclaimedRunId?: string;
  preclaimedLeaseToken?: string;
  leaseOwnerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  enableHeartbeat?: boolean;
}

export interface RunBatchIngestionOptions {
  db?: PrismaClient;
  sourceIds?: readonly string[];
  sources?: readonly OrchestratableSource[];
  provider?: SourceProvider;
  dryRun?: boolean;
  concurrency?: number;
  now?: Date;
  signal?: AbortSignal;
  missingThreshold?: number;
  httpClient?: IngestionHttpClientLike;
  leaseOwnerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  enableHeartbeat?: boolean;
}

export type SourceOrchestrationStatus =
  | 'SUCCESS'
  | 'PARTIAL'
  | 'FAILED'
  | 'DRY_RUN_VALID'
  | 'SKIPPED_DISABLED'
  | 'SKIPPED_ALREADY_RUNNING';

export interface SourceExecutionOutcome {
  sourceId: string;
  sourceKey: string;
  provider: string;
  status: SourceOrchestrationStatus;
  dryRun: boolean;
  executed: boolean;
  completedCompletely: boolean;
  summary: SourceIngestionSummary | null;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: Date;
  finishedAt: Date;
}

export interface BatchIngestionResult {
  dryRun: boolean;
  concurrency: number;
  totalRequested: number;
  executedCount: number;
  successCount: number;
  partialCount: number;
  failedCount: number;
  dryRunValidCount: number;
  skippedDisabledCount: number;
  skippedAlreadyRunningCount: number;
  markedMissingTotal: number;
  results: SourceExecutionOutcome[];
  startedAt: Date;
  finishedAt: Date;
}

const DEFAULT_ACTIVE_SOURCE_IDS = new Set<string>();

export { sanitizeIngestionErrorMessage } from './runErrors.js';

function resolveConcurrency(rawConcurrency: number | undefined): number {
  const value = rawConcurrency ?? DEFAULT_INGESTION_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1 || value > MAX_INGESTION_CONCURRENCY) {
    throw new BadRequestError(
      `concurrency must be an integer between 1 and ${MAX_INGESTION_CONCURRENCY}.`,
      'INVALID_INGESTION_CONCURRENCY',
    );
  }
  return value;
}

function toPlainConfigObject(rawConfig: unknown, sourceKey: string): Record<string, unknown> | null {
  if (rawConfig === null || rawConfig === undefined) {
    return null;
  }

  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    throw new BadRequestError(
      `Source configuration for "${sourceKey}" must be a JSON object or null.`,
      'INVALID_SOURCE_CONFIG',
    );
  }

  return sourceConfigSchema.parse(rawConfig);
}

function toSourceMetadata(source: OrchestratableSource): SourceMetadata {
  const safeConfig = toPlainConfigObject(source.config, source.sourceKey);

  return {
    id: source.id,
    sourceKey: source.sourceKey,
    name: source.name,
    provider: source.provider as SourceProvider,
    baseUrl: source.baseUrl ?? null,
    boardUrl: source.boardUrl ?? null,
    pollIntervalMinutes: source.pollIntervalMinutes,
    config: safeConfig ? structuredClone(safeConfig) : null,
  };
}

async function runWithBoundedConcurrency<TItem, TResult>(
  items: readonly TItem[],
  concurrency: number,
  worker: (item: TItem, index: number) => Promise<TResult>,
  signal?: AbortSignal,
): Promise<TResult[]> {
  if (items.length === 0) {
    return [];
  }

  const results = Array.from({ length: items.length }) as TResult[];
  const workerCount = Math.min(concurrency, items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      if (signal?.aborted) {
        return;
      }
      const currentIndex = nextIndex;
      if (currentIndex >= items.length) {
        return;
      }
      nextIndex += 1;
      results[currentIndex] = await worker(items[currentIndex] as TItem, currentIndex);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

/**
 * Coordinates safe execution of enabled SourceDefinitions through the central adapter
 * registry and shared ingestion executor with bounded concurrency, per-source locking,
 * and failure isolation.
 */
export class SourceIngestionOrchestrator {
  private readonly defaultDb: PrismaClient;
  private readonly registry: ReadonlyAdapterRegistry;
  private readonly executeAdapterFn: ExecuteAdapterFn;
  private readonly sharedHttpClient: IngestionHttpClientLike;
  private readonly activeSourceIds: Set<string>;
  private readonly logger: StructuredLogger;

  constructor(deps: SourceIngestionOrchestratorDeps = {}) {
    this.defaultDb = deps.db ?? defaultPrisma;
    this.registry = deps.registry ?? defaultAdapterRegistry;
    this.executeAdapterFn = deps.executeAdapter ?? executeSourceAdapter;
    const rateLimiter = deps.rateLimiter ?? new PerHostRateLimiter();
    this.sharedHttpClient = deps.httpClient ?? new IngestionHttpClient({ rateLimiter });
    this.activeSourceIds = deps.activeSourceIds ?? DEFAULT_ACTIVE_SOURCE_IDS;
    this.logger = deps.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');
  }

  public isSourceRunning(sourceId: string): boolean {
    return this.activeSourceIds.has(sourceId);
  }

  /**
   * Loads a single SourceDefinition by ID from the database and executes it (or validates
   * cleanly in dry-run mode). Throws NotFoundError if no SourceDefinition exists for that ID.
   */
  public async runSourceById(
    sourceId: string,
    options: RunSingleSourceOptions = {},
  ): Promise<SourceExecutionOutcome> {
    const trimmedId = sourceId.trim();
    if (!trimmedId) {
      throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
    }

    const db = options.db ?? this.defaultDb;
    const source = await db.sourceDefinition.findUnique({
      where: { id: trimmedId },
    });

    if (!source) {
      throw new NotFoundError(
        `SourceDefinition "${trimmedId}" was not found.`,
        'SOURCE_NOT_FOUND',
      );
    }

    return this.executePreparedSource(source, {
      db,
      dryRun: options.dryRun ?? false,
      now: options.now ?? new Date(),
      signal: options.signal,
      missingThreshold: options.missingThreshold,
      httpClient: options.httpClient ?? this.sharedHttpClient,
      preclaimedRunId: options.preclaimedRunId,
      preclaimedLeaseToken: options.preclaimedLeaseToken,
      leaseOwnerId: options.leaseOwnerId,
      leaseDurationMs: options.leaseDurationMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      enableHeartbeat: options.enableHeartbeat,
    });
  }

  /**
   * Executes ingestion for either:
   * - An explicitly supplied collection of sources (`options.sources`)
   * - An explicit list of database source IDs (`options.sourceIds`)
   * - All enabled sources in the database (default, optionally filtered by `options.provider`)
   */
  public async runBatch(options: RunBatchIngestionOptions = {}): Promise<BatchIngestionResult> {
    if (options.sources !== undefined && options.sourceIds !== undefined) {
      throw new BadRequestError(
        'Cannot specify both explicit sources and sourceIds in the same ingestion batch.',
        'AMBIGUOUS_INGESTION_TARGET',
      );
    }

    const concurrency = resolveConcurrency(options.concurrency);
    const dryRun = options.dryRun ?? false;
    const db = options.db ?? this.defaultDb;
    const batchStartedAt = options.now ?? new Date();
    const httpClient = options.httpClient ?? this.sharedHttpClient;

    let candidateSources: readonly OrchestratableSource[];
    const preFailureOutcomes: SourceExecutionOutcome[] = [];

    if (options.sources !== undefined) {
      candidateSources = options.sources;
    } else if (options.sourceIds !== undefined) {
      const uniqueIds = Array.from(
        new Set(options.sourceIds.map((id) => id.trim()).filter((id) => id.length > 0)),
      );

      if (uniqueIds.length === 0) {
        candidateSources = [];
      } else {
        const loaded = await db.sourceDefinition.findMany({
          where: { id: { in: uniqueIds } },
          orderBy: [{ sourceKey: 'asc' }],
        });

        const foundIds = new Set(loaded.map((s) => s.id));
        for (const missingId of uniqueIds) {
          if (!foundIds.has(missingId)) {
            const now = options.now ?? new Date();
            preFailureOutcomes.push({
              sourceId: missingId,
              sourceKey: 'unknown',
              provider: 'UNKNOWN',
              status: 'FAILED',
              dryRun,
              executed: false,
              completedCompletely: false,
              summary: null,
              errorCode: 'SOURCE_NOT_FOUND',
              errorMessage: `SourceDefinition "${missingId}" was not found.`,
              startedAt: now,
              finishedAt: now,
            });
          }
        }

        candidateSources = loaded;
      }
    } else {
      candidateSources = await db.sourceDefinition.findMany({
        where: {
          enabled: true,
          ...(options.provider ? { provider: options.provider } : {}),
        },
        orderBy: [{ sourceKey: 'asc' }],
      });
    }

    const executedOutcomes = await runWithBoundedConcurrency(
      candidateSources,
      concurrency,
      (source) =>
        this.executePreparedSource(source, {
          db,
          dryRun,
          now: options.now ?? new Date(),
          signal: options.signal,
          missingThreshold: options.missingThreshold,
          httpClient,
          leaseOwnerId: options.leaseOwnerId,
          leaseDurationMs: options.leaseDurationMs,
          heartbeatIntervalMs: options.heartbeatIntervalMs,
          enableHeartbeat: options.enableHeartbeat,
        }),
      options.signal,
    );

    const finalizedExecutedOutcomes = executedOutcomes.filter(
      (outcome): outcome is SourceExecutionOutcome => outcome !== undefined,
    );
    const results = [...preFailureOutcomes, ...finalizedExecutedOutcomes];
    const batchFinishedAt = new Date();

    return {
      dryRun,
      concurrency,
      totalRequested: results.length,
      executedCount: results.filter((r) => r.executed).length,
      successCount: results.filter((r) => r.status === 'SUCCESS').length,
      partialCount: results.filter((r) => r.status === 'PARTIAL').length,
      failedCount: results.filter((r) => r.status === 'FAILED').length,
      dryRunValidCount: results.filter((r) => r.status === 'DRY_RUN_VALID').length,
      skippedDisabledCount: results.filter((r) => r.status === 'SKIPPED_DISABLED').length,
      skippedAlreadyRunningCount: results.filter((r) => r.status === 'SKIPPED_ALREADY_RUNNING')
        .length,
      markedMissingTotal: results.reduce(
        (total, item) => total + (item.summary?.markedMissingCount ?? 0),
        0,
      ),
      results,
      startedAt: batchStartedAt,
      finishedAt: batchFinishedAt,
    };
  }

  private async executePreparedSource(
    source: OrchestratableSource,
    runtime: {
      db: PrismaClient;
      dryRun: boolean;
      now: Date;
      signal?: AbortSignal;
      missingThreshold?: number;
      httpClient: IngestionHttpClientLike;
      preclaimedRunId?: string;
      preclaimedLeaseToken?: string;
      leaseOwnerId?: string;
      leaseDurationMs?: number;
      heartbeatIntervalMs?: number;
      enableHeartbeat?: boolean;
    },
  ): Promise<SourceExecutionOutcome> {
    const startedAt = new Date();

    if (!source.enabled) {
      return {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        status: 'SKIPPED_DISABLED',
        dryRun: runtime.dryRun,
        executed: false,
        completedCompletely: false,
        summary: null,
        errorCode: 'SOURCE_DISABLED',
        errorMessage: `Source "${source.sourceKey}" is disabled and was not executed.`,
        startedAt,
        finishedAt: new Date(),
      };
    }

    if (!runtime.dryRun && runtime.signal?.aborted) {
      this.logger.warn('ingestion.orchestrator.aborted', {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        runId: runtime.preclaimedRunId ?? null,
        outcome: 'FAILED',
        errorCode: 'EXECUTION_ABORTED',
        errorCategory: classifyIngestionFailureCategory('EXECUTION_ABORTED'),
      });
      return {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        status: 'FAILED',
        dryRun: false,
        executed: false,
        completedCompletely: false,
        summary: null,
        errorCode: 'EXECUTION_ABORTED',
        errorMessage: `Ingestion aborted before execution began for source "${source.sourceKey}".`,
        startedAt,
        finishedAt: new Date(),
      };
    }

    if (!runtime.dryRun) {
      if (this.activeSourceIds.has(source.id)) {
        this.logger.warn('ingestion.orchestrator.skipped_running', {
          sourceId: source.id,
          sourceKey: source.sourceKey,
          provider: source.provider,
          runId: runtime.preclaimedRunId ?? null,
          outcome: 'SKIPPED_ALREADY_RUNNING',
          errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
          errorCategory: classifyIngestionFailureCategory('SOURCE_INGESTION_IN_PROGRESS'),
        });
        return {
          sourceId: source.id,
          sourceKey: source.sourceKey,
          provider: source.provider,
          status: 'SKIPPED_ALREADY_RUNNING',
          dryRun: false,
          executed: false,
          completedCompletely: false,
          summary: null,
          errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
          errorMessage: `Ingestion is already in progress for source "${source.sourceKey}".`,
          startedAt,
          finishedAt: new Date(),
        };
      }
      this.activeSourceIds.add(source.id);
    }

    const prepareAdapterAndMetadata = (): {
      adapter: OpportunitySourceAdapter<unknown>;
      preparedMetadata: SourceMetadata;
    } => {
      const metadata = toSourceMetadata(source);
      const adapter = this.registry.resolve(metadata.provider);

      if (adapter.provider !== metadata.provider) {
        throw new BadRequestError(
          `Resolved adapter provider "${adapter.provider}" conflicts with source provider "${metadata.provider}".`,
          'ADAPTER_PROVIDER_CONFLICT',
        );
      }

      const validatedConfig = this.registry.validateSourceConfig(metadata);
      const preparedMetadata: SourceMetadata =
        validatedConfig !== null &&
        typeof validatedConfig === 'object' &&
        !Array.isArray(validatedConfig)
          ? {
              ...metadata,
              config: structuredClone(validatedConfig as Record<string, unknown>),
            }
          : metadata;

      return { adapter, preparedMetadata };
    };

    let trackedRunId: string | null = runtime.preclaimedRunId ?? null;

    try {
      if (runtime.dryRun) {
        prepareAdapterAndMetadata();
        return {
          sourceId: source.id,
          sourceKey: source.sourceKey,
          provider: source.provider,
          status: 'DRY_RUN_VALID',
          dryRun: true,
          executed: false,
          completedCompletely: false,
          summary: null,
          errorCode: null,
          errorMessage: null,
          startedAt,
          finishedAt: new Date(),
        };
      }

      let prepared: {
        adapter: OpportunitySourceAdapter<unknown>;
        preparedMetadata: SourceMetadata;
      };
      let preclaimedRunId = runtime.preclaimedRunId;
      let preclaimedLeaseToken = runtime.preclaimedLeaseToken;
      let ownClaimedStartedAt: Date | null = null;

      if (preclaimedRunId) {
        prepared = prepareAdapterAndMetadata();
      } else {
        try {
          const claim = await claimSourceExecution({
            sourceId: source.id,
            sourceKey: source.sourceKey,
            db: runtime.db,
            startedAt: runtime.now,
            now: runtime.now,
            leaseOwnerId: runtime.leaseOwnerId,
            leaseDurationMs: runtime.leaseDurationMs,
            heartbeatIntervalMs: runtime.heartbeatIntervalMs,
            logger: this.logger,
            afterActiveRunCheck: async () => prepareAdapterAndMetadata(),
          });
          prepared = claim.extra;
          preclaimedRunId = claim.claimedRun?.id;
          trackedRunId = preclaimedRunId ?? trackedRunId;
          preclaimedLeaseToken = claim.claimedRun?.leaseToken;
          ownClaimedStartedAt = claim.claimedRun?.startedAt ?? runtime.now;
        } catch (claimError) {
          if (
            claimError instanceof ConflictError &&
            claimError.code === 'SOURCE_INGESTION_IN_PROGRESS'
          ) {
            return {
              sourceId: source.id,
              sourceKey: source.sourceKey,
              provider: source.provider,
              status: 'SKIPPED_ALREADY_RUNNING',
              dryRun: false,
              executed: false,
              completedCompletely: false,
              summary: null,
              errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
              errorMessage: sanitizeIngestionErrorMessage(
                claimError.message,
                `Ingestion is already in progress for source "${source.sourceKey}".`,
              ),
              startedAt,
              finishedAt: new Date(),
            };
          }
          throw claimError;
        }
      }

      let summary: SourceIngestionSummary;
      try {
        summary = await this.executeAdapterFn(
          prepared.adapter,
          prepared.preparedMetadata,
          {
            httpClient: runtime.httpClient,
            now: runtime.now,
            signal: runtime.signal,
          },
          {
            db: runtime.db,
            now: runtime.now,
            missingThreshold: runtime.missingThreshold,
            ...(preclaimedRunId ? { preclaimedRunId } : {}),
            ...(preclaimedLeaseToken ? { preclaimedLeaseToken } : {}),
            ...(runtime.leaseOwnerId ? { leaseOwnerId: runtime.leaseOwnerId } : {}),
            ...(runtime.leaseDurationMs !== undefined
              ? { leaseDurationMs: runtime.leaseDurationMs }
              : {}),
            ...(runtime.heartbeatIntervalMs !== undefined
              ? { heartbeatIntervalMs: runtime.heartbeatIntervalMs }
              : {}),
            ...(runtime.enableHeartbeat !== undefined
              ? { enableHeartbeat: runtime.enableHeartbeat }
              : {}),
            logger: this.logger,
          },
        );
      } catch (execError) {
        if (
          !isIngestionLeaseLostError(execError) &&
          !runtime.preclaimedRunId &&
          preclaimedRunId &&
          ownClaimedStartedAt
        ) {
          await failUnstartedClaimedRun(runtime.db, preclaimedRunId, {
            startedAt: ownClaimedStartedAt,
            leaseToken: preclaimedLeaseToken,
            error: execError,
            errorCode: 'EXECUTION_DISPATCH_FAILED',
            fallbackMessage: 'Source adapter execution failed before completion.',
          });
        }
        throw execError;
      }

      return {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        status: summary.status,
        dryRun: false,
        executed: true,
        completedCompletely: summary.completedCompletely,
        summary,
        errorCode:
          summary.status === 'SUCCESS'
            ? null
            : (summary.errorCode ?? `INGESTION_${summary.status}`),
        errorMessage: summary.errorSummary
          ? sanitizeIngestionErrorMessage(summary.errorSummary)
          : null,
        startedAt: summary.startedAt,
        finishedAt: summary.finishedAt,
      };
    } catch (error) {
      const classified = classifyIngestionError(error);
      const errorCode =
        error instanceof AppError ? error.code : classified.code;
      const finishedAt = new Date();
      if (!isIngestionLeaseLostError(error)) {
        this.logger.error('ingestion.orchestrator.failed', {
          sourceId: source.id,
          sourceKey: source.sourceKey,
          provider: source.provider,
          runId: trackedRunId,
          outcome: 'FAILED',
          durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
          errorCode,
          errorCategory: classifyIngestionFailureCategory(errorCode),
          errorSummary: classified.message,
          error: serializeSafeError(error, { includeStack: true }),
        });
      }

      return {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        status: 'FAILED',
        dryRun: runtime.dryRun,
        executed: false,
        completedCompletely: false,
        summary: null,
        errorCode,
        errorMessage: classified.message,
        startedAt,
        finishedAt,
      };
    } finally {
      if (!runtime.dryRun) {
        this.activeSourceIds.delete(source.id);
      }
    }
  }
}

export function createSourceIngestionOrchestrator(
  deps: SourceIngestionOrchestratorDeps = {},
): SourceIngestionOrchestrator {
  return new SourceIngestionOrchestrator(deps);
}

export const sourceIngestionOrchestrator = createSourceIngestionOrchestrator();

export async function runSourceIngestionById(
  sourceId: string,
  options: RunSingleSourceOptions = {},
): Promise<SourceExecutionOutcome> {
  return sourceIngestionOrchestrator.runSourceById(sourceId, options);
}

export async function runBatchSourceIngestion(
  options: RunBatchIngestionOptions = {},
): Promise<BatchIngestionResult> {
  return sourceIngestionOrchestrator.runBatch(options);
}
