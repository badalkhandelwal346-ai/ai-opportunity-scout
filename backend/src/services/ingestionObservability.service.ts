import { prisma as defaultPrisma } from '../config/prisma.js';
import type { IngestionRun, PrismaClient } from '../generated/prisma/client.js';
import {
  type SourceExecutionOutcome,
  type SourceIngestionOrchestrator,
  sourceIngestionOrchestrator as defaultOrchestrator,
} from '../ingestion/orchestrator.js';
import { sanitizeIngestionErrorMessage } from '../ingestion/runErrors.js';
import type { IngestionHttpClientLike } from '../ingestion/types.js';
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

/**
 * Safely retries a FAILED or PARTIAL ingestion for a persisted, enabled SourceDefinition
 * using the existing orchestrator. Rejects missing sources, disabled sources, concurrent active
 * runs, and SUCCESS runs (unless `allowRetryAfterSuccess: true`). Never reuses prior raw payloads.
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

  const source = await db.sourceDefinition.findUnique({
    where: { id: trimmedSourceId },
    select: { id: true, sourceKey: true, enabled: true },
  });

  if (!source) {
    throw new NotFoundError(
      `SourceDefinition "${trimmedSourceId}" was not found.`,
      'SOURCE_NOT_FOUND',
    );
  }

  if (!source.enabled) {
    throw new BadRequestError(
      `Source "${source.sourceKey}" is disabled and cannot be retried.`,
      'SOURCE_DISABLED',
    );
  }

  if (orchestrator.isSourceRunning(source.id)) {
    throw new ConflictError(
      `Ingestion is already running for source "${source.sourceKey}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  const targetRun = options.runId
    ? await db.ingestionRun.findFirst({
        where: {
          id: options.runId,
          sourceId: source.id,
        },
      })
    : await db.ingestionRun.findFirst({
        where: { sourceId: source.id },
        orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      });

  if (!targetRun) {
    if (options.runId) {
      throw new NotFoundError(
        `IngestionRun "${options.runId}" was not found for source "${source.id}".`,
        'INGESTION_RUN_NOT_FOUND',
      );
    }
    throw new BadRequestError(
      `Source "${source.sourceKey}" has no ingestion runs to retry.`,
      'NO_RUN_TO_RETRY',
    );
  }

  if (targetRun.status === 'RUNNING') {
    throw new ConflictError(
      `Source "${source.sourceKey}" has a RUNNING execution ("${targetRun.id}") and cannot be retried yet.`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  if (targetRun.status === 'SUCCESS' && !options.allowRetryAfterSuccess) {
    throw new BadRequestError(
      `Run "${targetRun.id}" for source "${source.sourceKey}" already succeeded; retrying SUCCESS runs is disabled by default.`,
      'RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN',
    );
  }

  const outcome = await orchestrator.runSourceById(source.id, {
    db,
    dryRun: options.dryRun,
    missingThreshold: options.missingThreshold,
    now: deps.now,
    signal: deps.signal,
    httpClient: deps.httpClient,
  });

  if (outcome.status === 'SKIPPED_ALREADY_RUNNING') {
    throw new ConflictError(
      `Ingestion is already running for source "${source.sourceKey}".`,
      'SOURCE_INGESTION_IN_PROGRESS',
    );
  }

  return {
    retriedFromRunId: targetRun.id,
    previousStatus: targetRun.status,
    outcome,
  };
}
