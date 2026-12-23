export { evaluateDeterministicMatch } from './deterministicEngine.js';
export { evaluateEligibility } from './eligibility.js';
export {
  GENERIC_STOP_TERMS,
  assertValidClock,
  canonicalizeDegreeToken,
  canonicalizeSkill,
  containsCanonicalTermInText,
  normalizeKeywordTerm,
} from './normalization.js';
export { evaluateDeterministicScore } from './scoring.js';
export {
  DETERMINISTIC_COMPONENT_WEIGHTS,
  DETERMINISTIC_SCORING_VERSION,
  KEYWORD_OVERLAP_DESCRIPTION_WEIGHT,
  KEYWORD_OVERLAP_SATURATION_TARGET,
  KEYWORD_OVERLAP_TITLE_WEIGHT,
  deterministicEngineInputSchema,
  type CanonicalDegreeToken,
  type DegreeDiagnostics,
  type DeterministicComponentScore,
  type DeterministicComponentScoresPayload,
  type DeterministicComponentStatus,
  type DeterministicMatchInput,
  type DeterministicMatchResult,
  type EligibilityCheckResult,
  type EligibilityCheckRule,
  type EligibilityEvaluationResult,
  type GraduationYearDiagnostics,
  type RuleCheckOutcome,
  type VerifiedMatchEvidenceItem,
  type VerifiedMatchEvidenceKind,
} from './types.js';
