import { prisma as defaultPrisma } from '../config/prisma.js';
import type { IngestionRun, PrismaClient } from '../generated/prisma/client.js';
import {
  classifyIngestionFailureCategory,
  type IngestionFailureCategory,
  sanitizeIngestionErrorMessage,
} from '../ingestion/runErrors.js';
import { BadRequestError, NotFoundError } from '../utils/appError.js';
import {
  type ListSourceIngestionRunsQuery,
  listSourceIngestionRunsQuerySchema,
} from '../validators/opportunity.validator.js';

export interface SafeIngestionRunRecord {
  id: string;
  sourceId: string;
  status: IngestionRun['status'];
  completedCompletely: boolean;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  invalidCount: number;
  errorCode: string | null;
  errorCategory: IngestionFailureCategory | null;
  errorSummary: string | null;
  leaseOwnerId: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  recoveredAt: Date | null;
  recoveryReason: string | null;
}

export interface ListSourceIngestionRunsResult {
  sourceId: string;
  sourceKey: string;
  sourceName: string;
  items: SafeIngestionRunRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function toSafeIngestionRunRecord(run: IngestionRun): SafeIngestionRunRecord {
  const durationMs =
    run.durationMs !== null && run.durationMs !== undefined
      ? Math.max(0, run.durationMs)
      : run.finishedAt
        ? Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime())
        : null;

  return {
    id: run.id,
    sourceId: run.sourceId,
    status: run.status,
    completedCompletely: run.completedCompletely,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs,
    fetchedCount: run.fetchedCount,
    createdCount: run.createdCount,
    updatedCount: run.updatedCount,
    skippedCount: run.skippedCount,
    failedCount: run.failedCount,
    invalidCount: run.invalidCount,
    errorCode: run.errorCode ?? null,
    errorCategory: classifyIngestionFailureCategory(run.errorCode),
    errorSummary: run.errorSummary ? sanitizeIngestionErrorMessage(run.errorSummary) : null,
    // Intentionally omit `leaseToken`: fencing tokens must never be exposed outside DB workers.
    leaseOwnerId: run.leaseOwnerId ?? null,
    lastHeartbeatAt: run.lastHeartbeatAt ?? null,
    leaseExpiresAt: run.leaseExpiresAt ?? null,
    recoveredAt: run.recoveredAt ?? null,
    recoveryReason: run.recoveryReason ? sanitizeIngestionErrorMessage(run.recoveryReason) : null,
  };
}

/**
 * Retrieves paginated, source-scoped ingestion run history ordered deterministically by
 * start time descending (`startedAt DESC`, `createdAt DESC`, `id DESC`).
 * Never exposes raw provider payloads, source configuration, or credentials.
 */
export async function listSourceIngestionRuns(
  sourceId: string,
  rawQuery: Partial<ListSourceIngestionRunsQuery> | unknown = {},
  db: PrismaClient = defaultPrisma,
): Promise<ListSourceIngestionRunsResult> {
  const trimmedSourceId = sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const query = listSourceIngestionRunsQuerySchema.parse(rawQuery ?? {});

  const source = await db.sourceDefinition.findUnique({
    where: { id: trimmedSourceId },
    select: { id: true, sourceKey: true, name: true },
  });

  if (!source) {
    throw new NotFoundError(
      `SourceDefinition "${trimmedSourceId}" was not found.`,
      'SOURCE_NOT_FOUND',
    );
  }

  const where = {
    sourceId: source.id,
    ...(query.status ? { status: query.status } : {}),
  };

  const skip = (query.page - 1) * query.limit;

  const [runs, total] = await Promise.all([
    db.ingestionRun.findMany({
      where,
      orderBy: [{ startedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: query.limit,
    }),
    db.ingestionRun.count({ where }),
  ]);

  return {
    sourceId: source.id,
    sourceKey: source.sourceKey,
    sourceName: source.name,
    items: runs.map(toSafeIngestionRunRecord),
    total,
    page: query.page,
    limit: query.limit,
    totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
  };
}

/**
 * Retrieves a single ingestion run scoped strictly to the specified sourceId.
 * Prevents cross-source run lookups even when another source's run ID is supplied.
 */
export async function getSourceIngestionRunById(
  sourceId: string,
  runId: string,
  db: PrismaClient = defaultPrisma,
): Promise<SafeIngestionRunRecord> {
  const trimmedSourceId = sourceId.trim();
  if (!trimmedSourceId) {
    throw new BadRequestError('Source ID is required.', 'INVALID_SOURCE_ID');
  }

  const trimmedRunId = runId.trim();
  if (!trimmedRunId) {
    throw new BadRequestError('Ingestion run ID is required.', 'INVALID_RUN_ID');
  }

  const run = await db.ingestionRun.findFirst({
    where: {
      id: trimmedRunId,
      sourceId: trimmedSourceId,
    },
  });

  if (!run) {
    throw new NotFoundError(
      `IngestionRun "${trimmedRunId}" was not found for source "${trimmedSourceId}".`,
      'INGESTION_RUN_NOT_FOUND',
    );
  }

  return toSafeIngestionRunRecord(run);
}
