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
const LIST_FRESHNESS_SCAN_LIMIT = 500;

export type MatchFreshnessStatus = 'CURRENT' | 'STALE';

export type MatchStaleReason =
  | 'PROFILE_CHANGED'
  | 'OPPORTUNITY_CHANGED'
  | 'DEADLINE_PASSED'
  | 'SCORING_VERSION_CHANGED'
  | 'PROMPT_VERSION_CHANGED'
  | 'MODEL_CHANGED'
  | 'AI_FALLBACK_PENDING';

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

function resolveConfiguredModelId(explicitModel?: string): string | null {
  const candidate = explicitModel ?? process.env.NVIDIA_MODEL;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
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

function deserializePersistedVerifiedEvidence(
  raw: unknown,
  scoringVersion: string,
  eligibilityStatus: MatchEligibilityStatus,
): Omit<PersistedMatchVerifiedEvidence, 'version'> {
  if (Array.isArray(raw)) {
    const inferredStatus: HybridAiEvaluationStatus =
      scoringVersion === HYBRID_SCORING_VERSION
        ? 'EVALUATED'
        : eligibilityStatus === 'INELIGIBLE'
          ? 'SKIPPED_INELIGIBLE'
          : 'FALLBACK_DETERMINISTIC';

    return {
      deterministic: raw as VerifiedMatchEvidenceItem[],
      semanticLinks: [],
      semanticEvaluation: null,
      aiEvaluationStatus: inferredStatus,
      aiFallback: {
        used: inferredStatus === 'FALLBACK_DETERMINISTIC',
        reasonCode: null,
        failureCategory: null,
        mode: 'resilient',
      },
    };
  }

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const envelope = raw as Partial<PersistedMatchVerifiedEvidence>;
    const inferredStatus: HybridAiEvaluationStatus =
      envelope.aiEvaluationStatus ??
      (scoringVersion === HYBRID_SCORING_VERSION
        ? 'EVALUATED'
        : eligibilityStatus === 'INELIGIBLE'
          ? 'SKIPPED_INELIGIBLE'
          : 'FALLBACK_DETERMINISTIC');

    return {
      deterministic: Array.isArray(envelope.deterministic) ? envelope.deterministic : [],
      semanticLinks: Array.isArray(envelope.semanticLinks) ? envelope.semanticLinks : [],
      semanticEvaluation: envelope.semanticEvaluation ?? null,
      aiEvaluationStatus: inferredStatus,
      aiFallback: envelope.aiFallback ?? {
        used: inferredStatus === 'FALLBACK_DETERMINISTIC',
        reasonCode: null,
        failureCategory: null,
        mode: 'resilient',
      },
    };
  }

  return {
    deterministic: [],
    semanticLinks: [],
    semanticEvaluation: null,
    aiEvaluationStatus:
      scoringVersion === HYBRID_SCORING_VERSION
        ? 'EVALUATED'
        : eligibilityStatus === 'INELIGIBLE'
          ? 'SKIPPED_INELIGIBLE'
          : 'FALLBACK_DETERMINISTIC',
    aiFallback: {
      used: scoringVersion !== HYBRID_SCORING_VERSION && eligibilityStatus !== 'INELIGIBLE',
      reasonCode: null,
      failureCategory: null,
      mode: 'resilient',
    },
  };
}

export function assessMatchFreshness(input: {
  stored: Pick<
    PersistedMatchWithOpportunity,
    | 'eligibilityStatus'
    | 'scoringVersion'
    | 'promptVersion'
    | 'modelId'
    | 'profileDigest'
    | 'opportunityDigest'
    | 'verifiedEvidence'
  >;
  currentProfileDigest: string;
  currentOpportunityDigest: string;
  opportunity: Pick<PersistedOpportunity, 'status' | 'applicationDeadline'>;
  activeModelId: string | null;
  now: Date;
}): {
  freshnessStatus: MatchFreshnessStatus;
  staleReasons: MatchStaleReason[];
  parsedEvidence: Omit<PersistedMatchVerifiedEvidence, 'version'>;
} {
  const { stored, currentProfileDigest, currentOpportunityDigest, opportunity, activeModelId, now } =
    input;
  const parsedEvidence = deserializePersistedVerifiedEvidence(
    stored.verifiedEvidence,
    stored.scoringVersion,
    stored.eligibilityStatus,
  );
  const staleReasons: MatchStaleReason[] = [];

  if (stored.profileDigest !== currentProfileDigest) {
    staleReasons.push('PROFILE_CHANGED');
  }
  if (stored.opportunityDigest !== currentOpportunityDigest) {
    staleReasons.push('OPPORTUNITY_CHANGED');
  }
  if (
    stored.eligibilityStatus !== 'INELIGIBLE' &&
    opportunity.applicationDeadline !== null &&
    opportunity.applicationDeadline.getTime() <= now.getTime()
  ) {
    staleReasons.push('DEADLINE_PASSED');
  }

  if (
    stored.eligibilityStatus === 'INELIGIBLE' ||
    parsedEvidence.aiEvaluationStatus === 'SKIPPED_INELIGIBLE'
  ) {
    if (stored.scoringVersion !== DETERMINISTIC_SCORING_VERSION) {
      staleReasons.push('SCORING_VERSION_CHANGED');
    }
  } else if (parsedEvidence.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC') {
    if (parsedEvidence.aiFallback.reasonCode === 'NO_SEMANTIC_COMPONENTS_AVAILABLE') {
      if (stored.scoringVersion !== DETERMINISTIC_SCORING_VERSION) {
        staleReasons.push('SCORING_VERSION_CHANGED');
      }
    } else {
      staleReasons.push('AI_FALLBACK_PENDING');
    }
  } else {
    if (stored.scoringVersion !== HYBRID_SCORING_VERSION) {
      staleReasons.push('SCORING_VERSION_CHANGED');
    }
    if (stored.promptVersion !== SEMANTIC_PROMPT_VERSION) {
      staleReasons.push('PROMPT_VERSION_CHANGED');
    }
    if (activeModelId !== null && stored.modelId !== activeModelId) {
      staleReasons.push('MODEL_CHANGED');
    }
  }

  return {
    freshnessStatus: staleReasons.length === 0 ? 'CURRENT' : 'STALE',
    staleReasons,
    parsedEvidence,
  };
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
  const profile = await loadOwnedProfile(db, ownerId);
  const currentProfileDigest = computeProfileContentDigest(profile);

  const opportunityWhere: Prisma.OpportunityWhereInput = {
    ...(query.category ? { category: query.category } : {}),
    ...(query.workMode ? { workMode: query.workMode } : {}),
    ...(query.countryCode ? { countryCode: query.countryCode } : {}),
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

  if (query.freshnessStatus) {
    const candidates = await db.opportunityMatch.findMany({
      where,
      include: MATCH_INCLUDE,
      orderBy,
      take: LIST_FRESHNESS_SCAN_LIMIT,
    });

    const filtered = candidates
      .map((row) => toOpportunityMatchDto(row, currentProfileDigest, activeModelId, now))
      .filter((dto) => dto.freshnessStatus === query.freshnessStatus);

    const total = filtered.length;
    const skip = (query.page - 1) * query.limit;
    const items = filtered.slice(skip, skip + query.limit);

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

  const skip = (query.page - 1) * query.limit;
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
  const profile = await loadOwnedProfile(db, ownerId);
  const currentProfileDigest = computeProfileContentDigest(profile);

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

    const profile = await loadOwnedProfile(db, ownerId);
    const opportunity = await db.opportunity.findUnique({
      where: { id: targetOpportunityId },
      include: MATCH_OPPORTUNITY_INCLUDE,
    });

    if (!opportunity) {
      throw new NotFoundError('Opportunity not found.', 'OPPORTUNITY_NOT_FOUND');
    }

    const snapshotProfileDigest = computeProfileContentDigest(profile);
    const snapshotOpportunityDigest = computeOpportunityContentDigest(opportunity);

    if (!parsedBody.force && attempt === 0) {
      const existing = await db.opportunityMatch.findUnique({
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

  const selectedCandidates: Array<{ opportunityId: string; isCurrentHit: boolean }> = [];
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
      const existing = matchByOppId.get(id);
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
      selectedCandidates.push({ opportunityId: id, isCurrentHit: isCurrent });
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
        const existing = matchByOppId.get(opp.id);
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
        selectedCandidates.push({ opportunityId: opp.id, isCurrentHit: false });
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
        const recomputeResult = await recomputeUserMatchForOpportunity(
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

export function createMatchService(
  db: PrismaClient = prisma,
  defaultOptions: MatchServiceOptions = {},
) {
  return {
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
