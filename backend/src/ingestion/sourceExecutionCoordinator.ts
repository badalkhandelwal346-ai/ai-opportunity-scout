import { prisma as defaultPrisma } from '../config/prisma.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  acquireTransactionAdvisoryLocks,
  deriveAdvisoryLockPair,
  type AdvisoryLockPair,
} from '../services/opportunity.service.js';
import { BadRequestError, ConflictError } from '../utils/appError.js';
import { sanitizeIngestionErrorMessage } from './runErrors.js';

export const SOURCE_EXECUTION_LOCK_NAMESPACE = 'ingestion:source-execution';
export const DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES = 30;
export const SOURCE_EXECUTION_CLAIM_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

export interface ClaimedIngestionRunRef {
  id: string;
  startedAt: Date;
}

export interface ClaimSourceExecutionOptions<TExtra = void> {
  sourceId: string;
  sourceKey?: string;
  db?: PrismaClient;
  startedAt?: Date;
  now?: Date;
  staleThresholdMinutes?: number;
  dryRun?: boolean;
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
  error?: unknown;
  errorCode?: string;
  errorMessage?: string;
  fallbackMessage?: string;
}

/**
 * Derives a deterministic transaction-scoped PostgreSQL advisory lock key pair for a
 * single `SourceDefinition`. Shared across normal orchestration, batch runs, direct
 * adapter execution, and manual retries so every entry point serializes on one key.
 */
export function buildSourceExecutionLockPair(sourceId: string): AdvisoryLockPair {
  return deriveAdvisoryLockPair(`${SOURCE_EXECUTION_LOCK_NAMESPACE}:${sourceId}`);
}

/**
 * Coordinates cross-process exclusive execution claims for a single ingestion source.
 *
 * Inside a single database transaction:
 * 1. Acquires a transaction-scoped `pg_advisory_xact_lock` for `sourceId`.
 * 2. Runs optional pre-checks (`beforeActiveRunCheck`, e.g. source existence / enabled state).
 * 3. Rejects if the source is active in-process (`isActiveInProcess`) or has ANY persisted
 *    `RUNNING` row in PostgreSQL (failing closed on stale `RUNNING` rows too).
 * 4. Runs optional eligibility checks (`afterActiveRunCheck`, e.g. retry target validation).
 * 5. Atomically inserts a `RUNNING` `IngestionRun` row (unless `dryRun` is true).
 *
 * If any step throws before commit, PostgreSQL rolls back the transaction (preventing
 * orphaned `RUNNING` rows) and automatically releases the transaction-scoped advisory lock.
 */
export async function claimSourceExecution<TExtra = void>(
  options: ClaimSourceExecutionOptions<TExtra>,
): Promise<ClaimSourceExecutionResult<TExtra>> {
  const trimmedSourceId = options.sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const db = options.db ?? defaultPrisma;
  const claimStartedAt = options.startedAt ?? options.now ?? new Date();
  const staleCheckNow = options.now ?? claimStartedAt;
  const staleThresholdMinutes =
    options.staleThresholdMinutes ?? DEFAULT_SOURCE_EXECUTION_STALE_THRESHOLD_MINUTES;

  return db.$transaction(async (tx) => {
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
      select: { id: true, startedAt: true },
    });

    if (activeRunningRun) {
      const ageMs = Math.max(0, staleCheckNow.getTime() - activeRunningRun.startedAt.getTime());
      const staleHint =
        ageMs >= staleThresholdMinutes * 60_000
          ? ' The RUNNING execution exceeds the stale threshold and requires explicit operational inspection before starting a new execution.'
          : '';
      throw new ConflictError(
        `Source "${displaySource}" has a RUNNING execution ("${activeRunningRun.id}") and cannot start a concurrent execution.${staleHint}`,
        'SOURCE_INGESTION_IN_PROGRESS',
      );
    }

    const extra = options.afterActiveRunCheck
      ? await options.afterActiveRunCheck(tx)
      : (undefined as TExtra);

    const claimedRun = options.dryRun
      ? null
      : await tx.ingestionRun.create({
          data: {
            sourceId: trimmedSourceId,
            startedAt: claimStartedAt,
            status: 'RUNNING',
            completedCompletely: false,
          },
          select: { id: true, startedAt: true },
        });

    return {
      claimedRun,
      sourceId: trimmedSourceId,
      extra,
    };
  }, SOURCE_EXECUTION_CLAIM_TRANSACTION_OPTIONS);
}

/**
 * Transitions an unstarted preclaimed `RUNNING` run to terminal `FAILED` when execution
 * fails or is aborted before adapter execution reaches completion reconciliation.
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
      where: { id: runId, status: 'RUNNING' },
      data: {
        finishedAt,
        durationMs,
        status: 'FAILED',
        completedCompletely: false,
        errorCode: input.errorCode ?? 'EXECUTION_DISPATCH_FAILED',
        errorSummary,
      },
    })
    .catch(() => undefined);
}

/**
 * Deletes an unstarted `RUNNING` placeholder run when a preclaimed dispatch is aborted
 * cleanly due to an in-process active execution conflict before starting.
 */
export async function releaseUnstartedClaimedRun(
  db: PrismaClient,
  runId: string,
): Promise<void> {
  await db.ingestionRun
    .deleteMany({
      where: { id: runId, status: 'RUNNING' },
    })
    .catch(() => undefined);
}
