import { Prisma } from '../generated/prisma/client.js';
import type {
  MatchAiEvaluationStatus,
  MatchEligibilityStatus,
} from '../generated/prisma/enums.js';
import type { HybridAiEvaluationStatus, HybridMatchResult } from './hybridEngine.js';
import { DETERMINISTIC_SCORING_VERSION, HYBRID_SCORING_VERSION } from './index.js';

export interface PersistedMatchVerifiedEvidence {
  version: 1;
  deterministic: HybridMatchResult['verifiedEvidence'];
  semanticLinks: HybridMatchResult['verifiedSemanticEvidence'];
  semanticEvaluation: HybridMatchResult['semanticEvaluation'];
  aiEvaluationStatus: HybridAiEvaluationStatus;
  aiFallback: HybridMatchResult['aiFallback'];
}

export function toPrismaJsonValue(payload: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue;
}

export function toNullablePrismaJsonValue(
  payload: unknown,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (payload === null || payload === undefined) {
    return Prisma.DbNull;
  }
  return toPrismaJsonValue(payload);
}

export function serializePersistedVerifiedEvidence(
  result: HybridMatchResult,
): PersistedMatchVerifiedEvidence {
  return {
    version: 1,
    deterministic: result.verifiedEvidence,
    semanticLinks: result.verifiedSemanticEvidence,
    semanticEvaluation: result.semanticEvaluation,
    aiEvaluationStatus: result.aiEvaluationStatus,
    aiFallback: result.aiFallback,
  };
}

export function buildOpportunityMatchWritePayload(input: {
  result: HybridMatchResult;
  profileDigest: string;
  opportunityDigest: string;
  matchingConfigVersion: string;
  computedAt: Date;
}) {
  const serializedEvidence = serializePersistedVerifiedEvidence(input.result);

  return {
    eligibilityStatus: input.result.eligibilityStatus,
    eligibilityChecks: toPrismaJsonValue(input.result.eligibilityChecks),
    overallScore: input.result.overallScore,
    componentScores: toNullablePrismaJsonValue(input.result.componentScores),
    confidence: input.result.confidence,
    evidenceCoverage: input.result.evidenceCoverage,
    matchingSkills: [...input.result.matchingSkills],
    missingSkills: [...input.result.missingSkills],
    strengths: [...input.result.strengths],
    weaknesses: [...input.result.weaknesses],
    explanation: input.result.explanation,
    verifiedEvidence: toPrismaJsonValue(serializedEvidence),
    scoringVersion: input.result.scoringVersion,
    promptVersion: input.result.promptVersion,
    modelId: input.result.modelId,
    matchingConfigVersion: input.matchingConfigVersion,
    aiEvaluationStatus: input.result.aiEvaluationStatus as MatchAiEvaluationStatus,
    profileDigest: input.profileDigest,
    opportunityDigest: input.opportunityDigest,
    computedAt: input.computedAt,
  };
}

/**
 * Exact non-overwrite invariant shared across M4.3 interactive persistence, M4.4 `J6`, and `J9`:
 * A deterministic fallback evaluation must NEVER overwrite an existing `OpportunityMatch` that
 * already represents a current, authoritative hybrid (`EVALUATED`) or deterministic (`INELIGIBLE`)
 * match for the exact locked profile/opportunity digests and `matchingConfigVersion`.
 *
 * `computedAt` is purely observational and never participates in precedence decisions.
 */
export function isExistingMatchProtectedFromFallbackOverwrite(input: {
  existing: {
    profileDigest: string;
    opportunityDigest: string;
    matchingConfigVersion?: string | null;
    scoringVersion: string;
    aiEvaluationStatus?: MatchAiEvaluationStatus | HybridAiEvaluationStatus | null;
    eligibilityStatus: MatchEligibilityStatus;
    verifiedEvidence?: unknown;
  };
  freshProfileDigest: string;
  freshOpportunityDigest: string;
  matchingConfigVersion: string;
  opportunityApplicationDeadline: Date | null;
  referenceClockMs: number;
}): boolean {
  const { existing } = input;

  if (existing.profileDigest !== input.freshProfileDigest) {
    return false;
  }
  if (existing.opportunityDigest !== input.freshOpportunityDigest) {
    return false;
  }
  if ((existing.matchingConfigVersion ?? input.matchingConfigVersion) !== input.matchingConfigVersion) {
    return false;
  }

  const evidenceObj =
    existing.verifiedEvidence &&
    typeof existing.verifiedEvidence === 'object' &&
    !Array.isArray(existing.verifiedEvidence)
      ? (existing.verifiedEvidence as Partial<PersistedMatchVerifiedEvidence>)
      : null;

  const effectiveAiStatus: HybridAiEvaluationStatus =
    (existing.aiEvaluationStatus as HybridAiEvaluationStatus | null | undefined) ??
    evidenceObj?.aiEvaluationStatus ??
    (existing.scoringVersion === HYBRID_SCORING_VERSION
      ? 'EVALUATED'
      : existing.eligibilityStatus === 'INELIGIBLE'
        ? 'SKIPPED_INELIGIBLE'
        : 'FALLBACK_DETERMINISTIC');

  const isAuthoritativeHybrid =
    existing.scoringVersion === HYBRID_SCORING_VERSION && effectiveAiStatus === 'EVALUATED';
  const isAuthoritativeIneligible =
    existing.eligibilityStatus === 'INELIGIBLE' &&
    existing.scoringVersion === DETERMINISTIC_SCORING_VERSION;

  if (!isAuthoritativeHybrid && !isAuthoritativeIneligible) {
    return false;
  }

  if (
    existing.eligibilityStatus !== 'INELIGIBLE' &&
    input.opportunityApplicationDeadline !== null &&
    input.opportunityApplicationDeadline.getTime() <= input.referenceClockMs
  ) {
    return false;
  }

  return true;
}

export async function lockMatchingPairParentsAndMatchInTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  profileId: string,
  opportunityId: string,
  fallbackNow: Date,
): Promise<{ dbNowMs: number }> {
  await tx.$queryRaw`
    SELECT "id" FROM "Profile" WHERE "id" = ${profileId} FOR NO KEY UPDATE
  `;
  await tx.$queryRaw`
    SELECT "id" FROM "Opportunity" WHERE "id" = ${opportunityId} FOR NO KEY UPDATE
  `;
  const clockRows = await tx.$queryRaw<Array<{ dbNow: Date | string }>>`
    SELECT clock_timestamp() AS "dbNow"
  `;
  const rawDbNow = clockRows[0]?.dbNow;
  const dbNowMs = rawDbNow
    ? rawDbNow instanceof Date
      ? rawDbNow.getTime()
      : new Date(rawDbNow).getTime()
    : fallbackNow.getTime();
  return { dbNowMs };
}

export async function lockOpportunityMatchRowForUpdateInTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  profileId: string,
  opportunityId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id"
    FROM "OpportunityMatch"
    WHERE "profileId" = ${profileId}
      AND "opportunityId" = ${opportunityId}
    FOR UPDATE
  `;
}
