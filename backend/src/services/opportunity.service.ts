import { createHash } from 'node:crypto';
import { prisma } from '../config/prisma.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  MatchConfidence,
  MatchEligibilityStatus,
  OpportunityCategory,
  OpportunityStatus,
  OpportunityWorkMode,
  SourceProviderType,
} from '../generated/prisma/enums.js';
import { sanitizeIngestionErrorMessage } from '../ingestion/runErrors.js';
import {
  assessMatchFreshness,
  resolveConfiguredModelId,
  type MatchFreshnessStatus,
  type MatchStaleReason,
} from '../matching/freshness.js';
import type { HybridAiEvaluationStatus } from '../matching/hybridEngine.js';
import { BadRequestError, ConflictError, NotFoundError } from '../utils/appError.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import {
  areOpportunitiesCompatible,
  buildCollisionFallbackDedupeKey,
  computeOpportunityDedupeKey,
  defaultSha256Hash,
  type HashFunction,
} from '../utils/opportunityDedupe.js';
import {
  evaluateOpportunityStatusTransition,
  evaluateSourceRecordObservation,
  type RunExecutionStatus,
} from '../utils/opportunityStatus.js';
import { normalizeApplicationUrl } from '../utils/urlNormalize.js';
import {
  createSourceDefinitionSchema,
  discoverOpportunitiesQuerySchema,
  listOpportunitiesQuerySchema,
  normalizedOpportunityInputSchema,
  type CreateSourceDefinitionInput,
  type DiscoverOpportunitiesQuery,
  type ListOpportunitiesQuery,
  type NormalizedOpportunityInput,
} from '../validators/opportunity.validator.js';
import { enqueueOpportunityFanoutInTx } from './matchFanout.service.js';

const NEON_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

export interface AdvisoryLockPair {
  key1: number;
  key2: number;
}

/**
 * Derives a deterministic pair of signed 32-bit PostgreSQL advisory lock keys from an
 * arbitrary logical identity string using SHA-256.
 */
export function deriveAdvisoryLockPair(lockIdentity: string): AdvisoryLockPair {
  const digest = createHash('sha256').update(lockIdentity, 'utf8').digest();
  return {
    key1: digest.readInt32BE(0),
    key2: digest.readInt32BE(4),
  };
}

function sortAndDeduplicateLockPairs(rawIdentities: readonly string[]): AdvisoryLockPair[] {
  const uniquePairs = new Map<string, AdvisoryLockPair>();
  for (const identity of rawIdentities) {
    const pair = deriveAdvisoryLockPair(identity);
    uniquePairs.set(`${pair.key1}:${pair.key2}`, pair);
  }

  return Array.from(uniquePairs.values()).sort(
    (a, b) => a.key1 - b.key1 || a.key2 - b.key2,
  );
}

/**
 * Computes deduplicated, globally sorted PostgreSQL advisory lock coordinates for an
 * opportunity upsert. Sorting by `(key1, key2)` guarantees every transaction acquires
 * locks in the same total order, preventing lock-ordering deadlocks.
 */
export function buildOpportunityUpsertLockPairs(
  sourceId: string,
  externalId: string,
  dedupeKey: string,
): AdvisoryLockPair[] {
  return sortAndDeduplicateLockPairs([
    `opportunity:source-record:${sourceId}\0${externalId}`,
    `opportunity:dedupe:${dedupeKey}`,
  ]);
}

/**
 * Computes advisory lock coordinates for deadline expiration of an existing opportunity using
 * the identical lock namespaces and `(key1, key2)` ordering as `upsertOpportunityFromSource`.
 */
export function buildOpportunityDeadlineLockPairs(
  dedupeKey: string,
  sourceRecords: readonly { sourceId: string; externalId: string }[] = [],
): AdvisoryLockPair[] {
  return sortAndDeduplicateLockPairs([
    `opportunity:dedupe:${dedupeKey}`,
    ...sourceRecords.map(
      (record) => `opportunity:source-record:${record.sourceId}\0${record.externalId}`,
    ),
  ]);
}

/**
 * Acquires transaction-scoped PostgreSQL advisory locks (`pg_advisory_xact_lock`) inside
 * an active Prisma transaction so pooled Neon/PgBouncer connections release locks
 * automatically on COMMIT or ROLLBACK.
 */
export async function acquireTransactionAdvisoryLocks(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  lockPairs: readonly AdvisoryLockPair[],
): Promise<void> {
  for (const pair of lockPairs) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${pair.key1}::integer, ${pair.key2}::integer)`;
  }
}

export const OPPORTUNITY_INCLUDE = {
  skills: {
    orderBy: { normalizedName: 'asc' },
  },
  sourceRecords: {
    orderBy: { lastSeenAt: 'desc' },
    select: {
      id: true,
      sourceId: true,
      externalId: true,
      sourceTitle: true,
      sourceUrl: true,
      sourcePublishedAt: true,
      sourceUpdatedAt: true,
      availability: true,
      consecutiveMissingRuns: true,
      firstSeenAt: true,
      lastSeenAt: true,
      source: {
        select: {
          id: true,
          sourceKey: true,
          name: true,
          provider: true,
        },
      },
    },
  },
} as const;

function deduplicateSkills(
  skills: string[],
): Array<{ name: string; normalizedName: string }> {
  const seen = new Map<string, { name: string; normalizedName: string }>();
  for (const rawSkill of skills) {
    const trimmed = rawSkill.trim();
    if (!trimmed) continue;
    const normalizedName = trimmed.toLowerCase();
    if (!seen.has(normalizedName)) {
      seen.set(normalizedName, { name: trimmed, normalizedName });
    }
  }
  return Array.from(seen.values());
}

function toPrismaJsonValue(
  payload: unknown,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (payload === null || payload === undefined) {
    return Prisma.DbNull;
  }
  return payload as Prisma.InputJsonValue;
}

async function syncOpportunityDigestInTransaction(
  tx: Prisma.TransactionClient,
  persisted: Prisma.OpportunityGetPayload<{ include: typeof OPPORTUNITY_INCLUDE }>,
  triggerReason = 'OPPORTUNITY_UPDATED',
) {
  const nextDigest = computeOpportunityContentDigest(persisted);
  if (persisted.contentDigest === nextDigest) {
    return persisted;
  }

  const updated = await tx.opportunity.update({
    where: { id: persisted.id },
    data: { contentDigest: nextDigest },
    include: OPPORTUNITY_INCLUDE,
  });

  await enqueueOpportunityFanoutInTx(tx, {
    opportunityId: updated.id,
    targetDigest: nextDigest,
    triggerReason,
  });

  return updated;
}

export async function createOrUpdateSourceDefinition(
  rawInput: CreateSourceDefinitionInput | unknown,
  db: PrismaClient = prisma,
) {
  const input = createSourceDefinitionSchema.parse(rawInput);

  return db.sourceDefinition.upsert({
    where: { sourceKey: input.sourceKey },
    update: {
      name: input.name,
      provider: input.provider,
      baseUrl: input.baseUrl,
      boardUrl: input.boardUrl,
      enabled: input.enabled,
      pollIntervalMinutes: input.pollIntervalMinutes,
      config: toPrismaJsonValue(input.config),
    },
    create: {
      sourceKey: input.sourceKey,
      name: input.name,
      provider: input.provider,
      baseUrl: input.baseUrl,
      boardUrl: input.boardUrl,
      enabled: input.enabled,
      pollIntervalMinutes: input.pollIntervalMinutes,
      config: toPrismaJsonValue(input.config),
    },
  });
}

export interface UpsertOpportunityOptions {
  hashFn?: HashFunction;
  now?: Date;
}

export interface UpsertOpportunityResult {
  action: 'created' | 'updated' | 'merged_source';
  collisionDisambiguated: boolean;
  opportunity: Prisma.OpportunityGetPayload<{ include: typeof OPPORTUNITY_INCLUDE }>;
}

/**
 * Atomically inserts or updates a normalized opportunity and its source provenance record.
 *
 * Strategy:
 * 1. Validate with strict Zod schema (including compact `rawPayload` byte cap).
 * 2. Check existing `(sourceId, externalId)` first — updates that linked canonical record cleanly.
 * 3. Otherwise compute canonical `dedupeKey` (never title-only) and check for an existing
 *    canonical record. If `areOpportunitiesCompatible` rejects a hash/URL collision, disambiguate
 *    into a separate canonical record rather than silently merging incompatible opportunities.
 * 4. Apply explicit status transition rules so CLOSED/EXPIRED opportunities are not silently
 *    reopened merely by reappearing in a feed.
 */
export async function upsertOpportunityFromSource(
  rawInput: NormalizedOpportunityInput | unknown,
  db: PrismaClient = prisma,
  options: UpsertOpportunityOptions = {},
): Promise<UpsertOpportunityResult> {
  const input = normalizedOpportunityInputSchema.parse(rawInput);
  const now = options.now ?? new Date();

  const source = await db.sourceDefinition.findUnique({
    where: { id: input.sourceId },
    select: { id: true, sourceKey: true },
  });

  if (!source) {
    throw new NotFoundError(
      `SourceDefinition "${input.sourceId}" was not found.`,
      'SOURCE_NOT_FOUND',
    );
  }

  const canonicalUrl = normalizeApplicationUrl(input.applicationUrl);
  const dedupeResult = computeOpportunityDedupeKey(
    {
      sourceKey: source.sourceKey,
      externalId: input.externalId,
      title: input.title,
      organization: input.organization,
      applicationUrl: canonicalUrl,
    },
    options.hashFn,
  );

  const dedupedSkills = deduplicateSkills(input.skills);
  const rawChecksum =
    input.rawPayload !== null && input.rawPayload !== undefined
      ? defaultSha256Hash(JSON.stringify(input.rawPayload))
      : null;
  const sourceTitle = input.sourceTitle ?? input.title;
  const sourceUrl = input.sourceUrl ?? canonicalUrl;

  const lockPairs = buildOpportunityUpsertLockPairs(
    source.id,
    input.externalId,
    dedupeResult.dedupeKey,
  );

  return db.$transaction(async (tx) => {
    await acquireTransactionAdvisoryLocks(tx, lockPairs);

    const existingSourceRecord = await tx.opportunitySourceRecord.findUnique({
      where: {
        sourceId_externalId: {
          sourceId: source.id,
          externalId: input.externalId,
        },
      },
      include: {
        opportunity: {
          select: {
            id: true,
            organization: true,
            category: true,
            countryCode: true,
            location: true,
            workMode: true,
            employmentType: true,
            eligibilityCriteria: true,
            degreeRequirements: true,
            graduationYears: true,
            applicationDeadline: true,
            sourceDeadlineText: true,
            publishedAt: true,
            status: true,
            statusReason: true,
          },
        },
      },
    });

    if (existingSourceRecord) {
      const existingOpp = existingSourceRecord.opportunity;
      const effectiveDeadline = input.applicationDeadline ?? existingOpp.applicationDeadline;
      const transition = evaluateOpportunityStatusTransition({
        currentStatus: existingOpp.status,
        applicationDeadline: effectiveDeadline,
        now,
        explicitClosureEvidence: input.explicitClosureEvidence,
        explicitReopenEvidence: input.explicitReopenEvidence,
      });

      const updated = await tx.opportunity.update({
        where: { id: existingSourceRecord.opportunityId },
        data: {
          title: input.title,
          organization: input.organization ?? existingOpp.organization,
          category: input.category !== 'UNKNOWN' ? input.category : existingOpp.category,
          description: input.description,
          applicationUrl: input.applicationUrl,
          canonicalApplicationUrl: canonicalUrl,
          countryCode: input.countryCode !== 'UNKNOWN' ? input.countryCode : existingOpp.countryCode,
          location: input.location ?? existingOpp.location,
          workMode: input.workMode !== 'UNKNOWN' ? input.workMode : existingOpp.workMode,
          employmentType: input.employmentType ?? existingOpp.employmentType,
          eligibilityCriteria: input.eligibilityCriteria ?? existingOpp.eligibilityCriteria,
          degreeRequirements:
            input.degreeRequirements.length > 0
              ? input.degreeRequirements
              : existingOpp.degreeRequirements,
          graduationYears:
            input.graduationYears.length > 0
              ? input.graduationYears
              : existingOpp.graduationYears,
          applicationDeadline: effectiveDeadline,
          sourceDeadlineText: input.sourceDeadlineText ?? existingOpp.sourceDeadlineText,
          publishedAt: input.publishedAt ?? existingOpp.publishedAt,
          lastVerifiedAt: input.lastVerifiedAt ?? now,
          status: transition.nextStatus,
          statusReason: transition.changed ? transition.reason : existingOpp.statusReason,
          ...(dedupedSkills.length > 0
            ? {
                skills: {
                  deleteMany: {},
                  create: dedupedSkills,
                },
              }
            : {}),
          sourceRecords: {
            update: {
              where: { id: existingSourceRecord.id },
              data: {
                sourceTitle,
                sourceUrl,
                sourcePublishedAt: input.publishedAt,
                sourceUpdatedAt: input.sourceUpdatedAt,
                rawPayload: toPrismaJsonValue(input.rawPayload),
                rawChecksum,
                availability: input.explicitClosureEvidence ? 'CLOSED' : 'ACTIVE',
                consecutiveMissingRuns: 0,
                lastSeenAt: now,
              },
            },
          },
        },
        include: OPPORTUNITY_INCLUDE,
      });

      const finalized = await syncOpportunityDigestInTransaction(tx, updated);

      return {
        action: 'updated',
        collisionDisambiguated: false,
        opportunity: finalized,
      };
    }

    const existingByDedupe = await tx.opportunity.findUnique({
      where: { dedupeKey: dedupeResult.dedupeKey },
      include: {
        skills: {
          select: {
            name: true,
            normalizedName: true,
          },
        },
      },
    });

    let targetDedupeKey = dedupeResult.dedupeKey;
    let collisionDisambiguated = false;

    if (existingByDedupe) {
      const compatible = areOpportunitiesCompatible(
        {
          title: existingByDedupe.title,
          organization: existingByDedupe.organization,
          canonicalApplicationUrl: existingByDedupe.canonicalApplicationUrl,
        },
        {
          title: input.title,
          organization: input.organization,
          canonicalApplicationUrl: canonicalUrl,
        },
      );

      if (compatible) {
        const transition = evaluateOpportunityStatusTransition({
          currentStatus: existingByDedupe.status,
          applicationDeadline: input.applicationDeadline ?? existingByDedupe.applicationDeadline,
          now,
          explicitClosureEvidence: input.explicitClosureEvidence,
          explicitReopenEvidence: input.explicitReopenEvidence,
        });

        const existingSkillSet = new Set(existingByDedupe.skills.map((s) => s.normalizedName));
        const newSkillsToAdd = dedupedSkills.filter(
          (skill) => !existingSkillSet.has(skill.normalizedName),
        );

        const merged = await tx.opportunity.update({
          where: { id: existingByDedupe.id },
          data: {
            organization: existingByDedupe.organization ?? input.organization,
            location: existingByDedupe.location ?? input.location,
            eligibilityCriteria:
              existingByDedupe.eligibilityCriteria ?? input.eligibilityCriteria,
            applicationDeadline:
              existingByDedupe.applicationDeadline ?? input.applicationDeadline,
            sourceDeadlineText:
              existingByDedupe.sourceDeadlineText ?? input.sourceDeadlineText,
            publishedAt: existingByDedupe.publishedAt ?? input.publishedAt,
            lastVerifiedAt: input.lastVerifiedAt ?? now,
            status: transition.nextStatus,
            statusReason: transition.changed
              ? transition.reason
              : existingByDedupe.statusReason,
            ...(newSkillsToAdd.length > 0
              ? {
                  skills: {
                    create: newSkillsToAdd,
                  },
                }
              : {}),
            sourceRecords: {
              create: {
                sourceId: source.id,
                externalId: input.externalId,
                sourceTitle,
                sourceUrl,
                sourcePublishedAt: input.publishedAt,
                sourceUpdatedAt: input.sourceUpdatedAt,
                rawPayload: toPrismaJsonValue(input.rawPayload),
                rawChecksum,
                availability: input.explicitClosureEvidence ? 'CLOSED' : 'ACTIVE',
                consecutiveMissingRuns: 0,
                firstSeenAt: now,
                lastSeenAt: now,
              },
            },
          },
          include: OPPORTUNITY_INCLUDE,
        });

        const finalized = await syncOpportunityDigestInTransaction(tx, merged);

        return {
          action: 'merged_source',
          collisionDisambiguated: false,
          opportunity: finalized,
        };
      }

      // Collision / incompatible posting on same dedupeKey: preserve existing record and isolate new one
      targetDedupeKey = buildCollisionFallbackDedupeKey(
        source.sourceKey,
        input.externalId,
        input.organization,
        options.hashFn,
      );
      if (targetDedupeKey === dedupeResult.dedupeKey) {
        targetDedupeKey = `${targetDedupeKey}:${defaultSha256Hash(`${source.sourceKey}|${input.externalId}`).slice(0, 12)}`;
      }
      collisionDisambiguated = true;
    }

    const initialTransition = evaluateOpportunityStatusTransition({
      currentStatus: input.status,
      applicationDeadline: input.applicationDeadline,
      now,
      explicitClosureEvidence: input.explicitClosureEvidence,
      explicitReopenEvidence: false,
    });

    const created = await tx.opportunity.create({
      data: {
        dedupeKey: targetDedupeKey,
        title: input.title,
        organization: input.organization,
        category: input.category,
        description: input.description,
        applicationUrl: input.applicationUrl,
        canonicalApplicationUrl: canonicalUrl,
        countryCode: input.countryCode,
        location: input.location,
        workMode: input.workMode,
        employmentType: input.employmentType,
        eligibilityCriteria: input.eligibilityCriteria,
        degreeRequirements: input.degreeRequirements,
        graduationYears: input.graduationYears,
        applicationDeadline: input.applicationDeadline,
        sourceDeadlineText: input.sourceDeadlineText,
        publishedAt: input.publishedAt,
        firstDiscoveredAt: now,
        lastVerifiedAt: input.lastVerifiedAt ?? now,
        status: initialTransition.nextStatus,
        statusReason: initialTransition.changed
          ? initialTransition.reason
          : `DISCOVERED_${initialTransition.nextStatus}`,
        skills: {
          create: dedupedSkills,
        },
        sourceRecords: {
          create: {
            sourceId: source.id,
            externalId: input.externalId,
            sourceTitle,
            sourceUrl,
            sourcePublishedAt: input.publishedAt,
            sourceUpdatedAt: input.sourceUpdatedAt,
            rawPayload: toPrismaJsonValue(input.rawPayload),
            rawChecksum,
            availability: input.explicitClosureEvidence ? 'CLOSED' : 'ACTIVE',
            consecutiveMissingRuns: 0,
            firstSeenAt: now,
            lastSeenAt: now,
          },
        },
      },
      include: OPPORTUNITY_INCLUDE,
    });

    const finalized = await syncOpportunityDigestInTransaction(tx, created, 'OPPORTUNITY_CREATED');

    return {
      action: 'created',
      collisionDisambiguated,
      opportunity: finalized,
    };
  }, NEON_TRANSACTION_OPTIONS);
}

export interface ListOpportunitiesResult {
  items: Prisma.OpportunityGetPayload<{ include: typeof OPPORTUNITY_INCLUDE }>[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export async function listOpportunities(
  rawQuery: Partial<ListOpportunitiesQuery> | unknown = {},
  db: PrismaClient = prisma,
): Promise<ListOpportunitiesResult> {
  const query = listOpportunitiesQuerySchema.parse(rawQuery ?? {});

  const where: Prisma.OpportunityWhereInput = {
    ...(query.category ? { category: query.category } : {}),
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    ...(query.workMode ? { workMode: query.workMode } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.search
      ? {
          OR: [
            { title: { contains: query.search, mode: 'insensitive' } },
            { organization: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const skip = (query.page - 1) * query.limit;

  const [items, total] = await Promise.all([
    db.opportunity.findMany({
      where,
      include: OPPORTUNITY_INCLUDE,
      orderBy: [{ publishedAt: 'desc' }, { firstDiscoveredAt: 'desc' }],
      skip,
      take: query.limit,
    }),
    db.opportunity.count({ where }),
  ]);

  return {
    items,
    total,
    page: query.page,
    limit: query.limit,
    totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
  };
}

export async function getOpportunityById(
  id: string,
  db: PrismaClient = prisma,
) {
  const trimmedId = id.trim();
  if (!trimmedId) {
    throw new BadRequestError('Opportunity ID is required.', 'INVALID_ID');
  }

  const opportunity = await db.opportunity.findUnique({
    where: { id: trimmedId },
    include: OPPORTUNITY_INCLUDE,
  });

  if (!opportunity) {
    throw new NotFoundError('Opportunity not found.', 'OPPORTUNITY_NOT_FOUND');
  }

  return opportunity;
}

export interface ReconcileSourceRunInput {
  runId: string;
  sourceId: string;
  status: Exclude<RunExecutionStatus, 'RUNNING'>;
  completedCompletely: boolean;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  invalidCount?: number;
  durationMs?: number | null;
  errorCode?: string | null;
  seenExternalIds: string[];
  errorSummary?: string | null;
  missingThreshold?: number;
  now?: Date;
  finishedAt?: Date;
  leaseToken?: string | null;
}

/**
 * Records final IngestionRun metrics and updates missing source-record availability
 * ONLY when `status === 'SUCCESS'` and `completedCompletely === true`.
 * Failed or partial runs never increment missing counters or close canonical opportunities.
 */
export async function reconcileSourceRunCompletion(
  input: ReconcileSourceRunInput,
  db: PrismaClient = prisma,
) {
  const finishedAt = input.finishedAt ?? input.now ?? new Date();
  const attemptTimestamp = input.now ?? finishedAt;
  const isCompleteSuccess = input.status === 'SUCCESS' && input.completedCompletely;
  const seenSet = new Set(input.seenExternalIds);
  const sanitizedErrorSummary = input.errorSummary
    ? sanitizeIngestionErrorMessage(input.errorSummary)
    : null;
  const normalizedErrorCode =
    input.errorCode && input.errorCode.trim().length > 0
      ? input.errorCode.trim().slice(0, 100)
      : null;

  return db.$transaction(async (tx) => {
    const source = await tx.sourceDefinition.findUnique({
      where: { id: input.sourceId },
      select: { id: true, consecutiveFailures: true },
    });

    if (!source) {
      throw new NotFoundError(
        `SourceDefinition "${input.sourceId}" was not found.`,
        'SOURCE_NOT_FOUND',
      );
    }

    const existingRun = await tx.ingestionRun.findUnique({
      where: { id: input.runId },
      select: { id: true, sourceId: true, startedAt: true, status: true, leaseToken: true },
    });

    if (!existingRun) {
      throw new NotFoundError(
        `IngestionRun "${input.runId}" was not found.`,
        'INGESTION_RUN_NOT_FOUND',
      );
    }

    if (existingRun.sourceId !== input.sourceId) {
      throw new BadRequestError(
        `IngestionRun "${input.runId}" does not belong to SourceDefinition "${input.sourceId}".`,
        'INGESTION_RUN_SOURCE_MISMATCH',
      );
    }

    if (
      existingRun.status !== 'RUNNING' ||
      (input.leaseToken !== undefined && existingRun.leaseToken !== input.leaseToken)
    ) {
      throw new ConflictError(
        `Execution lease is no longer active for IngestionRun "${input.runId}" (current status: "${existingRun.status}").`,
        'INGESTION_LEASE_LOST',
      );
    }

    const effectiveFinishedAt =
      finishedAt.getTime() < existingRun.startedAt.getTime()
        ? existingRun.startedAt
        : finishedAt;
    const computedDurationMs = Math.max(
      0,
      input.durationMs ?? effectiveFinishedAt.getTime() - existingRun.startedAt.getTime(),
    );

    let updatedRun;
    try {
      updatedRun = await tx.ingestionRun.update({
        where: {
          id: input.runId,
          sourceId: input.sourceId,
          status: 'RUNNING',
          ...(input.leaseToken !== undefined ? { leaseToken: input.leaseToken } : {}),
        },
        data: {
          finishedAt: effectiveFinishedAt,
          durationMs: computedDurationMs,
          status: input.status,
          completedCompletely: isCompleteSuccess,
          fetchedCount: Math.max(0, input.fetchedCount),
          createdCount: Math.max(0, input.createdCount),
          updatedCount: Math.max(0, input.updatedCount),
          skippedCount: Math.max(0, input.skippedCount),
          failedCount: Math.max(0, input.failedCount),
          invalidCount: Math.max(0, input.invalidCount ?? 0),
          errorCode: normalizedErrorCode,
          errorSummary: sanitizedErrorSummary,
          leaseToken: null,
        },
      });
    } catch (updateError) {
      if (
        typeof updateError === 'object' &&
        updateError !== null &&
        'code' in updateError &&
        (updateError as { code?: unknown }).code === 'P2025'
      ) {
        throw new ConflictError(
          `Execution lease lost before finalizing IngestionRun "${input.runId}".`,
          'INGESTION_LEASE_LOST',
        );
      }
      throw updateError;
    }

    const sourceLastErrorSummary = sanitizedErrorSummary
      ? sanitizedErrorSummary
      : `Run finished with status ${input.status}`;

    await tx.sourceDefinition.update({
      where: { id: input.sourceId },
      data: {
        lastAttemptedRunAt: attemptTimestamp,
        ...(isCompleteSuccess
          ? {
              lastSuccessfulRunAt: attemptTimestamp,
              consecutiveFailures: 0,
              lastErrorSummary: null,
            }
          : {
              consecutiveFailures: source.consecutiveFailures + 1,
              lastErrorSummary: sourceLastErrorSummary,
            }),
      },
    });

    let markedMissingCount = 0;

    if (isCompleteSuccess) {
      const existingRecords = await tx.opportunitySourceRecord.findMany({
        where: {
          sourceId: input.sourceId,
          availability: 'ACTIVE',
        },
        select: {
          id: true,
          externalId: true,
          availability: true,
          consecutiveMissingRuns: true,
        },
      });

      for (const record of existingRecords) {
        if (seenSet.has(record.externalId)) {
          continue;
        }

        const observation = evaluateSourceRecordObservation({
          currentAvailability: record.availability,
          currentConsecutiveMissingRuns: record.consecutiveMissingRuns,
          runStatus: input.status,
          completedCompletely: input.completedCompletely,
          seenInRun: false,
          missingThreshold: input.missingThreshold,
        });

        if (!observation.ignoredIncompleteRun) {
          await tx.opportunitySourceRecord.update({
            where: { id: record.id },
            data: {
              availability: observation.nextAvailability,
              consecutiveMissingRuns: observation.nextConsecutiveMissingRuns,
            },
          });

          if (observation.nextAvailability === 'MISSING') {
            markedMissingCount += 1;
          }
        }
      }
    }

    return {
      run: updatedRun,
      markedMissingCount,
    };
  }, NEON_TRANSACTION_OPTIONS);
}

export async function expirePassedDeadlines(
  now: Date = new Date(),
  db: PrismaClient = prisma,
): Promise<number> {
  const candidates = await db.opportunity.findMany({
    where: {
      status: { in: ['OPEN', 'UNKNOWN'] },
      applicationDeadline: {
        not: null,
        lte: now,
      },
    },
    select: {
      id: true,
      dedupeKey: true,
      sourceRecords: {
        select: {
          sourceId: true,
          externalId: true,
        },
      },
    },
    orderBy: { id: 'asc' },
  });

  if (candidates.length === 0) {
    return 0;
  }

  let updatedCount = 0;

  for (const candidate of candidates) {
    const lockPairs = buildOpportunityDeadlineLockPairs(
      candidate.dedupeKey,
      candidate.sourceRecords,
    );

    const expiredInTx = await db.$transaction(async (tx) => {
      await acquireTransactionAdvisoryLocks(tx, lockPairs);

      const fresh = await tx.opportunity.findUnique({
        where: { id: candidate.id },
        include: {
          skills: {
            orderBy: { normalizedName: 'asc' },
          },
        },
      });

      if (!fresh) {
        return 0;
      }

      if (fresh.status !== 'OPEN' && fresh.status !== 'UNKNOWN') {
        return 0;
      }

      if (!fresh.applicationDeadline || fresh.applicationDeadline.getTime() > now.getTime()) {
        return 0;
      }

      const nextDigest = computeOpportunityContentDigest({
        ...fresh,
        status: 'EXPIRED',
      });

      const res = await tx.opportunity.updateMany({
        where: {
          id: fresh.id,
          status: { in: ['OPEN', 'UNKNOWN'] },
          applicationDeadline: {
            not: null,
            lte: now,
          },
        },
        data: {
          status: 'EXPIRED',
          statusReason: 'DEADLINE_PASSED',
          contentDigest: nextDigest,
        },
      });

      if (res.count > 0 && fresh.contentDigest !== nextDigest) {
        await enqueueOpportunityFanoutInTx(tx, {
          opportunityId: fresh.id,
          targetDigest: nextDigest,
          triggerReason: 'OPPORTUNITY_EXPIRED',
        });
      }

      return res.count;
    }, NEON_TRANSACTION_OPTIONS);

    updatedCount += expiredInTx;
  }

  return updatedCount;
}

export interface OpportunityMatchSummaryDto {
  id: string;
  eligibilityStatus: MatchEligibilityStatus;
  overallScore: number;
  confidence: MatchConfidence;
  freshnessStatus: MatchFreshnessStatus;
  staleReasons: MatchStaleReason[];
  aiEvaluationStatus: HybridAiEvaluationStatus;
  computedAt: Date;
}

export interface OpportunityDiscoveryItemDto {
  id: string;
  title: string;
  organization: string | null;
  category: OpportunityCategory;
  workMode: OpportunityWorkMode;
  countryCode: string;
  location: string | null;
  employmentType: string | null;
  status: OpportunityStatus;
  applicationUrl: string;
  applicationDeadline: Date | null;
  sourceDeadlineText: string | null;
  publishedAt: Date | null;
  lastVerifiedAt: Date | null;
  skills: Array<{
    id: string;
    name: string;
    normalizedName: string;
  }>;
  matchSummary: OpportunityMatchSummaryDto | null;
}

export interface OpportunityDiscoveryDetailDto extends OpportunityDiscoveryItemDto {
  description: string;
  eligibilityCriteria: string | null;
  degreeRequirements: string[];
  graduationYears: number[];
  statusReason: string | null;
  firstDiscoveredAt: Date;
  updatedAt: Date;
  sources: Array<{
    id: string;
    sourceId: string;
    sourceName: string | null;
    provider: SourceProviderType | null;
    externalId: string;
    sourceTitle: string | null;
    sourceUrl: string | null;
    availability: string;
    firstSeenAt: Date;
    lastSeenAt: Date;
  }>;
}

export interface ListOpportunitiesForUserResult {
  hasProfile: boolean;
  currentProfileDigest: string | null;
  items: OpportunityDiscoveryItemDto[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface GetOpportunityDetailForUserResult {
  hasProfile: boolean;
  currentProfileDigest: string | null;
  opportunity: OpportunityDiscoveryDetailDto;
  matchSummary: OpportunityMatchSummaryDto | null;
}

export interface OpportunityDiscoveryServiceOptions {
  now?: () => Date;
  model?: string;
}

const DISCOVERY_PROFILE_INCLUDE = {
  preference: true,
  profileLinks: true,
  educations: true,
  skills: true,
  projects: true,
  experiences: true,
  achievements: true,
  interests: true,
  researchWorks: true,
  leadershipRoles: true,
  extracurriculars: true,
  competitiveProfiles: true,
} as const;

function buildUserMatchSummary(
  matchRow: {
    id: string;
    eligibilityStatus: MatchEligibilityStatus;
    overallScore: number;
    confidence: MatchConfidence;
    scoringVersion: string;
    promptVersion: string | null;
    modelId: string | null;
    aiEvaluationStatus?: HybridAiEvaluationStatus | null;
    profileDigest: string;
    opportunityDigest: string;
    verifiedEvidence: unknown;
    computedAt: Date;
  } | null | undefined,
  currentProfileDigest: string | null,
  opportunity: Prisma.OpportunityGetPayload<{ include: typeof OPPORTUNITY_INCLUDE }>,
  activeModelId: string | null,
  now: Date,
): OpportunityMatchSummaryDto | null {
  if (!matchRow || !currentProfileDigest) {
    return null;
  }

  const currentOpportunityDigest = computeOpportunityContentDigest(opportunity);
  const freshness = assessMatchFreshness({
    stored: matchRow,
    currentProfileDigest,
    currentOpportunityDigest,
    opportunity,
    activeModelId,
    now,
  });

  return {
    id: matchRow.id,
    eligibilityStatus: matchRow.eligibilityStatus,
    overallScore: matchRow.overallScore,
    confidence: matchRow.confidence,
    freshnessStatus: freshness.freshnessStatus,
    staleReasons: freshness.staleReasons,
    aiEvaluationStatus: freshness.parsedEvidence.aiEvaluationStatus,
    computedAt: matchRow.computedAt,
  };
}

async function resolveOptionalDiscoveryProfileDigest(
  db: PrismaClient,
  userId: string,
): Promise<{ id: string; contentDigest: string } | null> {
  const row = await db.profile.findUnique({
    where: { userId },
    select: { id: true, contentDigest: true },
  });
  if (!row) {
    return null;
  }
  if (row.contentDigest !== null) {
    return { id: row.id, contentDigest: row.contentDigest };
  }
  const hydrated = await db.profile.findUnique({
    where: { userId },
    include: DISCOVERY_PROFILE_INCLUDE,
  });
  if (!hydrated) {
    return null;
  }
  return {
    id: hydrated.id,
    contentDigest: computeProfileContentDigest(hydrated),
  };
}

export async function listOpportunitiesForUser(
  userId: string,
  rawQuery: Partial<DiscoverOpportunitiesQuery> | unknown = {},
  db: PrismaClient = prisma,
  options: OpportunityDiscoveryServiceOptions = {},
): Promise<ListOpportunitiesForUserResult> {
  const ownerId = userId.trim();
  if (!ownerId) {
    throw new BadRequestError('Authenticated user ID is required.', 'INVALID_USER_ID');
  }

  const query = discoverOpportunitiesQuerySchema.parse(rawQuery ?? {});
  const now = (options.now ?? (() => new Date()))();
  const activeModelId = resolveConfiguredModelId(options.model);

  const deadlineCutoff =
    query.deadlineWithinDays !== undefined
      ? new Date(now.getTime() + query.deadlineWithinDays * 24 * 60 * 60 * 1000)
      : null;

  const where: Prisma.OpportunityWhereInput = {
    ...(query.category ? { category: query.category } : {}),
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
    ...(query.workMode ? { workMode: query.workMode } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(deadlineCutoff
      ? {
          applicationDeadline: {
            gt: now,
            lte: deadlineCutoff,
          },
        }
      : {}),
    ...(query.search
      ? {
          OR: [
            { title: { contains: query.search, mode: 'insensitive' } },
            { organization: { contains: query.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const orderBy: Prisma.OpportunityOrderByWithRelationInput[] =
    query.sortBy === 'deadline'
      ? [
          { applicationDeadline: { sort: 'asc', nulls: 'last' } },
          { publishedAt: { sort: 'desc', nulls: 'last' } },
          { firstDiscoveredAt: 'desc' },
          { id: 'asc' },
        ]
      : [
          { publishedAt: { sort: 'desc', nulls: 'last' } },
          { firstDiscoveredAt: 'desc' },
          { id: 'asc' },
        ];

  const skip = (query.page - 1) * query.limit;

  const [ownedProfile, items, total] = await Promise.all([
    resolveOptionalDiscoveryProfileDigest(db, ownerId),
    db.opportunity.findMany({
      where,
      include: OPPORTUNITY_INCLUDE,
      orderBy,
      skip,
      take: query.limit,
    }),
    db.opportunity.count({ where }),
  ]);

  const currentProfileDigest = ownedProfile ? ownedProfile.contentDigest : null;

  const matchByOpportunityId = new Map<
    string,
    Prisma.OpportunityMatchGetPayload<{
      select: {
        id: true;
        opportunityId: true;
        eligibilityStatus: true;
        overallScore: true;
        confidence: true;
        scoringVersion: true;
        promptVersion: true;
        modelId: true;
        aiEvaluationStatus: true;
        profileDigest: true;
        opportunityDigest: true;
        verifiedEvidence: true;
        computedAt: true;
      };
    }>
  >();

  if (ownedProfile && items.length > 0) {
    const ownedMatches = await db.opportunityMatch.findMany({
      where: {
        profileId: ownedProfile.id,
        opportunityId: { in: items.map((opp) => opp.id) },
      },
      select: {
        id: true,
        opportunityId: true,
        eligibilityStatus: true,
        overallScore: true,
        confidence: true,
        scoringVersion: true,
        promptVersion: true,
        modelId: true,
        aiEvaluationStatus: true,
        profileDigest: true,
        opportunityDigest: true,
        verifiedEvidence: true,
        computedAt: true,
      },
    });
    for (const match of ownedMatches) {
      matchByOpportunityId.set(match.opportunityId, match);
    }
  }

  const dtoItems: OpportunityDiscoveryItemDto[] = items.map((opp) => {
    const matchSummary = buildUserMatchSummary(
      matchByOpportunityId.get(opp.id),
      currentProfileDigest,
      opp,
      activeModelId,
      now,
    );

    return {
      id: opp.id,
      title: opp.title,
      organization: opp.organization,
      category: opp.category,
      workMode: opp.workMode,
      countryCode: opp.countryCode,
      location: opp.location,
      employmentType: opp.employmentType,
      status: opp.status,
      applicationUrl: opp.applicationUrl,
      applicationDeadline: opp.applicationDeadline,
      sourceDeadlineText: opp.sourceDeadlineText,
      publishedAt: opp.publishedAt,
      lastVerifiedAt: opp.lastVerifiedAt,
      skills: opp.skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        normalizedName: skill.normalizedName,
      })),
      matchSummary,
    };
  });

  return {
    hasProfile: ownedProfile !== null,
    currentProfileDigest,
    items: dtoItems,
    pagination: {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getOpportunityDetailForUser(
  userId: string,
  opportunityId: string,
  db: PrismaClient = prisma,
  options: OpportunityDiscoveryServiceOptions = {},
): Promise<GetOpportunityDetailForUserResult> {
  const ownerId = userId.trim();
  if (!ownerId) {
    throw new BadRequestError('Authenticated user ID is required.', 'INVALID_USER_ID');
  }

  const now = (options.now ?? (() => new Date()))();
  const activeModelId = resolveConfiguredModelId(options.model);

  const [ownedProfile, opportunity] = await Promise.all([
    resolveOptionalDiscoveryProfileDigest(db, ownerId),
    getOpportunityById(opportunityId, db),
  ]);

  const currentProfileDigest = ownedProfile ? ownedProfile.contentDigest : null;

  const ownedMatch = ownedProfile
    ? await db.opportunityMatch.findUnique({
        where: {
          profileId_opportunityId: {
            profileId: ownedProfile.id,
            opportunityId: opportunity.id,
          },
        },
        select: {
          id: true,
          eligibilityStatus: true,
          overallScore: true,
          confidence: true,
          scoringVersion: true,
          promptVersion: true,
          modelId: true,
          aiEvaluationStatus: true,
          profileDigest: true,
          opportunityDigest: true,
          verifiedEvidence: true,
          computedAt: true,
        },
      })
    : null;

  const matchSummary = buildUserMatchSummary(
    ownedMatch,
    currentProfileDigest,
    opportunity,
    activeModelId,
    now,
  );

  return {
    hasProfile: ownedProfile !== null,
    currentProfileDigest,
    opportunity: {
      id: opportunity.id,
      title: opportunity.title,
      organization: opportunity.organization,
      category: opportunity.category,
      description: opportunity.description,
      applicationUrl: opportunity.applicationUrl,
      countryCode: opportunity.countryCode,
      location: opportunity.location,
      workMode: opportunity.workMode,
      employmentType: opportunity.employmentType,
      eligibilityCriteria: opportunity.eligibilityCriteria,
      degreeRequirements: [...opportunity.degreeRequirements],
      graduationYears: [...opportunity.graduationYears],
      applicationDeadline: opportunity.applicationDeadline,
      sourceDeadlineText: opportunity.sourceDeadlineText,
      publishedAt: opportunity.publishedAt,
      lastVerifiedAt: opportunity.lastVerifiedAt,
      firstDiscoveredAt: opportunity.firstDiscoveredAt,
      updatedAt: opportunity.updatedAt,
      status: opportunity.status,
      statusReason: opportunity.statusReason,
      skills: opportunity.skills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        normalizedName: skill.normalizedName,
      })),
      sources: opportunity.sourceRecords.map((sr) => ({
        id: sr.id,
        sourceId: sr.sourceId,
        sourceName: sr.source?.name ?? null,
        provider: sr.source?.provider ?? null,
        externalId: sr.externalId,
        sourceTitle: sr.sourceTitle,
        sourceUrl: sr.sourceUrl,
        availability: sr.availability,
        firstSeenAt: sr.firstSeenAt,
        lastSeenAt: sr.lastSeenAt,
      })),
      matchSummary,
    },
    matchSummary,
  };
}

export function createOpportunityDiscoveryService(
  db: PrismaClient = prisma,
  defaultOptions: OpportunityDiscoveryServiceOptions = {},
) {
  return {
    listOpportunitiesForUser: (
      userId: string,
      query?: Partial<DiscoverOpportunitiesQuery> | unknown,
    ) => listOpportunitiesForUser(userId, query, db, defaultOptions),
    getOpportunityDetailForUser: (userId: string, opportunityId: string) =>
      getOpportunityDetailForUser(userId, opportunityId, db, defaultOptions),
  };
}

export type OpportunityDiscoveryServiceLike = ReturnType<
  typeof createOpportunityDiscoveryService
>;
