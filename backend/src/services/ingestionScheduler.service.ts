import {
  defaultWorkerLogger,
  type StructuredLogger,
} from '../config/logger.js';
import { defaultMetrics, type MetricsRecorder } from '../config/metrics.js';
import {
  resolveShutdownConfig,
  ShutdownRejectedError,
  type ShutdownCoordinator,
} from '../config/shutdownCoordinator.js';
import {
  WorkerHealthTracker,
  type WorkerHealthSnapshot,
} from '../config/workerHealth.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient, SourceDefinition } from '../generated/prisma/client.js';
import {
  createSourceIngestionOrchestrator,
  DEFAULT_INGESTION_CONCURRENCY,
  MAX_INGESTION_CONCURRENCY,
  type BatchIngestionResult,
  type OrchestratableSource,
  type SourceIngestionOrchestrator,
} from '../ingestion/orchestrator.js';
import { sanitizeIngestionErrorMessage } from '../ingestion/runErrors.js';
import {
  classifyRunningExecution,
  createWorkerOwnerId,
  DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES,
  recoverAbandonedRunsForSource,
  resolveLeaseConfiguration,
} from '../ingestion/sourceExecutionCoordinator.js';
import type { IngestionHttpClientLike } from '../ingestion/types.js';
import { expirePassedDeadlines } from './opportunity.service.js';
import { BadRequestError, ConflictError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';

export const DEFAULT_WORKER_POLL_INTERVAL_MS = 60_000;
export const MIN_WORKER_POLL_INTERVAL_MS = 1_000;
export const MAX_WORKER_POLL_INTERVAL_MS = 86_400_000;
export const DEFAULT_WORKER_BATCH_LIMIT = 10;
export const MAX_WORKER_BATCH_LIMIT = 100;
export const DEFAULT_DEADLINE_EXPIRATION_INTERVAL_MS = 900_000;
export const MIN_DEADLINE_EXPIRATION_INTERVAL_MS = 5_000;
export const MAX_DEADLINE_EXPIRATION_INTERVAL_MS = 86_400_000;

export interface IngestionWorkerConfig {
  enabled: boolean;
  pollIntervalMs: number;
  batchLimit: number;
  concurrency: number;
  deadlineExpirationIntervalMs: number;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  staleThresholdMinutes: number;
  leaseOwnerId: string;
  shutdownTimeoutMs: number;
}

export interface ResolveIngestionWorkerConfigOptions {
  enabled?: boolean;
  pollIntervalMs?: number;
  batchLimit?: number;
  concurrency?: number;
  deadlineExpirationIntervalMs?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  staleThresholdMinutes?: number;
  leaseOwnerId?: string;
  shutdownTimeoutMs?: number;
}

function parseStrictBooleanEnv(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  throw new BadRequestError(
    `Invalid INGESTION_WORKER_ENABLED value "${raw}": must be "true" or "false".`,
    'INVALID_WORKER_CONFIGURATION',
  );
}

function parseBoundedIntOption(
  explicitValue: number | undefined,
  envRaw: string | undefined,
  fieldName: string,
  defaultValue: number,
  minValue: number,
  maxValue: number,
): number {
  let resolved: number;
  if (explicitValue !== undefined) {
    resolved = explicitValue;
  } else if (envRaw !== undefined) {
    const trimmed = envRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new BadRequestError(
        `Invalid ${fieldName} value "${envRaw}": must be an integer between ${minValue} and ${maxValue}.`,
        'INVALID_WORKER_CONFIGURATION',
      );
    }
    resolved = Number.parseInt(trimmed, 10);
  } else {
    resolved = defaultValue;
  }

  if (!Number.isInteger(resolved) || resolved < minValue || resolved > maxValue) {
    throw new BadRequestError(
      `${fieldName} must be an integer between ${minValue} and ${maxValue} (received ${String(resolved)}).`,
      'INVALID_WORKER_CONFIGURATION',
    );
  }

  return resolved;
}

/**
 * Validates and resolves worker scheduling, concurrency, lease, and deadline-expiration options.
 * Defaults to `enabled: false` so starting the API or worker without explicit enablement is safe.
 */
export function resolveIngestionWorkerConfig(
  options: ResolveIngestionWorkerConfigOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): IngestionWorkerConfig {
  const enabled =
    options.enabled ?? parseStrictBooleanEnv(env.INGESTION_WORKER_ENABLED, false);

  const pollIntervalMs = parseBoundedIntOption(
    options.pollIntervalMs,
    env.INGESTION_WORKER_POLL_INTERVAL_MS,
    'INGESTION_WORKER_POLL_INTERVAL_MS',
    DEFAULT_WORKER_POLL_INTERVAL_MS,
    options.pollIntervalMs !== undefined ? 10 : MIN_WORKER_POLL_INTERVAL_MS,
    MAX_WORKER_POLL_INTERVAL_MS,
  );

  const batchLimit = parseBoundedIntOption(
    options.batchLimit,
    env.INGESTION_WORKER_BATCH_LIMIT,
    'INGESTION_WORKER_BATCH_LIMIT',
    DEFAULT_WORKER_BATCH_LIMIT,
    1,
    MAX_WORKER_BATCH_LIMIT,
  );

  const concurrency = parseBoundedIntOption(
    options.concurrency,
    env.INGESTION_WORKER_CONCURRENCY,
    'INGESTION_WORKER_CONCURRENCY',
    DEFAULT_INGESTION_CONCURRENCY,
    1,
    MAX_INGESTION_CONCURRENCY,
  );

  const deadlineExpirationIntervalMs = parseBoundedIntOption(
    options.deadlineExpirationIntervalMs,
    env.INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS,
    'INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS',
    DEFAULT_DEADLINE_EXPIRATION_INTERVAL_MS,
    options.deadlineExpirationIntervalMs !== undefined ? 10 : MIN_DEADLINE_EXPIRATION_INTERVAL_MS,
    MAX_DEADLINE_EXPIRATION_INTERVAL_MS,
  );

  const leaseConfig = resolveLeaseConfiguration(
    {
      leaseDurationMs: options.leaseDurationMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
    },
    env,
  );

  const staleThresholdMinutes = options.staleThresholdMinutes ?? DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES;
  if (!Number.isInteger(staleThresholdMinutes) || staleThresholdMinutes < 1) {
    throw new BadRequestError(
      'staleThresholdMinutes must be a positive integer.',
      'INVALID_WORKER_CONFIGURATION',
    );
  }

  const leaseOwnerId =
    options.leaseOwnerId?.trim() && options.leaseOwnerId.trim().length > 0
      ? options.leaseOwnerId.trim().slice(0, 120)
      : createWorkerOwnerId('worker');

  const shutdownConfig = resolveShutdownConfig(
    { shutdownTimeoutMs: options.shutdownTimeoutMs },
    env,
  );

  return {
    enabled,
    pollIntervalMs,
    batchLimit,
    concurrency,
    deadlineExpirationIntervalMs,
    leaseDurationMs: leaseConfig.leaseDurationMs,
    heartbeatIntervalMs: leaseConfig.heartbeatIntervalMs,
    staleThresholdMinutes,
    leaseOwnerId,
    shutdownTimeoutMs: shutdownConfig.shutdownTimeoutMs,
  };
}

/**
 * Computes when a source next becomes eligible to poll from its `lastAttemptedRunAt`
 * and `pollIntervalMinutes`. Never-attempted sources (`lastAttemptedRunAt === null`) are immediately due.
 */
export function computeNextEligiblePollAt(
  source: Pick<SourceDefinition, 'lastAttemptedRunAt' | 'pollIntervalMinutes'>,
): Date | null {
  if (!source.lastAttemptedRunAt) {
    return null;
  }
  const intervalMs = Math.max(1, source.pollIntervalMinutes) * 60_000;
  return new Date(source.lastAttemptedRunAt.getTime() + intervalMs);
}

/**
 * Polling policy:
 * - Only `enabled === true` sources are eligible.
 * - Uses `lastAttemptedRunAt + pollIntervalMinutes` so both successful and failed attempts
 *   respect the polling interval without causing tight retry loops.
 */
export function isSourceDueForPolling(
  source: Pick<SourceDefinition, 'enabled' | 'lastAttemptedRunAt' | 'pollIntervalMinutes'>,
  now: Date = new Date(),
): boolean {
  if (!source.enabled) {
    return false;
  }
  const nextEligibleAt = computeNextEligiblePollAt(source);
  if (!nextEligibleAt) {
    return true;
  }
  return now.getTime() >= nextEligibleAt.getTime();
}

export interface DiscoverDueSourcesOptions {
  db?: PrismaClient;
  now?: Date;
  batchLimit?: number;
  staleThresholdMinutes?: number;
  leaseOwnerId?: string;
  recoverStaleRuns?: boolean;
  signal?: AbortSignal;
  logger?: StructuredLogger;
  onRecoveryError?: (sourceId: string, sourceKey: string, error: unknown) => void;
}

export interface RecoveredStaleSourceSummary {
  sourceId: string;
  sourceKey: string;
  recoveredCount: number;
}

export interface DiscoverDueSourcesResult {
  now: Date;
  enabledCount: number;
  dueSources: OrchestratableSource[];
  activeRunningSourceIds: string[];
  recoveredSources: RecoveredStaleSourceSummary[];
  skippedNotDueCount: number;
}

/**
 * Discovers due, enabled `SourceDefinition` records without N+1 queries:
 * 1. Fetches all enabled sources in one query.
 * 2. Fetches all persisted `RUNNING` runs in one batched query.
 * 3. Excludes sources with active non-expired leases.
 * 4. Routes expired/stale `RUNNING` runs through `recoverAbandonedRunsForSource` instead of
 *    blindly spawning concurrent runs.
 * 5. Filters by `lastAttemptedRunAt + pollIntervalMinutes <= now`, orders deterministically
 *    (never-run first, then oldest `lastAttemptedRunAt`, then `sourceKey`, then `id`), and caps
 *    at `batchLimit`.
 */
export async function discoverDueSources(
  options: DiscoverDueSourcesOptions = {},
): Promise<DiscoverDueSourcesResult> {
  const db = options.db ?? defaultPrisma;
  const now = options.now ?? new Date();
  const batchLimit = Math.max(
    1,
    Math.min(MAX_WORKER_BATCH_LIMIT, options.batchLimit ?? DEFAULT_WORKER_BATCH_LIMIT),
  );
  const staleThresholdMinutes =
    options.staleThresholdMinutes ?? DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES;
  const recoverStaleRuns = options.recoverStaleRuns ?? true;

  const enabledSources = await db.sourceDefinition.findMany({
    where: { enabled: true },
    orderBy: [{ sourceKey: 'asc' }],
  });

  if (enabledSources.length === 0) {
    return {
      now,
      enabledCount: 0,
      dueSources: [],
      activeRunningSourceIds: [],
      recoveredSources: [],
      skippedNotDueCount: 0,
    };
  }

  const runningRuns = await db.ingestionRun.findMany({
    where: { status: 'RUNNING' },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  });

  const runningBySourceId = new Map<string, typeof runningRuns>();
  for (const run of runningRuns) {
    const existing = runningBySourceId.get(run.sourceId);
    if (existing) {
      existing.push(run);
    } else {
      runningBySourceId.set(run.sourceId, [run]);
    }
  }

  const activeRunningSourceIds: string[] = [];
  const recoveredSources: RecoveredStaleSourceSummary[] = [];
  const dueCandidates: SourceDefinition[] = [];
  let skippedNotDueCount = 0;

  for (const source of enabledSources) {
    if (options.signal?.aborted) {
      break;
    }
    const sourceRunningRuns = runningBySourceId.get(source.id) ?? [];
    let effectiveLastAttemptedRunAt = source.lastAttemptedRunAt;

    if (sourceRunningRuns.length > 0) {
      const classifications = sourceRunningRuns.map((run) =>
        classifyRunningExecution(run, now, staleThresholdMinutes),
      );
      const hasActiveUnrecoverableRun = classifications.some((c) => !c.recoveryEligible);

      if (hasActiveUnrecoverableRun || !recoverStaleRuns) {
        activeRunningSourceIds.push(source.id);
        continue;
      }

      try {
        const recovery = await recoverAbandonedRunsForSource({
          sourceId: source.id,
          now,
          staleThresholdMinutes,
          recoveredBy: options.leaseOwnerId ?? 'worker',
          reason: 'Automatic worker recovery of abandoned execution lease.',
          db,
          logger: options.logger,
        });
        recoveredSources.push({
          sourceId: source.id,
          sourceKey: source.sourceKey,
          recoveredCount: recovery.recoveredCount,
        });
        // Match the timestamp persisted by recoverAbandonedRunsForSource so the source
        // respects its polling interval after crash recovery rather than tight-looping.
        effectiveLastAttemptedRunAt = now;
      } catch (recoveryError) {
        if (
          recoveryError instanceof ConflictError &&
          (recoveryError.code === 'RUN_LEASE_STILL_ACTIVE' ||
            recoveryError.code === 'SOURCE_INGESTION_IN_PROGRESS')
        ) {
          activeRunningSourceIds.push(source.id);
          continue;
        }
        options.onRecoveryError?.(source.id, source.sourceKey, recoveryError);
        activeRunningSourceIds.push(source.id);
        continue;
      }
    }

    const due = isSourceDueForPolling(
      {
        enabled: source.enabled,
        lastAttemptedRunAt: effectiveLastAttemptedRunAt,
        pollIntervalMinutes: source.pollIntervalMinutes,
      },
      now,
    );

    if (due) {
      dueCandidates.push({
        ...source,
        lastAttemptedRunAt: effectiveLastAttemptedRunAt,
      });
    } else {
      skippedNotDueCount += 1;
    }
  }

  dueCandidates.sort((a, b) => {
    const aTime = a.lastAttemptedRunAt ? a.lastAttemptedRunAt.getTime() : -1;
    const bTime = b.lastAttemptedRunAt ? b.lastAttemptedRunAt.getTime() : -1;
    if (aTime !== bTime) {
      return aTime - bTime;
    }
    const keyCmp = a.sourceKey.localeCompare(b.sourceKey);
    if (keyCmp !== 0) {
      return keyCmp;
    }
    return a.id.localeCompare(b.id);
  });

  const dueSources = dueCandidates.slice(0, batchLimit);

  return {
    now,
    enabledCount: enabledSources.length,
    dueSources,
    activeRunningSourceIds,
    recoveredSources,
    skippedNotDueCount,
  };
}

export interface WorkerCycleResult {
  skippedBecauseCycleInProgress: boolean;
  skippedBecauseStopped?: boolean;
  ranDeadlineSweep: boolean;
  expiredOpportunitiesCount: number;
  deadlineSweepError: string | null;
  discovery: DiscoverDueSourcesResult | null;
  batchResult: BatchIngestionResult | null;
}

export interface CreateIngestionWorkerDeps extends ResolveIngestionWorkerConfigOptions {
  db?: PrismaClient;
  orchestrator?: Pick<SourceIngestionOrchestrator, 'runBatch'>;
  httpClient?: IngestionHttpClientLike;
  expireDeadlinesFn?: (now: Date, db: PrismaClient) => Promise<number>;
  nowFn?: () => Date;
  keepEventLoopAlive?: boolean;
  signal?: AbortSignal;
  shutdownCoordinator?: ShutdownCoordinator;
  metrics?: MetricsRecorder;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    child?: (bindings: Record<string, unknown>) => StructuredLogger;
  };
}

export interface StopWorkerOptions {
  timeoutMs?: number;
}

export interface StopWorkerResult {
  drained: boolean;
  timedOut: boolean;
}

export interface IngestionWorker {
  readonly config: IngestionWorkerConfig;
  isRunning(): boolean;
  isStopping(): boolean;
  isCycleActive(): boolean;
  isDeadlineSweepActive(): boolean;
  getHealthSnapshot?: () => WorkerHealthSnapshot;
  runCycle(explicitNow?: Date): Promise<WorkerCycleResult>;
  start(): Promise<{ started: boolean; reason?: string }>;
  stop(options?: StopWorkerOptions): Promise<StopWorkerResult>;
}

/**
 * Creates a non-overlapping scheduled ingestion worker backed by existing
 * `SourceIngestionOrchestrator`, PostgreSQL advisory locks/leases, and `expirePassedDeadlines`.
 */
export function createIngestionWorker(
  deps: CreateIngestionWorkerDeps = {},
): IngestionWorker {
  const config = resolveIngestionWorkerConfig(deps);
  const db = deps.db ?? defaultPrisma;
  const expireDeadlinesFn = deps.expireDeadlinesFn ?? expirePassedDeadlines;
  const nowFn = deps.nowFn ?? (() => new Date());
  const logger = deps.logger ?? defaultWorkerLogger;
  const metrics = deps.metrics ?? defaultMetrics;
  const healthTracker = new WorkerHealthTracker({
    workerType: 'ingestion',
    workerId: config.leaseOwnerId,
    enabled: config.enabled,
    now: nowFn,
  });
  const structuredLogger =
    typeof (logger as Partial<StructuredLogger>).debug === 'function' &&
    typeof (logger as Partial<StructuredLogger>).child === 'function'
      ? (logger as StructuredLogger)
      : defaultWorkerLogger;
  const orchestrator =
    deps.orchestrator ??
    createSourceIngestionOrchestrator({
      db,
      httpClient: deps.httpClient,
      logger: structuredLogger,
    });

  let started = false;
  let stopped = false;
  let cycleActive = false;
  let deadlineSweepActive = false;
  let lastDeadlineSweepAtMs: number | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCyclePromise: Promise<WorkerCycleResult> | null = null;
  let activeAbortController: AbortController | null = null;

  const runDeadlineSweepIfDue = async (
    now: Date,
  ): Promise<{ ran: boolean; count: number; error: string | null }> => {
    const due =
      lastDeadlineSweepAtMs === null ||
      now.getTime() - lastDeadlineSweepAtMs >= config.deadlineExpirationIntervalMs;
    if (!due || deadlineSweepActive) {
      return { ran: false, count: 0, error: null };
    }

    deadlineSweepActive = true;
    lastDeadlineSweepAtMs = now.getTime();
    try {
      const count = await expireDeadlinesFn(now, db);
      if (count > 0) {
        logger.info('[ingestion-worker] Expired past-deadline opportunity record(s).', {
          expiredCount: count,
        });
      }
      return { ran: true, count, error: null };
    } catch (error) {
      const safeMessage = sanitizeIngestionErrorMessage(
        error,
        'Unexpected error during deadline expiration sweep.',
      );
      logger.error('[ingestion-worker] Deadline expiration failed.', {
        error: serializeSafeError(error, { includeStack: true }),
      });
      return { ran: true, count: 0, error: safeMessage };
    } finally {
      deadlineSweepActive = false;
    }
  };

  let stopPromise: Promise<StopWorkerResult> | null = null;

  const stopWorker = (stopOptions?: StopWorkerOptions): Promise<StopWorkerResult> => {
    stopped = true;
    started = false;
    healthTracker.markStopping();
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (activeAbortController && !activeAbortController.signal.aborted) {
      activeAbortController.abort(new Error('Ingestion worker stopping.'));
    }

    if (stopPromise) {
      return stopPromise;
    }

    const cycleToAwait = inFlightCyclePromise;
    if (!cycleToAwait) {
      healthTracker.markStopped();
      stopPromise = Promise.resolve({ drained: true, timedOut: false });
      return stopPromise;
    }

    const drainTimeoutMs = stopOptions?.timeoutMs ?? config.shutdownTimeoutMs;
    if (drainTimeoutMs <= 0) {
      // Absorb any late cycle rejection without awaiting the active cycle.
      void cycleToAwait.catch(() => undefined);
      stopPromise = Promise.resolve({ drained: false, timedOut: true });
      return stopPromise;
    }

    stopPromise = (async (): Promise<StopWorkerResult> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;

      const drainPromise = cycleToAwait
        .catch(() => undefined)
        .then(() => {
          timedOut = false;
        });
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, drainTimeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      });

      await Promise.race([drainPromise, timeoutPromise]);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }

      if (!cycleActive) {
        healthTracker.markStopped();
      }
      return {
        drained: !timedOut && !cycleActive,
        timedOut,
      };
    })();

    return stopPromise;
  };

  const onExternalSignalAbort = () => {
    void stopWorker();
  };
  if (deps.signal) {
    if (deps.signal.aborted) {
      stopped = true;
    } else {
      deps.signal.addEventListener('abort', onExternalSignalAbort, { once: true });
    }
  }

  const executeCycle = async (explicitNow?: Date): Promise<WorkerCycleResult> => {
    if (stopped || deps.signal?.aborted || deps.shutdownCoordinator?.isShuttingDown()) {
      return {
        skippedBecauseCycleInProgress: false,
        skippedBecauseStopped: true,
        ranDeadlineSweep: false,
        expiredOpportunitiesCount: 0,
        deadlineSweepError: null,
        discovery: null,
        batchResult: null,
      };
    }

    if (cycleActive) {
      return {
        skippedBecauseCycleInProgress: true,
        skippedBecauseStopped: false,
        ranDeadlineSweep: false,
        expiredOpportunitiesCount: 0,
        deadlineSweepError: null,
        discovery: null,
        batchResult: null,
      };
    }

    cycleActive = true;
    const cycleAbortController = new AbortController();
    activeAbortController = cycleAbortController;

    const runUnwrappedCycle = async (): Promise<WorkerCycleResult> => {
      const now = explicitNow ?? nowFn();
      healthTracker.markCycleStarted(now);
      logger.info('ingestion.worker.cycle_started', {
        leaseOwnerId: config.leaseOwnerId,
        batchLimit: config.batchLimit,
        concurrency: config.concurrency,
        now: now.toISOString(),
      });

      try {
        const deadlineResult = await runDeadlineSweepIfDue(now);
        if (stopped || cycleAbortController.signal.aborted || deps.signal?.aborted) {
          healthTracker.markStopping();
          return {
            skippedBecauseCycleInProgress: false,
            skippedBecauseStopped: true,
            ranDeadlineSweep: deadlineResult.ran,
            expiredOpportunitiesCount: deadlineResult.count,
            deadlineSweepError: deadlineResult.error,
            discovery: null,
            batchResult: null,
          };
        }

        const discovery = await discoverDueSources({
          db,
          now,
          batchLimit: config.batchLimit,
          staleThresholdMinutes: config.staleThresholdMinutes,
          leaseOwnerId: config.leaseOwnerId,
          recoverStaleRuns: true,
          signal: cycleAbortController.signal,
          logger: structuredLogger,
          onRecoveryError: (sourceId, sourceKey, err) => {
            logger.warn('[ingestion-worker] Failed stale-run recovery.', {
              sourceId,
              sourceKey,
              error: serializeSafeError(err, { includeStack: false }),
            });
          },
        });

        let totalRecovered = 0;
        for (const rec of discovery.recoveredSources) {
          totalRecovered += rec.recoveredCount;
          logger.warn('[ingestion-worker] Recovered stale RUNNING run(s).', {
            sourceId: rec.sourceId,
            sourceKey: rec.sourceKey,
            recoveredCount: rec.recoveredCount,
          });
        }

        // Empty batch or cancelled cycle must not call runBatch or emit unnecessary DB writes.
        if (
          discovery.dueSources.length === 0 ||
          stopped ||
          cycleAbortController.signal.aborted ||
          deps.signal?.aborted
        ) {
          healthTracker.markCycleSucceeded(nowFn());
          metrics.recordIngestionCycle({
            recoveredCount: totalRecovered,
            expiredOpportunitiesCount: deadlineResult.count,
          });
          return {
            skippedBecauseCycleInProgress: false,
            skippedBecauseStopped: stopped || cycleAbortController.signal.aborted,
            ranDeadlineSweep: deadlineResult.ran,
            expiredOpportunitiesCount: deadlineResult.count,
            deadlineSweepError: deadlineResult.error,
            discovery,
            batchResult: null,
          };
        }

        const batchResult = await orchestrator.runBatch({
          db,
          sources: discovery.dueSources,
          concurrency: config.concurrency,
          now,
          signal: cycleAbortController.signal,
          httpClient: deps.httpClient,
          leaseOwnerId: config.leaseOwnerId,
          leaseDurationMs: config.leaseDurationMs,
          heartbeatIntervalMs: config.heartbeatIntervalMs,
          enableHeartbeat: true,
        });

        healthTracker.markCycleSucceeded(nowFn());
        metrics.recordIngestionCycle({
          executedCount: batchResult.executedCount,
          successCount: batchResult.successCount,
          partialCount: batchResult.partialCount,
          failedCount: batchResult.failedCount,
          skippedAlreadyRunningCount: batchResult.skippedAlreadyRunningCount,
          recoveredCount: totalRecovered,
          expiredOpportunitiesCount: deadlineResult.count,
        });

        logger.info('[ingestion-worker] Cycle complete.', {
          dueCount: discovery.dueSources.length,
          executedCount: batchResult.executedCount,
          successCount: batchResult.successCount,
          partialCount: batchResult.partialCount,
          failedCount: batchResult.failedCount,
          skippedRunningCount: batchResult.skippedAlreadyRunningCount,
        });

        return {
          skippedBecauseCycleInProgress: false,
          skippedBecauseStopped: false,
          ranDeadlineSweep: deadlineResult.ran,
          expiredOpportunitiesCount: deadlineResult.count,
          deadlineSweepError: deadlineResult.error,
          discovery,
          batchResult,
        };
      } catch (error) {
        const failureStatus = healthTracker.markCycleFailed(error, nowFn());
        metrics.recordIngestionCycle({ failed: true });
        if (failureStatus.dbUnavailable) {
          logger.error('worker.db_unavailable', {
            workerType: 'ingestion',
            workerId: config.leaseOwnerId,
            consecutiveFailures: failureStatus.consecutiveFailures,
            error: serializeSafeError(error, { includeStack: false }),
          });
        } else if (failureStatus.repeatedFailures) {
          logger.error('worker.repeated_failures_detected', {
            workerType: 'ingestion',
            workerId: config.leaseOwnerId,
            consecutiveFailures: failureStatus.consecutiveFailures,
            error: serializeSafeError(error, { includeStack: false }),
          });
        } else {
          logger.error('[ingestion-worker] Cycle failed.', {
            error: serializeSafeError(error, { includeStack: true }),
          });
        }
        throw error;
      } finally {
        cycleActive = false;
        inFlightCyclePromise = null;
        if (activeAbortController === cycleAbortController) {
          activeAbortController = null;
        }
      }
    };

    const promise = (
      deps.shutdownCoordinator
        ? deps.shutdownCoordinator
            .trackOperation('ingestion-worker-cycle', () => runUnwrappedCycle())
            .catch((err) => {
              if (err instanceof ShutdownRejectedError) {
                cycleActive = false;
                inFlightCyclePromise = null;
                if (activeAbortController === cycleAbortController) {
                  activeAbortController = null;
                }
                return {
                  skippedBecauseCycleInProgress: false,
                  skippedBecauseStopped: true,
                  ranDeadlineSweep: false,
                  expiredOpportunitiesCount: 0,
                  deadlineSweepError: null,
                  discovery: null,
                  batchResult: null,
                } satisfies WorkerCycleResult;
              }
              throw err;
            })
        : runUnwrappedCycle()
    );

    inFlightCyclePromise = promise;
    return promise;
  };

  const scheduleNextCycle = () => {
    if (!started || stopped || deps.signal?.aborted) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!started || stopped || deps.signal?.aborted) return;
      void executeCycle()
        .catch(() => undefined)
        .finally(() => {
          if (started && !stopped && !deps.signal?.aborted) {
            scheduleNextCycle();
          }
        });
    }, config.pollIntervalMs);

    if (!deps.keepEventLoopAlive && typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  };

  return {
    config,
    isRunning: () => started && !stopped,
    isStopping: () => stopped,
    isCycleActive: () => cycleActive,
    isDeadlineSweepActive: () => deadlineSweepActive,
    getHealthSnapshot: () => healthTracker.getSnapshot(),
    runCycle: (explicitNow?: Date) => executeCycle(explicitNow),
    async start() {
      if (!config.enabled) {
        logger.info(
          '[ingestion-worker] Worker disabled (INGESTION_WORKER_ENABLED=false); scheduler not started.',
        );
        return { started: false, reason: 'WORKER_DISABLED' };
      }
      if (stopped || deps.signal?.aborted || deps.shutdownCoordinator?.isShuttingDown()) {
        stopped = true;
        started = false;
        healthTracker.markStopped();
        return {
          started: false,
          reason: deps.shutdownCoordinator?.isShuttingDown()
            ? 'SHUTDOWN_REQUESTED'
            : 'WORKER_STOPPING',
        };
      }
      if (started) {
        return { started: true };
      }

      started = true;
      healthTracker.markStarted(nowFn());
      logger.info(
        `[ingestion-worker] Starting worker (${config.leaseOwnerId}) pollIntervalMs=${config.pollIntervalMs}, batchLimit=${config.batchLimit}, concurrency=${config.concurrency}, deadlineIntervalMs=${config.deadlineExpirationIntervalMs}.`,
      );

      await executeCycle().catch(() => undefined);
      if (
        !started ||
        stopped ||
        deps.signal?.aborted ||
        deps.shutdownCoordinator?.isShuttingDown()
      ) {
        started = false;
        stopped = true;
        return {
          started: false,
          reason: deps.shutdownCoordinator?.isShuttingDown()
            ? 'SHUTDOWN_REQUESTED'
            : 'WORKER_STOPPING',
        };
      }

      scheduleNextCycle();
      return { started: true };
    },
    stop(stopOptions?: StopWorkerOptions) {
      deps.signal?.removeEventListener('abort', onExternalSignalAbort);
      return stopWorker(stopOptions);
    },
  };
}
