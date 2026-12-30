import { z } from 'zod';
import {
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_WORK_MODE_VALUES,
} from './opportunity.validator.js';

const LLM_NULL_PLACEHOLDERS = new Set([
  'n/a',
  'na',
  'none',
  'null',
  'nil',
  'not provided',
  'not specified',
  'not available',
  'unavailable',
  'unknown',
]);

const emptyStringToNull = (val: unknown): unknown => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length === 0 || LLM_NULL_PLACEHOLDERS.has(trimmed.toLowerCase())) {
      return null;
    }
    return trimmed;
  }
  return val;
};

const nullToEmptyString = (val: unknown): unknown => {
  if (val === null || val === undefined) {
    return '';
  }
  return val;
};

const sanitizeExtractedProfileLinks = (val: unknown): unknown => {
  if (!Array.isArray(val)) return val;
  return val.filter((item) => {
    if (!item || typeof item !== 'object') return true;
    const rawUrl = (item as { url?: unknown }).url;
    if (typeof rawUrl !== 'string') return true;
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || LLM_NULL_PLACEHOLDERS.has(trimmed.toLowerCase())) {
      return false;
    }
    if (trimmed.toLowerCase().startsWith('mailto:')) {
      return false;
    }
    return true;
  });
};

const normalizeDomainLikeUrl = (val: unknown): unknown => {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (trimmed.length === 0) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || /^[a-zA-Z]+:/.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+(\/[^\s]*)?$/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
};

const nullableTextSchema = z.preprocess(
  emptyStringToNull,
  z.string().trim().min(1).max(2000).nullable(),
);

const nullableShortTextSchema = z.preprocess(
  emptyStringToNull,
  z.string().trim().min(1).max(255).nullable(),
);

const nullableEmailSchema = z.preprocess(
  emptyStringToNull,
  z.string().trim().email('Invalid email address').max(320).nullable(),
);

const requiredHttpUrlSchema = z.preprocess(
  normalizeDomainLikeUrl,
  z
    .string()
    .trim()
    .url('Invalid URL')
    .refine(
      (val) => val.startsWith('http://') || val.startsWith('https://'),
      'URL must use http:// or https://',
    )
    .max(500),
);

const nullableHttpUrlSchema = z.preprocess(
  (val) => {
    const nulled = emptyStringToNull(val);
    return nulled === null ? null : normalizeDomainLikeUrl(nulled);
  },
  z
    .string()
    .trim()
    .url('Invalid URL')
    .refine(
      (val) => val.startsWith('http://') || val.startsWith('https://'),
      'URL must use http:// or https://',
    )
    .max(500)
    .nullable(),
);

// AI extraction schemas (strict structure: missing keys or hallucinated extra fields must fail validation)
const extractedProfileLinkSchema = z
  .object({
    platform: z.string().trim().min(1).max(100),
    label: nullableShortTextSchema,
    url: requiredHttpUrlSchema,
  })
  .strict();

const extractedEducationSchema = z
  .object({
    institution: z.string().trim().min(1).max(255),
    degree: z.string().trim().min(1).max(255),
    fieldOfStudy: z.preprocess(nullToEmptyString, z.string().trim().max(255)),
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
    description: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(4000).nullable()),
  })
  .strict();

const extractedSkillSchema = z
  .object({
    name: z.string().trim().min(1).max(150),
    category: nullableShortTextSchema,
    evidenceType: z.enum(['demonstrated', 'claimed']).nullable(),
  })
  .strict();

const extractedProjectSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    description: z.preprocess(nullToEmptyString, z.string().trim().max(4000)),
    technologies: z.array(z.string().trim().min(1).max(100)),
    url: nullableHttpUrlSchema,
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
    status: nullableShortTextSchema,
  })
  .strict();

const extractedExperienceSchema = z
  .object({
    organization: z.string().trim().min(1).max(255),
    role: z.string().trim().min(1).max(255),
    description: z.preprocess(nullToEmptyString, z.string().trim().max(4000)),
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
  })
  .strict();

const extractedAchievementSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    description: nullableTextSchema,
  })
  .strict();

const extractedInterestSchema = z
  .object({
    name: z.string().trim().min(1).max(150),
  })
  .strict();

const extractedResearchWorkSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    type: nullableShortTextSchema,
    domain: nullableShortTextSchema,
    status: nullableShortTextSchema,
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
    description: z.preprocess(nullToEmptyString, z.string().trim().max(4000)),
  })
  .strict();

const extractedLeadershipRoleSchema = z
  .object({
    organization: z.string().trim().min(1).max(255),
    role: z.string().trim().min(1).max(255),
    kind: z.enum(['leadership', 'volunteering']),
    location: nullableShortTextSchema,
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
    description: z.preprocess(nullToEmptyString, z.string().trim().max(4000)),
  })
  .strict();

const extractedExtracurricularSchema = z
  .object({
    title: z.string().trim().min(1).max(255),
    category: nullableShortTextSchema,
    description: z.preprocess(nullToEmptyString, z.string().trim().max(4000)),
    startDate: nullableShortTextSchema,
    endDate: nullableShortTextSchema,
  })
  .strict();

const extractedCompetitiveProfileSchema = z
  .object({
    platform: z.string().trim().min(1).max(100),
    handle: nullableShortTextSchema,
    profileUrl: nullableHttpUrlSchema,
    problemsSolved: z.number().int().min(0).max(1000000).nullable(),
    rating: z.number().int().min(0).max(100000).nullable(),
    details: nullableTextSchema,
  })
  .strict();

export const extractedProfileSchema = z
  .object({
    fullName: nullableShortTextSchema,
    email: nullableEmailSchema,
    phone: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(60).nullable()),
    location: nullableShortTextSchema,
    headline: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(300).nullable()),
    summary: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(4000).nullable()),
    profileLinks: z.preprocess(
      sanitizeExtractedProfileLinks,
      z.array(extractedProfileLinkSchema),
    ),
    educations: z.array(extractedEducationSchema),
    skills: z.array(extractedSkillSchema),
    projects: z.array(extractedProjectSchema),
    experiences: z.array(extractedExperienceSchema),
    achievements: z.array(extractedAchievementSchema),
    interests: z.array(extractedInterestSchema),
    researchWorks: z.array(extractedResearchWorkSchema),
    leadershipRoles: z.array(extractedLeadershipRoleSchema),
    extracurriculars: z.array(extractedExtracurricularSchema),
    competitiveProfiles: z.array(extractedCompetitiveProfileSchema),
  })
  .strict();

export type ExtractedProfileInput = z.infer<typeof extractedProfileSchema>;

// Client PATCH validation schemas (.strict() rejects id, profileId, createdAt, updatedAt, etc.)
const updateProfileLinkSchema = z
  .object({
    platform: z.string().trim().min(1, 'Platform is required').max(100),
    label: nullableShortTextSchema.optional().default(null),
    url: requiredHttpUrlSchema,
  })
  .strict();

const updateEducationSchema = z
  .object({
    institution: z.string().trim().min(1, 'Institution is required').max(255),
    degree: z.string().trim().min(1, 'Degree is required').max(255),
    fieldOfStudy: z.string().trim().max(255),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
    description: nullableTextSchema.optional().default(null),
  })
  .strict();

const updateSkillSchema = z
  .object({
    name: z.string().trim().min(1, 'Skill name is required').max(150),
    category: nullableShortTextSchema.optional().default(null),
    evidenceType: z.enum(['demonstrated', 'claimed']).nullable().optional().default(null),
  })
  .strict();

const updateProjectSchema = z
  .object({
    title: z.string().trim().min(1, 'Project title is required').max(255),
    description: z.string().trim().max(4000),
    technologies: z.array(z.string().trim().min(1).max(100)).default([]),
    url: nullableHttpUrlSchema.optional().default(null),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
    status: nullableShortTextSchema.optional().default(null),
  })
  .strict();

const updateExperienceSchema = z
  .object({
    organization: z.string().trim().min(1, 'Organization is required').max(255),
    role: z.string().trim().min(1, 'Role is required').max(255),
    description: z.string().trim().max(4000),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
  })
  .strict();

const updateAchievementSchema = z
  .object({
    title: z.string().trim().min(1, 'Achievement title is required').max(255),
    description: nullableTextSchema.optional().default(null),
  })
  .strict();

const updateInterestSchema = z
  .object({
    name: z.string().trim().min(1, 'Interest name is required').max(150),
  })
  .strict();

const updateResearchWorkSchema = z
  .object({
    title: z.string().trim().min(1, 'Research title is required').max(300),
    type: nullableShortTextSchema.optional().default(null),
    domain: nullableShortTextSchema.optional().default(null),
    status: nullableShortTextSchema.optional().default(null),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
    description: z.string().trim().max(4000),
  })
  .strict();

const updateLeadershipRoleSchema = z
  .object({
    organization: z.string().trim().min(1, 'Organization is required').max(255),
    role: z.string().trim().min(1, 'Role is required').max(255),
    kind: z.enum(['leadership', 'volunteering']),
    location: nullableShortTextSchema.optional().default(null),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
    description: z.string().trim().max(4000),
  })
  .strict();

const updateExtracurricularSchema = z
  .object({
    title: z.string().trim().min(1, 'Activity title is required').max(255),
    category: nullableShortTextSchema.optional().default(null),
    description: z.string().trim().max(4000),
    startDate: nullableShortTextSchema.optional().default(null),
    endDate: nullableShortTextSchema.optional().default(null),
  })
  .strict();

const updateCompetitiveProfileSchema = z
  .object({
    platform: z.string().trim().min(1, 'Platform is required').max(100),
    handle: nullableShortTextSchema.optional().default(null),
    profileUrl: nullableHttpUrlSchema.optional().default(null),
    problemsSolved: z.number().int().min(0).max(1000000).nullable().optional().default(null),
    rating: z.number().int().min(0).max(100000).nullable().optional().default(null),
    details: nullableTextSchema.optional().default(null),
  })
  .strict();

export const updateProfileSchema = z
  .object({
    fullName: nullableShortTextSchema.optional(),
    email: nullableEmailSchema.optional(),
    phone: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(60).nullable()).optional(),
    location: nullableShortTextSchema.optional(),
    headline: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(300).nullable()).optional(),
    summary: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(4000).nullable()).optional(),
    profileLinks: z.array(updateProfileLinkSchema).optional(),
    educations: z.array(updateEducationSchema).optional(),
    skills: z.array(updateSkillSchema).optional(),
    projects: z.array(updateProjectSchema).optional(),
    experiences: z.array(updateExperienceSchema).optional(),
    achievements: z.array(updateAchievementSchema).optional(),
    interests: z.array(updateInterestSchema).optional(),
    researchWorks: z.array(updateResearchWorkSchema).optional(),
    leadershipRoles: z.array(updateLeadershipRoleSchema).optional(),
    extracurriculars: z.array(updateExtracurricularSchema).optional(),
    competitiveProfiles: z.array(updateCompetitiveProfileSchema).optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided to update the profile',
  });

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export const DEGREE_LEVEL_VALUES = [
  'HIGH_SCHOOL',
  'ASSOCIATE',
  'BACHELORS',
  'MASTERS',
  'PHD',
  'POSTDOC',
  'OTHER',
] as const;

function deduplicateStringsPreserveOrder(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

function deduplicateCaseInsensitiveLocations(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const collapsed = val.replace(/\s+/g, ' ').trim();
    if (!collapsed) continue;
    const key = collapsed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(collapsed);
    }
  }
  return out;
}

const isoCountryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'Country code must be a 2-letter ISO-3166 alpha-2 code');

const preferredCountryCodeItemSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(
    /^([A-Z]{2}|GLOBAL)$/,
    'Preferred country code must be a 2-letter ISO-3166 code or GLOBAL',
  );

export const updateProfilePreferencesSchema = z
  .object({
    preferredCategories: z
      .array(z.enum(OPPORTUNITY_CATEGORY_VALUES))
      .max(10)
      .transform((arr) => deduplicateStringsPreserveOrder(arr) as typeof arr)
      .optional(),
    preferredWorkModes: z
      .array(z.enum(OPPORTUNITY_WORK_MODE_VALUES))
      .max(10)
      .transform((arr) => deduplicateStringsPreserveOrder(arr) as typeof arr)
      .optional(),
    preferredCountryCodes: z
      .array(preferredCountryCodeItemSchema)
      .max(50)
      .transform(deduplicateStringsPreserveOrder)
      .optional(),
    preferredLocations: z
      .array(z.string().trim().min(1, 'Location cannot be empty').max(120))
      .max(50)
      .transform(deduplicateCaseInsensitiveLocations)
      .optional(),
    willingToRelocate: z.boolean().nullable().optional(),
    currentDegreeLevel: z.enum(DEGREE_LEVEL_VALUES).nullable().optional(),
    targetGraduationYear: z.number().int().min(2000).max(2100).nullable().optional(),
    citizenshipCountryCode: z
      .preprocess(emptyStringToNull, isoCountryCodeSchema.nullable())
      .optional(),
    workAuthorizationCountries: z
      .array(isoCountryCodeSchema)
      .max(50)
      .transform(deduplicateStringsPreserveOrder)
      .optional(),
  })
  .strict()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one preference field must be provided to update preferences',
  });

export type UpdateProfilePreferencesInput = z.infer<
  typeof updateProfilePreferencesSchema
>;
