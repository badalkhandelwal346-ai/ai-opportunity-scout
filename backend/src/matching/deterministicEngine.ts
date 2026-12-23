import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import { evaluateEligibility } from './eligibility.js';
import { assertValidClock } from './normalization.js';
import { evaluateDeterministicScore } from './scoring.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  deterministicEngineInputSchema,
  type DeterministicMatchInput,
  type DeterministicMatchResult,
} from './types.js';

/**
 * Evaluates a normalized Profile and Opportunity using strictly deterministic Stage A
 * eligibility rules and Stage B lexical/preference/lifecycle scoring.
 *
 * Input contract:
 * - `now` must be a valid Date instance (throws TypeError otherwise).
 * - Structural payload is validated via `deterministicEngineInputSchema`.
 * - `opportunity.applicationDeadline` accepts `Date | string | null | undefined`; both
 *   invalid Date instances and unparseable date strings resolve uniformly in Stage A to
 *   `outcome: 'UNKNOWN'` with `reasonCode: 'DEADLINE_INVALID'`.
 *
 * Pure function: zero database, network, LLM, or wall-clock side effects.
 */
export function evaluateDeterministicMatch(
  input: DeterministicMatchInput,
): DeterministicMatchResult {
  const validNow = assertValidClock(input?.now);
  deterministicEngineInputSchema.parse(input);

  const profileDigest =
    input.profileDigest ?? computeProfileContentDigest(input.profile);
  const opportunityDigest =
    input.opportunityDigest ?? computeOpportunityContentDigest(input.opportunity);

  const eligibility = evaluateEligibility({
    profile: input.profile,
    opportunity: input.opportunity,
    now: validNow,
  });

  const scoring = evaluateDeterministicScore(
    input.profile,
    input.opportunity,
    eligibility,
  );

  return {
    eligibilityStatus: eligibility.eligibilityStatus,
    eligibilityChecks: eligibility.checks,
    overallScore: scoring.overallScore,
    componentScores: scoring.componentScores,
    confidence: scoring.confidence,
    evidenceCoverage: scoring.evidenceCoverage,
    matchingSkills: scoring.matchingSkills,
    missingSkills: scoring.missingSkills,
    strengths: scoring.strengths,
    weaknesses: scoring.weaknesses,
    explanation: scoring.explanation,
    verifiedEvidence: scoring.verifiedEvidence,
    scoringVersion: DETERMINISTIC_SCORING_VERSION,
    promptVersion: null,
    modelId: null,
    profileDigest,
    opportunityDigest,
  };
}
