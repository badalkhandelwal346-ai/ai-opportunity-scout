import { randomUUID } from 'node:crypto';
import { defaultNemotronGateway, getNemotronErrorMetadata } from '../ai/nemotronGateway.js';
import {
  createCoordinatedNemotronGateway,
  ProviderBudgetCoordinator,
} from '../ai/providerBudgetCoordinator.js';
import {
  defaultWorkerLogger,
  type StructuredLogger,
} from '../config/logger.js';
import { defaultMetrics, type MetricsRecorder } from '../config/metrics.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import {
  resolveShutdownConfig,
  ShutdownAbortedError,
  ShutdownRejectedError,
  type ShutdownCoordinator,
} from '../config/shutdownCoordinator.js';
import {
  WorkerHealthTracker,
  type WorkerHealthSnapshot,
} from '../config/workerHealth.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  isTransientDbConflictError,
  DEFAULT_MATCHING_CONFIG_VERSION,
} from '../matching/dbTransaction.js';
import {
  assertValidExplicitModelOverride,
  resolveConfiguredModelId,
  resolveExecutableModelId,
} from '../matching/freshness.js';
import {
  evaluateHybridMatch,
  type NemotronGatewayLike,
} from '../matching/index.js';
import { AppError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';
import { assessMatchFreshness } from './match.service.js';
import {
  claimNextFanoutRequest,
  DEFAULT_FANOUT_CHUNK_SIZE,
  expandFanoutChunk,
} from './matchFanout.service.js';
import {
  claimNextMatchRecalculationJob,
  commitJobDeterministicFallback,
  commitJobHybridOrIneligibleResult,
  DEFAULT_JOB_LEASE_DURATION_MS,
  DEFAULT_MAX_JOB_ATTEMPTS,
  DEFAULT_MAX_STALE_DEFERRALS,
  DEFAULT_RECONCILE_BATCH_LIMIT,
  handleJ7JobFailure,
  handleStaleSnapshotDeferral,
  heartbeatMatchRecalculationJob,
  reconcileMatchingState,
  releaseMatchJobOnShutdown,
  type ClaimedMatchRecalculationJob,
} from './matchRecalculation.service.js';
import { isPairSuppressedByFallback } from './matchSuppression.service.js';
import { PROFILE_INCLUDE } from './profile.service.js';

export const DEFAULT_MATCHING_WORKER_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_MATCHING_WORKER_CONCURRENCY = 2;
export const DEFAULT_MATCHING_WORKER_JOB_BATCH_LIMIT = 10;
export const DEFAULT_MATCHING_WORKER_FANOUT_BATCH_LIMIT = 10;
export const DEFAULT_MATCHING_WORKER_HEARTBEAT_INTERVAL_MS = 20_000;
export const DEFAULT_MATCHING_WORKER_RECONCILE_INTERVAL_MS = 300_000;
export const DEFAULT_MATCHING_WORKER_SUPPRESSION_TTL_MS = 6 * 60 * 60 * 1_000;

export interface MatchingWorkerConfig {
  enabled: boolean;
  pollIntervalMs: number;
  fanoutChunkSize: number;
  fanoutBatchLimit: number;
  jobBatchLimit: number;
  concurrency: number;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  reconcileIntervalMs: number;
  reconcileBatchLimit: number;
  suppressionTtlMs: number;
  maxStaleDeferrals: number;
  maxAttempts: number;
  matchingConfigVersion: string;
  model: string | undefined;
  workerId: string;
  shutdownTimeoutMs: number;
}

export interface CreateMatchingWorkerDeps {
  db?: PrismaClient;
  enabled?: boolean;
  pollIntervalMs?: number;
  fanoutChunkSize?: number;
  fanoutBatchLimit?: number;
  jobBatchLimit?: number;
  concurrency?: number;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  reconcileIntervalMs?: number;
  reconcileBatchLimit?: number;
  suppressionTtlMs?: number;
  maxStaleDeferrals?: number;
  maxAttempts?: number;
  matchingConfigVersion?: string;
  model?: string;
  workerId?: string;
  shutdownTimeoutMs?: number;
  keepEventLoopAlive?: boolean;
  signal?: AbortSignal;
  shutdownCoordinator?: ShutdownCoordinator;
  metrics?: MetricsRecorder;
  logger?: StructuredLogger;
  gateway?: NemotronGatewayLike;
  providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
  evaluateHybridMatchImpl?: typeof evaluateHybridMatch;
  now?: () => Date;
}

export interface MatchingWorkerCycleResult {
  skippedBecauseCycleInProgress: boolean;
  skippedBecauseStopped: boolean;
  ranReconciliation: boolean;
  reconcileStats: Awaited<ReturnType<typeof reconcileMatchingState>> | null;
  fanoutChunksProcessed: number;
  fanoutJobsEnqueued: number;
  jobsClaimed: number;
  jobsSucceeded: number;
  jobsFallbackRequeued: number;
  jobsFallbackSuppressed: number;
  jobsStaleDeferred: number;
  jobsStaleExhausted: number;
  jobsCancelled: number;
  jobsReleasedOnShutdown: number;
  jobsOperationalRetried: number;
}

export interface MatchingWorker {
  readonly config: MatchingWorkerConfig;
  isRunning: () => boolean;
  isStopping: () => boolean;
  isCycleActive: () => boolean;
  getHealthSnapshot?: () => WorkerHealthSnapshot;
  runCycle: (explicitNow?: Date) => Promise<MatchingWorkerCycleResult>;
  start: () => Promise<{ started: boolean; reason?: string }>;
  stop: (options?: { timeoutMs?: number }) => Promise<{ drained: boolean; timedOut: boolean }>;
}

const WORKER_OPP_INCLUDE = {
  skills: {
    orderBy: { normalizedName: 'asc' },
  },
} as const;

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback;
  return raw.trim().toLowerCase() === 'true';
}

function linkAbortSignals(
  parentSignal: AbortSignal | undefined,
  childController: AbortController,
): () => void {
  if (!parentSignal) return () => undefined;
  if (parentSignal.aborted) {
    childController.abort(parentSignal.reason);
    return () => undefined;
  }
  const onAbort = () => {
    childController.abort(parentSignal.reason);
  };
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

/**
 * Executes one claimed `MatchRecalculationJob` safely end-to-end:
 * - Heartbeat loop polls `cancelRequested` and lease ownership.
 * - Pre-eval check skips already-`CURRENT` or actively suppressed pairs without AI calls.
 * - External AI call runs strictly outside open DB transactions via coordinated gateway.
 * - Final persistence enforces `J5`/`J6`/`J7`/`J8`/`J9`/`J11` fences atomically.
 */
export async function executeClaimedMatchJob(
  claim: ClaimedMatchRecalculationJob,
  deps: {
    db: PrismaClient;
    gateway?: NemotronGatewayLike;
    providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
    evaluateHybridMatchImpl?: typeof evaluateHybridMatch;
    model?: string;
    leaseDurationMs: number;
    heartbeatIntervalMs: number;
    suppressionTtlMs: number;
    maxStaleDeferrals: number;
    maxAttempts: number;
    signal?: AbortSignal;
    logger?: StructuredLogger;
    now?: () => Date;
  },
): Promise<
  | 'SUCCEEDED'
  | 'FALLBACK_REQUEUED'
  | 'FALLBACK_SUPPRESSED'
  | 'STALE_DEFERRED'
  | 'STALE_EXHAUSTED'
  | 'CANCELLED'
  | 'RELEASED_SHUTDOWN'
  | 'OPERATIONAL_RETRIED'
  | 'LEASE_LOST'
> {
  const { db } = deps;
  const activeModelId = resolveExecutableModelId(deps.model);
  const logger = deps.logger ?? defaultWorkerLogger;
  const nowFn = deps.now ?? (() => new Date());
  const evalFn = deps.evaluateHybridMatchImpl ?? evaluateHybridMatch;
  const coordinator =
    deps.providerBudgetCoordinator === undefined
      ? new ProviderBudgetCoordinator(db, { logger })
      : deps.providerBudgetCoordinator;

  const baseGateway = deps.gateway ?? defaultNemotronGateway;
  const coordinatedGateway = coordinator
    ? createCoordinatedNemotronGateway({
        coordinator,
        baseGateway,
        priorityClass: 'BACKGROUND',
        ownerId: `worker:${claim.workerId}:${claim.id}`,
        leaseTtlMs: Math.min(deps.leaseDurationMs, 60_000),
        logger,
      })
    : baseGateway;

  const jobController = new AbortController();
  const unlinkSignal = linkAbortSignals(deps.signal, jobController);
  let heartbeatAbortKind: 'CANCELLED' | 'LEASE_LOST' | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const fence = {
    jobId: claim.id,
    workerId: claim.workerId,
    leaseToken: claim.leaseToken,
  };

  if (!jobController.signal.aborted && deps.heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      void heartbeatMatchRecalculationJob(fence, db, deps.leaseDurationMs)
        .then((hb) => {
          if (!hb.alive) {
            heartbeatAbortKind = 'LEASE_LOST';
            jobController.abort(new AppError('Matching job lease lost.', 409, 'JOB_LEASE_LOST'));
          } else if (hb.cancelRequested) {
            heartbeatAbortKind = 'CANCELLED';
            jobController.abort(
              new AppError('Matching job cancellation requested.', 499, 'REQUEST_ABORTED'),
            );
          }
        })
        .catch(() => undefined);
    }, deps.heartbeatIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  }

  try {
    if (deps.signal?.aborted) {
      const released = await releaseMatchJobOnShutdown(fence, db);
      return released === 'CANCELLED' ? 'CANCELLED' : released === 'RELEASED' ? 'RELEASED_SHUTDOWN' : 'LEASE_LOST';
    }

    const evalNow = nowFn();
    type LoadedProfile = Prisma.ProfileGetPayload<{ include: typeof PROFILE_INCLUDE }>;
    type LoadedOpportunity = Prisma.OpportunityGetPayload<{ include: typeof WORKER_OPP_INCLUDE }>;
    const cachedProfile = claim.preloadedProfile as LoadedProfile | undefined;
    const cachedOpportunity = claim.preloadedOpportunity as LoadedOpportunity | undefined;

    const [profile, opportunity, existingMatch] = await Promise.all([
      cachedProfile !== undefined
        ? Promise.resolve(cachedProfile)
        : db.profile.findUnique({ where: { id: claim.profileId }, include: PROFILE_INCLUDE }),
      cachedOpportunity !== undefined
        ? Promise.resolve(cachedOpportunity)
        : db.opportunity.findUnique({
            where: { id: claim.opportunityId },
            include: WORKER_OPP_INCLUDE,
          }),
      db.opportunityMatch.findUnique({
        where: {
          profileId_opportunityId: {
            profileId: claim.profileId,
            opportunityId: claim.opportunityId,
          },
        },
        include: { opportunity: { include: WORKER_OPP_INCLUDE } },
      }),
    ]);

    if (!profile || !opportunity) {
      await handleJ7JobFailure(
        {
          claim,
          category: 'CATEGORY_C',
          failureCode: 'PARENT_MISSING',
          errorSummary: 'Profile or Opportunity removed prior to evaluation.',
        },
        db,
      );
      return 'CANCELLED';
    }

    if (existingMatch) {
      const freshness = assessMatchFreshness({
        stored: existingMatch,
        currentProfileDigest: claim.snapshotProfileDigest,
        currentOpportunityDigest: claim.snapshotOpportunityDigest,
        opportunity,
        activeModelId,
        now: evalNow,
      });
      if (
        freshness.freshnessStatus === 'CURRENT' &&
        (existingMatch as { matchingConfigVersion?: string }).matchingConfigVersion ===
          claim.matchingConfigVersion
      ) {
        // Re-verify fence cleanly and close job without overwriting OpportunityMatch
        const skipped = await db.$executeRaw`
          UPDATE "MatchRecalculationJob"
          SET
            "status" = 'SUCCEEDED'::"MatchRecalculationJobStatus",
            "outcomeCode" = 'SKIPPED_ALREADY_CURRENT',
            "workerId" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "finishedAt" = clock_timestamp(),
            "updatedAt" = clock_timestamp()
          WHERE "id" = ${claim.id}
            AND "status" = 'RUNNING'::"MatchRecalculationJobStatus"
            AND "workerId" = ${claim.workerId}
            AND "leaseToken" = ${claim.leaseToken}
            AND "leaseExpiresAt" > clock_timestamp()
            AND "cancelRequested" = false
        `;
        return skipped > 0 ? 'SUCCEEDED' : 'LEASE_LOST';
      }
    }

    const suppressed = await isPairSuppressedByFallback(db, {
      profileId: claim.profileId,
      opportunityId: claim.opportunityId,
      profileDigest: claim.snapshotProfileDigest,
      opportunityDigest: claim.snapshotOpportunityDigest,
      matchingConfigVersion: claim.matchingConfigVersion,
    });
    if (suppressed) {
      const cancelled = await db.$executeRaw`
        UPDATE "MatchRecalculationJob"
        SET
          "status" = 'CANCELLED'::"MatchRecalculationJobStatus",
          "cancelRequested" = true,
          "cancellationReason" = COALESCE("cancellationReason", 'OBSOLETE_CANCELLED'::"MatchCancellationReason"),
          "workerId" = NULL,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = clock_timestamp(),
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${claim.id}
          AND "status" = 'RUNNING'::"MatchRecalculationJobStatus"
          AND "workerId" = ${claim.workerId}
          AND "leaseToken" = ${claim.leaseToken}
          AND "leaseExpiresAt" > clock_timestamp()
      `;
      return cancelled > 0 ? 'CANCELLED' : 'LEASE_LOST';
    }

    // Run hybrid matching strictly outside any PostgreSQL transaction.
    let result;
    try {
      result = await evalFn({
        profile,
        opportunity,
        now: evalNow,
        profileDigest: claim.snapshotProfileDigest,
        opportunityDigest: claim.snapshotOpportunityDigest,
        aiFailureMode: 'resilient',
        gateway: coordinatedGateway,
        model: activeModelId,
        signal: jobController.signal,
        logger,
      });
    } catch (evalErr) {
      if (heartbeatAbortKind === 'LEASE_LOST') {
        return 'LEASE_LOST';
      }
      if (heartbeatAbortKind === 'CANCELLED') {
        const res = await releaseMatchJobOnShutdown(fence, db);
        return res === 'CANCELLED' ? 'CANCELLED' : 'LEASE_LOST';
      }
      if (evalErr instanceof ShutdownAbortedError || deps.signal?.aborted) {
        const res = await releaseMatchJobOnShutdown(fence, db);
        return res === 'CANCELLED' ? 'CANCELLED' : res === 'RELEASED' ? 'RELEASED_SHUTDOWN' : 'LEASE_LOST';
      }

      const meta = getNemotronErrorMetadata(evalErr);
      if (meta?.origin === 'provider_config') {
        await handleJ7JobFailure(
          {
            claim,
            category: 'CATEGORY_C',
            failureCode: 'AI_FATAL_CONFIG',
            errorSummary: serializeSafeError(evalErr, { includeStack: false }).message,
          },
          db,
        );
        return 'OPERATIONAL_RETRIED';
      }

      await handleJ7JobFailure(
        {
          claim,
          category: 'CATEGORY_A',
          failureCode:
            evalErr instanceof AppError ? evalErr.code : 'UNEXPECTED_WORKER_ERROR',
          errorSummary: serializeSafeError(evalErr, { includeStack: false }).message,
          maxAttempts: deps.maxAttempts,
        },
        db,
      );
      return 'OPERATIONAL_RETRIED';
    }

    if (heartbeatAbortKind === 'LEASE_LOST') {
      return 'LEASE_LOST';
    }
    if (heartbeatAbortKind === 'CANCELLED') {
      const res = await releaseMatchJobOnShutdown(fence, db);
      return res === 'CANCELLED' ? 'CANCELLED' : 'LEASE_LOST';
    }
    if (deps.signal?.aborted) {
      const res = await releaseMatchJobOnShutdown(fence, db);
      return res === 'CANCELLED' ? 'CANCELLED' : res === 'RELEASED' ? 'RELEASED_SHUTDOWN' : 'LEASE_LOST';
    }

    if (result.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC') {
      const reasonCode = result.aiFallback.reasonCode ?? 'AI_SEMANTIC_EVALUATION_FAILED';

      // DB coordinator unavailability routes to J7 Category A without writing fallback or suppression.
      if (reasonCode === 'AI_BUDGET_COORDINATOR_UNAVAILABLE') {
        await handleJ7JobFailure(
          {
            claim,
            category: 'CATEGORY_A',
            failureCode: 'AI_BUDGET_COORDINATOR_UNAVAILABLE',
            errorSummary: result.explanation,
            maxAttempts: deps.maxAttempts,
          },
          db,
        );
        return 'OPERATIONAL_RETRIED';
      }

      // Deterministic profile with zero eligible semantic inputs commits cleanly via J6 without retry/suppression.
      if (reasonCode === 'NO_SEMANTIC_COMPONENTS_AVAILABLE') {
        const persisted = await commitJobHybridOrIneligibleResult(
          { claim, result, computedAt: evalNow },
          db,
        );
        if (persisted.outcome === 'STALE_SNAPSHOT') {
          const deferred = await handleStaleSnapshotDeferral(
            { claim, maxStaleDeferrals: deps.maxStaleDeferrals, logger },
            db,
          );
          return deferred.outcome === 'STALE_DEFERRAL_EXHAUSTED'
            ? 'STALE_EXHAUSTED'
            : deferred.outcome === 'CANCELLED'
              ? 'CANCELLED'
              : deferred.outcome === 'LEASE_LOST'
                ? 'LEASE_LOST'
                : 'STALE_DEFERRED';
        }
        return persisted.outcome === 'SUCCEEDED'
          ? 'SUCCEEDED'
          : persisted.outcome === 'CANCELLED'
            ? 'CANCELLED'
            : 'LEASE_LOST';
      }

      // Recoverable AI failure or circuit OPEN -> atomic J9 fallback + retry vs terminal suppression.
      const fallbackOutcome = await commitJobDeterministicFallback(
        {
          claim,
          result,
          reasonCode:
            reasonCode === 'PROVIDER_CIRCUIT_OPEN'
              ? 'AI_FALLBACK_PROVIDER_OPEN'
              : 'AI_FALLBACK_TRANSIENT_EXHAUSTED',
          errorSummary: result.explanation,
          computedAt: evalNow,
          maxAttempts: deps.maxAttempts,
          suppressTtlMs: deps.suppressionTtlMs,
        },
        db,
      );

      if (fallbackOutcome.outcome === 'STALE_SNAPSHOT') {
        const deferred = await handleStaleSnapshotDeferral(
          { claim, maxStaleDeferrals: deps.maxStaleDeferrals, logger },
          db,
        );
        return deferred.outcome === 'STALE_DEFERRAL_EXHAUSTED'
          ? 'STALE_EXHAUSTED'
          : deferred.outcome === 'CANCELLED'
            ? 'CANCELLED'
            : deferred.outcome === 'LEASE_LOST'
              ? 'LEASE_LOST'
              : 'STALE_DEFERRED';
      }

      if (fallbackOutcome.outcome === 'SUCCEEDED') return 'SUCCEEDED';
      if (fallbackOutcome.outcome === 'FALLBACK_REQUEUED') return 'FALLBACK_REQUEUED';
      if (fallbackOutcome.outcome === 'FALLBACK_FAILED_SUPPRESSED') return 'FALLBACK_SUPPRESSED';
      if (fallbackOutcome.outcome === 'CANCELLED') return 'CANCELLED';
      return 'LEASE_LOST';
    }

    // Verified hybrid or Stage-A INELIGIBLE -> J6 atomic commit.
    const persistOutcome = await commitJobHybridOrIneligibleResult(
      { claim, result, computedAt: evalNow },
      db,
    );

    if (persistOutcome.outcome === 'STALE_SNAPSHOT') {
      const deferred = await handleStaleSnapshotDeferral(
        { claim, maxStaleDeferrals: deps.maxStaleDeferrals, logger },
        db,
      );
      return deferred.outcome === 'STALE_DEFERRAL_EXHAUSTED'
        ? 'STALE_EXHAUSTED'
        : deferred.outcome === 'CANCELLED'
          ? 'CANCELLED'
          : deferred.outcome === 'LEASE_LOST'
            ? 'LEASE_LOST'
            : 'STALE_DEFERRED';
    }

    if (persistOutcome.outcome === 'SUCCEEDED') return 'SUCCEEDED';
    if (persistOutcome.outcome === 'CANCELLED') return 'CANCELLED';
    return 'LEASE_LOST';
  } catch (error) {
    if (error instanceof ShutdownAbortedError || deps.signal?.aborted) {
      await releaseMatchJobOnShutdown(fence, db).catch(() => undefined);
      return 'RELEASED_SHUTDOWN';
    }
    if (isTransientDbConflictError(error)) {
      await handleJ7JobFailure(
        {
          claim,
          category: 'CATEGORY_A',
          failureCode: 'DB_TRANSIENT_CONFLICT',
          errorSummary: serializeSafeError(error, { includeStack: false }).message,
          maxAttempts: deps.maxAttempts,
        },
        db,
      ).catch(() => undefined);
      return 'OPERATIONAL_RETRIED';
    }
    throw error;
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    unlinkSignal();
  }
}

export function createMatchingWorker(deps: CreateMatchingWorkerDeps = {}): MatchingWorker {
  const db = deps.db ?? defaultPrisma;
  const logger = deps.logger ?? defaultWorkerLogger;
  const metrics = deps.metrics ?? defaultMetrics;
  const nowFn = deps.now ?? (() => new Date());
  const shutdownCfg = resolveShutdownConfig(
    { shutdownTimeoutMs: deps.shutdownTimeoutMs },
    process.env,
  );

  const workerEnabled = deps.enabled ?? parseBoolEnv(process.env.MATCHING_WORKER_ENABLED, false);
  const configuredModel =
    deps.model !== undefined
      ? assertValidExplicitModelOverride(deps.model, 'worker model')
      : (resolveConfiguredModelId() ?? undefined);
  if (workerEnabled && !configuredModel) {
    resolveExecutableModelId(deps.model);
  }

  const config: MatchingWorkerConfig = {
    enabled: workerEnabled,
    pollIntervalMs: Math.max(500, deps.pollIntervalMs ?? DEFAULT_MATCHING_WORKER_POLL_INTERVAL_MS),
    fanoutChunkSize: Math.max(1, deps.fanoutChunkSize ?? DEFAULT_FANOUT_CHUNK_SIZE),
    fanoutBatchLimit: Math.max(1, deps.fanoutBatchLimit ?? DEFAULT_MATCHING_WORKER_FANOUT_BATCH_LIMIT),
    jobBatchLimit: Math.max(1, deps.jobBatchLimit ?? DEFAULT_MATCHING_WORKER_JOB_BATCH_LIMIT),
    concurrency: Math.max(1, Math.min(10, deps.concurrency ?? DEFAULT_MATCHING_WORKER_CONCURRENCY)),
    leaseDurationMs: Math.max(1_000, deps.leaseDurationMs ?? DEFAULT_JOB_LEASE_DURATION_MS),
    heartbeatIntervalMs: Math.max(
      100,
      deps.heartbeatIntervalMs ?? DEFAULT_MATCHING_WORKER_HEARTBEAT_INTERVAL_MS,
    ),
    reconcileIntervalMs: Math.max(
      1_000,
      deps.reconcileIntervalMs ?? DEFAULT_MATCHING_WORKER_RECONCILE_INTERVAL_MS,
    ),
    reconcileBatchLimit: Math.max(
      1,
      deps.reconcileBatchLimit ?? DEFAULT_RECONCILE_BATCH_LIMIT,
    ),
    suppressionTtlMs: Math.max(
      1_000,
      deps.suppressionTtlMs ?? DEFAULT_MATCHING_WORKER_SUPPRESSION_TTL_MS,
    ),
    maxStaleDeferrals: Math.max(1, deps.maxStaleDeferrals ?? DEFAULT_MAX_STALE_DEFERRALS),
    maxAttempts: Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS),
    matchingConfigVersion: deps.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION,
    model: configuredModel,
    workerId: deps.workerId ?? `matching-worker-${process.pid}-${randomUUID().slice(0, 8)}`,
    shutdownTimeoutMs: shutdownCfg.shutdownTimeoutMs,
  };

  let started = false;
  let stopped = false;
  let cycleActive = false;
  let lastReconcileAtMs = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let activeAbortController: AbortController | null = null;
  let inFlightCyclePromise: Promise<MatchingWorkerCycleResult> | null = null;
  const healthTracker = new WorkerHealthTracker({
    workerType: 'matching',
    workerId: config.workerId,
    enabled: config.enabled,
    now: nowFn,
  });

  const emptyCycle = (skippedBecauseStopped: boolean, skippedBecauseCycleInProgress = false): MatchingWorkerCycleResult => ({
    skippedBecauseCycleInProgress,
    skippedBecauseStopped,
    ranReconciliation: false,
    reconcileStats: null,
    fanoutChunksProcessed: 0,
    fanoutJobsEnqueued: 0,
    jobsClaimed: 0,
    jobsSucceeded: 0,
    jobsFallbackRequeued: 0,
    jobsFallbackSuppressed: 0,
    jobsStaleDeferred: 0,
    jobsStaleExhausted: 0,
    jobsCancelled: 0,
    jobsReleasedOnShutdown: 0,
    jobsOperationalRetried: 0,
  });

  const executeCycle = async (explicitNow?: Date): Promise<MatchingWorkerCycleResult> => {
    if (stopped || deps.signal?.aborted || deps.shutdownCoordinator?.isShuttingDown()) {
      return emptyCycle(true, false);
    }
    if (cycleActive) {
      return emptyCycle(false, true);
    }

    cycleActive = true;
    const cycleAbort = new AbortController();
    activeAbortController = cycleAbort;
    const unlinkExternal = linkAbortSignals(deps.signal, cycleAbort);

    const runUnwrapped = async (): Promise<MatchingWorkerCycleResult> => {
      const now = explicitNow ?? nowFn();
      const result = emptyCycle(false, false);
      const activeCycleModel = resolveExecutableModelId(config.model);
      healthTracker.markCycleStarted(now);

      try {
        if (lastReconcileAtMs === 0 || now.getTime() - lastReconcileAtMs >= config.reconcileIntervalMs) {
          result.reconcileStats = await reconcileMatchingState(db, {
            matchingConfigVersion: config.matchingConfigVersion,
            activeModelId: activeCycleModel,
            batchLimit: config.reconcileBatchLimit,
            maxAttempts: config.maxAttempts,
          });
          result.ranReconciliation = true;
          lastReconcileAtMs = now.getTime();
        }

        // Expand bounded fanout chunks before claiming match jobs.
        for (let i = 0; i < config.fanoutBatchLimit; i += 1) {
          if (stopped || cycleAbort.signal.aborted) break;
          const claimedFanout = await claimNextFanoutRequest(db, {
            workerId: config.workerId,
            leaseDurationMs: config.leaseDurationMs,
          });
          if (!claimedFanout) break;

          const expanded = await expandFanoutChunk(claimedFanout, db, {
            chunkSize: config.fanoutChunkSize,
            signal: cycleAbort.signal,
            logger,
          });
          result.fanoutChunksProcessed += 1;
          result.fanoutJobsEnqueued += expanded.enqueuedJobsCount;
        }

        // Claim and execute up to jobBatchLimit jobs with bounded worker concurrency.
        let jobsDispatched = 0;
        const workerLoop = async () => {
          while (!stopped && !cycleAbort.signal.aborted) {
            if (jobsDispatched >= config.jobBatchLimit) return;
            const slotIndex = jobsDispatched;
            jobsDispatched += 1;
            if (slotIndex >= config.jobBatchLimit) return;

            const claim = await claimNextMatchRecalculationJob(db, {
              workerId: config.workerId,
              leaseDurationMs: config.leaseDurationMs,
            });
            if (!claim) return;

            result.jobsClaimed += 1;
            const outcome = await executeClaimedMatchJob(claim, {
              db,
              gateway: deps.gateway,
              providerBudgetCoordinator: deps.providerBudgetCoordinator,
              evaluateHybridMatchImpl: deps.evaluateHybridMatchImpl,
              model: activeCycleModel,
              leaseDurationMs: config.leaseDurationMs,
              heartbeatIntervalMs: config.heartbeatIntervalMs,
              suppressionTtlMs: config.suppressionTtlMs,
              maxStaleDeferrals: config.maxStaleDeferrals,
              maxAttempts: config.maxAttempts,
              signal: cycleAbort.signal,
              logger,
              now: () => explicitNow ?? nowFn(),
            });

            if (outcome === 'SUCCEEDED') result.jobsSucceeded += 1;
            else if (outcome === 'FALLBACK_REQUEUED') result.jobsFallbackRequeued += 1;
            else if (outcome === 'FALLBACK_SUPPRESSED') result.jobsFallbackSuppressed += 1;
            else if (outcome === 'STALE_DEFERRED') result.jobsStaleDeferred += 1;
            else if (outcome === 'STALE_EXHAUSTED') result.jobsStaleExhausted += 1;
            else if (outcome === 'CANCELLED') result.jobsCancelled += 1;
            else if (outcome === 'RELEASED_SHUTDOWN') result.jobsReleasedOnShutdown += 1;
            else if (outcome === 'OPERATIONAL_RETRIED') result.jobsOperationalRetried += 1;
          }
        };

        await Promise.all(Array.from({ length: config.concurrency }, () => workerLoop()));

        healthTracker.markCycleSucceeded(nowFn());
        metrics.recordMatchingCycle({
          ranReconciliation: result.ranReconciliation,
          fanoutChunksProcessed: result.fanoutChunksProcessed,
          fanoutJobsEnqueued: result.fanoutJobsEnqueued,
          jobsClaimed: result.jobsClaimed,
          jobsSucceeded: result.jobsSucceeded,
          jobsFallbackRequeued: result.jobsFallbackRequeued,
          jobsFallbackSuppressed: result.jobsFallbackSuppressed,
          jobsStaleDeferred: result.jobsStaleDeferred,
          jobsStaleExhausted: result.jobsStaleExhausted,
          jobsOperationalRetried: result.jobsOperationalRetried,
          jobsReleasedOnShutdown: result.jobsReleasedOnShutdown,
        });

        logger.info('matching.worker.cycle_completed', {
          workerId: config.workerId,
          ...result,
        });

        return result;
      } catch (error) {
        const failureStatus = healthTracker.markCycleFailed(error, nowFn());
        metrics.recordMatchingCycle({ failed: true });
        if (failureStatus.dbUnavailable) {
          logger.error('worker.db_unavailable', {
            workerType: 'matching',
            workerId: config.workerId,
            consecutiveFailures: failureStatus.consecutiveFailures,
            error: serializeSafeError(error, { includeStack: false }),
          });
        } else if (failureStatus.repeatedFailures) {
          logger.error('worker.repeated_failures_detected', {
            workerType: 'matching',
            workerId: config.workerId,
            consecutiveFailures: failureStatus.consecutiveFailures,
            error: serializeSafeError(error, { includeStack: false }),
          });
        }
        throw error;
      } finally {
        cycleActive = false;
        inFlightCyclePromise = null;
        if (activeAbortController === cycleAbort) {
          activeAbortController = null;
        }
        unlinkExternal();
      }
    };

    const promise = deps.shutdownCoordinator
      ? deps.shutdownCoordinator
          .trackOperation('matching-worker-cycle', () => runUnwrapped())
          .catch((err) => {
            if (err instanceof ShutdownRejectedError) {
              return emptyCycle(true, false);
            }
            throw err;
          })
      : runUnwrapped();

    inFlightCyclePromise = promise;
    return promise;
  };

  const scheduleNextCycle = () => {
    if (!started || stopped || deps.signal?.aborted) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!started || stopped || deps.signal?.aborted) return;
      void executeCycle()
        .catch((err) => {
          logger.error('matching.worker.cycle_failed', {
            workerId: config.workerId,
            error: serializeSafeError(err, { includeStack: false }),
          });
        })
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
    getHealthSnapshot: () => healthTracker.getSnapshot(),
    runCycle: (explicitNow?: Date) => executeCycle(explicitNow),
    async start() {
      if (!config.enabled) {
        logger.info(
          '[matching-worker] Worker disabled (MATCHING_WORKER_ENABLED=false); scheduler not started.',
        );
        return { started: false, reason: 'WORKER_DISABLED' };
      }
      if (stopped || deps.signal?.aborted || deps.shutdownCoordinator?.isShuttingDown()) {
        stopped = true;
        started = false;
        healthTracker.markStopped();
        return { started: false, reason: 'SHUTDOWN_REQUESTED' };
      }
      if (started) {
        return { started: true };
      }

      started = true;
      healthTracker.markStarted(nowFn());
      await executeCycle().catch(() => undefined);
      if (stopped || deps.signal?.aborted || deps.shutdownCoordinator?.isShuttingDown()) {
        started = false;
        stopped = true;
        healthTracker.markStopped();
        return { started: false, reason: 'SHUTDOWN_REQUESTED' };
      }

      scheduleNextCycle();
      return { started: true };
    },
    async stop(stopOptions?: { timeoutMs?: number }) {
      stopped = true;
      started = false;
      healthTracker.markStopping();
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (activeAbortController && !activeAbortController.signal.aborted) {
        activeAbortController.abort(new ShutdownAbortedError('Matching worker stopping.'));
      }

      const active = inFlightCyclePromise;
      if (!active) {
        healthTracker.markStopped();
        return { drained: true, timedOut: false };
      }

      const timeoutMs = stopOptions?.timeoutMs ?? config.shutdownTimeoutMs;
      if (timeoutMs <= 0) {
        return { drained: false, timedOut: true };
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      const outcome = await Promise.race([
        active.then(() => 'drained' as const).catch(() => 'drained' as const),
        new Promise<'timedOut'>((resolve) => {
          timer = setTimeout(() => resolve('timedOut'), timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!cycleActive) {
        healthTracker.markStopped();
      }
      return { drained: outcome === 'drained', timedOut: outcome === 'timedOut' };
    },
  };
}
