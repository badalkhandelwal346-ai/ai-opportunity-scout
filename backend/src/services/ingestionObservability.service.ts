import { getDefaultServiceLogger, type StructuredLogger } from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { IngestionRun, PrismaClient } from '../generated/prisma/client.js';
import {
  type SourceExecutionOutcome,
  type SourceIngestionOrchestrator,
  sourceIngestionOrchestrator as defaultOrchestrator,
} from '../ingestion/orchestrator.js';
import {
  classifyIngestionFailureCategory,
  type IngestionFailureCategory,
  sanitizeIngestionErrorMessage,
} from '../ingestion/runErrors.js';
import { serializeSafeError } from '../utils/redaction.js';
import {
  classifyRunningExecution,
  claimSourceExecution,
  failUnstartedClaimedRun,
  isIngestionLeaseLostError,
  type RunningExecutionState,
  recoverAbandonedRunsForSource,
  releaseUnstartedClaimedRun,
} from '../ingestion/sourceExecutionCoordinator.js';
import type { IngestionHttpClientLike } from '../ingestion/types.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/appError.js';
import {
  type RecoverSourceIngestionInput,
  type RetrySourceIngestionInput,
  type SourceHealthOverviewQuery,
  type SourceHealthQuery,
  type SourceRecoveryQuery,
  type StaleRunsQuery,
  recoverSourceIngestionInputSchema,
  retrySourceIngestionInputSchema,
  sourceHealthOverviewQuerySchema,
  sourceHealthQuerySchema,
  sourceRecoveryQuerySchema,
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

export interface ActiveRunningRunDescriptor {
  runId: string;
  startedAt: Date;
  ageMs: number;
  ageMinutes: number;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  executionState: RunningExecutionState;
  recoveryEligible: false;
  recoveryBlockReason: string | null;
}

export interface StaleRunningRunDescriptor {
  runId: string;
  startedAt: Date;
  ageMs: number;
  ageMinutes: number;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  executionState: RunningExecutionState;
  recoveryEligible: true;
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
  lastErrorCategory: IngestionFailureCategory | null;
  lastErrorSummary: string | null;
  hasActiveRunningRun: boolean;
  hasStaleRunningRun: boolean;
  retryBlocked: boolean;
  retryBlockReason: string | null;
  activeRunningRuns: ActiveRunningRunDescriptor[];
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
  executionState: RunningExecutionState;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  recoveryEligible: boolean;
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

export interface SourceRecoveryInspectionItem {
  runId: string;
  startedAt: Date;
  ageMs: number;
  ageMinutes: number;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  executionState: RunningExecutionState;
  recoveryEligible: boolean;
  recoveryBlockReason: string | null;
}

export interface SourceRecoveryEligibilityResult {
  checkedAt: Date;
  sourceId: string;
  sourceKey: string;
  sourceName: string;
  enabled: boolean;
  blocked: boolean;
  blockReason: string | null;
  canRecover: boolean;
  staleThresholdMinutes: number;
  activeExecutions: SourceRecoveryInspectionItem[];
  abandonedExecutions: SourceRecoveryInspectionItem[];
}

export interface RecoverSourceExecutionDeps {
  db?: PrismaClient;
  now?: Date;
  recoveredBy?: string | null;
  logger?: StructuredLogger;
}

export interface RecoverSourceExecutionResult {
  sourceId: string;
  sourceKey: string;
  recoveredCount: number;
  remainingActiveCount: number;
  recoveredRuns: SafeIngestionRunRecord[];
}

export interface RetrySourceIngestionDeps {
  db?: PrismaClient;
  orchestrator?: SourceIngestionOrchestrator;
  now?: Date;
  signal?: AbortSignal;
  httpClient?: IngestionHttpClientLike;
  leaseOwnerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  enableHeartbeat?: boolean;
  logger?: StructuredLogger;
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
  const classifiedRunning = runningRuns.map((run) =>
    classifyRunningExecution(run, now, staleThresholdMinutes),
  );
  const activeRunningRuns: ActiveRunningRunDescriptor[] = classifiedRunning
    .filter((item) => !item.recoveryEligible)
    .map((item) => ({
      runId: item.runId,
      startedAt: item.startedAt,
      ageMs: item.ageMs,
      ageMinutes: item.ageMinutes,
      leaseOwnerId: item.leaseOwnerId,
      lastHeartbeatAt: item.lastHeartbeatAt,
      leaseExpiresAt: item.leaseExpiresAt,
      executionState: item.executionState,
      recoveryEligible: false as const,
      recoveryBlockReason: item.recoveryBlockReason,
    }));

  const staleRunningRuns: StaleRunningRunDescriptor[] = classifiedRunning
    .filter((item) => item.recoveryEligible)
    .map((item) => ({
      runId: item.runId,
      startedAt: item.startedAt,
      ageMs: item.ageMs,
      ageMinutes: item.ageMinutes,
      leaseOwnerId: item.leaseOwnerId,
      lastHeartbeatAt: item.lastHeartbeatAt,
      leaseExpiresAt: item.leaseExpiresAt,
      executionState: item.executionState,
      recoveryEligible: true as const,
      staleCandidate: true as const,
    }));

  let retryBlockReason: string | null = null;
  if (!source.enabled) {
    retryBlockReason = 'Source is disabled.';
  } else if (staleRunningRuns.length > 0) {
    retryBlockReason = `${staleRunningRuns.length} abandoned/expired RUNNING execution(s) require explicit recovery before retrying.`;
  } else if (activeRunningRuns.length > 0) {
    const active = activeRunningRuns[0]!;
    retryBlockReason =
      active.recoveryBlockReason ??
      `Active RUNNING execution "${active.runId}" is currently in progress.`;
  }

  const unusedStaleCutoffCheck = staleCutoffMs;
  void unusedStaleCutoffCheck;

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
    lastErrorCategory: classifyIngestionFailureCategory(lastErrorCode),
    lastErrorSummary,
    hasActiveRunningRun: runningRuns.length > 0,
    hasStaleRunningRun: staleRunningRuns.length > 0,
    retryBlocked: !source.enabled || runningRuns.length > 0,
    retryBlockReason,
    activeRunningRuns,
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
 * Strictly read-only detection of abandoned/stale `RUNNING` runs.
 * Uses worker lease expiration (`leaseExpiresAt <= now`) when a lease exists so genuinely
 * active long-running workers with live heartbeats are NOT falsely flagged as stale, while
 * legacy unleased rows fall back conservatively to `startedAt <= staleCutoff`.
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
    ...(query.sourceId ? { sourceId: query.sourceId } : {}),
    OR: [
      { leaseExpiresAt: { not: null, lte: now } },
      { leaseExpiresAt: null, startedAt: { lte: staleCutoff } },
    ],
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
    const classification = classifyRunningExecution(run, now, query.staleThresholdMinutes);
    return {
      runId: run.id,
      sourceId: run.sourceId,
      sourceKey: run.source.sourceKey,
      sourceName: run.source.name,
      provider: run.source.provider,
      sourceEnabled: run.source.enabled,
      status: 'RUNNING',
      executionState: classification.executionState,
      leaseOwnerId: classification.leaseOwnerId,
      lastHeartbeatAt: classification.lastHeartbeatAt,
      leaseExpiresAt: classification.leaseExpiresAt,
      recoveryEligible: classification.recoveryEligible,
      staleCandidate: true,
      startedAt: run.startedAt,
      ageMs: classification.ageMs,
      ageMinutes: classification.ageMinutes,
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

/**
 * Strictly read-only inspection distinguishing active leased executions from abandoned
 * expired/stale runs and explaining why a source is blocked and whether recovery is safe.
 */
export async function inspectSourceRecoveryEligibility(
  sourceId: string,
  rawQuery: Partial<SourceRecoveryQuery> | unknown = {},
  db: PrismaClient = defaultPrisma,
  options: { now?: Date } = {},
): Promise<SourceRecoveryEligibilityResult> {
  const trimmedId = sourceId.trim();
  if (!trimmedId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const query = sourceRecoveryQuerySchema.parse(rawQuery ?? {});
  const now = options.now ?? new Date();

  const source = await db.sourceDefinition.findUnique({
    where: { id: trimmedId },
    select: { id: true, sourceKey: true, name: true, enabled: true },
  });

  if (!source) {
    throw new NotFoundError(
      `SourceDefinition "${trimmedId}" was not found.`,
      'SOURCE_NOT_FOUND',
    );
  }

  const runningRuns = await db.ingestionRun.findMany({
    where: { sourceId: source.id, status: 'RUNNING' },
    orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
  });

  const classified = runningRuns.map((run) =>
    classifyRunningExecution(run, now, query.staleThresholdMinutes),
  );
  const activeExecutions = classified.filter((c) => !c.recoveryEligible);
  const abandonedExecutions = classified.filter((c) => c.recoveryEligible);

  let blockReason: string | null = null;
  if (!source.enabled) {
    blockReason = 'Source is disabled.';
  } else if (abandonedExecutions.length > 0) {
    blockReason = `${abandonedExecutions.length} abandoned RUNNING execution(s) have expired leases and require explicit recovery before new runs.`;
  } else if (activeExecutions.length > 0) {
    blockReason = activeExecutions[0]?.recoveryBlockReason ?? 'An active RUNNING execution owns the source lease.';
  }

  return {
    checkedAt: now,
    sourceId: source.id,
    sourceKey: source.sourceKey,
    sourceName: source.name,
    enabled: source.enabled,
    blocked: !source.enabled || runningRuns.length > 0,
    blockReason,
    canRecover: abandonedExecutions.length > 0,
    staleThresholdMinutes: query.staleThresholdMinutes,
    activeExecutions,
    abandonedExecutions,
  };
}

/**
 * Explicitly recovers abandoned/expired `RUNNING` runs for a source using the per-source
 * PostgreSQL advisory lock, preserving historical records and fencing evicted workers.
 */
export async function recoverAbandonedSourceExecution(
  sourceId: string,
  rawInput: Partial<RecoverSourceIngestionInput> | unknown = {},
  deps: RecoverSourceExecutionDeps = {},
): Promise<RecoverSourceExecutionResult> {
  const input = recoverSourceIngestionInputSchema.parse(rawInput ?? {});
  const result = await recoverAbandonedRunsForSource({
    sourceId,
    runId: input.runId,
    reason: input.reason,
    staleThresholdMinutes: input.staleThresholdMinutes,
    recoveredBy: deps.recoveredBy,
    now: deps.now,
    db: deps.db ?? defaultPrisma,
    logger: deps.logger,
  });

  return {
    sourceId: result.sourceId,
    sourceKey: result.sourceKey,
    recoveredCount: result.recoveredCount,
    remainingActiveCount: result.remainingActiveCount,
    recoveredRuns: result.recoveredRuns.map(toSafeIngestionRunRecord),
  };
}

/**
 * Safely retries a FAILED or PARTIAL ingestion for a persisted, enabled SourceDefinition
 * using the centralized source-execution coordinator and existing orchestrator.
 *
 * Cross-process concurrency guard:
 * - Delegates advisory locking, active/stale `RUNNING` detection, target validation hooks,
 *   and atomic `RUNNING` claim creation to `claimSourceExecution()` so retry participates
 *   in the exact same coordination protocol as normal/batch/direct executions.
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
  const logger = deps.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');
  const claimStartedAt = deps.now ?? new Date();

  if (orchestrator.isSourceRunning(trimmedSourceId)) {
    throw new ConflictError(
      `Ingestion is already running for source "${trimmedSourceId}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  let verifiedSource: { id: string; sourceKey: string; enabled: boolean } | null = null;

  const { claimedRun, extra: targetRun } = await claimSourceExecution({
    sourceId: trimmedSourceId,
    db,
    startedAt: claimStartedAt,
    now: claimStartedAt,
    dryRun: options.dryRun,
    leaseOwnerId: deps.leaseOwnerId,
    leaseDurationMs: deps.leaseDurationMs,
    heartbeatIntervalMs: deps.heartbeatIntervalMs,
    logger,
    isActiveInProcess: (id) => orchestrator.isSourceRunning(id),
    beforeActiveRunCheck: async (tx) => {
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

      verifiedSource = foundSource;
      return { sourceKey: foundSource.sourceKey };
    },
    afterActiveRunCheck: async (tx) => {
      const sourceRef = verifiedSource!;
      const foundTargetRun = options.runId
        ? await tx.ingestionRun.findFirst({
            where: {
              id: options.runId,
              sourceId: sourceRef.id,
            },
          })
        : await tx.ingestionRun.findFirst({
            where: { sourceId: sourceRef.id },
            orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          });

      if (!foundTargetRun) {
        if (options.runId) {
          throw new NotFoundError(
            `IngestionRun "${options.runId}" was not found for source "${sourceRef.id}".`,
            'INGESTION_RUN_NOT_FOUND',
          );
        }
        throw new BadRequestError(
          `Source "${sourceRef.sourceKey}" has no ingestion runs to retry.`,
          'NO_RUN_TO_RETRY',
        );
      }

      if (foundTargetRun.status === 'SUCCESS' && !options.allowRetryAfterSuccess) {
        throw new BadRequestError(
          `Run "${foundTargetRun.id}" for source "${sourceRef.sourceKey}" already succeeded; retrying SUCCESS runs is disabled by default.`,
          'RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN',
        );
      }

      return foundTargetRun;
    },
  });

  const source = verifiedSource!;

  logger.info('ingestion.retry.dispatched', {
    sourceId: source.id,
    sourceKey: source.sourceKey,
    retriedFromRunId: targetRun.id,
    previousStatus: targetRun.status,
    runId: claimedRun?.id ?? null,
    dryRun: options.dryRun,
  });

  let outcome: SourceExecutionOutcome;
  try {
    outcome = await orchestrator.runSourceById(source.id, {
      db,
      dryRun: options.dryRun,
      missingThreshold: options.missingThreshold,
      now: deps.now,
      signal: deps.signal,
      httpClient: deps.httpClient,
      ...(claimedRun
        ? {
            preclaimedRunId: claimedRun.id,
            preclaimedLeaseToken: claimedRun.leaseToken,
            leaseOwnerId: claimedRun.leaseOwnerId,
            leaseDurationMs: deps.leaseDurationMs,
            heartbeatIntervalMs: deps.heartbeatIntervalMs,
            enableHeartbeat: deps.enableHeartbeat,
          }
        : {}),
    });
  } catch (error) {
    const errorCode = isIngestionLeaseLostError(error)
      ? 'INGESTION_LEASE_LOST'
      : 'RETRY_DISPATCH_FAILED';
    const errorCategory = isIngestionLeaseLostError(error) ? 'LEASE_EXPIRED' : 'UNKNOWN';
    logger.error('ingestion.retry.dispatch_failed', {
      sourceId: source.id,
      sourceKey: source.sourceKey,
      retriedFromRunId: targetRun.id,
      runId: claimedRun?.id ?? null,
      errorCode,
      errorCategory,
      error: serializeSafeError(error, { includeStack: true }),
    });
    if (claimedRun) {
      await failUnstartedClaimedRun(db, claimedRun.id, {
        startedAt: claimedRun.startedAt,
        leaseToken: claimedRun.leaseToken,
        error,
        errorCode,
        fallbackMessage: 'Retry dispatch failed.',
      });
    }
    throw error;
  }

  if (outcome.status === 'SKIPPED_ALREADY_RUNNING') {
    if (claimedRun) {
      await releaseUnstartedClaimedRun(db, claimedRun.id, claimedRun.leaseToken);
    }
    throw new ConflictError(
      `Ingestion is already running for source "${source.sourceKey}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  if (claimedRun && !outcome.executed) {
    await failUnstartedClaimedRun(db, claimedRun.id, {
      startedAt: claimedRun.startedAt,
      leaseToken: claimedRun.leaseToken,
      finishedAt: outcome.finishedAt,
      errorCode: outcome.errorCode ?? 'RETRY_PRE_EXECUTION_FAILED',
      errorMessage: outcome.errorMessage ?? undefined,
      fallbackMessage: 'Retry did not execute.',
    });
  }

  return {
    retriedFromRunId: targetRun.id,
    previousStatus: targetRun.status,
    outcome,
  };
}
