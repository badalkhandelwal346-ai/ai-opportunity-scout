import type {
  OpportunityCategory,
  OpportunityStatus,
  OpportunityWorkMode,
  PaginationMetadata,
} from './opportunity';

export type MatchEligibilityStatus = 'ELIGIBLE' | 'ELIGIBILITY_UNKNOWN' | 'INELIGIBLE';
export type MatchConfidence = 'HIGH' | 'MEDIUM' | 'LOW';
export type MatchFreshnessStatus = 'CURRENT' | 'STALE';
export type HybridAiEvaluationStatus =
  | 'EVALUATED'
  | 'SKIPPED_INELIGIBLE'
  | 'FALLBACK_DETERMINISTIC';
export type AiFailureMode = 'resilient' | 'strict';
export type MatchSortBy = 'score' | 'computedAt' | 'deadline';

export type MatchStaleReason =
  | 'PROFILE_CHANGED'
  | 'OPPORTUNITY_CHANGED'
  | 'DEADLINE_PASSED'
  | 'SCORING_VERSION_CHANGED'
  | 'PROMPT_VERSION_CHANGED'
  | 'MODEL_CHANGED'
  | 'AI_FALLBACK_PENDING';

export interface EligibilityCheckResult {
  rule: string;
  outcome: 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_APPLICABLE';
  summary: string;
  expectedValue?: string | number | boolean | null;
  actualValue?: string | number | boolean | null;
}

export interface ComponentScoreDetail {
  score: number | null;
  weight: number;
  status: 'EVALUATED' | 'UNAVAILABLE' | 'NOT_EVALUATED' | 'FAILED' | string;
  rationale: string;
}

export interface HybridFallbackMetadata {
  used: boolean;
  reasonCode: string | null;
  failureCategory: string | null;
  mode: AiFailureMode;
}

export interface VerifiedDeterministicEvidenceItem {
  kind: string;
  label: string;
  sourceSection: string;
  matchedValue?: string;
}

export interface VerifiedCitationRef {
  id: string;
  category: string;
  label: string;
  excerpt: string;
}

export interface VerifiedSemanticEvidenceLink {
  id: string;
  kind: 'project_experience' | 'domain_research' | 'skill_signal' | 'strength' | 'weakness' | 'prose_eligibility';
  profileEvidence: VerifiedCitationRef[];
  opportunityEvidence: VerifiedCitationRef[];
  statement: string;
}

export interface VerifiedSemanticStatement {
  statement: string;
  profileEvidenceIds: string[];
  opportunityEvidenceIds: string[];
}

export interface VerifiedSkillEvidenceSignal {
  skillName: string;
  assessment: string;
  rationale: string;
  profileEvidenceIds: string[];
  opportunityEvidenceIds: string[];
}

export interface VerifiedSemanticEvaluation {
  overallAssessment: string;
  projectExperienceAlignment?: {
    score: number;
    rationale: string;
    profileEvidenceIds: string[];
    opportunityEvidenceIds: string[];
  };
  domainResearchAlignment?: {
    score: number;
    rationale: string;
    profileEvidenceIds: string[];
    opportunityEvidenceIds: string[];
  };
  proseEligibilityAssessment?: {
    status: string;
    rationale: string;
    profileEvidenceIds: string[];
    opportunityEvidenceIds: string[];
  } | null;
  skillEvidenceSignals?: VerifiedSkillEvidenceSignal[];
  strengths?: VerifiedSemanticStatement[];
  weaknesses?: VerifiedSemanticStatement[];
}

export interface MatchOpportunitySummary {
  id: string;
  title: string;
  organization: string | null;
  category: OpportunityCategory;
  applicationUrl: string;
  countryCode: string;
  location: string | null;
  workMode: OpportunityWorkMode;
  employmentType: string | null;
  applicationDeadline: string | null;
  sourceDeadlineText: string | null;
  publishedAt: string | null;
  status: OpportunityStatus;
  skills: Array<{
    name: string;
    normalizedName: string;
  }>;
}

export interface OpportunityMatchDto {
  id: string;
  profileId: string;
  opportunityId: string;
  eligibilityStatus: MatchEligibilityStatus;
  eligibilityChecks: EligibilityCheckResult[];
  overallScore: number;
  componentScores: Record<string, ComponentScoreDetail | undefined> | null;
  confidence: MatchConfidence;
  evidenceCoverage: number;
  matchingSkills: string[];
  missingSkills: string[];
  strengths: string[];
  weaknesses: string[];
  explanation: string;
  verifiedEvidence: {
    deterministic: VerifiedDeterministicEvidenceItem[];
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
  computedAt: string;
  createdAt: string;
  updatedAt: string;
  opportunity: MatchOpportunitySummary;
}

export interface ListMatchesQuery {
  eligibilityStatus?: MatchEligibilityStatus;
  confidence?: MatchConfidence;
  freshnessStatus?: MatchFreshnessStatus;
  minScore?: number;
  category?: OpportunityCategory;
  workMode?: OpportunityWorkMode;
  countryCode?: string;
  search?: string;
  deadlineWithinDays?: number;
  sortBy?: MatchSortBy;
  page?: number;
  limit?: number;
}

export interface ListUserMatchesResponse {
  profileId: string;
  currentProfileDigest: string;
  items: OpportunityMatchDto[];
  pagination: PaginationMetadata;
}

export interface UserMatchingStatus {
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
  lastComputedAt: string | null;
}

export interface RecomputeMatchResponse {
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

export interface RecomputeBatchMatchesBody {
  limit?: number;
  force?: boolean;
  includeIneligible?: boolean;
  aiFailureMode?: AiFailureMode;
  category?: OpportunityCategory;
  workMode?: OpportunityWorkMode;
  countryCode?: string;
  status?: OpportunityStatus;
  opportunityIds?: string[];
}

export interface RecomputeBatchMatchesResponse {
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
