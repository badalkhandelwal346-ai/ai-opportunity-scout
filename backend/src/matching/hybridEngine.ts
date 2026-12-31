import {
  defaultNemotronGateway,
  getNemotronErrorMetadata,
  isNemotronFallbackEligible,
  type NemotronCompletionRequest,
  type NemotronCompletionResult,
} from '../ai/nemotronGateway.js';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { ShutdownAbortedError } from '../config/shutdownCoordinator.js';
import type { MatchConfidence, MatchEligibilityStatus } from '../generated/prisma/enums.js';
import { AppError, BadGatewayError } from '../utils/appError.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import { serializeSafeError } from '../utils/redaction.js';
import { evaluateEligibility } from './eligibility.js';
import {
  assertValidExplicitModelOverride,
  canonicalizeSemanticModelId,
} from './freshness.js';
import { assertValidClock } from './normalization.js';
import { evaluateDeterministicScore } from './scoring.js';
import {
  buildSemanticMatchPrompt,
  toSemanticGatewayRequest,
  type BuiltSemanticMatchPrompt,
} from './semanticPrompt.js';
import {
  SEMANTIC_PROMPT_VERSION,
  parseSemanticModelOutput,
  type SemanticRequestBudgetReport,
  type VerifiedSemanticEvidenceLink,
  type VerifiedSemanticEvaluation,
} from './semanticTypes.js';
import {
  inspectSemanticCatalogEligibility,
  verifySemanticOutput,
} from './semanticVerifier.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  deterministicEngineInputSchema,
  type DeterministicComponentScore,
  type DeterministicComponentScoresPayload,
  type DeterministicMatchInput,
  type DeterministicMatchResult,
  type EligibilityCheckResult,
  type VerifiedMatchEvidenceItem,
} from './types.js';

export const HYBRID_SCORING_VERSION = 'm4.2.3-hybrid-v1' as const;

export const HYBRID_COMPONENT_WEIGHTS = {
  structuredSkillAlignment: 35,
  keywordOverlap: 10,
  preferenceAlignment: 15,
  lifecycleSignal: 10,
  semanticProjectExperience: 20,
  semanticDomainResearch: 10,
} as const;

export type AiFailureMode = 'resilient' | 'strict';

export interface NemotronGatewayLike {
  completeJson(request: NemotronCompletionRequest): Promise<NemotronCompletionResult>;
}

export interface HybridSemanticComponentScores {
  projectExperienceAlignment: DeterministicComponentScore;
  domainResearchAlignment: DeterministicComponentScore;
}

export interface HybridComponentScoresPayload {
  mode: 'hybrid-v1';
  structuredSkillAlignment: DeterministicComponentScore;
  keywordOverlap: DeterministicComponentScore;
  preferenceAlignment: DeterministicComponentScore;
  lifecycleSignal: DeterministicComponentScore;
  semanticAlignment: HybridSemanticComponentScores;
  activeWeightTotal: number;
}

export type HybridAiEvaluationStatus =
  | 'EVALUATED'
  | 'SKIPPED_INELIGIBLE'
  | 'FALLBACK_DETERMINISTIC';

export interface HybridFallbackMetadata {
  used: boolean;
  reasonCode: string | null;
  failureCategory: string | null;
  mode: AiFailureMode;
}

export interface HybridMatchInput extends DeterministicMatchInput {
  aiFailureMode?: AiFailureMode;
  gateway?: NemotronGatewayLike;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  attemptTimeoutMs?: number;
  maxRetries?: number;
  logger?: StructuredLogger;
}

export interface HybridMatchResult {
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
  verifiedEvidence: VerifiedMatchEvidenceItem[];
  verifiedSemanticEvidence: VerifiedSemanticEvidenceLink[];
  semanticEvaluation: VerifiedSemanticEvaluation | null;
  scoringVersion: typeof HYBRID_SCORING_VERSION | typeof DETERMINISTIC_SCORING_VERSION;
  promptVersion: typeof SEMANTIC_PROMPT_VERSION | null;
  modelId: string | null;
  profileDigest: string;
  opportunityDigest: string;
  aiEvaluationStatus: HybridAiEvaluationStatus;
  aiFallback: HybridFallbackMetadata;
  requestBudget: SemanticRequestBudgetReport | null;
}

function createCancellationError(signal?: AbortSignal): AppError {
  if (signal?.reason instanceof ShutdownAbortedError) {
    return signal.reason;
  }
  if (signal?.reason instanceof AppError && signal.reason.code === 'SHUTDOWN_ABORTED') {
    return signal.reason;
  }
  return new AppError('Hybrid match evaluation was cancelled.', 499, 'REQUEST_ABORTED');
}

function isAbortLikeError(error: unknown): boolean {
  if (error instanceof ShutdownAbortedError) {
    return true;
  }
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown };
  return (
    candidate.code === 'SHUTDOWN_ABORTED' ||
    candidate.code === 'REQUEST_ABORTED' ||
    candidate.name === 'AbortError'
  );
}

function isNonFallbackableLocalOrConfigError(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'ZodError') {
    return true;
  }
  if (error instanceof AppError) {
    if (
      error.code === 'LOCAL_REQUEST_INVALID' ||
      error.code === 'LOCAL_BUDGET_CONFIG_INVALID' ||
      error.code === 'LOCAL_BUDGET_EXCEEDED' ||
      error.code === 'SHUTDOWN_ABORTED' ||
      error.code === 'REQUEST_ABORTED'
    ) {
      return true;
    }
  }
  const meta = getNemotronErrorMetadata(error);
  if (
    meta &&
    (meta.origin === 'local' ||
      meta.origin === 'provider_config' ||
      meta.origin === 'cancelled')
  ) {
    return true;
  }
  return false;
}

function extractFallbackFailureDetails(error: unknown): {
  reasonCode: string;
  failureCategory: string;
} {
  const meta = getNemotronErrorMetadata(error);
  const code =
    error instanceof AppError && error.code
      ? error.code
      : 'AI_SEMANTIC_EVALUATION_FAILED';
  const category = meta?.failureCategory ?? 'semantic_unavailable';
  return {
    reasonCode: code,
    failureCategory: category,
  };
}

function projectDeterministicScoreWithHybridWeight(
  component: DeterministicComponentScore,
  weight: number,
): DeterministicComponentScore {
  return {
    score:
      component.status === 'EVALUATED' &&
      component.score !== null &&
      Number.isFinite(component.score)
        ? Math.max(0, Math.min(100, Math.round(component.score)))
        : null,
    weight,
    status: component.status,
    rationale: component.rationale,
  };
}

function projectSemanticComponentScore(
  component: VerifiedSemanticEvaluation['projectExperienceAlignment'],
  weight: number,
  fallbackUnavailableRationale: string,
): DeterministicComponentScore {
  if (
    component.status !== 'EVALUATED' ||
    component.score === null ||
    !Number.isFinite(component.score)
  ) {
    return {
      score: null,
      weight,
      status: 'UNAVAILABLE',
      rationale: component.catalogEligible
        ? 'Semantic citations failed verification; component excluded from active weight.'
        : fallbackUnavailableRationale,
    };
  }

  return {
    score: Math.max(0, Math.min(100, Math.round(component.score))),
    weight,
    status: 'EVALUATED',
    rationale:
      component.rationale ?? 'Verified semantic evaluation grounded in profile and opportunity citations.',
  };
}

function dedupeStatements(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function buildDeterministicResultObject(params: {
  deterministic: DeterministicMatchResult;
  aiEvaluationStatus: HybridAiEvaluationStatus;
  aiFallback: HybridFallbackMetadata;
  requestBudget: SemanticRequestBudgetReport | null;
  explanationSuffix?: string;
}): HybridMatchResult {
  const { deterministic, aiEvaluationStatus, aiFallback, requestBudget, explanationSuffix } =
    params;

  return {
    eligibilityStatus: deterministic.eligibilityStatus,
    eligibilityChecks: deterministic.eligibilityChecks,
    overallScore: deterministic.overallScore,
    componentScores: deterministic.componentScores,
    confidence: deterministic.confidence,
    evidenceCoverage: deterministic.evidenceCoverage,
    matchingSkills: deterministic.matchingSkills,
    missingSkills: deterministic.missingSkills,
    strengths: deterministic.strengths,
    weaknesses: deterministic.weaknesses,
    explanation: explanationSuffix
      ? `${deterministic.explanation} ${explanationSuffix}`
      : deterministic.explanation,
    verifiedEvidence: deterministic.verifiedEvidence,
    verifiedSemanticEvidence: [],
    semanticEvaluation: null,
    scoringVersion: DETERMINISTIC_SCORING_VERSION,
    promptVersion: null,
    modelId: null,
    profileDigest: deterministic.profileDigest,
    opportunityDigest: deterministic.opportunityDigest,
    aiEvaluationStatus,
    aiFallback,
    requestBudget,
  };
}

/**
 * Evaluates a normalized Profile and Opportunity using the complete M4.2.3.3 hybrid matching
 * pipeline:
 * 1. Validates inputs and injected `now: Date`.
 * 2. Executes Stage A deterministic eligibility (`evaluateEligibility`); short-circuits
 *    `INELIGIBLE` immediately with zero gateway calls.
 * 3. Evaluates Stage B deterministic scoring (`M4.2.2`) so coverage, confidence, skills,
 *    and fallback values preserve exact deterministic invariants.
 * 4. Builds PII-scrubbed evidence catalogs and a budget-bounded prompt (`semanticPrompt`).
 * 5. Invokes `NemotronGateway.completeJson`, strictly validates JSON output, and verifies
 *    two-sided citation grounding (`verifySemanticOutput`).
 * 6. Combines evaluated deterministic + semantic components (`35/10/15/10/20/10`) using
 *    active-weight renormalization, or falls back deterministically in `'resilient'` mode.
 */
export async function evaluateHybridMatch(
  input: HybridMatchInput,
): Promise<HybridMatchResult> {
  const validNow = assertValidClock(input?.now);
  deterministicEngineInputSchema.parse(input);

  const aiFailureMode: AiFailureMode = input.aiFailureMode ?? 'resilient';
  if (aiFailureMode !== 'resilient' && aiFailureMode !== 'strict') {
    throw new AppError(
      `Invalid aiFailureMode "${String(aiFailureMode)}": expected "resilient" or "strict".`,
      400,
      'LOCAL_REQUEST_INVALID',
    );
  }

  const resolvedExplicitModel =
    input.model !== undefined
      ? assertValidExplicitModelOverride(input.model, 'hybrid matching model')
      : undefined;

  if (input.signal?.aborted) {
    throw createCancellationError(input.signal);
  }

  const logger = input.logger ?? defaultApiLogger;
  const gateway = input.gateway ?? defaultNemotronGateway;

  const profileDigest =
    input.profileDigest ?? computeProfileContentDigest(input.profile);
  const opportunityDigest =
    input.opportunityDigest ?? computeOpportunityContentDigest(input.opportunity);

  const eligibility = evaluateEligibility({
    profile: input.profile,
    opportunity: input.opportunity,
    now: validNow,
  });

  const detScoring = evaluateDeterministicScore(
    input.profile,
    input.opportunity,
    eligibility,
  );

  const deterministic: DeterministicMatchResult = {
    eligibilityStatus: eligibility.eligibilityStatus,
    eligibilityChecks: eligibility.checks,
    overallScore: detScoring.overallScore,
    componentScores: detScoring.componentScores,
    confidence: detScoring.confidence,
    evidenceCoverage: detScoring.evidenceCoverage,
    matchingSkills: detScoring.matchingSkills,
    missingSkills: detScoring.missingSkills,
    strengths: detScoring.strengths,
    weaknesses: detScoring.weaknesses,
    explanation: detScoring.explanation,
    verifiedEvidence: detScoring.verifiedEvidence,
    scoringVersion: DETERMINISTIC_SCORING_VERSION,
    promptVersion: null,
    modelId: null,
    profileDigest,
    opportunityDigest,
  };

  // Stage A gate: INELIGIBLE must never construct semantic catalogs or call Nemotron.
  if (deterministic.eligibilityStatus === 'INELIGIBLE') {
    return buildDeterministicResultObject({
      deterministic,
      aiEvaluationStatus: 'SKIPPED_INELIGIBLE',
      aiFallback: {
        used: false,
        reasonCode: 'STAGE_A_INELIGIBLE',
        failureCategory: null,
        mode: aiFailureMode,
      },
      requestBudget: null,
    });
  }

  const unmatchedDegreeRequirements =
    eligibility.degreeDiagnostics.hasOpportunityDegreeRequirements &&
    !eligibility.degreeDiagnostics.hasDegreeTokenOverlap
      ? [
          ...eligibility.degreeDiagnostics.opportunityMappedDegrees,
          ...eligibility.degreeDiagnostics.opportunityUnmappedDegrees,
        ]
      : undefined;

  // Build prompt & enforce local request/catalog budgets BEFORE dispatching to gateway.
  // Any LOCAL_BUDGET_* error fails loudly in both resilient and strict modes.
  const builtPrompt: BuiltSemanticMatchPrompt = buildSemanticMatchPrompt(
    {
      profile: input.profile,
      opportunity: input.opportunity,
      deterministicContext: {
        matchingSkills: deterministic.matchingSkills,
        missingSkills: deterministic.missingSkills,
        matchedDegreeLevels: eligibility.degreeDiagnostics.matchingDegrees,
        unmatchedDegreeRequirements,
        graduationYearMatched: eligibility.graduationYearDiagnostics.hasExactYearMatch,
      },
    },
    resolvedExplicitModel !== undefined ? { model: resolvedExplicitModel } : {},
  );

  // Sparse / truncated catalogs with zero eligible evidence for BOTH semantic components
  // must return deterministic M4.2.2 scoring immediately with zero unnecessary gateway requests
  // and must not fail in strict mode.
  const catalogEligibility = inspectSemanticCatalogEligibility(builtPrompt.catalog);
  if (!catalogEligibility.anyEligible) {
    logger.info('matching.hybrid.skipped_no_semantic_evidence', {
      requestId: getCurrentRequestId(),
      scoringVersion: DETERMINISTIC_SCORING_VERSION,
      eligibilityStatus: deterministic.eligibilityStatus,
      profileDigest,
      opportunityDigest,
    });

    return buildDeterministicResultObject({
      deterministic,
      aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
      aiFallback: {
        used: true,
        reasonCode: 'NO_SEMANTIC_COMPONENTS_AVAILABLE',
        failureCategory: 'semantic_unavailable',
        mode: aiFailureMode,
      },
      requestBudget: builtPrompt.budgetReport,
      explanationSuffix:
        'Insufficient catalog-eligible semantic evidence; deterministic M4.2.2 score returned.',
    });
  }

  let completion: NemotronCompletionResult;
  let verifiedSemantic: VerifiedSemanticEvaluation;

  try {
    const gatewayRequest = toSemanticGatewayRequest(builtPrompt, {
      ...(resolvedExplicitModel !== undefined ? { model: resolvedExplicitModel } : {}),
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.attemptTimeoutMs !== undefined
        ? { attemptTimeoutMs: input.attemptTimeoutMs }
        : {}),
      ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
    });

    try {
      // Disable hidden reasoning/thinking tokens for Nemotron semantic scoring so bounded
      // JSON evaluations complete in a few seconds instead of exhausting attempt timeouts.
      completion = await gateway.completeJson({
        ...gatewayRequest,
        reasoningEffort: undefined,
        chatTemplateKwargs: { enable_thinking: false },
      });
    } catch (gatewayErr) {
      if (
        gatewayErr instanceof BadGatewayError &&
        gatewayErr.code === 'AI_UNSUPPORTED_PARAMETER'
      ) {
        completion = await gateway.completeJson(gatewayRequest);
      } else {
        throw gatewayErr;
      }
    }
    const parsedOutput = parseSemanticModelOutput(completion.content);
    verifiedSemantic = verifySemanticOutput(parsedOutput, builtPrompt.catalog);
  } catch (error) {
    // External caller or shutdown cancellation always propagates cleanly in both modes.
    if (input.signal?.aborted || isAbortLikeError(error)) {
      if (input.signal?.aborted && !(error instanceof ShutdownAbortedError)) {
        throw createCancellationError(input.signal);
      }
      throw error;
    }

    // Local validation/budget failures and provider config/auth errors must never fall back silently.
    if (isNonFallbackableLocalOrConfigError(error) || !isNemotronFallbackEligible(error)) {
      throw error;
    }

    if (aiFailureMode === 'strict') {
      throw error;
    }

    const { reasonCode, failureCategory } = extractFallbackFailureDetails(error);
    logger.warn('matching.hybrid.fallback', {
      requestId: getCurrentRequestId(),
      scoringVersion: DETERMINISTIC_SCORING_VERSION,
      eligibilityStatus: deterministic.eligibilityStatus,
      reasonCode,
      failureCategory,
      profileDigest,
      opportunityDigest,
      error: serializeSafeError(error, { includeStack: false }),
    });

    return buildDeterministicResultObject({
      deterministic,
      aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
      aiFallback: {
        used: true,
        reasonCode,
        failureCategory,
        mode: aiFailureMode,
      },
      requestBudget: builtPrompt.budgetReport,
      explanationSuffix: `Semantic evaluation unavailable (${reasonCode}); deterministic M4.2.2 score returned.`,
    });
  }

  const projectSemanticComponent = projectSemanticComponentScore(
    verifiedSemantic.projectExperienceAlignment,
    HYBRID_COMPONENT_WEIGHTS.semanticProjectExperience,
    'No eligible project, experience, or demonstrated-skill evidence available for semantic evaluation.',
  );
  const domainSemanticComponent = projectSemanticComponentScore(
    verifiedSemantic.domainResearchAlignment,
    HYBRID_COMPONENT_WEIGHTS.semanticDomainResearch,
    'No eligible research, education, project, or experience evidence available for domain evaluation.',
  );

  // If BOTH semantic components are unavailable after verification, return exact M4.2.2 deterministic scoring.
  if (
    projectSemanticComponent.status === 'UNAVAILABLE' &&
    domainSemanticComponent.status === 'UNAVAILABLE'
  ) {
    logger.info('matching.hybrid.fallback_no_semantic_components', {
      requestId: getCurrentRequestId(),
      scoringVersion: DETERMINISTIC_SCORING_VERSION,
      eligibilityStatus: deterministic.eligibilityStatus,
      profileDigest,
      opportunityDigest,
    });

    return buildDeterministicResultObject({
      deterministic,
      aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
      aiFallback: {
        used: true,
        reasonCode: 'NO_SEMANTIC_COMPONENTS_AVAILABLE',
        failureCategory: 'semantic_unavailable',
        mode: aiFailureMode,
      },
      requestBudget: builtPrompt.budgetReport,
      explanationSuffix:
        'Semantic components unavailable after evidence verification; deterministic M4.2.2 score returned.',
    });
  }

  const detScores = deterministic.componentScores!;
  const hybridComponents: HybridComponentScoresPayload = {
    mode: 'hybrid-v1',
    structuredSkillAlignment: projectDeterministicScoreWithHybridWeight(
      detScores.structuredSkillAlignment,
      HYBRID_COMPONENT_WEIGHTS.structuredSkillAlignment,
    ),
    keywordOverlap: projectDeterministicScoreWithHybridWeight(
      detScores.keywordOverlap,
      HYBRID_COMPONENT_WEIGHTS.keywordOverlap,
    ),
    preferenceAlignment: projectDeterministicScoreWithHybridWeight(
      detScores.preferenceAlignment,
      HYBRID_COMPONENT_WEIGHTS.preferenceAlignment,
    ),
    lifecycleSignal: projectDeterministicScoreWithHybridWeight(
      detScores.lifecycleSignal,
      HYBRID_COMPONENT_WEIGHTS.lifecycleSignal,
    ),
    semanticAlignment: {
      projectExperienceAlignment: projectSemanticComponent,
      domainResearchAlignment: domainSemanticComponent,
    },
    activeWeightTotal: 0,
  };

  const weightedComponents: DeterministicComponentScore[] = [
    hybridComponents.structuredSkillAlignment,
    hybridComponents.keywordOverlap,
    hybridComponents.preferenceAlignment,
    hybridComponents.lifecycleSignal,
    hybridComponents.semanticAlignment.projectExperienceAlignment,
    hybridComponents.semanticAlignment.domainResearchAlignment,
  ];

  let activeWeightTotal = 0;
  let weightedSum = 0;

  for (const component of weightedComponents) {
    if (
      component.status === 'EVALUATED' &&
      component.score !== null &&
      Number.isFinite(component.score)
    ) {
      activeWeightTotal += component.weight;
      weightedSum += component.score * component.weight;
    }
  }

  hybridComponents.activeWeightTotal = activeWeightTotal;

  const overallScore =
    activeWeightTotal > 0 && Number.isFinite(weightedSum)
      ? Math.max(0, Math.min(100, Math.round(weightedSum / activeWeightTotal)))
      : 0;

  const strengths = dedupeStatements([
    ...deterministic.strengths,
    ...verifiedSemantic.strengths.map((s) => s.statement),
  ]);
  const weaknesses = dedupeStatements([
    ...deterministic.weaknesses,
    ...verifiedSemantic.weaknesses.map((w) => w.statement),
  ]);

  const evaluatedSemanticLabels: string[] = [];
  if (projectSemanticComponent.status === 'EVALUATED') {
    evaluatedSemanticLabels.push('project/experience');
  }
  if (domainSemanticComponent.status === 'EVALUATED') {
    evaluatedSemanticLabels.push('domain/research');
  }

  const unknownCount = deterministic.eligibilityChecks.filter(
    (c) => c.outcome === 'UNKNOWN',
  ).length;
  const explanation = `Hybrid score ${overallScore}/100 (${deterministic.confidence} confidence, ${Math.round(deterministic.evidenceCoverage * 100)}% observed evidence coverage). Eligibility is ${deterministic.eligibilityStatus} with ${unknownCount} unresolved checks; verified semantic alignment evaluated ${evaluatedSemanticLabels.join(' & ')}.`;

  return {
    eligibilityStatus: deterministic.eligibilityStatus,
    eligibilityChecks: deterministic.eligibilityChecks,
    overallScore,
    componentScores: hybridComponents,
    confidence: deterministic.confidence,
    evidenceCoverage: deterministic.evidenceCoverage,
    matchingSkills: deterministic.matchingSkills,
    missingSkills: deterministic.missingSkills,
    strengths,
    weaknesses,
    explanation,
    verifiedEvidence: deterministic.verifiedEvidence,
    verifiedSemanticEvidence: verifiedSemantic.verifiedEvidenceLinks,
    semanticEvaluation: verifiedSemantic,
    scoringVersion: HYBRID_SCORING_VERSION,
    promptVersion: SEMANTIC_PROMPT_VERSION,
    modelId: canonicalizeSemanticModelId(completion.model),
    profileDigest,
    opportunityDigest,
    aiEvaluationStatus: 'EVALUATED',
    aiFallback: {
      used: false,
      reasonCode: null,
      failureCategory: null,
      mode: aiFailureMode,
    },
    requestBudget: builtPrompt.budgetReport,
  };
}
