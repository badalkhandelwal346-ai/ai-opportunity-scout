export type OpportunityCategory = 'INTERNSHIP' | 'FELLOWSHIP' | 'OTHER' | 'UNKNOWN';
export type OpportunityWorkMode = 'REMOTE' | 'ONSITE' | 'HYBRID' | 'UNKNOWN';
export type OpportunityStatus = 'OPEN' | 'CLOSED' | 'EXPIRED' | 'UNKNOWN';

export type OpportunitySortBy = 'publishedAt' | 'deadline';

export interface OpportunitySkillItem {
  id: string;
  name: string;
  normalizedName: string;
}

export interface OpportunitySourceProvenance {
  id: string;
  sourceId: string;
  sourceName: string | null;
  provider: string | null;
  externalId: string;
  sourceTitle: string | null;
  sourceUrl: string | null;
  availability: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface OpportunityMatchSummary {
  id: string;
  eligibilityStatus: 'ELIGIBLE' | 'ELIGIBILITY_UNKNOWN' | 'INELIGIBLE';
  overallScore: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  freshnessStatus: 'CURRENT' | 'STALE';
  staleReasons: string[];
  aiEvaluationStatus: 'EVALUATED' | 'SKIPPED_INELIGIBLE' | 'FALLBACK_DETERMINISTIC';
  computedAt: string;
}

export interface OpportunityDiscoveryItem {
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
  applicationDeadline: string | null;
  sourceDeadlineText: string | null;
  publishedAt: string | null;
  lastVerifiedAt: string | null;
  skills: OpportunitySkillItem[];
  matchSummary: OpportunityMatchSummary | null;
}

export interface OpportunityDiscoveryDetail extends OpportunityDiscoveryItem {
  description: string;
  eligibilityCriteria: string | null;
  degreeRequirements: string[];
  graduationYears: number[];
  statusReason: string | null;
  firstDiscoveredAt: string;
  updatedAt: string;
  sources: OpportunitySourceProvenance[];
}

export interface PaginationMetadata {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ListOpportunitiesResponse {
  hasProfile: boolean;
  currentProfileDigest: string | null;
  items: OpportunityDiscoveryItem[];
  pagination: PaginationMetadata;
}

export interface OpportunityDetailResponse {
  hasProfile: boolean;
  currentProfileDigest: string | null;
  opportunity: OpportunityDiscoveryDetail;
  matchSummary: OpportunityMatchSummary | null;
}

export interface DiscoverOpportunitiesQuery {
  search?: string;
  category?: OpportunityCategory;
  workMode?: OpportunityWorkMode;
  countryCode?: string;
  status?: OpportunityStatus;
  deadlineWithinDays?: number;
  sortBy?: OpportunitySortBy;
  page?: number;
  limit?: number;
}
