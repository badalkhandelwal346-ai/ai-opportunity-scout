import { ZodError } from 'zod';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  reconcileSourceRunCompletion,
  upsertOpportunityFromSource,
} from '../services/opportunity.service.js';
import { NotFoundError } from '../utils/appError.js';
import { normalizedOpportunityInputSchema } from '../validators/opportunity.validator.js';
import { classifyIngestionError, sanitizeIngestionErrorMessage } from './runErrors.js';
import {
  buildSourceExecutionLockPair,
  claimSourceExecution,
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
  const wallStartMs = Date.now();
  let startedAt = options.startedAt ?? options.now ?? ctx.now ?? new Date();
  const referenceNow = options.now ?? ctx.now ?? startedAt;

  let run: { id: string; startedAt: Date };
  if (options.preclaimedRunId) {
    const preclaimed = await db.ingestionRun.findFirst({
      where: {
        id: options.preclaimedRunId,
        sourceId: source.id,
        status: 'RUNNING',
      },
      select: { id: true, startedAt: true },
    });
    if (!preclaimed) {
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

  try {
    const fetchResult = await adapter.fetchPublishedRecords(source, ctx);
    fetchedCount = Math.max(0, fetchResult.fetchedCount);

    for (const rawRecord of fetchResult.items) {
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
      },
      db,
    );

    return {
      runId: run.id,
      sourceId: source.id,
      sourceKey: source.sourceKey,
      status: finalStatus,
      completedCompletely: isCompleteSuccess,
      startedAt,
      finishedAt: reconciled.run.finishedAt ?? finishedAt,
      durationMs: reconciled.run.durationMs ?? durationMs,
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
        },
        db,
      );
    } catch (reconcileError) {
      finalErrorCode = 'PERSISTENCE_ERROR';
      finalErrorSummary = sanitizeIngestionErrorMessage(
        reconcileError,
        'Failed to reconcile run completion.',
      );

      // Last-resort direct row update so a persisted RUNNING row always reaches terminal FAILED.
      await db.ingestionRun
        .update({
          where: { id: run.id },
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
          },
        })
        .catch(() => undefined);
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
  }
}
