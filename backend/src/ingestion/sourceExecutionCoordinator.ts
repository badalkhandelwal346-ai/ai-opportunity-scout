import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { getDefaultServiceLogger, type StructuredLogger } from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { IngestionRun, Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  acquireTransactionAdvisoryLocks,
  deriveAdvisoryLockPair,
  type AdvisoryLockPair,
} from '../services/opportunity.service.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/appError.js';
import { classifyIngestionFailureCategory, sanitizeIngestionErrorMessage } from './runErrors.js';

export const SOURCE_EXECUTION_LOCK_NAMESPACE = 'ingestion:source-execution';
export const DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES = 30;
export const DEFAULT_INGESTION_LEASE_DURATION_MS = 120_000;
export const DEFAULT_INGESTION_HEARTBEAT_INTERVAL_MS = 30_000;
export const SOURCE_EXECUTION_CLAIM_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

export type RunningExecutionState =
  | 'ACTIVE_LEASE'
  | 'EXPIRED_LEASE'
  | 'LEGACY_STALE'
  | 'LEGACY_UNLEASED';

export interface LeaseConfigurationOptions {
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
}

export interface ResolvedLeaseConfiguration {
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
}

export interface ClaimedIngestionRunRef {
  id: string;
  startedAt: Date;
  leaseOwnerId: string;
  leaseToken: string;
  lastHeartbeatAt: Date;
  leaseExpiresAt: Date;
}

export interface ClaimSourceExecutionOptions<TExtra = void> {
  sourceId: string;
  sourceKey?: string;
  db?: PrismaClient;
  startedAt?: Date;
  now?: Date;
  staleThresholdMinutes?: number;
  dryRun?: boolean;
  leaseOwnerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  logger?: StructuredLogger;
  isActiveInProcess?: (sourceId: string) => boolean;
  beforeActiveRunCheck?: (tx: Prisma.TransactionClient) => Promise<{ sourceKey?: string } | void>;
  afterActiveRunCheck?: (tx: Prisma.TransactionClient) => Promise<TExtra>;
}

export interface ClaimSourceExecutionResult<TExtra = void> {
  claimedRun: ClaimedIngestionRunRef | null;
  sourceId: string;
  extra: TExtra;
}

export interface FailUnstartedClaimedRunInput {
  startedAt: Date;
  finishedAt?: Date;
  leaseToken?: string | null;
  error?: unknown;
  errorCode?: string;
  errorMessage?: string;
  fallbackMessage?: string;
}

export interface RunningExecutionClassification {
  runId: string;
  startedAt: Date;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  executionState: RunningExecutionState;
  staleCandidate: boolean;
  recoveryEligible: boolean;
  recoveryBlockReason: string | null;
  ageMs: number;
  ageMinutes: number;
}

export interface RecoverAbandonedRunsOptions {
  sourceId: string;
  runId?: string;
  recoveredBy?: string | null;
  reason?: string | null;
  staleThresholdMinutes?: number;
  now?: Date;
  db?: PrismaClient;
  logger?: StructuredLogger;
}

export interface RecoverAbandonedRunsResult {
  sourceId: string;
  sourceKey: string;
  recoveredCount: number;
  recoveredRuns: IngestionRun[];
  remainingActiveCount: number;
}

/**
 * Typed fencing error raised when a worker attempts heartbeat renewal, persistence,
 * or finalization after its execution lease expired and/or ownership was recovered.
 */
export class IngestionLeaseLostError extends ConflictError {
  constructor(
    message = 'Execution lease is no longer active for this worker run.',
  ) {
    super(message, 'INGESTION_LEASE_LOST');
  }
}

export function isIngestionLeaseLostError(error: unknown): boolean {
  return (
    error instanceof IngestionLeaseLostError ||
    (error instanceof ConflictError && error.code === 'INGESTION_LEASE_LOST') ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'INGESTION_LEASE_LOST')
  );
}

/**
 * Generates an opaque, non-secret worker ownership identifier suitable for DB persistence
 * and operator inspection.
 */
export function createWorkerOwnerId(prefix = 'worker'): string {
  const safePrefix = prefix.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'worker';
  const safeHost = os.hostname().replace(/[^a-zA-Z0-9.-]/g, '').slice(0, 32) || 'host';
  return `${safePrefix}:${safeHost}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (!raw || raw.trim().length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolves and validates lease duration and heartbeat cadence from explicit options or
 * environment configuration with safe defaults.
 */
export function resolveLeaseConfiguration(
  options: LeaseConfigurationOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLeaseConfiguration {
  const envLease = parsePositiveIntEnv(env.INGESTION_LEASE_DURATION_MS);
  const envHeartbeat = parsePositiveIntEnv(env.INGESTION_HEARTBEAT_INTERVAL_MS);

  const leaseDurationMs =
    options.leaseDurationMs ?? envLease ?? DEFAULT_INGESTION_LEASE_DURATION_MS;

  if (!Number.isFinite(leaseDurationMs) || !Number.isInteger(leaseDurationMs) || leaseDurationMs < 20) {
    throw new BadRequestError(
      'leaseDurationMs must be an integer >= 20ms.',
      'INVALID_LEASE_CONFIGURATION',
    );
  }

  let heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? envHeartbeat ?? DEFAULT_INGESTION_HEARTBEAT_INTERVAL_MS;

  if (options.heartbeatIntervalMs === undefined && heartbeatIntervalMs >= leaseDurationMs) {
    heartbeatIntervalMs = Math.max(5, Math.floor(leaseDurationMs / 3));
  }

  if (
    !Number.isFinite(heartbeatIntervalMs) ||
    !Number.isInteger(heartbeatIntervalMs) ||
    heartbeatIntervalMs <= 0 ||
    heartbeatIntervalMs >= leaseDurationMs
  ) {
    throw new BadRequestError(
      'heartbeatIntervalMs must be a positive integer strictly less than leaseDurationMs.',
      'INVALID_LEASE_CONFIGURATION',
    );
  }

  return { leaseDurationMs, heartbeatIntervalMs };
}

/**
 * Derives a deterministic transaction-scoped PostgreSQL advisory lock key pair for a
 * single `SourceDefinition`. Shared across normal orchestration, batch runs, direct
 * adapter execution, manual retries, and crash recovery.
 */
export function buildSourceExecutionLockPair(sourceId: string): AdvisoryLockPair {
  return deriveAdvisoryLockPair(`${SOURCE_EXECUTION_LOCK_NAMESPACE}:${sourceId}`);
}

/**
 * Classifies a persisted `RUNNING` execution using lease expiry when leased, or falling
 * back conservatively to `staleThresholdMinutes` for legacy unleased rows.
 */
export function classifyRunningExecution(
  run: Pick<IngestionRun, 'id' | 'startedAt' | 'leaseOwnerId' | 'lastHeartbeatAt' | 'leaseExpiresAt'>,
  now: Date,
  staleThresholdMinutes = DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES,
): RunningExecutionClassification {
  const ageMs = Math.max(0, now.getTime() - run.startedAt.getTime());
  const ageMinutes = Math.floor(ageMs / 60_000);
  const leaseOwnerId = run.leaseOwnerId ?? null;
  const lastHeartbeatAt = run.lastHeartbeatAt ?? null;
  const leaseExpiresAt = run.leaseExpiresAt ?? null;

  if (leaseExpiresAt !== null) {
    if (leaseExpiresAt.getTime() > now.getTime()) {
      return {
        runId: run.id,
        startedAt: run.startedAt,
        leaseOwnerId,
        lastHeartbeatAt,
        leaseExpiresAt,
        executionState: 'ACTIVE_LEASE',
        staleCandidate: false,
        recoveryEligible: false,
        recoveryBlockReason: `Worker lease${leaseOwnerId ? ` owned by "${leaseOwnerId}"` : ''} is active until ${leaseExpiresAt.toISOString()}.`,
        ageMs,
        ageMinutes,
      };
    }

    return {
      runId: run.id,
      startedAt: run.startedAt,
      leaseOwnerId,
      lastHeartbeatAt,
      leaseExpiresAt,
      executionState: 'EXPIRED_LEASE',
      staleCandidate: true,
      recoveryEligible: true,
      recoveryBlockReason: null,
      ageMs,
      ageMinutes,
    };
  }

  const staleCutoffMs = now.getTime() - staleThresholdMinutes * 60_000;
  if (run.startedAt.getTime() <= staleCutoffMs) {
    return {
      runId: run.id,
      startedAt: run.startedAt,
      leaseOwnerId,
      lastHeartbeatAt,
      leaseExpiresAt: null,
      executionState: 'LEGACY_STALE',
      staleCandidate: true,
      recoveryEligible: true,
      recoveryBlockReason: null,
      ageMs,
      ageMinutes,
    };
  }

  return {
    runId: run.id,
    startedAt: run.startedAt,
    leaseOwnerId,
    lastHeartbeatAt,
    leaseExpiresAt: null,
    executionState: 'LEGACY_UNLEASED',
    staleCandidate: false,
    recoveryEligible: false,
    recoveryBlockReason: `Unleased RUNNING execution has not exceeded the ${staleThresholdMinutes}-minute stale threshold.`,
    ageMs,
    ageMinutes,
  };
}

function buildActiveRunConflictMessage(
  displaySource: string,
  classification: RunningExecutionClassification,
): string {
  if (classification.executionState === 'ACTIVE_LEASE') {
    const ownerPart = classification.leaseOwnerId
      ? ` owned by "${classification.leaseOwnerId}"`
      : '';
    return `Source "${displaySource}" has an active RUNNING execution ("${classification.runId}")${ownerPart} with lease valid until ${classification.leaseExpiresAt?.toISOString()}.`;
  }

  if (classification.executionState === 'EXPIRED_LEASE') {
    return `Source "${displaySource}" has an abandoned RUNNING execution ("${classification.runId}") whose lease expired at ${classification.leaseExpiresAt?.toISOString()} and requires explicit operational recovery before starting a new execution.`;
  }

  if (classification.executionState === 'LEGACY_STALE') {
    return `Source "${displaySource}" has a RUNNING execution ("${classification.runId}") exceeding the stale threshold that requires explicit operational inspection before starting a new execution.`;
  }

  return `Source "${displaySource}" has a RUNNING execution ("${classification.runId}") and cannot start a concurrent execution.`;
}

/**
 * Coordinates cross-process exclusive execution claims and lease ownership for a single source.
 *
 * Inside a short transaction (`tx`):
 * 1. Acquires transaction-scoped `pg_advisory_xact_lock` for `sourceId`.
 * 2. Runs optional pre-checks (`beforeActiveRunCheck`, e.g. source existence / enabled state).
 * 3. Rejects if active in-process or if ANY persisted `RUNNING` row exists for `sourceId`
 *    (regardless of active vs expired lease — never auto-recovering silently).
 * 4. Runs optional eligibility/config checks (`afterActiveRunCheck`). Any error rolls back cleanly.
 * 5. Atomically inserts a `RUNNING` row with `leaseOwnerId`, cryptographic `leaseToken`,
 *    `lastHeartbeatAt`, and `leaseExpiresAt` (unless `dryRun` is true).
 */
export async function claimSourceExecution<TExtra = void>(
  options: ClaimSourceExecutionOptions<TExtra>,
): Promise<ClaimSourceExecutionResult<TExtra>> {
  const trimmedSourceId = options.sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const { leaseDurationMs } = resolveLeaseConfiguration({
    leaseDurationMs: options.leaseDurationMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
  });

  const db = options.db ?? defaultPrisma;
  const claimStartedAt = options.startedAt ?? options.now ?? new Date();
  const staleCheckNow = options.now ?? claimStartedAt;
  const staleThresholdMinutes =
    options.staleThresholdMinutes ?? DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES;
  const leaseOwnerId =
    options.leaseOwnerId?.trim() && options.leaseOwnerId.trim().length > 0
      ? options.leaseOwnerId.trim().slice(0, 120)
      : createWorkerOwnerId();
  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(claimStartedAt.getTime() + leaseDurationMs);
  const logger = options.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');

  const claimResult = await db.$transaction(async (tx) => {
    await acquireTransactionAdvisoryLocks(tx, [buildSourceExecutionLockPair(trimmedSourceId)]);

    let resolvedSourceKey = options.sourceKey;
    if (options.beforeActiveRunCheck) {
      const preResult = await options.beforeActiveRunCheck(tx);
      if (preResult?.sourceKey) {
        resolvedSourceKey = preResult.sourceKey;
      }
    }

    const displaySource = resolvedSourceKey ?? trimmedSourceId;

    if (options.isActiveInProcess?.(trimmedSourceId)) {
      logger.warn('ingestion.run.claim_rejected', {
        sourceId: trimmedSourceId,
        sourceKey: resolvedSourceKey ?? null,
        errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
        errorCategory: classifyIngestionFailureCategory('SOURCE_INGESTION_IN_PROGRESS'),
        reason: 'active_in_process',
      });
      throw new ConflictError(
        `Ingestion is already running for source "${displaySource}".`,
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const activeRunningRun = await tx.ingestionRun.findFirst({
      where: {
        sourceId: trimmedSourceId,
        status: 'RUNNING',
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        startedAt: true,
        leaseOwnerId: true,
        lastHeartbeatAt: true,
        leaseExpiresAt: true,
      },
    });

    if (activeRunningRun) {
      const classification = classifyRunningExecution(
        activeRunningRun,
        staleCheckNow,
        staleThresholdMinutes,
      );
      logger.warn('ingestion.run.claim_rejected', {
        sourceId: trimmedSourceId,
        sourceKey: resolvedSourceKey ?? null,
        blockingRunId: activeRunningRun.id,
        executionState: classification.executionState,
        errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
        errorCategory: classifyIngestionFailureCategory('SOURCE_INGESTION_IN_PROGRESS'),
      });
      throw new ConflictError(
        buildActiveRunConflictMessage(displaySource, classification),
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const extra = options.afterActiveRunCheck
      ? await options.afterActiveRunCheck(tx)
      : (undefined as TExtra);

    const created = options.dryRun
      ? null
      : await tx.ingestionRun.create({
          data: {
            sourceId: trimmedSourceId,
            startedAt: claimStartedAt,
            status: 'RUNNING',
            completedCompletely: false,
            leaseOwnerId,
            leaseToken,
            lastHeartbeatAt: claimStartedAt,
            leaseExpiresAt,
          },
          select: {
            id: true,
            startedAt: true,
            leaseOwnerId: true,
            leaseToken: true,
            lastHeartbeatAt: true,
            leaseExpiresAt: true,
          },
        });

    const claimedRun: ClaimedIngestionRunRef | null = created
      ? {
          id: created.id,
          startedAt: created.startedAt,
          leaseOwnerId: created.leaseOwnerId ?? leaseOwnerId,
          leaseToken: created.leaseToken ?? leaseToken,
          lastHeartbeatAt: created.lastHeartbeatAt ?? claimStartedAt,
          leaseExpiresAt: created.leaseExpiresAt ?? leaseExpiresAt,
        }
      : null;

    return {
      claimedRun,
      sourceId: trimmedSourceId,
      resolvedSourceKey: resolvedSourceKey ?? null,
      extra,
    };
  }, SOURCE_EXECUTION_CLAIM_TRANSACTION_OPTIONS);

  if (claimResult.claimedRun) {
    logger.info('ingestion.run.claimed', {
      sourceId: claimResult.sourceId,
      sourceKey: claimResult.resolvedSourceKey,
      runId: claimResult.claimedRun.id,
      leaseOwnerId: claimResult.claimedRun.leaseOwnerId,
      leaseExpiresAt: claimResult.claimedRun.leaseExpiresAt.toISOString(),
    });
  }

  return {
    claimedRun: claimResult.claimedRun,
    sourceId: claimResult.sourceId,
    extra: claimResult.extra,
  };
}

/**
 * Atomically extends the active worker's lease in PostgreSQL ONLY if the run is still in
 * `RUNNING` status and matches the worker's cryptographic `leaseToken`.
 */
export async function renewIngestionRunLease(
  db: PrismaClient,
  input: {
    runId: string;
    sourceId: string;
    leaseToken: string;
    leaseDurationMs: number;
    now?: Date;
  },
): Promise<{
  renewed: boolean;
  lastHeartbeatAt: Date;
  leaseExpiresAt: Date;
}> {
  const now = input.now ?? new Date();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);

  const updated = await db.ingestionRun.updateMany({
    where: {
      id: input.runId,
      sourceId: input.sourceId,
      status: 'RUNNING',
      leaseToken: input.leaseToken,
    },
    data: {
      lastHeartbeatAt: now,
      leaseExpiresAt,
    },
  });

  return {
    renewed: updated.count === 1,
    lastHeartbeatAt: now,
    leaseExpiresAt,
  };
}

/**
 * Verifies in PostgreSQL that the caller's `RUNNING` execution still owns the active lease
 * before beginning record writes. Throws `IngestionLeaseLostError` if recovered or fenced.
 */
export async function assertIngestionRunLeaseOwnership(
  db: PrismaClient,
  input: {
    runId: string;
    sourceId: string;
    leaseToken: string;
  },
): Promise<void> {
  const owned = await db.ingestionRun.findFirst({
    where: {
      id: input.runId,
      sourceId: input.sourceId,
      status: 'RUNNING',
      leaseToken: input.leaseToken,
    },
    select: { id: true },
  });

  if (!owned) {
    throw new IngestionLeaseLostError(
      `Execution lease for IngestionRun "${input.runId}" is no longer held by this worker.`,
    );
  }
}

export interface RunHeartbeatHandle {
  readonly signal: AbortSignal;
  isLeaseLost(): boolean;
  stop(): Promise<void>;
}

/**
 * Runs a non-overlapping periodic heartbeat loop (`setTimeout().unref()`) for an active
 * `RUNNING` execution. Aborts its signal immediately if lease renewal finds ownership lost.
 */
export function startRunHeartbeatLoop(params: {
  db: PrismaClient;
  runId: string;
  sourceId: string;
  leaseToken: string;
  leaseDurationMs: number;
  heartbeatIntervalMs: number;
  signal?: AbortSignal;
  logger?: StructuredLogger;
  onLeaseLost?: () => void;
}): RunHeartbeatHandle {
  const logger = params.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');
  const abortController = new AbortController();
  let stopped = Boolean(params.signal?.aborted);
  let leaseLost = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlightTick: Promise<void> | null = null;

  const stopTimer = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (params.signal) {
    params.signal.addEventListener('abort', stopTimer, { once: true });
  }

  const scheduleNext = () => {
    if (stopped || leaseLost || params.signal?.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped || leaseLost || params.signal?.aborted) return;
      inFlightTick = (async () => {
        try {
          const result = await renewIngestionRunLease(params.db, {
            runId: params.runId,
            sourceId: params.sourceId,
            leaseToken: params.leaseToken,
            leaseDurationMs: params.leaseDurationMs,
          });
          if (!stopped && !result.renewed) {
            leaseLost = true;
            logger.warn('ingestion.heartbeat.lease_lost', {
              sourceId: params.sourceId,
              runId: params.runId,
              errorCode: 'INGESTION_LEASE_LOST',
              errorCategory: classifyIngestionFailureCategory('EXECUTION_LEASE_EXPIRED'),
            });
            const err = new IngestionLeaseLostError(
              `Execution lease lost during heartbeat renewal for run "${params.runId}".`,
            );
            abortController.abort(err);
            params.onLeaseLost?.();
          }
        } catch {
          // Transient DB/network errors during a heartbeat tick do not mark lease lost;
          // if the outage persists past leaseDurationMs, leaseExpiresAt naturally expires
          // and any recovery invalidates leaseToken atomically.
        } finally {
          inFlightTick = null;
          if (!stopped && !leaseLost && !params.signal?.aborted) {
            scheduleNext();
          }
        }
      })();
    }, params.heartbeatIntervalMs);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  scheduleNext();

  return {
    signal: abortController.signal,
    isLeaseLost: () => leaseLost,
    async stop() {
      stopTimer();
      params.signal?.removeEventListener('abort', stopTimer);
      if (inFlightTick) {
        await inFlightTick.catch(() => undefined);
      }
    },
  };
}

/**
 * Transitions an unstarted preclaimed `RUNNING` run to terminal `FAILED` ONLY when the run is
 * still `RUNNING` and matches the caller's `leaseToken` (when supplied), clearing `leaseToken`.
 */
export async function failUnstartedClaimedRun(
  db: PrismaClient,
  runId: string,
  input: FailUnstartedClaimedRunInput,
): Promise<void> {
  const finishedAt = input.finishedAt ?? new Date();
  const durationMs = Math.max(0, finishedAt.getTime() - input.startedAt.getTime());
  const errorSummary =
    input.errorMessage !== undefined
      ? sanitizeIngestionErrorMessage(
          input.errorMessage,
          input.fallbackMessage ?? 'Ingestion pre-execution failed.',
        )
      : sanitizeIngestionErrorMessage(
          input.error,
          input.fallbackMessage ?? 'Ingestion pre-execution failed.',
        );

  await db.ingestionRun
    .updateMany({
      where: {
        id: runId,
        status: 'RUNNING',
        ...(input.leaseToken !== undefined && input.leaseToken !== null
          ? { leaseToken: input.leaseToken }
          : {}),
      },
      data: {
        finishedAt,
        durationMs,
        status: 'FAILED',
        completedCompletely: false,
        errorCode: input.errorCode ?? 'EXECUTION_DISPATCH_FAILED',
        errorSummary,
        leaseToken: null,
      },
    })
    .catch(() => undefined);
}

/**
 * Deletes an unstarted `RUNNING` placeholder run when a preclaimed dispatch is aborted cleanly
 * due to an in-process conflict before starting, fenced by `leaseToken` when provided.
 */
export async function releaseUnstartedClaimedRun(
  db: PrismaClient,
  runId: string,
  leaseToken?: string | null,
): Promise<void> {
  await db.ingestionRun
    .deleteMany({
      where: {
        id: runId,
        status: 'RUNNING',
        ...(leaseToken !== undefined && leaseToken !== null ? { leaseToken } : {}),
      },
    })
    .catch(() => undefined);
}

/**
 * Explicitly recovers abandoned/expired `RUNNING` executions for a source under the same
 * per-source transaction-scoped PostgreSQL advisory lock (`buildSourceExecutionLockPair`).
 *
 * Guarantees:
 * - Refuses recovery (`409 RUN_LEASE_STILL_ACTIVE`) if an active lease has NOT expired.
 * - Never deletes historical `IngestionRun` rows; transitions abandoned `RUNNING` runs to
 *   `FAILED`, preserves timestamps/metrics, records `recoveredAt` + `recoveryReason`, and
 *   clears `leaseToken` to permanently fence any late or resumed worker.
 */
export async function recoverAbandonedRunsForSource(
  options: RecoverAbandonedRunsOptions,
): Promise<RecoverAbandonedRunsResult> {
  const trimmedSourceId = options.sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const db = options.db ?? defaultPrisma;
  const now = options.now ?? new Date();
  const staleThresholdMinutes =
    options.staleThresholdMinutes ?? DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES;
  const trimmedReason = options.reason?.trim() ? options.reason.trim() : null;
  const trimmedActor = options.recoveredBy?.trim() ? options.recoveredBy.trim() : null;
  const logger = options.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');

  const result = await db.$transaction(async (tx) => {
    await acquireTransactionAdvisoryLocks(tx, [buildSourceExecutionLockPair(trimmedSourceId)]);

    const source = await tx.sourceDefinition.findUnique({
      where: { id: trimmedSourceId },
      select: { id: true, sourceKey: true, consecutiveFailures: true },
    });

    if (!source) {
      throw new NotFoundError(
        `SourceDefinition "${trimmedSourceId}" was not found.`,
        'SOURCE_NOT_FOUND',
      );
    }

    if (options.runId) {
      const targetRun = await tx.ingestionRun.findFirst({
        where: { id: options.runId, sourceId: source.id },
      });

      if (!targetRun) {
        throw new NotFoundError(
          `IngestionRun "${options.runId}" was not found for source "${source.id}".`,
          'INGESTION_RUN_NOT_FOUND',
        );
      }

      if (targetRun.status !== 'RUNNING') {
        throw new BadRequestError(
          `IngestionRun "${targetRun.id}" has status "${targetRun.status}" and does not require recovery.`,
          'RUN_NOT_RUNNING',
        );
      }

      const classification = classifyRunningExecution(targetRun, now, staleThresholdMinutes);
      if (!classification.recoveryEligible) {
        throw new ConflictError(
          `IngestionRun "${targetRun.id}" is still active (${classification.recoveryBlockReason}) and cannot be recovered.`,
          'RUN_LEASE_STILL_ACTIVE',
        );
      }
    }

    const runningRuns = await tx.ingestionRun.findMany({
      where: {
        sourceId: source.id,
        status: 'RUNNING',
        ...(options.runId ? { id: options.runId } : {}),
      },
      orderBy: [{ startedAt: 'asc' }, { id: 'asc' }],
    });

    if (runningRuns.length === 0) {
      throw new BadRequestError(
        `Source "${source.sourceKey}" has no abandoned RUNNING executions to recover.`,
        'NO_ABANDONED_RUN_TO_RECOVER',
      );
    }

    const classifications = runningRuns.map((run) => ({
      run,
      classification: classifyRunningExecution(run, now, staleThresholdMinutes),
    }));

    const eligible = classifications.filter((item) => item.classification.recoveryEligible);
    const activeRemaining = classifications.filter((item) => !item.classification.recoveryEligible);

    if (eligible.length === 0) {
      const firstBlock = activeRemaining[0]?.classification;
      throw new ConflictError(
        `Source "${source.sourceKey}" has ${activeRemaining.length} active RUNNING execution(s) (${firstBlock?.recoveryBlockReason ?? 'lease still active'}) and cannot be recovered.`,
        'RUN_LEASE_STILL_ACTIVE',
      );
    }

    const recoveredRuns: IngestionRun[] = [];

    for (const { run, classification } of eligible) {
      const effectiveFinishedAt =
        now.getTime() < run.startedAt.getTime() ? run.startedAt : now;
      const durationMs = Math.max(0, effectiveFinishedAt.getTime() - run.startedAt.getTime());
      const isExpiredLease = classification.executionState === 'EXPIRED_LEASE';
      const errorCode = isExpiredLease ? 'EXECUTION_LEASE_EXPIRED' : 'LEGACY_STALE_RUN_RECOVERED';
      const reasonParts = [
        isExpiredLease
          ? `Recovered abandoned execution after lease expiration (${run.leaseExpiresAt?.toISOString()}).`
          : `Recovered unleased stale RUNNING execution after ${classification.ageMinutes}m.`,
        run.leaseOwnerId ? `Previous owner: ${run.leaseOwnerId}.` : null,
        trimmedActor ? `Recovered by: ${trimmedActor}.` : null,
        trimmedReason ? `Note: ${trimmedReason}` : null,
      ].filter(Boolean);
      const safeRecoveryReason = sanitizeIngestionErrorMessage(reasonParts.join(' '));

      const updated = await tx.ingestionRun.updateMany({
        where: {
          id: run.id,
          sourceId: source.id,
          status: 'RUNNING',
          ...(run.leaseToken !== null ? { leaseToken: run.leaseToken } : {}),
        },
        data: {
          finishedAt: effectiveFinishedAt,
          durationMs,
          status: 'FAILED',
          completedCompletely: false,
          errorCode,
          errorSummary: safeRecoveryReason,
          recoveredAt: now,
          recoveryReason: safeRecoveryReason,
          leaseToken: null,
        },
      });

      if (updated.count === 1) {
        const persisted = await tx.ingestionRun.findUnique({ where: { id: run.id } });
        if (persisted) {
          recoveredRuns.push(persisted);
        }
      }
    }

    if (recoveredRuns.length === 0) {
      throw new ConflictError(
        `No abandoned RUNNING runs for source "${source.sourceKey}" could be atomically recovered.`,
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const lastRecoveredSummary = recoveredRuns[recoveredRuns.length - 1]?.errorSummary ?? 'Recovered abandoned run.';
    await tx.sourceDefinition.update({
      where: { id: source.id },
      data: {
        lastAttemptedRunAt: now,
        consecutiveFailures: source.consecutiveFailures + recoveredRuns.length,
        lastErrorSummary: sanitizeIngestionErrorMessage(lastRecoveredSummary),
      },
    });

    return {
      sourceId: source.id,
      sourceKey: source.sourceKey,
      recoveredCount: recoveredRuns.length,
      recoveredRuns,
      remainingActiveCount: activeRemaining.length,
    };
  }, SOURCE_EXECUTION_CLAIM_TRANSACTION_OPTIONS);

  logger.warn('ingestion.run.recovered', {
    sourceId: result.sourceId,
    sourceKey: result.sourceKey,
    recoveredCount: result.recoveredCount,
    recoveredRunIds: result.recoveredRuns.map((r) => r.id),
    remainingActiveCount: result.remainingActiveCount,
    errorCode: result.recoveredRuns[0]?.errorCode ?? 'EXECUTION_LEASE_EXPIRED',
    errorCategory: classifyIngestionFailureCategory(
      result.recoveredRuns[0]?.errorCode ?? 'EXECUTION_LEASE_EXPIRED',
    ),
    recoveredBy: trimmedActor,
  });

  return result;
}
