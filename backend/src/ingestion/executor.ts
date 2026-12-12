import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  reconcileSourceRunCompletion,
  upsertOpportunityFromSource,
} from '../services/opportunity.service.js';
import { normalizedOpportunityInputSchema } from '../validators/opportunity.validator.js';
import type {
  AdapterExecutionContext,
  OpportunitySourceAdapter,
  SourceIngestionItemError,
  SourceIngestionSummary,
  SourceMetadata,
} from './types.js';

export interface ExecuteAdapterOptions {
  db?: PrismaClient;
  now?: Date;
  missingThreshold?: number;
}

/**
 * Executes a single OpportunitySourceAdapter safely:
 * - Creates an `IngestionRun` record (`RUNNING`, `completedCompletely: false`).
 * - Isolates per-record normalization and Zod validation failures so malformed individual
 *   records are rejected without aborting valid records, marking the run `PARTIAL`.
 * - Marks the run `FAILED` if fetching itself throws, without touching existing availability.
 * - Reconciles metrics and source-record missingness atomically at completion.
 */
export async function executeSourceAdapter<TRaw = unknown>(
  adapter: OpportunitySourceAdapter<TRaw>,
  source: SourceMetadata,
  ctx: AdapterExecutionContext,
  options: ExecuteAdapterOptions = {},
): Promise<SourceIngestionSummary> {
  const db = options.db ?? defaultPrisma;
  const now = options.now ?? ctx.now ?? new Date();

  const run = await db.ingestionRun.create({
    data: {
      sourceId: source.id,
      startedAt: now,
      status: 'RUNNING',
      completedCompletely: false,
    },
  });

  let fetchedCount = 0;
  let createdCount = 0;
  let updatedCount = 0;
  let mergedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const seenExternalIds: string[] = [];
  const itemErrors: SourceIngestionItemError[] = [];

  try {
    const fetchResult = await adapter.fetchPublishedRecords(source, ctx);
    fetchedCount = fetchResult.fetchedCount;

    for (const rawRecord of fetchResult.items) {
      let externalId: string | null = null;
      try {
        externalId = adapter.extractExternalId(rawRecord);
        const outcome = await adapter.normalizeRecord(rawRecord, source);

        if (outcome.kind === 'filtered') {
          skippedCount += 1;
          continue;
        }

        if (outcome.kind === 'invalid') {
          failedCount += 1;
          itemErrors.push({
            externalId: outcome.externalId ?? externalId,
            code: 'ADAPTER_INVALID_RECORD',
            message: outcome.reason,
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
          failedCount += 1;
          itemErrors.push({
            externalId: outcome.externalId,
            code: 'VALIDATION_ERROR',
            message: validated.error.issues
              .map((i) => `${i.path.join('.') || 'root'}: ${i.message}`)
              .join('; '),
          });
          continue;
        }

        const upsertResult = await upsertOpportunityFromSource(validated.data, db, { now });
        seenExternalIds.push(outcome.externalId);

        if (upsertResult.action === 'created') {
          createdCount += 1;
        } else if (upsertResult.action === 'merged_source') {
          mergedCount += 1;
        } else {
          updatedCount += 1;
        }
      } catch (itemError) {
        failedCount += 1;
        const message =
          itemError instanceof Error ? itemError.message : 'Unexpected record processing error';
        itemErrors.push({
          externalId,
          code: 'ITEM_PROCESSING_ERROR',
          message,
        });
      }
    }

    const isCompleteSuccess =
      fetchResult.completedCompletely &&
      failedCount === 0 &&
      (fetchResult.skippedOrFailedPages ?? 0) === 0;

    const finalStatus: 'SUCCESS' | 'PARTIAL' = isCompleteSuccess ? 'SUCCESS' : 'PARTIAL';
    const errorSummary =
      itemErrors.length > 0
        ? `${itemErrors.length} item(s) failed normalization/validation.`
        : !fetchResult.completedCompletely
          ? 'Adapter reported incomplete page/feed fetch.'
          : null;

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
        seenExternalIds,
        errorSummary,
        missingThreshold: options.missingThreshold,
        now,
      },
      db,
    );

    return {
      runId: run.id,
      sourceId: source.id,
      sourceKey: source.sourceKey,
      status: finalStatus,
      completedCompletely: isCompleteSuccess,
      fetchedCount,
      createdCount,
      updatedCount,
      mergedCount,
      skippedCount,
      failedCount,
      markedMissingCount: reconciled.markedMissingCount,
      itemErrors,
      errorSummary,
    };
  } catch (fatalError) {
    const errorSummary =
      fatalError instanceof Error ? fatalError.message : 'Source fetch failed unexpectedly';

    await reconcileSourceRunCompletion(
      {
        runId: run.id,
        sourceId: source.id,
        status: 'FAILED',
        completedCompletely: false,
        fetchedCount,
        createdCount,
        updatedCount: updatedCount + mergedCount,
        skippedCount,
        failedCount: Math.max(1, failedCount),
        seenExternalIds: [],
        errorSummary,
        missingThreshold: options.missingThreshold,
        now,
      },
      db,
    );

    return {
      runId: run.id,
      sourceId: source.id,
      sourceKey: source.sourceKey,
      status: 'FAILED',
      completedCompletely: false,
      fetchedCount,
      createdCount,
      updatedCount,
      mergedCount,
      skippedCount,
      failedCount: Math.max(1, failedCount),
      markedMissingCount: 0,
      itemErrors,
      errorSummary,
    };
  }
}
