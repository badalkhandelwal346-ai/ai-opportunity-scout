import type {
  MatchAiEvaluationStatus,
  MatchEligibilityStatus,
  OpportunityStatus,
} from '../generated/prisma/enums.js';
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

export function resolveConfiguredModelId(explicitModel?: string): string | null {
  const candidate = explicitModel ?? process.env.NVIDIA_MODEL;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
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
