import type {
  MatchAiEvaluationStatus,
  MatchEligibilityStatus,
  OpportunityStatus,
} from '../generated/prisma/enums.js';
import { AppError } from '../utils/appError.js';
import {
  HYBRID_SCORING_VERSION,
  type HybridAiEvaluationStatus,
} from './hybridEngine.js';
import type { PersistedMatchVerifiedEvidence } from './matchPersistenceHelper.js';
import { SEMANTIC_PROMPT_VERSION } from './semanticTypes.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  type VerifiedMatchEvidenceItem,
} from './types.js';

export type MatchFreshnessStatus = 'CURRENT' | 'STALE';

export type MatchStaleReason =
  | 'PROFILE_CHANGED'
  | 'OPPORTUNITY_CHANGED'
  | 'DEADLINE_PASSED'
  | 'SCORING_VERSION_CHANGED'
  | 'PROMPT_VERSION_CHANGED'
  | 'MODEL_CHANGED'
  | 'AI_FALLBACK_PENDING';

export const VERIFIED_PROVIDER_MODEL_ALIASES: Readonly<Record<string, string>> = {
  // NVIDIA NIM echoes this internal serving deployment ID in chat-completion envelopes
  // when invoked with the official public model `nvidia/nemotron-3.5-super-vl-120b-a12b`.
  'private/nvidia/nemotron-3.5-super-120b-a12b': 'nvidia/nemotron-3.5-super-vl-120b-a12b',
};

export function canonicalizeSemanticModelId(
  modelId: string | null | undefined,
): string | null {
  const trimmed = modelId?.trim();
  if (!trimmed) {
    return null;
  }
  return VERIFIED_PROVIDER_MODEL_ALIASES[trimmed] ?? trimmed;
}

export function getEquivalentSemanticModelIds(
  modelId: string | null | undefined,
): string[] {
  const canonical = canonicalizeSemanticModelId(modelId);
  if (!canonical) {
    return [];
  }
  const equivalent = new Set<string>([canonical]);
  for (const [alias, target] of Object.entries(VERIFIED_PROVIDER_MODEL_ALIASES)) {
    if (target === canonical) {
      equivalent.add(alias);
    }
  }
  return Array.from(equivalent);
}

export function areSemanticModelIdsEquivalent(
  storedModelId: string | null | undefined,
  activeModelId: string | null | undefined,
): boolean {
  const canonicalStored = canonicalizeSemanticModelId(storedModelId);
  const canonicalActive = canonicalizeSemanticModelId(activeModelId);
  return (
    canonicalStored !== null &&
    canonicalActive !== null &&
    canonicalStored === canonicalActive
  );
}

export function assertValidExplicitModelOverride(
  explicitModel: string,
  context = 'model',
): string {
  if (typeof explicitModel !== 'string') {
    throw new AppError(
      `Invalid ${context}: expected a non-empty model string.`,
      400,
      'LOCAL_REQUEST_INVALID',
    );
  }
  const canonical = canonicalizeSemanticModelId(explicitModel);
  if (!canonical) {
    throw new AppError(
      `Invalid ${context}: model identifier must not be empty or whitespace.`,
      400,
      'LOCAL_REQUEST_INVALID',
    );
  }
  return canonical;
}

/**
 * Resolves the configured semantic model ID:
 * - When `explicitModel` is omitted (`undefined`), reads and canonicalizes `NVIDIA_MODEL`
 *   (returning `null` only if `NVIDIA_MODEL` is unset in read-only/unconfigured test envs).
 * - When `explicitModel` is supplied, validates it as a non-empty string (`null`, `""`, and
 *   whitespace-only values throw `LOCAL_REQUEST_INVALID`) and canonicalizes it.
 */
export function resolveConfiguredModelId(explicitModel?: string): string | null {
  if (explicitModel !== undefined) {
    return assertValidExplicitModelOverride(explicitModel, 'model');
  }
  return canonicalizeSemanticModelId(process.env.NVIDIA_MODEL);
}

/**
 * Resolves a mandatory executable model identity for worker execution and hybrid evaluation.
 * Rejects invalid explicit overrides and missing `NVIDIA_MODEL` with `LOCAL_REQUEST_INVALID`.
 */
export function resolveExecutableModelId(explicitModel?: string): string {
  const resolved = resolveConfiguredModelId(explicitModel);
  if (!resolved) {
    throw new AppError(
      'NVIDIA_MODEL must be configured before executing semantic matching.',
      400,
      'LOCAL_REQUEST_INVALID',
    );
  }
  return resolved;
}

export function deserializePersistedVerifiedEvidence(
  raw: unknown,
  scoringVersion: string,
  eligibilityStatus: MatchEligibilityStatus,
  persistedAiStatus?: MatchAiEvaluationStatus | null,
): Omit<PersistedMatchVerifiedEvidence, 'version'> {
  if (Array.isArray(raw)) {
    const inferredStatus: HybridAiEvaluationStatus =
      (persistedAiStatus as HybridAiEvaluationStatus | null | undefined) ??
      (scoringVersion === HYBRID_SCORING_VERSION
        ? 'EVALUATED'
        : eligibilityStatus === 'INELIGIBLE'
          ? 'SKIPPED_INELIGIBLE'
          : 'FALLBACK_DETERMINISTIC');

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
      (persistedAiStatus as HybridAiEvaluationStatus | null | undefined) ??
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

  const fallbackStatus: HybridAiEvaluationStatus =
    (persistedAiStatus as HybridAiEvaluationStatus | null | undefined) ??
    (scoringVersion === HYBRID_SCORING_VERSION
      ? 'EVALUATED'
      : eligibilityStatus === 'INELIGIBLE'
        ? 'SKIPPED_INELIGIBLE'
        : 'FALLBACK_DETERMINISTIC');

  return {
    deterministic: [],
    semanticLinks: [],
    semanticEvaluation: null,
    aiEvaluationStatus: fallbackStatus,
    aiFallback: {
      used: fallbackStatus === 'FALLBACK_DETERMINISTIC',
      reasonCode: null,
      failureCategory: null,
      mode: 'resilient',
    },
  };
}

export function assessMatchFreshness(input: {
  stored: {
    eligibilityStatus: MatchEligibilityStatus;
    scoringVersion: string;
    promptVersion: string | null;
    modelId: string | null;
    profileDigest: string;
    opportunityDigest: string;
    verifiedEvidence: unknown;
    aiEvaluationStatus?: MatchAiEvaluationStatus | null;
  };
  currentProfileDigest: string;
  currentOpportunityDigest: string;
  opportunity: {
    status: OpportunityStatus;
    applicationDeadline: Date | null;
  };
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
    stored.aiEvaluationStatus,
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
    if (
      activeModelId !== null &&
      !areSemanticModelIdsEquivalent(stored.modelId, activeModelId)
    ) {
      staleReasons.push('MODEL_CHANGED');
    }
  }

  return {
    freshnessStatus: staleReasons.length === 0 ? 'CURRENT' : 'STALE',
    staleReasons,
    parsedEvidence,
  };
}
