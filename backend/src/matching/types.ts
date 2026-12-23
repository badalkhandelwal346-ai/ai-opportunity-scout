import { z } from 'zod';
import type {
  DegreeLevel,
  MatchConfidence,
  MatchEligibilityStatus,
} from '../generated/prisma/enums.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../utils/matchingDigests.js';

export const DETERMINISTIC_SCORING_VERSION = 'm4.2.2-deterministic-v1' as const;

export const DETERMINISTIC_COMPONENT_WEIGHTS = {
  structuredSkillAlignment: 45,
  keywordOverlap: 20,
  preferenceAlignment: 25,
  lifecycleSignal: 10,
} as const;

export const KEYWORD_OVERLAP_TITLE_WEIGHT = 1.25;
export const KEYWORD_OVERLAP_DESCRIPTION_WEIGHT = 1.0;
export const KEYWORD_OVERLAP_SATURATION_TARGET = 5.0;

export type RuleCheckOutcome = 'PASS' | 'FAIL' | 'UNKNOWN' | 'NOT_APPLICABLE';

export type EligibilityCheckRule =
  | 'opportunity_status'
  | 'application_deadline'
  | 'degree_requirement'
  | 'graduation_year'
  | 'free_text_eligibility'
  | 'work_authorization';

export interface EligibilityCheckResult {
  rule: EligibilityCheckRule;
  outcome: RuleCheckOutcome;
  reasonCode: string;
  message: string;
  profileEvidence: string | null;
  opportunityEvidence: string | null;
}

export type CanonicalDegreeToken = DegreeLevel | 'UNKNOWN';

export interface DegreeDiagnostics {
  hasOpportunityDegreeRequirements: boolean;
  opportunityMappedDegrees: DegreeLevel[];
  opportunityUnmappedDegrees: string[];
  profilePreferenceDegreeLevel: DegreeLevel | null;
  profileEducationMappedDegrees: DegreeLevel[];
  matchingDegrees: DegreeLevel[];
  hasDegreeTokenOverlap: boolean;
  hasDegreeMismatchDiagnostic: boolean;
}

export interface GraduationYearDiagnostics {
  hasOpportunityGraduationYears: boolean;
  opportunityGraduationYears: number[];
  profileTargetGraduationYear: number | null;
  hasExactYearMatch: boolean;
  hasYearMismatchDiagnostic: boolean;
}

export interface EligibilityEvaluationResult {
  eligibilityStatus: MatchEligibilityStatus;
  checks: EligibilityCheckResult[];
  degreeDiagnostics: DegreeDiagnostics;
  graduationYearDiagnostics: GraduationYearDiagnostics;
  hasAuthoritativeStatusPass: boolean;
  hasAuthoritativeDeadlinePass: boolean;
  hasAuthoritativeStatusFail: boolean;
  hasAuthoritativeDeadlineFail: boolean;
}

export type DeterministicComponentStatus = 'EVALUATED' | 'UNAVAILABLE';

export interface DeterministicComponentScore {
  score: number | null;
  weight: number;
  status: DeterministicComponentStatus;
  rationale: string;
}

export interface DeterministicComponentScoresPayload {
  mode: 'deterministic-v1';
  structuredSkillAlignment: DeterministicComponentScore;
  keywordOverlap: DeterministicComponentScore;
  preferenceAlignment: DeterministicComponentScore;
  lifecycleSignal: DeterministicComponentScore;
  semanticAlignment: null;
  activeWeightTotal: number;
}

export type VerifiedMatchEvidenceKind =
  | 'demonstrated_skill'
  | 'project_tech'
  | 'claimed_skill'
  | 'keyword_cue'
  | 'preference'
  | 'degree_diagnostic'
  | 'graduation_year_diagnostic'
  | 'lifecycle';

export interface VerifiedMatchEvidenceItem {
  kind: VerifiedMatchEvidenceKind;
  label: string;
  sourceSection: string;
  matchedValue: string;
}

export interface DeterministicMatchInput {
  profile: ProfileContentDigestInput;
  opportunity: OpportunityContentDigestInput;
  now: Date;
  profileDigest?: string;
  opportunityDigest?: string;
}

export interface DeterministicMatchResult {
  eligibilityStatus: MatchEligibilityStatus;
  eligibilityChecks: EligibilityCheckResult[];
  overallScore: number;
  componentScores: DeterministicComponentScoresPayload | null;
  confidence: MatchConfidence;
  evidenceCoverage: number;
  matchingSkills: string[];
  missingSkills: string[];
  strengths: string[];
  weaknesses: string[];
  explanation: string;
  verifiedEvidence: VerifiedMatchEvidenceItem[];
  scoringVersion: typeof DETERMINISTIC_SCORING_VERSION;
  promptVersion: null;
  modelId: null;
  profileDigest: string;
  opportunityDigest: string;
}

const nullableStringSchema = z.string().nullable().optional();

export const deterministicEngineInputSchema = z.object({
  profile: z.object({
    headline: nullableStringSchema,
    summary: nullableStringSchema,
    location: nullableStringSchema,
    skills: z
      .array(
        z.object({
          name: z.string(),
          category: nullableStringSchema,
          evidenceType: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    educations: z
      .array(
        z.object({
          institution: z.string(),
          degree: z.string(),
          fieldOfStudy: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    projects: z
      .array(
        z.object({
          title: z.string(),
          description: nullableStringSchema,
          technologies: z.array(z.string()).nullable().optional(),
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          status: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    experiences: z
      .array(
        z.object({
          organization: z.string(),
          role: z.string(),
          description: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    researchWorks: z
      .array(
        z.object({
          title: z.string(),
          type: nullableStringSchema,
          domain: nullableStringSchema,
          status: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    achievements: z
      .array(
        z.object({
          title: z.string(),
          description: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    leadershipRoles: z
      .array(
        z.object({
          organization: z.string(),
          role: z.string(),
          kind: z.string(),
          location: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    extracurriculars: z
      .array(
        z.object({
          title: z.string(),
          category: nullableStringSchema,
          description: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    interests: z
      .array(z.union([z.object({ name: z.string() }), z.string()]))
      .nullable()
      .optional(),
    competitiveProfiles: z
      .array(
        z.object({
          platform: z.string(),
          problemsSolved: z.number().nullable().optional(),
          rating: z.number().nullable().optional(),
          details: nullableStringSchema,
        }),
      )
      .nullable()
      .optional(),
    preference: z
      .object({
        preferredCategories: z.array(z.string()).nullable().optional(),
        preferredWorkModes: z.array(z.string()).nullable().optional(),
        preferredCountryCodes: z.array(z.string()).nullable().optional(),
        preferredLocations: z.array(z.string()).nullable().optional(),
        willingToRelocate: z.boolean().nullable().optional(),
        citizenshipCountryCode: nullableStringSchema,
        workAuthorizationCountries: z.array(z.string()).nullable().optional(),
        targetGraduationYear: z.number().int().nullable().optional(),
        currentDegreeLevel: nullableStringSchema,
      })
      .nullable()
      .optional(),
  }),
  opportunity: z.object({
    title: z.string(),
    description: z.string(),
    organization: nullableStringSchema,
    category: nullableStringSchema,
    countryCode: nullableStringSchema,
    location: nullableStringSchema,
    workMode: nullableStringSchema,
    employmentType: nullableStringSchema,
    eligibilityCriteria: nullableStringSchema,
    degreeRequirements: z.array(z.string()).nullable().optional(),
    graduationYears: z.array(z.number().int()).nullable().optional(),
    // Accept Date instances (including invalid Date) and strings uniformly so Stage A
    // produces consistent DEADLINE_INVALID -> UNKNOWN diagnostics across both types.
    applicationDeadline: z.union([z.instanceof(Date), z.string()]).nullable().optional(),
    sourceDeadlineText: nullableStringSchema,
    status: nullableStringSchema,
    skills: z
      .array(
        z.union([
          z.object({
            name: z.string(),
            normalizedName: nullableStringSchema,
          }),
          z.string(),
        ]),
      )
      .nullable()
      .optional(),
  }),
  profileDigest: z.string().min(1).optional(),
  opportunityDigest: z.string().min(1).optional(),
});
