import { z } from 'zod';
import { extractJsonContent } from '../ai/nemotronGateway.js';
import { BadGatewayError } from '../utils/appError.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../utils/matchingDigests.js';

export const SEMANTIC_PROMPT_VERSION = 'm4.2.3-prompt-v1' as const;

export const MAX_CATALOG_ENTRIES_TOTAL = 80;
export const MAX_OPPORTUNITY_CATALOG_ENTRIES = 44;
export const MAX_OPPORTUNITY_SKILLS_ENTRIES = 30;
export const MAX_OPPORTUNITY_DESC_ENTRIES = 12;
export const MAX_PROFILE_SKILLS_ENTRIES = 25;

export const HARD_MAX_OPP_PACKET_BYTES = 12_288;
export const HARD_MAX_PROFILE_PACKET_BYTES = 16_384;
export const HARD_MAX_REQUEST_BODY_BYTES = 40_960;

export const ESTIMATED_INPUT_TOKEN_BUDGET = 6_000;
export const ESTIMATED_BYTES_PER_TOKEN = 3.5;
export const ESTIMATED_PROMPT_BYTE_TARGET = Math.floor(
  ESTIMATED_INPUT_TOKEN_BUDGET * ESTIMATED_BYTES_PER_TOKEN,
); // 21,000 bytes (heuristic target only)
export const MIN_RESERVED_CATALOG_BYTES = 6_000;
export const MIN_PROFILE_WIRE_HEADROOM_BYTES = 2_048;

export const SEMANTIC_DEFAULT_TEMPERATURE = 0;
export const SEMANTIC_MAX_OUTPUT_TOKENS = 2_048;
export const SEMANTIC_DEFAULT_REASONING_EFFORT = 'low' as const;

export const OVERALL_ASSESSMENT_MAX_CHARS = 800;
export const ALIGNMENT_RATIONALE_MAX_CHARS = 400;
export const SKILL_SIGNAL_RATIONALE_MAX_CHARS = 240;
export const STATEMENT_MAX_CHARS = 240;
export const MAX_SKILL_SIGNALS = 15;
export const MAX_STRENGTH_ITEMS = 6;
export const MAX_WEAKNESS_ITEMS = 6;

export const MAX_FABRICATED_CITATIONS_ABSOLUTE = 2;
export const MAX_FABRICATED_CITATIONS_RATIO = 0.5;

export const proseEligibilityStatusSchema = z.enum([
  'LIKELY_ELIGIBLE',
  'UNVERIFIED',
  'LIKELY_INELIGIBLE',
]);
export type ProseEligibilityStatus = z.infer<typeof proseEligibilityStatusSchema>;

export const skillEvidenceAssessmentSchema = z.enum(['STRONG', 'MODERATE', 'WEAK']);
export type SkillEvidenceAssessment = z.infer<typeof skillEvidenceAssessmentSchema>;

const citationArraySchema = (maxItems: number) =>
  z.array(z.string().trim().min(1).max(40)).max(maxItems);

export const semanticAlignmentOutputSchema = z
  .object({
    score: z.number().int().min(0).max(100),
    rationale: z.string().max(ALIGNMENT_RATIONALE_MAX_CHARS),
    profileEvidenceIds: citationArraySchema(20),
    opportunityEvidenceIds: citationArraySchema(20),
  })
  .strict();

export const proseEligibilityOutputSchema = z
  .object({
    status: proseEligibilityStatusSchema,
    rationale: z.string().max(ALIGNMENT_RATIONALE_MAX_CHARS),
    profileEvidenceIds: citationArraySchema(20),
    opportunityEvidenceIds: citationArraySchema(20),
  })
  .strict();

export const skillEvidenceSignalOutputSchema = z
  .object({
    skillName: z.string().trim().min(1).max(120),
    assessment: skillEvidenceAssessmentSchema,
    rationale: z.string().max(SKILL_SIGNAL_RATIONALE_MAX_CHARS),
    profileEvidenceIds: citationArraySchema(10),
    opportunityEvidenceIds: citationArraySchema(10),
  })
  .strict();

export const semanticStatementOutputSchema = z
  .object({
    statement: z.string().trim().min(1).max(STATEMENT_MAX_CHARS),
    profileEvidenceIds: citationArraySchema(10),
    opportunityEvidenceIds: citationArraySchema(10),
  })
  .strict();

export const semanticMatchModelOutputSchema = z
  .object({
    overallAssessment: z.string().max(OVERALL_ASSESSMENT_MAX_CHARS),
    projectExperienceAlignment: semanticAlignmentOutputSchema,
    domainResearchAlignment: semanticAlignmentOutputSchema,
    proseEligibilityAssessment: proseEligibilityOutputSchema,
    skillEvidenceSignals: z.array(skillEvidenceSignalOutputSchema).max(MAX_SKILL_SIGNALS),
    strengths: z.array(semanticStatementOutputSchema).max(MAX_STRENGTH_ITEMS),
    weaknesses: z.array(semanticStatementOutputSchema).max(MAX_WEAKNESS_ITEMS),
  })
  .strict();

export type SemanticAlignmentOutput = z.infer<typeof semanticAlignmentOutputSchema>;
export type ProseEligibilityOutput = z.infer<typeof proseEligibilityOutputSchema>;
export type SkillEvidenceSignalOutput = z.infer<typeof skillEvidenceSignalOutputSchema>;
export type SemanticStatementOutput = z.infer<typeof semanticStatementOutputSchema>;
export type SemanticMatchModelOutput = z.infer<typeof semanticMatchModelOutputSchema>;

const citationSchemaDef = (maxItems: number) => ({
  type: 'array',
  maxItems,
  items: { type: 'string' },
});

export const SEMANTIC_MATCH_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'overallAssessment',
    'projectExperienceAlignment',
    'domainResearchAlignment',
    'proseEligibilityAssessment',
    'skillEvidenceSignals',
    'strengths',
    'weaknesses',
  ],
  properties: {
    overallAssessment: {
      type: 'string',
      maxLength: OVERALL_ASSESSMENT_MAX_CHARS,
    },
    projectExperienceAlignment: {
      type: 'object',
      additionalProperties: false,
      required: ['score', 'rationale', 'profileEvidenceIds', 'opportunityEvidenceIds'],
      properties: {
        score: { type: 'integer', minimum: 0, maximum: 100 },
        rationale: { type: 'string', maxLength: ALIGNMENT_RATIONALE_MAX_CHARS },
        profileEvidenceIds: citationSchemaDef(20),
        opportunityEvidenceIds: citationSchemaDef(20),
      },
    },
    domainResearchAlignment: {
      type: 'object',
      additionalProperties: false,
      required: ['score', 'rationale', 'profileEvidenceIds', 'opportunityEvidenceIds'],
      properties: {
        score: { type: 'integer', minimum: 0, maximum: 100 },
        rationale: { type: 'string', maxLength: ALIGNMENT_RATIONALE_MAX_CHARS },
        profileEvidenceIds: citationSchemaDef(20),
        opportunityEvidenceIds: citationSchemaDef(20),
      },
    },
    proseEligibilityAssessment: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'rationale', 'profileEvidenceIds', 'opportunityEvidenceIds'],
      properties: {
        status: {
          type: 'string',
          enum: ['LIKELY_ELIGIBLE', 'UNVERIFIED', 'LIKELY_INELIGIBLE'],
        },
        rationale: { type: 'string', maxLength: ALIGNMENT_RATIONALE_MAX_CHARS },
        profileEvidenceIds: citationSchemaDef(20),
        opportunityEvidenceIds: citationSchemaDef(20),
      },
    },
    skillEvidenceSignals: {
      type: 'array',
      maxItems: MAX_SKILL_SIGNALS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'skillName',
          'assessment',
          'rationale',
          'profileEvidenceIds',
          'opportunityEvidenceIds',
        ],
        properties: {
          skillName: { type: 'string', maxLength: 120 },
          assessment: { type: 'string', enum: ['STRONG', 'MODERATE', 'WEAK'] },
          rationale: { type: 'string', maxLength: SKILL_SIGNAL_RATIONALE_MAX_CHARS },
          profileEvidenceIds: citationSchemaDef(10),
          opportunityEvidenceIds: citationSchemaDef(10),
        },
      },
    },
    strengths: {
      type: 'array',
      maxItems: MAX_STRENGTH_ITEMS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['statement', 'profileEvidenceIds', 'opportunityEvidenceIds'],
        properties: {
          statement: { type: 'string', maxLength: STATEMENT_MAX_CHARS },
          profileEvidenceIds: citationSchemaDef(10),
          opportunityEvidenceIds: citationSchemaDef(10),
        },
      },
    },
    weaknesses: {
      type: 'array',
      maxItems: MAX_WEAKNESS_ITEMS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['statement', 'profileEvidenceIds', 'opportunityEvidenceIds'],
        properties: {
          statement: { type: 'string', maxLength: STATEMENT_MAX_CHARS },
          profileEvidenceIds: citationSchemaDef(10),
          opportunityEvidenceIds: citationSchemaDef(10),
        },
      },
    },
  },
} as const;

export type ProfileEvidenceCategory =
  | 'metadata'
  | 'skill'
  | 'education'
  | 'project'
  | 'experience'
  | 'research'
  | 'leadership'
  | 'extracurricular'
  | 'achievement'
  | 'competitive_programming'
  | 'interest'
  | 'preference';

export type OpportunityEvidenceCategory =
  | 'metadata'
  | 'eligibility'
  | 'skill'
  | 'description';

export interface ProfileEvidenceEntry {
  id: string;
  category: ProfileEvidenceCategory;
  section: string;
  label: string;
  text: string;
  evidenceType?: 'demonstrated' | 'claimed' | null;
  canonicalSkill?: string;
}

export interface OpportunityEvidenceEntry {
  id: string;
  category: OpportunityEvidenceCategory;
  section: string;
  label: string;
  text: string;
  canonicalSkill?: string;
  displaySkillName?: string;
}

export interface CatalogTruncationSummary {
  opportunitySkillsDropped: number;
  opportunityDescriptionChunksDropped: number;
  opportunityEligibilityTruncated: boolean;
  profileEntriesDropped: number;
  truncatedOpportunitySections: string[];
  truncatedProfileSections: string[];
}

export interface AllowedOpportunitySkillInfo {
  displayName: string;
  canonicalSkill: string;
  evidenceIds: string[];
}

export interface GroundedEvidenceCatalog {
  opportunityEntries: OpportunityEvidenceEntry[];
  profileEntries: ProfileEvidenceEntry[];
  opportunityMap: ReadonlyMap<string, OpportunityEvidenceEntry>;
  profileMap: ReadonlyMap<string, ProfileEvidenceEntry>;
  allowedOpportunitySkillMap: ReadonlyMap<string, AllowedOpportunitySkillInfo>;
  opportunityPacketBytes: number;
  profilePacketBytes: number;
  totalAdmittedEntries: number;
  hasSubstantiveEligibilityEvidence: boolean;
  truncation: CatalogTruncationSummary;
}

export interface DeterministicContextSummary {
  matchingSkills: readonly string[];
  missingSkills: readonly string[];
  matchedDegreeLevels?: readonly string[];
  unmatchedDegreeRequirements?: readonly string[];
  graduationYearMatched?: boolean;
}

export interface SemanticCatalogBuildInput {
  profile: ProfileContentDigestInput;
  opportunity: OpportunityContentDigestInput;
  deterministicContext?: DeterministicContextSummary;
}

export interface SemanticRequestBudgetReport {
  fullRequestBodyBytes: number;
  estimatedPromptBytes: number;
  estimatedInputTokens: number;
  oppPacketBytes: number;
  profilePacketBytes: number;
  baseRequestBodyBytes: number;
  basePromptBytes: number;
  totalAdmittedEntries: number;
  admittedOpportunityEntries: number;
  admittedProfileEntries: number;
  hardMaxRequestBodyBytes: number;
  estimatedPromptByteTarget: number;
  estimatedInputTokenBudget: number;
}

export interface VerifiedCitationRef {
  id: string;
  side: 'profile' | 'opportunity';
  category: ProfileEvidenceCategory | OpportunityEvidenceCategory;
  section: string;
  label: string;
}

export interface VerifiedSemanticComponent {
  status: 'EVALUATED' | 'UNAVAILABLE';
  score: number | null;
  rationale: string | null;
  catalogEligible: boolean;
  profileCitations: VerifiedCitationRef[];
  opportunityCitations: VerifiedCitationRef[];
}

export interface VerifiedSemanticEligibility {
  status: ProseEligibilityStatus;
  rationale: string;
  downgradedToUnverified: boolean;
  profileCitations: VerifiedCitationRef[];
  opportunityCitations: VerifiedCitationRef[];
}

export interface VerifiedSkillEvidenceSignal {
  skillName: string;
  canonicalSkill: string;
  assessment: SkillEvidenceAssessment;
  rationale: string;
  profileCitations: VerifiedCitationRef[];
  opportunityCitations: VerifiedCitationRef[];
}

export interface VerifiedSemanticStatement {
  statement: string;
  profileCitations: VerifiedCitationRef[];
  opportunityCitations: VerifiedCitationRef[];
}

export interface VerifiedSemanticEvidenceLink {
  kind:
    | 'semantic_alignment'
    | 'semantic_eligibility'
    | 'semantic_skill_signal'
    | 'semantic_strength'
    | 'semantic_weakness';
  component:
    | 'projectExperienceAlignment'
    | 'domainResearchAlignment'
    | 'proseEligibilityAssessment'
    | 'skillEvidenceSignals'
    | 'strengths'
    | 'weaknesses';
  claimSummary: string;
  profileCitations: VerifiedCitationRef[];
  opportunityCitations: VerifiedCitationRef[];
}

export interface VerificationAccounting {
  totalCitedCount: number;
  fabricatedCitationCount: number;
  fabricatedCitationRatio: number;
  eligibleComponentCount: number;
  componentGroundingFailures: number;
  droppedSkillSignals: number;
  droppedStrengths: number;
  droppedWeaknesses: number;
}

export interface VerifiedSemanticEvaluation {
  overallAssessmentDiagnostic: string;
  projectExperienceAlignment: VerifiedSemanticComponent;
  domainResearchAlignment: VerifiedSemanticComponent;
  proseEligibilityAssessment: VerifiedSemanticEligibility;
  skillEvidenceSignals: VerifiedSkillEvidenceSignal[];
  strengths: VerifiedSemanticStatement[];
  weaknesses: VerifiedSemanticStatement[];
  verifiedEvidenceLinks: VerifiedSemanticEvidenceLink[];
  accounting: VerificationAccounting;
}

/**
 * Parses and strictly validates raw JSON model output against `semanticMatchModelOutputSchema`.
 * Throws `AI_MALFORMED_OUTPUT` on JSON syntax errors or `AI_SCHEMA_VALIDATION_FAILED`
 * on strict structural/bounds violations.
 */
export function parseSemanticModelOutput(rawContent: string): SemanticMatchModelOutput {
  const jsonText = extractJsonContent(rawContent);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new BadGatewayError(
      'NVIDIA Nemotron semantic output was not valid JSON.',
      'AI_MALFORMED_OUTPUT',
    );
  }

  const validated = semanticMatchModelOutputSchema.safeParse(parsed);
  if (!validated.success) {
    throw new BadGatewayError(
      'NVIDIA Nemotron semantic output failed strict schema validation.',
      'AI_SCHEMA_VALIDATION_FAILED',
    );
  }

  return validated.data;
}
