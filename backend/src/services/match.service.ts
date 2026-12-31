import { prisma } from '../config/prisma.js';
import { defaultNemotronGateway } from '../ai/nemotronGateway.js';
import {
  createCoordinatedNemotronGateway,
  type ProviderBudgetCoordinator,
} from '../ai/providerBudgetCoordinator.js';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { ShutdownAbortedError } from '../config/shutdownCoordinator.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  MatchConfidence,
  MatchEligibilityStatus,
  OpportunityCategory,
  OpportunityStatus,
  OpportunityWorkMode,
} from '../generated/prisma/enums.js';
import {
  DEFAULT_MATCHING_CONFIG_VERSION,
  buildMatchingPairAdvisoryLock,
} from '../matching/dbTransaction.js';
import {
  assessMatchFreshness,
  canonicalizeSemanticModelId,
  getEquivalentSemanticModelIds,
  resolveConfiguredModelId,
  type MatchFreshnessStatus,
  type MatchStaleReason,
} from '../matching/freshness.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  HYBRID_SCORING_VERSION,
  SEMANTIC_PROMPT_VERSION,
  assertValidClock,
  evaluateHybridMatch,
  type AiFailureMode,
  type DeterministicComponentScoresPayload,
  type EligibilityCheckResult,
  type HybridAiEvaluationStatus,
  type HybridComponentScoresPayload,
  type HybridFallbackMetadata,
  type HybridMatchResult,
  type NemotronGatewayLike,
  type VerifiedMatchEvidenceItem,
  type VerifiedSemanticEvaluation,
  type VerifiedSemanticEvidenceLink,
} from '../matching/index.js';
import {
  buildOpportunityMatchWritePayload,
  isExistingMatchProtectedFromFallbackOverwrite,
  lockMatchingPairParentsAndMatchInTx,
  lockOpportunityMatchRowForUpdateInTx,
  type PersistedMatchVerifiedEvidence,
} from '../matching/matchPersistenceHelper.js';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '../utils/appError.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import { serializeSafeError } from '../utils/redaction.js';
import {
  listMatchesQuerySchema,
  recomputeBatchMatchesBodySchema,
  recomputeMatchBodySchema,
  type ListMatchesQuery,
  type RecomputeBatchMatchesBody,
  type RecomputeMatchBody,
} from '../validators/match.validator.js';
import { acquireTransactionAdvisoryLocks } from './opportunity.service.js';
import { PROFILE_INCLUDE } from './profile.service.js';

const NEON_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

const MATCH_OPPORTUNITY_INCLUDE = {
  skills: {
    orderBy: { normalizedName: 'asc' },
  },
} as const;

const MATCH_INCLUDE = {
  opportunity: {
    include: MATCH_OPPORTUNITY_INCLUDE,
  },
} as const;

const DEFAULT_MAX_STALE_CONFLICT_RETRIES = 1;
const DEFAULT_BATCH_CONCURRENCY = 2;
const MAX_BATCH_CONCURRENCY = 3;
const BATCH_SCAN_PAGE_SIZE = 50;
const BATCH_SCAN_MAX_RECORDS = 250;

export { assessMatchFreshness };
export type { MatchFreshnessStatus, MatchStaleReason };

export type { PersistedMatchVerifiedEvidence };

export interface MatchOpportunitySummaryDto {
  id: string;
  title: string;
  organization: string | null;
  category: OpportunityCategory;
  applicationUrl: string;
  countryCode: string;
  location: string | null;
  workMode: OpportunityWorkMode;
  employmentType: string | null;
  applicationDeadline: Date | null;
  sourceDeadlineText: string | null;
  publishedAt: Date | null;
  status: OpportunityStatus;
  skills: Array<{ name: string; normalizedName: string }>;
}

export interface OpportunityMatchDto {
  id: string;
  profileId: string;
  opportunityId: string;
  eligibilityStatus: MatchEligibilityStatus;
  eligibilityChecks: EligibilityCheckResult[];
  overallScore: number;
  componentScores: DeterministicComponentScoresPayload | HybridComponentScoresPayload | null;
  confidence: MatchConfidence;
  evidenceCoverage: number;
  matchingSkills: string[];
  missingSkills: string[];
  strengths: string[];
  weaknesses: string[];
  explanation: string;
  verifiedEvidence: {
    deterministic: VerifiedMatchEvidenceItem[];
    semanticLinks: VerifiedSemanticEvidenceLink[];
    semanticEvaluation: VerifiedSemanticEvaluation | null;
  };
  scoringVersion: string;
  promptVersion: string | null;
  modelId: string | null;
  aiEvaluationStatus: HybridAiEvaluationStatus;
  aiFallback: HybridFallbackMetadata;
  freshnessStatus: MatchFreshnessStatus;
  staleReasons: MatchStaleReason[];
  profileDigest: string;
  opportunityDigest: string;
  currentProfileDigest: string;
  currentOpportunityDigest: string;
  computedAt: Date;
  createdAt: Date;
  updatedAt: Date;
  opportunity: MatchOpportunitySummaryDto;
}

export interface ListUserMatchesResult {
  profileId: string;
  currentProfileDigest: string;
  items: OpportunityMatchDto[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface RecomputeMatchResult {
  recomputed: boolean;
  cacheHit: boolean;
  match: OpportunityMatchDto;
}

export interface BatchMatchItemResult {
  opportunityId: string;
  status: 'EVALUATED' | 'CACHE_HIT' | 'FAILED';
  match: OpportunityMatchDto | null;
  error: {
    code: string;
    message: string;
  } | null;
}

export interface RecomputeDueMatchesResult {
  profileId: string;
  currentProfileDigest: string;
  requestedLimit: number;
  scannedCount: number;
  evaluatedCount: number;
  cacheHitCount: number;
  failedCount: number;
  stoppedEarlyReason: string | null;
  results: BatchMatchItemResult[];
}

export interface MatchServiceOptions {
  gateway?: NemotronGatewayLike;
  providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
  matchingConfigVersion?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  now?: () => Date;
  logger?: StructuredLogger;
  defaultAiFailureMode?: AiFailureMode;
  maxStaleConflictRetries?: number;
  batchConcurrency?: number;
  evaluateHybridMatchImpl?: typeof evaluateHybridMatch;
}

export interface RecomputeMatchOptions extends Partial<RecomputeMatchBody> {
  signal?: AbortSignal;
  gateway?: NemotronGatewayLike;
  providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
  matchingConfigVersion?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  now?: Date | (() => Date);
  maxStaleConflictRetries?: number;
}

export interface RecomputeBatchMatchesOptions extends Partial<RecomputeBatchMatchesBody> {
  signal?: AbortSignal;
  gateway?: NemotronGatewayLike;
  providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
  matchingConfigVersion?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  now?: Date | (() => Date);
  concurrency?: number;
}

type PersistedProfile = Prisma.ProfileGetPayload<{ include: typeof PROFILE_INCLUDE }>;
type PersistedOpportunity = Prisma.OpportunityGetPayload<{
  include: typeof MATCH_OPPORTUNITY_INCLUDE;
}>;
type PersistedMatchWithOpportunity = Prisma.OpportunityMatchGetPayload<{
  include: typeof MATCH_INCLUDE;
}>;

function assertUserId(userId: string): string {
  const trimmed = userId.trim();
  if (!trimmed) {
    throw new BadRequestError('Authenticated user ID is required.', 'INVALID_USER_ID');
  }
  return trimmed;
}

function assertOpportunityId(opportunityId: string): string {
  const trimmed = opportunityId.trim();
  if (!trimmed) {
    throw new BadRequestError('Opportunity ID is required.', 'INVALID_OPPORTUNITY_ID');
  }
  return trimmed;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }
  if (signal.reason instanceof ShutdownAbortedError) {
    throw signal.reason;
  }
  if (signal.reason instanceof AppError && signal.reason.code === 'SHUTDOWN_ABORTED') {
    throw signal.reason;
  }
  throw new AppError('Match operation was cancelled.', 499, 'REQUEST_ABORTED');
}

function isAbortError(error: unknown): boolean {
  if (error instanceof ShutdownAbortedError) {
    return true;
  }
  if (error instanceof AppError && error.code === 'SHUTDOWN_ABORTED') {
    return true;
  }
  if (error instanceof AppError && error.code === 'REQUEST_ABORTED') {
    return true;
  }
  return (
    error !== null &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function isPrismaUniqueConstraintError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function resolveEvaluationNow(
  explicitNow?: Date | (() => Date),
  serviceNow?: () => Date,
): Date {
  const candidate =
    typeof explicitNow === 'function'
      ? explicitNow()
      : (explicitNow ?? (serviceNow ? serviceNow() : new Date()));
  return assertValidClock(candidate);
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function buildMatchFreshnessIsCurrentSql(input: {
  currentProfileDigest: string;
  activeModelId: string | null;
  now: Date;
}): Prisma.Sql {
  const effectiveAiStatusSql = Prisma.sql`COALESCE(om."verifiedEvidence"->>'aiEvaluationStatus', om."aiEvaluationStatus"::text)`;
  const canonicalActiveModel = canonicalizeSemanticModelId(input.activeModelId);
  const equivalentModelIds =
    canonicalActiveModel !== null ? getEquivalentSemanticModelIds(canonicalActiveModel) : [];

  return Prisma.sql`(
    om."profileDigest" = ${input.currentProfileDigest}
    AND o."contentDigest" IS NOT NULL
    AND om."opportunityDigest" = o."contentDigest"
    AND (
      om."eligibilityStatus" = 'INELIGIBLE'::"MatchEligibilityStatus"
      OR o."applicationDeadline" IS NULL
      OR o."applicationDeadline" > ${input.now}
    )
    AND (
      (
        (
          om."eligibilityStatus" = 'INELIGIBLE'::"MatchEligibilityStatus"
          OR ${effectiveAiStatusSql} = 'SKIPPED_INELIGIBLE'
        )
        AND om."scoringVersion" = ${DETERMINISTIC_SCORING_VERSION}
      )
      OR (
        om."eligibilityStatus" <> 'INELIGIBLE'::"MatchEligibilityStatus"
        AND ${effectiveAiStatusSql} = 'FALLBACK_DETERMINISTIC'
        AND (om."verifiedEvidence"->'aiFallback'->>'reasonCode') = 'NO_SEMANTIC_COMPONENTS_AVAILABLE'
        AND om."scoringVersion" = ${DETERMINISTIC_SCORING_VERSION}
      )
      OR (
        om."eligibilityStatus" <> 'INELIGIBLE'::"MatchEligibilityStatus"
        AND ${effectiveAiStatusSql} = 'EVALUATED'
        AND om."scoringVersion" = ${HYBRID_SCORING_VERSION}
        AND om."promptVersion" = ${SEMANTIC_PROMPT_VERSION}
        AND (${canonicalActiveModel === null}::boolean OR om."modelId" = ANY(${equivalentModelIds}::text[]))
      )
    )
  )`;
}

function toMatchOpportunitySummaryDto(
  opp: PersistedOpportunity,
): MatchOpportunitySummaryDto {
  return {
    id: opp.id,
    title: opp.title,
    organization: opp.organization,
    category: opp.category,
    applicationUrl: opp.applicationUrl,
    countryCode: opp.countryCode,
    location: opp.location,
    workMode: opp.workMode,
    employmentType: opp.employmentType,
    applicationDeadline: opp.applicationDeadline,
    sourceDeadlineText: opp.sourceDeadlineText,
    publishedAt: opp.publishedAt,
    status: opp.status,
    skills: opp.skills.map((skill) => ({
      name: skill.name,
      normalizedName: skill.normalizedName,
    })),
  };
}

function toOpportunityMatchDto(
  row: PersistedMatchWithOpportunity,
  currentProfileDigest: string,
  activeModelId: string | null,
  now: Date,
): OpportunityMatchDto {
  const currentOpportunityDigest = computeOpportunityContentDigest(row.opportunity);
  const freshness = assessMatchFreshness({
    stored: row,
    currentProfileDigest,
    currentOpportunityDigest,
    opportunity: row.opportunity,
    activeModelId,
    now,
  });

  return {
    id: row.id,
    profileId: row.profileId,
    opportunityId: row.opportunityId,
    eligibilityStatus: row.eligibilityStatus,
    eligibilityChecks: (Array.isArray(row.eligibilityChecks)
      ? row.eligibilityChecks
      : []) as unknown as EligibilityCheckResult[],
    overallScore: row.overallScore,
    componentScores: (row.componentScores ?? null) as unknown as
      | DeterministicComponentScoresPayload
      | HybridComponentScoresPayload
      | null,
    confidence: row.confidence,
    evidenceCoverage: row.evidenceCoverage,
    matchingSkills: [...row.matchingSkills],
    missingSkills: [...row.missingSkills],
    strengths: [...row.strengths],
    weaknesses: [...row.weaknesses],
    explanation: row.explanation,
    verifiedEvidence: {
      deterministic: freshness.parsedEvidence.deterministic,
      semanticLinks: freshness.parsedEvidence.semanticLinks,
      semanticEvaluation: freshness.parsedEvidence.semanticEvaluation,
    },
    scoringVersion: row.scoringVersion,
    promptVersion: row.promptVersion,
    modelId: row.modelId,
    aiEvaluationStatus: freshness.parsedEvidence.aiEvaluationStatus,
    aiFallback: freshness.parsedEvidence.aiFallback,
    freshnessStatus: freshness.freshnessStatus,
    staleReasons: freshness.staleReasons,
    profileDigest: row.profileDigest,
    opportunityDigest: row.opportunityDigest,
    currentProfileDigest,
    currentOpportunityDigest,
    computedAt: row.computedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    opportunity: toMatchOpportunitySummaryDto(row.opportunity),
  };
}

async function loadOwnedProfile(
  db: Pick<PrismaClient, 'profile'>,
  userId: string,
): Promise<PersistedProfile> {
  const profile = await db.profile.findUnique({
    where: { userId },
    include: PROFILE_INCLUDE,
  });

  if (!profile) {
    throw new NotFoundError(
      'No profile found for this account. Upload a CV or create a profile first.',
      'PROFILE_NOT_FOUND',
    );
  }

  return profile;
}

async function resolveOptionalOwnedProfileDigest(
  db: Pick<PrismaClient, 'profile'>,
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
  const hydrated = await loadOwnedProfile(db, userId);
  return {
    id: hydrated.id,
    contentDigest: computeProfileContentDigest(hydrated),
  };
}

async function resolveOwnedProfileDigest(
  db: Pick<PrismaClient, 'profile'>,
  userId: string,
): Promise<{ id: string; contentDigest: string }> {
  const resolved = await resolveOptionalOwnedProfileDigest(db, userId);
  if (!resolved) {
    throw new NotFoundError(
      'No profile found for this account. Upload a CV or create a profile first.',
      'PROFILE_NOT_FOUND',
    );
  }
  return resolved;
}

class MatchStaleInputConflictError extends ConflictError {
  constructor() {
    super(
      'Profile or opportunity content changed while match evaluation was running.',
      'MATCH_INPUT_STALE_CONFLICT',
    );
  }
}

async function persistEvaluatedMatchTransaction(
  db: PrismaClient,
  input: {
    profileId: string;
    opportunityId: string;
    expectedProfileDigest: string;
    expectedOpportunityDigest: string;
    matchingConfigVersion: string;
    result: HybridMatchResult;
    computedAt: Date;
  },
): Promise<{
  row: PersistedMatchWithOpportunity;
  preservedExistingCurrent: boolean;
}> {
  const lockPairs = [buildMatchingPairAdvisoryLock(input.profileId, input.opportunityId)];

  for (let p2002Attempt = 0; p2002Attempt < 2; p2002Attempt += 1) {
    try {
      return await db.$transaction(async (tx) => {
        // Shared M4.3 / J6 / J9 serialization contract:
        // 1. Pair advisory lock -> 2. Profile FOR NO KEY UPDATE -> 3. Opportunity FOR NO KEY UPDATE
        // -> 4. OpportunityMatch FOR UPDATE.
        await acquireTransactionAdvisoryLocks(tx, lockPairs);

        const { dbNowMs } = await lockMatchingPairParentsAndMatchInTx(
          tx,
          input.profileId,
          input.opportunityId,
          input.computedAt,
        );

        const [freshProfile, freshOpportunity] = await Promise.all([
          tx.profile.findUnique({
            where: { id: input.profileId },
            include: PROFILE_INCLUDE,
          }),
          tx.opportunity.findUnique({
            where: { id: input.opportunityId },
            include: MATCH_OPPORTUNITY_INCLUDE,
          }),
        ]);

        if (!freshProfile) {
          throw new NotFoundError(
            'Profile no longer exists for match persistence.',
            'PROFILE_NOT_FOUND',
          );
        }
        if (!freshOpportunity) {
          throw new NotFoundError(
            'Opportunity no longer exists for match persistence.',
            'OPPORTUNITY_NOT_FOUND',
          );
        }

        const freshProfileDigest = computeProfileContentDigest(freshProfile);
        const freshOpportunityDigest = computeOpportunityContentDigest(freshOpportunity);

        if (
          freshProfileDigest !== input.expectedProfileDigest ||
          freshOpportunityDigest !== input.expectedOpportunityDigest
        ) {
          throw new MatchStaleInputConflictError();
        }

        // Resolve idle QUEUED background jobs cleanly before locking OpportunityMatch (Tier 4 -> Tier 5)
        // when committing an authoritative CURRENT evaluation; never touch RUNNING leases.
        if (input.result.aiEvaluationStatus !== 'FALLBACK_DETERMINISTIC') {
          await tx.$executeRaw`
            UPDATE "MatchRecalculationJob"
            SET
              "status" = 'SUCCEEDED'::"MatchRecalculationJobStatus",
              "outcomeCode" = 'COMPLETED_BY_CONCURRENT_CURRENT_MATCH',
              "finishedAt" = clock_timestamp(),
              "updatedAt" = clock_timestamp()
            WHERE "profileId" = ${freshProfile.id}
              AND "opportunityId" = ${freshOpportunity.id}
              AND "status" = 'QUEUED'::"MatchRecalculationJobStatus"
          `;
        }

        await lockOpportunityMatchRowForUpdateInTx(tx, freshProfile.id, freshOpportunity.id);

        const existing = await tx.opportunityMatch.findUnique({
          where: {
            profileId_opportunityId: {
              profileId: freshProfile.id,
              opportunityId: freshOpportunity.id,
            },
          },
          include: MATCH_INCLUDE,
        });

        // M4.4 shared non-overwrite invariant: interactive fallback must never overwrite an
        // existing authoritative CURRENT hybrid or INELIGIBLE match for the locked inputs.
        if (
          existing &&
          input.result.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC' &&
          isExistingMatchProtectedFromFallbackOverwrite({
            existing,
            freshProfileDigest,
            freshOpportunityDigest,
            matchingConfigVersion: input.matchingConfigVersion,
            opportunityApplicationDeadline: freshOpportunity.applicationDeadline,
            referenceClockMs: dbNowMs,
          })
        ) {
          return {
            row: existing,
            preservedExistingCurrent: true,
          };
        }

        if (freshProfile.contentDigest !== freshProfileDigest) {
          await tx.profile.update({
            where: { id: freshProfile.id },
            data: { contentDigest: freshProfileDigest },
          });
        }

        if (freshOpportunity.contentDigest !== freshOpportunityDigest) {
          await tx.opportunity.update({
            where: { id: freshOpportunity.id },
            data: { contentDigest: freshOpportunityDigest },
          });
        }

        const writePayload = buildOpportunityMatchWritePayload({
          result: input.result,
          profileDigest: freshProfileDigest,
          opportunityDigest: freshOpportunityDigest,
          matchingConfigVersion: input.matchingConfigVersion,
          computedAt: input.computedAt,
        });

        if (existing) {
          const updated = await tx.opportunityMatch.update({
            where: { id: existing.id },
            data: writePayload,
            include: MATCH_INCLUDE,
          });
          return { row: updated, preservedExistingCurrent: false };
        }

        const created = await tx.opportunityMatch.create({
          data: {
            profileId: freshProfile.id,
            opportunityId: freshOpportunity.id,
            ...writePayload,
          },
          include: MATCH_INCLUDE,
        });
        return { row: created, preservedExistingCurrent: false };
      }, NEON_TRANSACTION_OPTIONS);
    } catch (error) {
      if (isPrismaUniqueConstraintError(error) && p2002Attempt === 0) {
        continue;
      }
      throw error;
    }
  }

  throw new ConflictError(
    'Concurrent update prevented match persistence after retry.',
    'MATCH_PERSISTENCE_CONFLICT',
  );
}

export async function listUserMatches(
  userId: string,
  rawQuery: Partial<ListMatchesQuery> | unknown = {},
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
): Promise<ListUserMatchesResult> {
  const ownerId = assertUserId(userId);
  const query = listMatchesQuerySchema.parse(rawQuery ?? {});
  const now = (serviceOptions.now ?? (() => new Date()))();
  const activeModelId = resolveConfiguredModelId(serviceOptions.model);
  const profile = await resolveOwnedProfileDigest(db, ownerId);
  const currentProfileDigest = profile.contentDigest;

  const deadlineCutoff =
    query.deadlineWithinDays !== undefined
      ? new Date(now.getTime() + query.deadlineWithinDays * 24 * 60 * 60 * 1000)
      : null;

  const opportunityWhere: Prisma.OpportunityWhereInput = {
    ...(query.category ? { category: query.category } : {}),
    ...(query.workMode ? { workMode: query.workMode } : {}),
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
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

  const where: Prisma.OpportunityMatchWhereInput = {
    profileId: profile.id,
    ...(query.eligibilityStatus ? { eligibilityStatus: query.eligibilityStatus } : {}),
    ...(query.confidence ? { confidence: query.confidence } : {}),
    ...(query.minScore !== undefined ? { overallScore: { gte: query.minScore } } : {}),
    ...(Object.keys(opportunityWhere).length > 0 ? { opportunity: opportunityWhere } : {}),
  };

  const orderBy: Prisma.OpportunityMatchOrderByWithRelationInput[] =
    query.sortBy === 'computedAt'
      ? [{ computedAt: 'desc' }, { overallScore: 'desc' }]
      : [{ overallScore: 'desc' }, { computedAt: 'desc' }];

  const skip = (query.page - 1) * query.limit;

  if (query.freshnessStatus || query.sortBy === 'deadline') {
    const isCurrentSql = buildMatchFreshnessIsCurrentSql({
      currentProfileDigest,
      activeModelId,
      now,
    });
    const conditions: Prisma.Sql[] = [Prisma.sql`om."profileId" = ${profile.id}`];

    if (query.eligibilityStatus) {
      conditions.push(
        Prisma.sql`om."eligibilityStatus" = ${query.eligibilityStatus}::"MatchEligibilityStatus"`,
      );
    }
    if (query.confidence) {
      conditions.push(Prisma.sql`om."confidence" = ${query.confidence}::"MatchConfidence"`);
    }
    if (query.minScore !== undefined) {
      conditions.push(Prisma.sql`om."overallScore" >= ${query.minScore}`);
    }
    if (query.category) {
      conditions.push(Prisma.sql`o."category" = ${query.category}::"OpportunityCategory"`);
    }
    if (query.workMode) {
      conditions.push(Prisma.sql`o."workMode" = ${query.workMode}::"OpportunityWorkMode"`);
    }
    if (query.countryCode) {
      conditions.push(Prisma.sql`o."countryCode" = ${query.countryCode}`);
    }
    if (deadlineCutoff) {
      conditions.push(
        Prisma.sql`o."applicationDeadline" IS NOT NULL AND o."applicationDeadline" > ${now} AND o."applicationDeadline" <= ${deadlineCutoff}`,
      );
    }
    if (query.search) {
      const likePattern = `%${escapeSqlLikePattern(query.search)}%`;
      conditions.push(
        Prisma.sql`(o."title" ILIKE ${likePattern} ESCAPE '\\' OR COALESCE(o."organization", '') ILIKE ${likePattern} ESCAPE '\\')`,
      );
    }
    if (query.freshnessStatus === 'CURRENT') {
      conditions.push(isCurrentSql);
    } else if (query.freshnessStatus === 'STALE') {
      conditions.push(Prisma.sql`NOT ${isCurrentSql}`);
    }

    const whereSql = Prisma.join(conditions, ' AND ');
    const orderBySql =
      query.sortBy === 'deadline'
        ? Prisma.sql`o."applicationDeadline" ASC NULLS LAST, om."overallScore" DESC, om."computedAt" DESC, om."id" ASC`
        : query.sortBy === 'computedAt'
          ? Prisma.sql`om."computedAt" DESC, om."overallScore" DESC, om."id" ASC`
          : Prisma.sql`om."overallScore" DESC, om."computedAt" DESC, om."id" ASC`;

    const [countRows, idRows] = await Promise.all([
      db.$queryRaw<Array<{ total: number | bigint }>>`
        /* match:list_count */
        SELECT COUNT(*)::int AS "total"
        FROM "OpportunityMatch" om
        INNER JOIN "Opportunity" o ON o."id" = om."opportunityId"
        WHERE ${whereSql}
      `,
      db.$queryRaw<Array<{ id: string }>>`
        /* match:list_ids */
        SELECT om."id"
        FROM "OpportunityMatch" om
        INNER JOIN "Opportunity" o ON o."id" = om."opportunityId"
        WHERE ${whereSql}
        ORDER BY ${orderBySql}
        LIMIT ${query.limit}
        OFFSET ${skip}
      `,
    ]);

    const total = Number(countRows[0]?.total ?? 0);
    const orderedIds = idRows.map((row) => row.id);
    const rows =
      orderedIds.length > 0
        ? await db.opportunityMatch.findMany({
            where: { id: { in: orderedIds } },
            include: MATCH_INCLUDE,
          })
        : [];
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const items = orderedIds
      .map((id) => rowById.get(id))
      .filter((row): row is PersistedMatchWithOpportunity => row !== undefined)
      .map((row) => toOpportunityMatchDto(row, currentProfileDigest, activeModelId, now));

    return {
      profileId: profile.id,
      currentProfileDigest,
      items,
      pagination: {
        total,
        page: query.page,
        limit: query.limit,
        totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
      },
    };
  }

  const [rows, total] = await Promise.all([
    db.opportunityMatch.findMany({
      where,
      include: MATCH_INCLUDE,
      orderBy,
      skip,
      take: query.limit,
    }),
    db.opportunityMatch.count({ where }),
  ]);

  const items = rows.map((row) =>
    toOpportunityMatchDto(row, currentProfileDigest, activeModelId, now),
  );

  return {
    profileId: profile.id,
    currentProfileDigest,
    items,
    pagination: {
      total,
      page: query.page,
      limit: query.limit,
      totalPages: total === 0 ? 0 : Math.ceil(total / query.limit),
    },
  };
}

export async function getUserMatchForOpportunity(
  userId: string,
  opportunityId: string,
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
): Promise<OpportunityMatchDto> {
  const ownerId = assertUserId(userId);
  const targetOpportunityId = assertOpportunityId(opportunityId);
  const now = (serviceOptions.now ?? (() => new Date()))();
  const activeModelId = resolveConfiguredModelId(serviceOptions.model);
  const profile = await resolveOwnedProfileDigest(db, ownerId);
  const currentProfileDigest = profile.contentDigest;

  const opportunity = await db.opportunity.findUnique({
    where: { id: targetOpportunityId },
    select: { id: true },
  });
  if (!opportunity) {
    throw new NotFoundError('Opportunity not found.', 'OPPORTUNITY_NOT_FOUND');
  }

  const match = await db.opportunityMatch.findUnique({
    where: {
      profileId_opportunityId: {
        profileId: profile.id,
        opportunityId: targetOpportunityId,
      },
    },
    include: MATCH_INCLUDE,
  });

  if (!match) {
    throw new NotFoundError(
      'No computed match found for this opportunity. Request recomputation to evaluate it.',
      'MATCH_NOT_FOUND',
    );
  }

  return toOpportunityMatchDto(match, currentProfileDigest, activeModelId, now);
}

export async function recomputeUserMatchForOpportunity(
  userId: string,
  opportunityId: string,
  rawOptions: RecomputeMatchOptions = {},
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
): Promise<RecomputeMatchResult> {
  return recomputeUserMatchInternal(userId, opportunityId, rawOptions, db, serviceOptions);
}

interface PreloadedMatchSnapshot {
  profile: PersistedProfile;
  currentProfileDigest: string;
  opportunity: PersistedOpportunity;
  existingMatch: PersistedMatchWithOpportunity | null;
}

async function recomputeUserMatchInternal(
  userId: string,
  opportunityId: string,
  rawOptions: RecomputeMatchOptions = {},
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
  preloadedSnapshot?: PreloadedMatchSnapshot,
): Promise<RecomputeMatchResult> {
  const ownerId = assertUserId(userId);
  const targetOpportunityId = assertOpportunityId(opportunityId);
  const logger = serviceOptions.logger ?? defaultApiLogger;
  const evalFn = serviceOptions.evaluateHybridMatchImpl ?? evaluateHybridMatch;
  const parsedBody = recomputeMatchBodySchema.parse({
    force: rawOptions.force ?? false,
    aiFailureMode:
      rawOptions.aiFailureMode ?? serviceOptions.defaultAiFailureMode ?? 'resilient',
  });

  const maxStaleConflictRetries = Math.max(
    0,
    rawOptions.maxStaleConflictRetries ??
      serviceOptions.maxStaleConflictRetries ??
      DEFAULT_MAX_STALE_CONFLICT_RETRIES,
  );
  const effectiveModel = rawOptions.model ?? serviceOptions.model;
  const rawGateway = rawOptions.gateway ?? serviceOptions.gateway;
  const effectiveCoordinator =
    rawOptions.providerBudgetCoordinator !== undefined
      ? rawOptions.providerBudgetCoordinator
      : serviceOptions.providerBudgetCoordinator;
  const effectiveGateway = effectiveCoordinator
    ? createCoordinatedNemotronGateway({
        coordinator: effectiveCoordinator,
        baseGateway: rawGateway ?? defaultNemotronGateway,
        priorityClass: 'INTERACTIVE',
        ownerId: `interactive:${ownerId}`,
        logger,
      })
    : rawGateway;
  const matchingConfigVersion =
    rawOptions.matchingConfigVersion ??
    serviceOptions.matchingConfigVersion ??
    DEFAULT_MATCHING_CONFIG_VERSION;
  const effectiveApiKey = rawOptions.apiKey ?? serviceOptions.apiKey;
  const effectiveBaseUrl = rawOptions.baseUrl ?? serviceOptions.baseUrl;
  const activeModelId = resolveConfiguredModelId(effectiveModel);
  const signal = rawOptions.signal;

  for (let attempt = 0; attempt <= maxStaleConflictRetries; attempt += 1) {
    assertNotAborted(signal);
    const evalNow = resolveEvaluationNow(rawOptions.now, serviceOptions.now);

    const usePreloaded = attempt === 0 && preloadedSnapshot !== undefined;
    const profile = usePreloaded
      ? preloadedSnapshot.profile
      : await loadOwnedProfile(db, ownerId);
    const opportunity = usePreloaded
      ? preloadedSnapshot.opportunity
      : await db.opportunity.findUnique({
          where: { id: targetOpportunityId },
          include: MATCH_OPPORTUNITY_INCLUDE,
        });

    if (!opportunity) {
      throw new NotFoundError('Opportunity not found.', 'OPPORTUNITY_NOT_FOUND');
    }

    const snapshotProfileDigest = usePreloaded
      ? preloadedSnapshot.currentProfileDigest
      : computeProfileContentDigest(profile);
    const snapshotOpportunityDigest = computeOpportunityContentDigest(opportunity);

    if (!parsedBody.force && attempt === 0) {
      const existing = usePreloaded
        ? preloadedSnapshot.existingMatch
        : await db.opportunityMatch.findUnique({
            where: {
              profileId_opportunityId: {
                profileId: profile.id,
                opportunityId: opportunity.id,
              },
            },
            include: MATCH_INCLUDE,
          });

      if (existing) {
        const dto = toOpportunityMatchDto(
          existing,
          snapshotProfileDigest,
          activeModelId,
          evalNow,
        );
        if (dto.freshnessStatus === 'CURRENT') {
          logger.debug('matching.persistence.cache_hit', {
            requestId: getCurrentRequestId(),
            userId: ownerId,
            profileId: profile.id,
            opportunityId: opportunity.id,
            scoringVersion: dto.scoringVersion,
            aiEvaluationStatus: dto.aiEvaluationStatus,
          });
          return {
            recomputed: false,
            cacheHit: true,
            match: dto,
          };
        }
      }
    }

    const result = await evalFn({
      profile,
      opportunity,
      now: evalNow,
      profileDigest: snapshotProfileDigest,
      opportunityDigest: snapshotOpportunityDigest,
      aiFailureMode: parsedBody.aiFailureMode,
      gateway: effectiveGateway,
      model: effectiveModel,
      apiKey: effectiveApiKey,
      baseUrl: effectiveBaseUrl,
      signal,
      logger,
    });

    assertNotAborted(signal);

    try {
      const persisted = await persistEvaluatedMatchTransaction(db, {
        profileId: profile.id,
        opportunityId: opportunity.id,
        expectedProfileDigest: snapshotProfileDigest,
        expectedOpportunityDigest: snapshotOpportunityDigest,
        matchingConfigVersion,
        result,
        computedAt: evalNow,
      });

      const dto = toOpportunityMatchDto(
        persisted.row,
        snapshotProfileDigest,
        activeModelId,
        evalNow,
      );

      logger.info('matching.persistence.recomputed', {
        requestId: getCurrentRequestId(),
        userId: ownerId,
        profileId: profile.id,
        opportunityId: opportunity.id,
        attempt: attempt + 1,
        preservedExistingCurrent: persisted.preservedExistingCurrent,
        eligibilityStatus: dto.eligibilityStatus,
        overallScore: dto.overallScore,
        scoringVersion: dto.scoringVersion,
        aiEvaluationStatus: dto.aiEvaluationStatus,
        freshnessStatus: dto.freshnessStatus,
      });

      return {
        recomputed: !persisted.preservedExistingCurrent,
        cacheHit: persisted.preservedExistingCurrent,
        match: dto,
      };
    } catch (error) {
      if (error instanceof MatchStaleInputConflictError && attempt < maxStaleConflictRetries) {
        logger.info('matching.persistence.stale_snapshot_retry', {
          requestId: getCurrentRequestId(),
          userId: ownerId,
          profileId: profile.id,
          opportunityId: opportunity.id,
          attempt: attempt + 1,
        });
        continue;
      }
      throw error;
    }
  }

  throw new MatchStaleInputConflictError();
}

export async function recomputeDueMatchesForUser(
  userId: string,
  rawOptions: RecomputeBatchMatchesOptions = {},
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
): Promise<RecomputeDueMatchesResult> {
  const ownerId = assertUserId(userId);
  const logger = serviceOptions.logger ?? defaultApiLogger;
  const signal = rawOptions.signal;
  assertNotAborted(signal);

  const parsed = recomputeBatchMatchesBodySchema.parse({
    limit: rawOptions.limit,
    force: rawOptions.force ?? false,
    includeIneligible: rawOptions.includeIneligible ?? false,
    aiFailureMode:
      rawOptions.aiFailureMode ?? serviceOptions.defaultAiFailureMode ?? 'resilient',
    category: rawOptions.category,
    workMode: rawOptions.workMode,
    countryCode: rawOptions.countryCode,
    status: rawOptions.status,
    opportunityIds: rawOptions.opportunityIds,
  });

  const evalNow = resolveEvaluationNow(rawOptions.now, serviceOptions.now);
  const effectiveModel = rawOptions.model ?? serviceOptions.model;
  const activeModelId = resolveConfiguredModelId(effectiveModel);
  const concurrency = Math.max(
    1,
    Math.min(
      MAX_BATCH_CONCURRENCY,
      rawOptions.concurrency ?? serviceOptions.batchConcurrency ?? DEFAULT_BATCH_CONCURRENCY,
    ),
  );

  const profile = await loadOwnedProfile(db, ownerId);
  const currentProfileDigest = computeProfileContentDigest(profile);

  const baseOpportunityWhere: Prisma.OpportunityWhereInput = {
    ...(parsed.category ? { category: parsed.category } : {}),
    ...(parsed.workMode ? { workMode: parsed.workMode } : {}),
    ...(parsed.countryCode ? { countryCode: parsed.countryCode } : {}),
    ...(parsed.status ? { status: parsed.status } : {}),
  };

  if (!parsed.status && !parsed.includeIneligible && !parsed.opportunityIds) {
    baseOpportunityWhere.OR = [
      { status: { in: ['OPEN', 'UNKNOWN'] } },
      {
        matches: {
          some: {
            profileId: profile.id,
            eligibilityStatus: { not: 'INELIGIBLE' },
          },
        },
      },
    ];
  }

  const selectedCandidates: Array<{
    opportunityId: string;
    isCurrentHit: boolean;
    opportunity?: PersistedOpportunity;
    existingMatch?: PersistedMatchWithOpportunity | null;
  }> = [];
  let scannedCount = 0;

  if (parsed.opportunityIds && parsed.opportunityIds.length > 0) {
    const uniqueIds = Array.from(new Set(parsed.opportunityIds)).slice(0, parsed.limit);
    const opportunities = await db.opportunity.findMany({
      where: {
        ...baseOpportunityWhere,
        id: { in: uniqueIds },
      },
      include: MATCH_OPPORTUNITY_INCLUDE,
    });
    const oppById = new Map(opportunities.map((o) => [o.id, o]));
    const existingMatches = await db.opportunityMatch.findMany({
      where: {
        profileId: profile.id,
        opportunityId: { in: opportunities.map((o) => o.id) },
      },
      include: MATCH_INCLUDE,
    });
    const matchByOppId = new Map(existingMatches.map((m) => [m.opportunityId, m]));

    for (const id of uniqueIds) {
      scannedCount += 1;
      const opp = oppById.get(id);
      if (!opp) {
        selectedCandidates.push({ opportunityId: id, isCurrentHit: false });
        continue;
      }
      const existing = matchByOppId.get(id) ?? null;
      let isCurrent = false;
      if (existing && !parsed.force) {
        const oppDigest = computeOpportunityContentDigest(opp);
        const freshness = assessMatchFreshness({
          stored: existing,
          currentProfileDigest,
          currentOpportunityDigest: oppDigest,
          opportunity: opp,
          activeModelId,
          now: evalNow,
        });
        isCurrent = freshness.freshnessStatus === 'CURRENT';
      }
      selectedCandidates.push({
        opportunityId: id,
        isCurrentHit: isCurrent,
        opportunity: opp,
        existingMatch: existing,
      });
    }
  } else {
    let skip = 0;
    while (selectedCandidates.length < parsed.limit && scannedCount < BATCH_SCAN_MAX_RECORDS) {
      assertNotAborted(signal);
      const take = Math.min(BATCH_SCAN_PAGE_SIZE, BATCH_SCAN_MAX_RECORDS - scannedCount);
      const pageOpps = await db.opportunity.findMany({
        where: baseOpportunityWhere,
        include: MATCH_OPPORTUNITY_INCLUDE,
        orderBy: [{ publishedAt: 'desc' }, { firstDiscoveredAt: 'desc' }],
        skip,
        take,
      });

      if (pageOpps.length === 0) {
        break;
      }
      scannedCount += pageOpps.length;
      skip += pageOpps.length;

      const existingMatches = await db.opportunityMatch.findMany({
        where: {
          profileId: profile.id,
          opportunityId: { in: pageOpps.map((o) => o.id) },
        },
        include: MATCH_INCLUDE,
      });
      const matchByOppId = new Map(existingMatches.map((m) => [m.opportunityId, m]));

      for (const opp of pageOpps) {
        if (selectedCandidates.length >= parsed.limit) {
          break;
        }
        const existing = matchByOppId.get(opp.id) ?? null;
        if (!parsed.force && existing) {
          const oppDigest = computeOpportunityContentDigest(opp);
          const freshness = assessMatchFreshness({
            stored: existing,
            currentProfileDigest,
            currentOpportunityDigest: oppDigest,
            opportunity: opp,
            activeModelId,
            now: evalNow,
          });
          if (freshness.freshnessStatus === 'CURRENT') {
            continue;
          }
        }
        selectedCandidates.push({
          opportunityId: opp.id,
          isCurrentHit: false,
          opportunity: opp,
          existingMatch: existing,
        });
      }

      if (pageOpps.length < take) {
        break;
      }
    }
  }

  const results = Array.from<BatchMatchItemResult | undefined>({
    length: selectedCandidates.length,
  });
  let nextIndex = 0;
  let stoppedEarlyReason: string | null = null;
  let fatalAbortError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) {
        stoppedEarlyReason =
          signal.reason instanceof ShutdownAbortedError
            ? 'SHUTDOWN_ABORTED'
            : 'REQUEST_ABORTED';
        if (!fatalAbortError) {
          try {
            assertNotAborted(signal);
          } catch (abortErr) {
            fatalAbortError = abortErr;
          }
        }
        return;
      }

      const currentIdx = nextIndex;
      nextIndex += 1;
      if (currentIdx >= selectedCandidates.length) {
        return;
      }

      const candidate = selectedCandidates[currentIdx]!;

      try {
        if (candidate.isCurrentHit && candidate.existingMatch && !parsed.force) {
          results[currentIdx] = {
            opportunityId: candidate.opportunityId,
            status: 'CACHE_HIT',
            match: toOpportunityMatchDto(
              candidate.existingMatch,
              currentProfileDigest,
              activeModelId,
              evalNow,
            ),
            error: null,
          };
          continue;
        }

        const preloadedSnapshot: PreloadedMatchSnapshot | undefined = candidate.opportunity
          ? {
              profile,
              currentProfileDigest,
              opportunity: candidate.opportunity,
              existingMatch: candidate.existingMatch ?? null,
            }
          : undefined;

        const recomputeResult = await recomputeUserMatchInternal(
          ownerId,
          candidate.opportunityId,
          {
            force: parsed.force,
            aiFailureMode: parsed.aiFailureMode,
            signal,
            gateway: rawOptions.gateway,
            providerBudgetCoordinator: rawOptions.providerBudgetCoordinator,
            matchingConfigVersion: rawOptions.matchingConfigVersion,
            model: rawOptions.model,
            apiKey: rawOptions.apiKey,
            baseUrl: rawOptions.baseUrl,
            now: evalNow,
          },
          db,
          serviceOptions,
          preloadedSnapshot,
        );

        results[currentIdx] = {
          opportunityId: candidate.opportunityId,
          status: recomputeResult.cacheHit ? 'CACHE_HIT' : 'EVALUATED',
          match: recomputeResult.match,
          error: null,
        };
      } catch (error) {
        if (isAbortError(error)) {
          stoppedEarlyReason =
            error instanceof ShutdownAbortedError ? 'SHUTDOWN_ABORTED' : 'REQUEST_ABORTED';
          fatalAbortError = fatalAbortError ?? error;
          return;
        }

        const safeError = serializeSafeError(error, { includeStack: false });
        const errorCode =
          error instanceof AppError ? error.code : 'MATCH_EVALUATION_FAILED';
        results[currentIdx] = {
          opportunityId: candidate.opportunityId,
          status: 'FAILED',
          match: null,
          error: {
            code: errorCode,
            message: safeError.message,
          },
        };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, selectedCandidates.length)) }, () =>
      runWorker(),
    ),
  );

  if (fatalAbortError) {
    throw fatalAbortError;
  }

  const completedResults = results.filter(
    (item): item is BatchMatchItemResult => item !== undefined,
  );
  const evaluatedCount = completedResults.filter((r) => r.status === 'EVALUATED').length;
  const cacheHitCount = completedResults.filter((r) => r.status === 'CACHE_HIT').length;
  const failedCount = completedResults.filter((r) => r.status === 'FAILED').length;

  logger.info('matching.persistence.batch_completed', {
    requestId: getCurrentRequestId(),
    userId: ownerId,
    profileId: profile.id,
    requestedLimit: parsed.limit,
    scannedCount,
    evaluatedCount,
    cacheHitCount,
    failedCount,
    stoppedEarlyReason,
  });

  return {
    profileId: profile.id,
    currentProfileDigest,
    requestedLimit: parsed.limit,
    scannedCount,
    evaluatedCount,
    cacheHitCount,
    failedCount,
    stoppedEarlyReason,
    results: completedResults,
  };
}

export interface UserMatchingStatusDto {
  hasProfile: boolean;
  profileId: string | null;
  currentProfileDigest: string | null;
  matchCounts: {
    total: number;
    current: number;
    stale: number;
    eligible: number;
    eligibilityUnknown: number;
    ineligible: number;
  };
  upcomingOpenDeadlinesCount: number;
  dueWithin14DaysCount: number;
  queue: {
    pendingFanoutCount: number;
    queuedJobsCount: number;
    runningJobsCount: number;
    failedJobsCount: number;
  };
  workerActivity: {
    status: 'ACTIVE' | 'BACKLOG_QUEUED' | 'ATTENTION_REQUIRED' | 'IDLE';
    note: string;
  };
  lastComputedAt: Date | null;
}

export async function getUserMatchingStatus(
  userId: string,
  db: PrismaClient = prisma,
  serviceOptions: MatchServiceOptions = {},
): Promise<UserMatchingStatusDto> {
  const ownerId = assertUserId(userId);
  const now = (serviceOptions.now ?? (() => new Date()))();
  const activeModelId = resolveConfiguredModelId(serviceOptions.model);
  const dueSoonCutoff = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

  const [profile, upcomingOpenDeadlinesCount, dueWithin14DaysCount] = await Promise.all([
    resolveOptionalOwnedProfileDigest(db, ownerId),
    db.opportunity.count({
      where: {
        status: 'OPEN',
        applicationDeadline: { gt: now },
      },
    }),
    db.opportunity.count({
      where: {
        status: 'OPEN',
        applicationDeadline: { gt: now, lte: dueSoonCutoff },
      },
    }),
  ]);

  if (!profile) {
    return {
      hasProfile: false,
      profileId: null,
      currentProfileDigest: null,
      matchCounts: {
        total: 0,
        current: 0,
        stale: 0,
        eligible: 0,
        eligibilityUnknown: 0,
        ineligible: 0,
      },
      upcomingOpenDeadlinesCount,
      dueWithin14DaysCount,
      queue: {
        pendingFanoutCount: 0,
        queuedJobsCount: 0,
        runningJobsCount: 0,
        failedJobsCount: 0,
      },
      workerActivity: {
        status: 'IDLE',
        note: 'No CV profile exists yet. Upload a CV to begin generating match evaluations.',
      },
      lastComputedAt: null,
    };
  }

  const currentProfileDigest = profile.contentDigest;
  const isCurrentSql = buildMatchFreshnessIsCurrentSql({
    currentProfileDigest,
    activeModelId,
    now,
  });

  const [matchAggRows, queueAggRows] = await Promise.all([
    db.$queryRaw<
      Array<{
        total: number | bigint;
        current: number | bigint;
        eligible: number | bigint;
        eligibilityUnknown: number | bigint;
        ineligible: number | bigint;
        lastComputedAt: Date | null;
      }>
    >`
      /* match:status_agg */
      SELECT
        COUNT(*)::int AS "total",
        COUNT(*) FILTER (WHERE ${isCurrentSql})::int AS "current",
        COUNT(*) FILTER (WHERE om."eligibilityStatus" = 'ELIGIBLE'::"MatchEligibilityStatus")::int AS "eligible",
        COUNT(*) FILTER (WHERE om."eligibilityStatus" = 'ELIGIBILITY_UNKNOWN'::"MatchEligibilityStatus")::int AS "eligibilityUnknown",
        COUNT(*) FILTER (WHERE om."eligibilityStatus" = 'INELIGIBLE'::"MatchEligibilityStatus")::int AS "ineligible",
        MAX(om."computedAt") AS "lastComputedAt"
      FROM "OpportunityMatch" om
      INNER JOIN "Opportunity" o ON o."id" = om."opportunityId"
      WHERE om."profileId" = ${profile.id}
    `,
    db.$queryRaw<
      Array<{
        pendingFanoutCount: number | bigint;
        queuedJobsCount: number | bigint;
        runningJobsCount: number | bigint;
        failedJobsCount: number | bigint;
      }>
    >`
      /* match:queue_agg */
      SELECT
        (
          SELECT COUNT(*)::int
          FROM "MatchFanoutRequest" f
          WHERE f."status" IN ('PENDING'::"MatchFanoutStatus", 'PROCESSING'::"MatchFanoutStatus")
            AND (
              f."targetType" = 'OPPORTUNITY'::"MatchFanoutTargetType"
              OR f."profileId" = ${profile.id}
            )
        ) AS "pendingFanoutCount",
        (
          SELECT COUNT(*)::int
          FROM "MatchRecalculationJob" j
          WHERE j."profileId" = ${profile.id}
            AND j."status" = 'QUEUED'::"MatchRecalculationJobStatus"
        ) AS "queuedJobsCount",
        (
          SELECT COUNT(*)::int
          FROM "MatchRecalculationJob" j
          WHERE j."profileId" = ${profile.id}
            AND j."status" = 'RUNNING'::"MatchRecalculationJobStatus"
        ) AS "runningJobsCount",
        (
          SELECT COUNT(*)::int
          FROM "MatchRecalculationJob" j
          WHERE j."profileId" = ${profile.id}
            AND j."status" = 'FAILED'::"MatchRecalculationJobStatus"
        ) AS "failedJobsCount"
    `,
  ]);

  const matchRow = matchAggRows[0];
  const queueRow = queueAggRows[0];

  const total = Number(matchRow?.total ?? 0);
  const current = Number(matchRow?.current ?? 0);
  const stale = Math.max(0, total - current);
  const eligible = Number(matchRow?.eligible ?? 0);
  const eligibilityUnknown = Number(matchRow?.eligibilityUnknown ?? 0);
  const ineligible = Number(matchRow?.ineligible ?? 0);
  const lastComputedAt = matchRow?.lastComputedAt
    ? new Date(matchRow.lastComputedAt)
    : null;

  const pendingFanoutCount = Number(queueRow?.pendingFanoutCount ?? 0);
  const queuedJobsCount = Number(queueRow?.queuedJobsCount ?? 0);
  const runningJobsCount = Number(queueRow?.runningJobsCount ?? 0);
  const failedJobsCount = Number(queueRow?.failedJobsCount ?? 0);

  let workerActivity: UserMatchingStatusDto['workerActivity'];
  if (runningJobsCount > 0) {
    workerActivity = {
      status: 'ACTIVE',
      note: 'Background worker has active match recalculation jobs currently running for your profile.',
    };
  } else if (queuedJobsCount > 0 || pendingFanoutCount > 0) {
    workerActivity = {
      status: 'BACKLOG_QUEUED',
      note: 'Recalculation work is queued in PostgreSQL. Active processing requires a running matching worker process, which cannot be directly observed from queue rows alone.',
    };
  } else if (failedJobsCount > 0) {
    workerActivity = {
      status: 'ATTENTION_REQUIRED',
      note: 'No queued or running jobs remain, but one or more background recalculation jobs failed. Manual recompute remains available.',
    };
  } else {
    workerActivity = {
      status: 'IDLE',
      note: 'No queued or running background recalculation jobs for your profile. Queue counts do not directly indicate whether a standalone worker process is running.',
    };
  }

  return {
    hasProfile: true,
    profileId: profile.id,
    currentProfileDigest,
    matchCounts: {
      total,
      current,
      stale,
      eligible,
      eligibilityUnknown,
      ineligible,
    },
    upcomingOpenDeadlinesCount,
    dueWithin14DaysCount,
    queue: {
      pendingFanoutCount,
      queuedJobsCount,
      runningJobsCount,
      failedJobsCount,
    },
    workerActivity,
    lastComputedAt,
  };
}

export function createMatchService(
  db: PrismaClient = prisma,
  defaultOptions: MatchServiceOptions = {},
) {
  return {
    getUserMatchingStatus: (userId: string) =>
      getUserMatchingStatus(userId, db, defaultOptions),
    listUserMatches: (userId: string, query?: Partial<ListMatchesQuery> | unknown) =>
      listUserMatches(userId, query, db, defaultOptions),
    getUserMatchForOpportunity: (userId: string, opportunityId: string) =>
      getUserMatchForOpportunity(userId, opportunityId, db, defaultOptions),
    recomputeUserMatchForOpportunity: (
      userId: string,
      opportunityId: string,
      options?: RecomputeMatchOptions,
    ) => recomputeUserMatchForOpportunity(userId, opportunityId, options, db, defaultOptions),
    recomputeDueMatchesForUser: (
      userId: string,
      options?: RecomputeBatchMatchesOptions,
    ) => recomputeDueMatchesForUser(userId, options, db, defaultOptions),
  };
}

export type MatchServiceLike = ReturnType<typeof createMatchService>;
