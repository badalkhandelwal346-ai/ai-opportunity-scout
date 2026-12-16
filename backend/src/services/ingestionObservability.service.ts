import { prisma as defaultPrisma } from '../config/prisma.js';
import type { IngestionRun, PrismaClient } from '../generated/prisma/client.js';
import { buildSourceExecutionLockPair } from '../ingestion/executor.js';
import {
  type SourceExecutionOutcome,
  type SourceIngestionOrchestrator,
  sourceIngestionOrchestrator as defaultOrchestrator,
} from '../ingestion/orchestrator.js';
import { sanitizeIngestionErrorMessage } from '../ingestion/runErrors.js';
import type { IngestionHttpClientLike } from '../ingestion/types.js';
import { acquireTransactionAdvisoryLocks } from './opportunity.service.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/appError.js';
import {
  type RetrySourceIngestionInput,
  type SourceHealthOverviewQuery,
  type SourceHealthQuery,
  type StaleRunsQuery,
  retrySourceIngestionInputSchema,
  sourceHealthOverviewQuerySchema,
  sourceHealthQuerySchema,
  staleRunsQuerySchema,
} from '../validators/opportunity.validator.js';
import {
  type SafeIngestionRunRecord,
  toSafeIngestionRunRecord,
} from './ingestionRun.service.js';

export type DerivedSourceHealthStatus =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'UNHEALTHY'
  | 'DISABLED'
  | 'UNKNOWN';

export interface SafeSourceHealthMetadata {
  id: string;
  sourceKey: string;
  name: string;
  provider: string;
  enabled: boolean;
  pollIntervalMinutes: number;
  lastAttemptedRunAt: Date | null;
  lastSuccessfulRunAt: Date | null;
  consecutiveFailures: number;
  lastErrorSummary: string | null;
}

export interface StaleRunningRunDescriptor {
  runId: string;
  startedAt: Date;
  ageMs: number;
  ageMinutes: number;
  staleCandidate: true;
}

export interface SourceHealthWindowStats {
  windowHours: number;
  windowStart: Date;
  windowEnd: Date;
  totalRuns: number;
  completedRuns: number;
  runningRuns: number;
  successCount: number;
  partialCount: number;
  failedCount: number;
  /**
   * Fraction of terminal completed runs in the window that achieved `SUCCESS`
   * (`PARTIAL` is NOT counted as `SUCCESS`). Null when no terminal runs exist in window.
   */
  successRate: number | null;
}

export interface SourceHealthSummary {
  sourceId: string;
  sourceKey: string;
  name: string;
  provider: string;
  enabled: boolean;
  pollIntervalMinutes: number;
  healthStatus: DerivedSourceHealthStatus;
  latestRunStatus: IngestionRun['status'] | null;
  latestAttemptedRun: SafeIngestionRunRecord | null;
  latestSuccessfulRun: SafeIngestionRunRecord | null;
  consecutiveFailedRuns: number;
  windowStats: SourceHealthWindowStats;
  lastErrorCode: string | null;
  lastErrorSummary: string | null;
  hasActiveRunningRun: boolean;
  hasStaleRunningRun: boolean;
  staleRunningRuns: StaleRunningRunDescriptor[];
}

export interface SourcesHealthOverviewResult {
  items: SourceHealthSummary[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  windowHours: number;
  staleThresholdMinutes: number;
  checkedAt: Date;
}

export interface StaleRunDetectionItem {
  runId: string;
  sourceId: string;
  sourceKey: string;
  sourceName: string;
  provider: string;
  sourceEnabled: boolean;
  status: 'RUNNING';
  staleCandidate: true;
  startedAt: Date;
  ageMs: number;
  ageMinutes: number;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  invalidCount: number;
}

export interface StaleRunDetectionResult {
  checkedAt: Date;
  staleThresholdMinutes: number;
  staleCutoff: Date;
  totalStaleCount: number;
  staleRuns: StaleRunDetectionItem[];
}

export interface RetrySourceIngestionDeps {
  db?: PrismaClient;
  orchestrator?: SourceIngestionOrchestrator;
  now?: Date;
  signal?: AbortSignal;
  httpClient?: IngestionHttpClientLike;
}

export interface RetrySourceIngestionResult {
  retriedFromRunId: string;
  previousStatus: IngestionRun['status'];
  outcome: SourceExecutionOutcome;
}

const SAFE_SOURCE_HEALTH_SELECT = {
  id: true,
  sourceKey: true,
  name: true,
  provider: true,
  enabled: true,
  pollIntervalMinutes: true,
  lastAttemptedRunAt: true,
  lastSuccessfulRunAt: true,
  consecutiveFailures: true,
  lastErrorSummary: true,
} as const;

function sortRunsDesc(runs: readonly IngestionRun[]): IngestionRun[] {
  return [...runs].sort((a, b) => {
    const startDiff = b.startedAt.getTime() - a.startedAt.getTime();
    if (startDiff !== 0) return startDiff;
    const createdDiff = b.createdAt.getTime() - a.createdAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    return b.id.localeCompare(a.id);
  });
}

/**
 * Pure read-only calculation deriving source health strictly from persisted SourceDefinition
 * metadata and persisted IngestionRun rows. Never fabricates stats when no runs exist and
 * never treats PARTIAL as SUCCESS.
 */
export function computeSourceHealthFromRuns(
  source: SafeSourceHealthMetadata,
  rawRuns: readonly IngestionRun[],
  options: {
    now: Date;
    windowHours: number;
    staleThresholdMinutes: number;
  },
): SourceHealthSummary {
  const { now, windowHours, staleThresholdMinutes } = options;
  const runsDesc = sortRunsDesc(rawRuns);
  const windowStart = new Date(now.getTime() - windowHours * 3_600_000);
  const staleCutoffMs = now.getTime() - staleThresholdMinutes * 60_000;

  const latestAttemptedRaw = runsDesc[0] ?? null;
  const latestAttemptedRun = latestAttemptedRaw
    ? toSafeIngestionRunRecord(latestAttemptedRaw)
    : null;

  const latestSuccessRaw =
    runsDesc.find((run) => run.status === 'SUCCESS' && run.completedCompletely) ?? null;
  const latestSuccessfulRun = latestSuccessRaw
    ? toSafeIngestionRunRecord(latestSuccessRaw)
    : null;

  const terminalRuns = runsDesc.filter((run) => run.status !== 'RUNNING');

  let consecutiveFailedRuns = 0;
  for (const run of terminalRuns) {
    if (run.status === 'FAILED') {
      consecutiveFailedRuns += 1;
    } else {
      break;
    }
  }

  const runsInWindow = runsDesc.filter(
    (run) => run.startedAt.getTime() >= windowStart.getTime(),
  );
  let successCount = 0;
  let partialCount = 0;
  let failedCount = 0;
  let runningInWindowCount = 0;

  for (const run of runsInWindow) {
    if (run.status === 'SUCCESS') {
      successCount += 1;
    } else if (run.status === 'PARTIAL') {
      partialCount += 1;
    } else if (run.status === 'FAILED') {
      failedCount += 1;
    } else if (run.status === 'RUNNING') {
      runningInWindowCount += 1;
    }
  }

  const completedRuns = successCount + partialCount + failedCount;
  const successRate =
    completedRuns === 0 ? null : Number((successCount / completedRuns).toFixed(4));

  const runningRuns = runsDesc.filter((run) => run.status === 'RUNNING');
  const staleRunningRuns: StaleRunningRunDescriptor[] = runningRuns
    .filter((run) => run.startedAt.getTime() <= staleCutoffMs)
    .map((run) => {
      const ageMs = Math.max(0, now.getTime() - run.startedAt.getTime());
      return {
        runId: run.id,
        startedAt: run.startedAt,
        ageMs,
        ageMinutes: Math.floor(ageMs / 60_000),
        staleCandidate: true as const,
      };
    });

  const latestTerminal = terminalRuns[0] ?? null;
  let lastErrorCode: string | null = null;
  let lastErrorSummary: string | null = null;

  if (
    latestTerminal &&
    (latestTerminal.status === 'FAILED' || latestTerminal.status === 'PARTIAL')
  ) {
    lastErrorCode = latestTerminal.errorCode ?? null;
    const rawMsg = latestTerminal.errorSummary ?? source.lastErrorSummary;
    lastErrorSummary = rawMsg ? sanitizeIngestionErrorMessage(rawMsg) : null;
  } else if (!latestTerminal && source.lastErrorSummary) {
    lastErrorSummary = sanitizeIngestionErrorMessage(source.lastErrorSummary);
  }

  let healthStatus: DerivedSourceHealthStatus;
  if (!source.enabled) {
    healthStatus = 'DISABLED';
  } else if (
    consecutiveFailedRuns >= 3 ||
    (latestTerminal?.status === 'FAILED' && successRate === 0)
  ) {
    healthStatus = 'UNHEALTHY';
  } else if (
    latestTerminal?.status === 'FAILED' ||
    latestTerminal?.status === 'PARTIAL' ||
    staleRunningRuns.length > 0 ||
    partialCount > 0
  ) {
    healthStatus = 'DEGRADED';
  } else if (latestSuccessfulRun !== null) {
    healthStatus = 'HEALTHY';
  } else {
    healthStatus = 'UNKNOWN';
  }

  return {
    sourceId: source.id,
    sourceKey: source.sourceKey,
    name: source.name,
    provider: source.provider,
    enabled: source.enabled,
    pollIntervalMinutes: source.pollIntervalMinutes,
    healthStatus,
    latestRunStatus: latestAttemptedRun?.status ?? null,
    latestAttemptedRun,
    latestSuccessfulRun,
    consecutiveFailedRuns,
    windowStats: {
      windowHours,
      windowStart,
      windowEnd: now,
      totalRuns: runsInWindow.length,
      completedRuns,
      runningRuns: runningInWindowCount,
      successCount,
      partialCount,
      failedCount,
      successRate,
    },
    lastErrorCode,
    lastErrorSummary,
    hasActiveRunningRun: runningRuns.length > 0,
    hasStaleRunningRun: staleRunningRuns.length > 0,
    staleRunningRuns,
  };
}

/**
 * Read-only health summary for an individual SourceDefinition derived from persisted
 * IngestionRun records. Throws NotFoundError if the source does not exist.
 */
export async function getSourceHealth(
  sourceId: string,
  rawQuery: Partial<SourceHealthQuery> | unknown = {},
  db: PrismaClient = defaultPrisma,
  options: { now?: Date } = {},
): Promise<SourceHealthSummary> {
  const trimmedId = sourceId.trim();
  if (!trimmedId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const query = sourceHealthQuerySchema.parse(rawQuery ?? {});
  const now = options.now ?? new Date();

  const source = await db.sourceDefinition.findUnique({
    where: { id: trimmedId },
    select: SAFE_SOURCE_HEALTH_SELECT,
  });

  if (!source) {
    throw new NotFoundError(
      `SourceDefinition "${trimmedId}" was not found.`,
      'SOURCE_NOT_FOUND',
    );
  }

  const runs = await db.ingestionRun.findMany({
    where: { sourceId: source.id },
    orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
  });

  return computeSourceHealthFromRuns(source, runs, {
    now,
    windowHours: query.windowHours,
    staleThresholdMinutes: query.staleThresholdMinutes,
  });
}

/**
 * Read-only paginated health overview across sources using batched queries (no N+1 queries).
 * Never exposes SourceDefinition.config or raw provider payloads.
 */
export async function listSourcesHealthOverview(
  rawQuery: Partial<SourceHealthOverviewQuery> | unknown = {},
  db: PrismaClient = defaultPrisma,
  options: { now?: Date } = {},
): Promise<SourcesHealthOverviewResult> {
  const query = sourceHealthOverviewQuerySchema.parse(rawQuery ?? {});
  const now = options.now ?? new Date();

  const where = {
    ...(query.enabled !== undefined ? { enabled: query.enabled } : {}),
    ...(query.provider !== undefined ? { provider: query.provider } : {}),
  };

  const skip = (query.page - 1) * query.limit;

  const [sources, total] = await Promise.all([
    db.sourceDefinition.findMany({
      where,
      select: SAFE_SOURCE_HEALTH_SELECT,
      orderBy: [{ sourceKey: 'asc' }, { id: 'asc' }],
      skip,
      take: query.limit,
    }),
    db.sourceDefinition.count({ where }),
  ]);

  const runsBySourceId = new Map<string, IngestionRun[]>();
  if (sources.length > 0) {
    const batchRuns = await db.ingestionRun.findMany({
      where: {
        sourceId: { in: sources.map((s) => s.id) },
      },
      orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
    });

    for (const run of batchRuns) {
      const bucket = runsBySourceId.get(run.sourceId);
      if (bucket) {
        bucket.push(run);
      } else {
        runsBySourceId.set(run.sourceId, [run]);
      }
    }
  }

  const items = sources.map((source) =>
    computeSourceHealthFromRuns(source, runsBySourceId.get(source.id) ?? [], {
      now,
      windowHours: query.windowHours,
      staleThresholdMinutes: query.staleThresholdMinutes,
    }),
  );

  return {
    items,
    total,
    page: query.page,
    limit: query.limit,
    totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    windowHours: query.windowHours,
    staleThresholdMinutes: query.staleThresholdMinutes,
    checkedAt: now,
  };
}

/**
 * Strictly read-only detection of IngestionRuns that have remained in `RUNNING` status beyond
 * `staleThresholdMinutes`. Never modifies database records or marks runs as FAILED.
 */
export async function detectStaleIngestionRuns(
  rawQuery: Partial<StaleRunsQuery> | unknown = {},
  db: PrismaClient = defaultPrisma,
  options: { now?: Date } = {},
): Promise<StaleRunDetectionResult> {
  const query = staleRunsQuerySchema.parse(rawQuery ?? {});
  const now = options.now ?? new Date();
  const staleCutoff = new Date(now.getTime() - query.staleThresholdMinutes * 60_000);

  const where = {
    status: 'RUNNING' as const,
    startedAt: { lte: staleCutoff },
    ...(query.sourceId ? { sourceId: query.sourceId } : {}),
  };

  const [runs, totalStaleCount] = await Promise.all([
    db.ingestionRun.findMany({
      where,
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      take: query.limit,
      include: {
        source: {
          select: {
            id: true,
            sourceKey: true,
            name: true,
            provider: true,
            enabled: true,
          },
        },
      },
    }),
    db.ingestionRun.count({ where }),
  ]);

  const staleRuns: StaleRunDetectionItem[] = runs.map((run) => {
    const ageMs = Math.max(0, now.getTime() - run.startedAt.getTime());
    return {
      runId: run.id,
      sourceId: run.sourceId,
      sourceKey: run.source.sourceKey,
      sourceName: run.source.name,
      provider: run.source.provider,
      sourceEnabled: run.source.enabled,
      status: 'RUNNING',
      staleCandidate: true,
      startedAt: run.startedAt,
      ageMs,
      ageMinutes: Math.floor(ageMs / 60_000),
      fetchedCount: run.fetchedCount,
      createdCount: run.createdCount,
      updatedCount: run.updatedCount,
      skippedCount: run.skippedCount,
      failedCount: run.failedCount,
      invalidCount: run.invalidCount,
    };
  });

  return {
    checkedAt: now,
    staleThresholdMinutes: query.staleThresholdMinutes,
    staleCutoff,
    totalStaleCount,
    staleRuns,
  };
}

const RETRY_CLAIM_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

const DEFAULT_STALE_THRESHOLD_MINUTES = 30;

/**
 * Safely retries a FAILED or PARTIAL ingestion for a persisted, enabled SourceDefinition
 * using the existing orchestrator.
 *
 * Cross-process concurrency guard:
 * - Acquires a transaction-scoped PostgreSQL advisory lock (`buildSourceExecutionLockPair`)
 *   before checking persisted `RUNNING` rows so separate worker processes cannot pass
 *   the check simultaneously.
 * - Rejects any source that has ANY persisted `RUNNING` run (regardless of whether `runId`
 *   is provided or whether a newer `FAILED` run exists ahead of an older/stale `RUNNING` row).
 * - Atomically pre-claims a `RUNNING` `IngestionRun` inside the locked transaction before
 *   releasing the lock, preventing TOCTOU duplicate dispatches across processes.
 */
export async function retrySourceIngestion(
  sourceId: string,
  rawOptions: Partial<RetrySourceIngestionInput> | unknown = {},
  deps: RetrySourceIngestionDeps = {},
): Promise<RetrySourceIngestionResult> {
  const trimmedSourceId = sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const options = retrySourceIngestionInputSchema.parse(rawOptions ?? {});
  const db = deps.db ?? defaultPrisma;
  const orchestrator = deps.orchestrator ?? defaultOrchestrator;
  const claimStartedAt = deps.now ?? new Date();

  if (orchestrator.isSourceRunning(trimmedSourceId)) {
    throw new ConflictError(
      `Ingestion is already running for source "${trimmedSourceId}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  const { source, targetRun, claimedRun } = await db.$transaction(async (tx) => {
    await acquireTransactionAdvisoryLocks(tx, [buildSourceExecutionLockPair(trimmedSourceId)]);

    const foundSource = await tx.sourceDefinition.findUnique({
      where: { id: trimmedSourceId },
      select: { id: true, sourceKey: true, enabled: true },
    });

    if (!foundSource) {
      throw new NotFoundError(
        `SourceDefinition "${trimmedSourceId}" was not found.`,
        'SOURCE_NOT_FOUND',
      );
    }

    if (!foundSource.enabled) {
      throw new BadRequestError(
        `Source "${foundSource.sourceKey}" is disabled and cannot be retried.`,
        'SOURCE_DISABLED',
      );
    }

    if (orchestrator.isSourceRunning(foundSource.id)) {
      throw new ConflictError(
        `Ingestion is already running for source "${foundSource.sourceKey}".`,
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const activeRunningRun = await tx.ingestionRun.findFirst({
      where: {
        sourceId: foundSource.id,
        status: 'RUNNING',
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, startedAt: true },
    });

    if (activeRunningRun) {
      const ageMs = Math.max(0, claimStartedAt.getTime() - activeRunningRun.startedAt.getTime());
      const staleHint =
        ageMs >= DEFAULT_STALE_THRESHOLD_MINUTES * 60_000
          ? ' The RUNNING execution exceeds the stale threshold and requires explicit operational inspection before retrying.'
          : '';
      throw new ConflictError(
        `Source "${foundSource.sourceKey}" has a RUNNING execution ("${activeRunningRun.id}") and cannot be retried yet.${staleHint}`,
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const foundTargetRun = options.runId
      ? await tx.ingestionRun.findFirst({
          where: {
            id: options.runId,
            sourceId: foundSource.id,
          },
        })
      : await tx.ingestionRun.findFirst({
          where: { sourceId: foundSource.id },
          orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        });

    if (!foundTargetRun) {
      if (options.runId) {
        throw new NotFoundError(
          `IngestionRun "${options.runId}" was not found for source "${foundSource.id}".`,
          'INGESTION_RUN_NOT_FOUND',
        );
      }
      throw new BadRequestError(
        `Source "${foundSource.sourceKey}" has no ingestion runs to retry.`,
        'NO_RUN_TO_RETRY',
      );
    }

    if (foundTargetRun.status === 'SUCCESS' && !options.allowRetryAfterSuccess) {
      throw new BadRequestError(
        `Run "${foundTargetRun.id}" for source "${foundSource.sourceKey}" already succeeded; retrying SUCCESS runs is disabled by default.`,
        'RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN',
      );
    }

    const preclaimed = options.dryRun
      ? null
      : await tx.ingestionRun.create({
          data: {
            sourceId: foundSource.id,
            startedAt: claimStartedAt,
            status: 'RUNNING',
            completedCompletely: false,
          },
          select: { id: true, startedAt: true },
        });

    return { source: foundSource, targetRun: foundTargetRun, claimedRun: preclaimed };
  }, RETRY_CLAIM_TRANSACTION_OPTIONS);

  let outcome: SourceExecutionOutcome;
  try {
    outcome = await orchestrator.runSourceById(source.id, {
      db,
      dryRun: options.dryRun,
      missingThreshold: options.missingThreshold,
      now: deps.now,
      signal: deps.signal,
      httpClient: deps.httpClient,
      ...(claimedRun ? { preclaimedRunId: claimedRun.id } : {}),
    });
  } catch (error) {
    if (claimedRun) {
      const finishedAt = new Date();
      await db.ingestionRun
        .updateMany({
          where: { id: claimedRun.id, status: 'RUNNING' },
          data: {
            finishedAt,
            durationMs: Math.max(0, finishedAt.getTime() - claimedRun.startedAt.getTime()),
            status: 'FAILED',
            completedCompletely: false,
            errorCode: 'RETRY_DISPATCH_FAILED',
            errorSummary: sanitizeIngestionErrorMessage(error, 'Retry dispatch failed.'),
          },
        })
        .catch(() => undefined);
    }
    throw error;
  }

  if (outcome.status === 'SKIPPED_ALREADY_RUNNING') {
    if (claimedRun) {
      await db.ingestionRun
        .deleteMany({
          where: { id: claimedRun.id, status: 'RUNNING' },
        })
        .catch(() => undefined);
    }
    throw new ConflictError(
      `Ingestion is already running for source "${source.sourceKey}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  if (claimedRun && !outcome.executed) {
    const finishedAt = outcome.finishedAt ?? new Date();
    await db.ingestionRun
      .updateMany({
        where: { id: claimedRun.id, status: 'RUNNING' },
        data: {
          finishedAt,
          durationMs: Math.max(0, finishedAt.getTime() - claimedRun.startedAt.getTime()),
          status: 'FAILED',
          completedCompletely: false,
          errorCode: outcome.errorCode ?? 'RETRY_PRE_EXECUTION_FAILED',
          errorSummary: outcome.errorMessage
            ? sanitizeIngestionErrorMessage(outcome.errorMessage)
            : 'Retry did not execute.',
        },
      })
      .catch(() => undefined);
  }

  return {
    retriedFromRunId: targetRun.id,
    previousStatus: targetRun.status,
    outcome,
  };
}
