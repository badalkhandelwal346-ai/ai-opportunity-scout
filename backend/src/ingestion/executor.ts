import { ZodError } from 'zod';
import { getDefaultServiceLogger, type StructuredLogger } from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  reconcileSourceRunCompletion,
  upsertOpportunityFromSource,
} from '../services/opportunity.service.js';
import { NotFoundError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';
import { normalizedOpportunityInputSchema } from '../validators/opportunity.validator.js';
import {
  classifyIngestionError,
  classifyIngestionFailureCategory,
  IngestionExecutionAbortedError,
  sanitizeIngestionErrorMessage,
} from './runErrors.js';
import {
  assertIngestionRunLeaseOwnership,
  buildSourceExecutionLockPair,
  claimSourceExecution,
  IngestionLeaseLostError,
  isIngestionLeaseLostError,
  resolveLeaseConfiguration,
  type RunHeartbeatHandle,
  startRunHeartbeatLoop,
} from './sourceExecutionCoordinator.js';
import type {
  AdapterExecutionContext,
  OpportunitySourceAdapter,
  SourceIngestionItemError,
  SourceIngestionSummary,
  SourceMetadata,
} from './types.js';

export { buildSourceExecutionLockPair };

export interface ExecuteAdapterOptions {
  db?: PrismaClient;
  now?: Date;
  startedAt?: Date;
  finishedAt?: Date;
  missingThreshold?: number;
  preclaimedRunId?: string;
  preclaimedLeaseToken?: string;
  leaseOwnerId?: string;
  leaseDurationMs?: number;
  heartbeatIntervalMs?: number;
  enableHeartbeat?: boolean;
  logger?: StructuredLogger;
}

function combineAbortSignals(
  callerSignal: AbortSignal | undefined,
  leaseSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (callerSignal && leaseSignal) {
    if (typeof AbortSignal.any === 'function') {
      return AbortSignal.any([callerSignal, leaseSignal]);
    }
    const merged = new AbortController();
    const forward = (src: AbortSignal) => {
      if (!merged.signal.aborted) {
        merged.abort(src.reason);
      }
    };
    if (callerSignal.aborted) forward(callerSignal);
    else callerSignal.addEventListener('abort', () => forward(callerSignal), { once: true });
    if (leaseSignal.aborted) forward(leaseSignal);
    else leaseSignal.addEventListener('abort', () => forward(leaseSignal), { once: true });
    return merged.signal;
  }
  return callerSignal ?? leaseSignal;
}

function resolveFinishedTimestamp(
  startedAt: Date,
  wallStartMs: number,
  options: ExecuteAdapterOptions,
  ctx: AdapterExecutionContext,
): Date {
  if (options.finishedAt) {
    return options.finishedAt.getTime() < startedAt.getTime() ? startedAt : options.finishedAt;
  }

  const elapsedMs = Math.max(0, Date.now() - wallStartMs);
  if (options.startedAt || options.now || ctx.now) {
    return new Date(startedAt.getTime() + elapsedMs);
  }

  const current = new Date();
  return current.getTime() < startedAt.getTime() ? startedAt : current;
}

/**
 * Executes a single OpportunitySourceAdapter safely:
 * - Creates an `IngestionRun` record (`RUNNING`, `completedCompletely: false`).
 * - Tracks precise fetched, created, updated, skipped, failed, and invalid counts.
 * - Isolates per-record normalization, validation, and persistence failures so malformed
 *   individual records are rejected without aborting valid records, marking the run `PARTIAL`.
 * - Guarantees every created `IngestionRun` reaches a terminal state (`SUCCESS` | `PARTIAL` | `FAILED`)
 *   with consistent timestamps, `durationMs`, and sanitized error info.
 * - Reconciles missing source records ONLY on complete `SUCCESS` runs.
 */
export async function executeSourceAdapter<TRaw = unknown>(
  adapter: OpportunitySourceAdapter<TRaw>,
  source: SourceMetadata,
  ctx: AdapterExecutionContext,
  options: ExecuteAdapterOptions = {},
): Promise<SourceIngestionSummary> {
  const db = options.db ?? defaultPrisma;
  const logger = options.logger ?? getDefaultServiceLogger('ai-opportunity-scout-ingestion');
  const wallStartMs = Date.now();
  let startedAt = options.startedAt ?? options.now ?? ctx.now ?? new Date();
  const referenceNow = options.now ?? ctx.now ?? startedAt;

  const leaseConfig = resolveLeaseConfiguration({
    leaseDurationMs: options.leaseDurationMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
  });

  let run: { id: string; startedAt: Date; leaseToken: string | null };
  if (options.preclaimedRunId) {
    const preclaimed = await db.ingestionRun.findFirst({
      where: {
        id: options.preclaimedRunId,
        sourceId: source.id,
        status: 'RUNNING',
        ...(options.preclaimedLeaseToken !== undefined
          ? { leaseToken: options.preclaimedLeaseToken }
          : {}),
      },
      select: { id: true, startedAt: true, leaseToken: true },
    });
    if (!preclaimed) {
      if (options.preclaimedLeaseToken !== undefined) {
        const existing = await db.ingestionRun.findFirst({
          where: { id: options.preclaimedRunId, sourceId: source.id },
          select: { id: true, status: true },
        });
        if (existing) {
          throw new IngestionLeaseLostError(
            `Execution lease for pre-claimed IngestionRun "${options.preclaimedRunId}" is no longer valid (status: "${existing.status}").`,
          );
        }
      }
      throw new NotFoundError(
        `Pre-claimed RUNNING IngestionRun "${options.preclaimedRunId}" was not found for source "${source.id}".`,
        'INGESTION_RUN_NOT_FOUND',
      );
    }
    run = preclaimed;
    startedAt = options.startedAt ?? preclaimed.startedAt;
  } else {
    const claim = await claimSourceExecution({
      sourceId: source.id,
      sourceKey: source.sourceKey,
      db,
      startedAt,
      now: referenceNow,
      leaseOwnerId: options.leaseOwnerId,
      leaseDurationMs: leaseConfig.leaseDurationMs,
      heartbeatIntervalMs: leaseConfig.heartbeatIntervalMs,
      logger,
    });
    if (!claim.claimedRun) {
      throw new NotFoundError(
        `Failed to claim RUNNING IngestionRun for source "${source.id}".`,
        'INGESTION_RUN_NOT_FOUND',
      );
    }
    run = claim.claimedRun;
    startedAt = options.startedAt ?? run.startedAt;
  }

  let fetchedCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  let mergedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let invalidCount = 0;
  let persistenceFailureCount = 0;
  const seenExternalIds: string[] = [];
  const itemErrors: SourceIngestionItemError[] = [];

  const shouldHeartbeat = Boolean(run.leaseToken && (options.enableHeartbeat ?? true));
  let heartbeat: RunHeartbeatHandle | null = null;
  if (shouldHeartbeat && run.leaseToken) {
    heartbeat = startRunHeartbeatLoop({
      db,
      runId: run.id,
      sourceId: source.id,
      leaseToken: run.leaseToken,
      leaseDurationMs: leaseConfig.leaseDurationMs,
      heartbeatIntervalMs: leaseConfig.heartbeatIntervalMs,
      signal: ctx.signal,
      logger,
    });
  }

  logger.info('ingestion.run.started', {
    sourceId: source.id,
    sourceKey: source.sourceKey,
    provider: source.provider,
    runId: run.id,
  });

  const effectiveCtx: AdapterExecutionContext = {
    ...ctx,
    signal: combineAbortSignals(ctx.signal, heartbeat?.signal),
  };

  try {
    const fetchResult = await adapter.fetchPublishedRecords(source, effectiveCtx);
    fetchedCount = Math.max(0, fetchResult.fetchedCount);

    if (heartbeat?.isLeaseLost()) {
      throw new IngestionLeaseLostError(
        `Execution lease lost during fetch for IngestionRun "${run.id}".`,
      );
    }
    if (run.leaseToken) {
      await assertIngestionRunLeaseOwnership(db, {
        runId: run.id,
        sourceId: source.id,
        leaseToken: run.leaseToken,
      });
    }

    for (const rawRecord of fetchResult.items) {
      if (heartbeat?.isLeaseLost()) {
        throw new IngestionLeaseLostError(
          `Execution lease lost while processing records for IngestionRun "${run.id}".`,
        );
      }
      if (ctx.signal?.aborted) {
        throw new IngestionExecutionAbortedError(
          `Execution aborted by cancellation signal before persisting remaining records for IngestionRun "${run.id}".`,
        );
      }
      let externalId: string | null = null;
      let outcome: Awaited<ReturnType<OpportunitySourceAdapter<TRaw>['normalizeRecord']>>;

      try {
        externalId = adapter.extractExternalId(rawRecord);
        outcome = await adapter.normalizeRecord(rawRecord, source);
      } catch (normalizeError) {
        failedCount += 1;
        itemErrors.push({
          externalId,
          code: 'ITEM_PROCESSING_ERROR',
          message: sanitizeIngestionErrorMessage(
            normalizeError,
            'Unexpected record normalization error',
          ),
        });
        continue;
      }

      if (outcome.kind === 'filtered') {
        skippedCount += 1;
        continue;
      }

      if (outcome.kind === 'invalid') {
        invalidCount += 1;
        failedCount += 1;
        itemErrors.push({
          externalId: outcome.externalId ?? externalId,
          code: 'ADAPTER_INVALID_RECORD',
          message: sanitizeIngestionErrorMessage(outcome.reason, 'Invalid provider record'),
        });
        continue;
      }

      const candidate = {
        ...outcome.input,
        sourceId: source.id,
        externalId: outcome.externalId,
      };

      const validated = normalizedOpportunityInputSchema.safeParse(candidate);
      if (!validated.success) {
        invalidCount += 1;
        failedCount += 1;
        const issueSummary = validated.error.issues
          .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
          .join('; ');
        itemErrors.push({
          externalId: outcome.externalId,
          code: 'VALIDATION_ERROR',
          message: sanitizeIngestionErrorMessage(issueSummary, 'Opportunity validation failed'),
        });
        continue;
      }

      try {
        if (ctx.signal?.aborted) {
          throw new IngestionExecutionAbortedError(
            `Execution aborted by cancellation signal before persisting record for IngestionRun "${run.id}".`,
          );
        }
        const upsertResult = await upsertOpportunityFromSource(validated.data, db, {
          now: referenceNow,
        });
        seenExternalIds.push(outcome.externalId);

        if (upsertResult.action === 'created') {
          createdCount += 1;
        } else if (upsertResult.action === 'merged_source') {
          mergedCount += 1;
        } else {
          updatedCount += 1;
        }
      } catch (persistError) {
        if (persistError instanceof ZodError) {
          invalidCount += 1;
          failedCount += 1;
          itemErrors.push({
            externalId: outcome.externalId,
            code: 'VALIDATION_ERROR',
            message: sanitizeIngestionErrorMessage(
              persistError,
              'Opportunity validation failed',
            ),
          });
        } else {
          persistenceFailureCount += 1;
          failedCount += 1;
          itemErrors.push({
            externalId: outcome.externalId,
            code: 'PERSISTENCE_ERROR',
            message: sanitizeIngestionErrorMessage(
              persistError,
              'Failed to persist normalized opportunity.',
            ),
          });
        }
      }
    }

    const isCompleteSuccess =
      fetchResult.completedCompletely &&
      failedCount === 0 &&
      (fetchResult.skippedOrFailedPages ?? 0) === 0;

    const finalStatus: 'SUCCESS' | 'PARTIAL' = isCompleteSuccess ? 'SUCCESS' : 'PARTIAL';
    const errorCode = isCompleteSuccess
      ? null
      : persistenceFailureCount > 0 && invalidCount === 0
        ? 'PERSISTENCE_ERROR'
        : itemErrors.length > 0
          ? 'PARTIAL_ITEM_FAILURES'
          : 'INCOMPLETE_FETCH';

    const rawErrorSummary =
      itemErrors.length > 0
        ? `${itemErrors.length} item(s) failed processing/validation (${invalidCount} invalid, ${persistenceFailureCount} persistence error(s)).`
        : !isCompleteSuccess
          ? 'Adapter reported incomplete page/feed fetch.'
          : null;
    const errorSummary = rawErrorSummary ? sanitizeIngestionErrorMessage(rawErrorSummary) : null;

    const finishedAt = resolveFinishedTimestamp(startedAt, wallStartMs, options, ctx);
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());

    await heartbeat?.stop();
    if (heartbeat?.isLeaseLost()) {
      throw new IngestionLeaseLostError(
        `Execution lease lost before finalizing IngestionRun "${run.id}".`,
      );
    }
    if (ctx.signal?.aborted) {
      throw new IngestionExecutionAbortedError(
        `Execution aborted by cancellation signal before finalizing IngestionRun "${run.id}".`,
      );
    }

    const reconciled = await reconcileSourceRunCompletion(
      {
        runId: run.id,
        sourceId: source.id,
        status: finalStatus,
        completedCompletely: isCompleteSuccess,
        fetchedCount,
        createdCount,
        updatedCount: updatedCount + mergedCount,
        skippedCount,
        failedCount,
        invalidCount,
        durationMs,
        errorCode,
        seenExternalIds,
        errorSummary,
        missingThreshold: options.missingThreshold,
        now: referenceNow,
        finishedAt,
        leaseToken: run.leaseToken ?? undefined,
      },
      db,
    );

    const finalDurationMs = reconciled.run.durationMs ?? durationMs;
    const completionMeta = {
      sourceId: source.id,
      sourceKey: source.sourceKey,
      provider: source.provider,
      runId: run.id,
      outcome: finalStatus,
      completedCompletely: isCompleteSuccess,
      durationMs: finalDurationMs,
      fetchedCount,
      createdCount,
      updatedCount,
      mergedCount,
      skippedCount,
      failedCount,
      invalidCount,
      markedMissingCount: reconciled.markedMissingCount,
      errorCode,
      errorCategory: classifyIngestionFailureCategory(errorCode),
    };

    if (finalStatus === 'PARTIAL') {
      logger.warn('ingestion.run.completed', completionMeta);
    } else {
      logger.info('ingestion.run.completed', completionMeta);
    }

    return {
      runId: run.id,
      sourceId: source.id,
      sourceKey: source.sourceKey,
      status: finalStatus,
      completedCompletely: isCompleteSuccess,
      startedAt,
      finishedAt: reconciled.run.finishedAt ?? finishedAt,
      durationMs: finalDurationMs,
      fetchedCount,
      createdCount,
      updatedCount,
      mergedCount,
      skippedCount,
      failedCount,
      invalidCount,
      markedMissingCount: reconciled.markedMissingCount,
      itemErrors,
      errorCode,
      errorSummary,
    };
  } catch (fatalError) {
    await heartbeat?.stop();
    if (heartbeat?.isLeaseLost() || isIngestionLeaseLostError(fatalError)) {
      logger.warn('ingestion.run.lease_lost', {
        sourceId: source.id,
        sourceKey: source.sourceKey,
        provider: source.provider,
        runId: run.id,
        errorCode: 'INGESTION_LEASE_LOST',
        errorCategory: classifyIngestionFailureCategory('EXECUTION_LEASE_EXPIRED'),
      });
      throw fatalError instanceof IngestionLeaseLostError
        ? fatalError
        : new IngestionLeaseLostError(
            `Execution lease lost for IngestionRun "${run.id}"; refusing to overwrite run state.`,
          );
    }

    const classified = classifyIngestionError(fatalError);
    const finishedAt = resolveFinishedTimestamp(startedAt, wallStartMs, options, ctx);
    const durationMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
    const totalUpdatedCount = updatedCount + mergedCount;

    let finalErrorCode = classified.code;
    let finalErrorSummary = classified.message;

    try {
      await reconcileSourceRunCompletion(
        {
          runId: run.id,
          sourceId: source.id,
          status: 'FAILED',
          completedCompletely: false,
          fetchedCount,
          createdCount,
          updatedCount: totalUpdatedCount,
          skippedCount,
          failedCount,
          invalidCount,
          durationMs,
          errorCode: finalErrorCode,
          seenExternalIds: [],
          errorSummary: finalErrorSummary,
          missingThreshold: options.missingThreshold,
          now: referenceNow,
          finishedAt,
          leaseToken: run.leaseToken ?? undefined,
        },
        db,
      );
    } catch (reconcileError) {
      if (isIngestionLeaseLostError(reconcileError)) {
        logger.warn('ingestion.run.lease_lost', {
          sourceId: source.id,
          sourceKey: source.sourceKey,
          provider: source.provider,
          runId: run.id,
          errorCode: 'INGESTION_LEASE_LOST',
          errorCategory: classifyIngestionFailureCategory('EXECUTION_LEASE_EXPIRED'),
        });
        throw reconcileError;
      }

      finalErrorCode = 'PERSISTENCE_ERROR';
      finalErrorSummary = sanitizeIngestionErrorMessage(
        reconcileError,
        'Failed to reconcile run completion.',
      );

      // Fenced last-resort direct row update so an owned RUNNING row always reaches FAILED,
      // while NEVER overwriting a recovered or re-claimed run.
      await db.ingestionRun
        .updateMany({
          where: {
            id: run.id,
            sourceId: source.id,
            status: 'RUNNING',
            ...(run.leaseToken !== null ? { leaseToken: run.leaseToken } : {}),
          },
          data: {
            finishedAt,
            durationMs,
            status: 'FAILED',
            completedCompletely: false,
            fetchedCount,
            createdCount,
            updatedCount: totalUpdatedCount,
            skippedCount,
            failedCount,
            invalidCount,
            errorCode: finalErrorCode,
            errorSummary: finalErrorSummary,
            leaseToken: null,
          },
        })
        .catch(() => undefined);
    }

    const failureMeta = {
      sourceId: source.id,
      sourceKey: source.sourceKey,
      provider: source.provider,
      runId: run.id,
      outcome: 'FAILED',
      durationMs,
      fetchedCount,
      createdCount,
      updatedCount: totalUpdatedCount,
      skippedCount,
      failedCount,
      invalidCount,
      errorCode: finalErrorCode,
      errorCategory: classifyIngestionFailureCategory(finalErrorCode),
      errorSummary: finalErrorSummary,
      error: serializeSafeError(fatalError, {
        includeStack: finalErrorCode !== 'EXECUTION_ABORTED',
      }),
    };

    if (finalErrorCode === 'EXECUTION_ABORTED') {
      logger.warn('ingestion.run.aborted', failureMeta);
    } else {
      logger.error('ingestion.run.failed', failureMeta);
    }

    return {
      runId: run.id,
      sourceId: source.id,
      sourceKey: source.sourceKey,
      status: 'FAILED',
      completedCompletely: false,
      startedAt,
      finishedAt,
      durationMs,
      fetchedCount,
      createdCount,
      updatedCount,
      mergedCount,
      skippedCount,
      failedCount,
      invalidCount,
      markedMissingCount: 0,
      itemErrors,
      errorCode: finalErrorCode,
      errorSummary: finalErrorSummary,
    };
  } finally {
    await heartbeat?.stop();
  }
}
