import { z } from 'zod';
import { normalizeApplicationUrl } from '../utils/urlNormalize.js';

export const MAX_RAW_PAYLOAD_BYTES = 16 * 1024; // 16 KB compact source snapshot cap

export const SOURCE_PROVIDER_VALUES = [
  'GREENHOUSE',
  'LEVER',
  'ASHBY',
  'SMARTRECRUITERS',
  'USAJOBS',
  'EURAXESS',
  'RSS_ATOM',
  'GITHUB_REPO',
  'CURATED_PROGRAM',
  'OTHER',
] as const;

export const OPPORTUNITY_CATEGORY_VALUES = [
  'INTERNSHIP',
  'FELLOWSHIP',
  'OTHER',
  'UNKNOWN',
] as const;

export const OPPORTUNITY_WORK_MODE_VALUES = [
  'REMOTE',
  'ONSITE',
  'HYBRID',
  'UNKNOWN',
] as const;

export const OPPORTUNITY_STATUS_VALUES = [
  'OPEN',
  'CLOSED',
  'EXPIRED',
  'UNKNOWN',
] as const;

export const OPPORTUNITY_SORT_BY_VALUES = ['publishedAt', 'deadline'] as const;

const emptyStringToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  return val;
};

const FORBIDDEN_CONFIG_KEY_PATTERN =
  /(secret|apikey|api_key|token|password|passwd|credential|authorization|cookie|privatekey|private_key)/i;

function findForbiddenSecretKeyPath(value: unknown, pathPrefix = ''): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findForbiddenSecretKeyPath(value[i], `${pathPrefix}[${i}]`);
      if (found) return found;
    }
    return null;
  }

  if (typeof value === 'object' && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      const currentPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (FORBIDDEN_CONFIG_KEY_PATTERN.test(key)) {
        return currentPath;
      }
      const found = findForbiddenSecretKeyPath(nested, currentPath);
      if (found) return found;
    }
  }

  return null;
}

const emptyStringToNull = (val: unknown): unknown => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length === 0 ? null : trimmed;
  }
  return val;
};

export const httpUrlSchema = z
  .string()
  .trim()
  .min(1, 'URL is required')
  .max(2000, 'URL is too long')
  .superRefine((value, ctx) => {
    try {
      normalizeApplicationUrl(value);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid HTTP/HTTPS URL',
      });
    }
  })
  .transform((value) => normalizeApplicationUrl(value));

export const nullableHttpUrlSchema = z.preprocess(
  emptyStringToNull,
  httpUrlSchema.nullable(),
);

export const countryCodeSchema = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim().toUpperCase();
    return trimmed.length === 0 ? 'UNKNOWN' : trimmed;
  },
  z
    .string()
    .regex(
      /^([A-Z]{2}|GLOBAL|UNKNOWN)$/,
      'countryCode must be a 2-letter ISO-3166 code, GLOBAL, or UNKNOWN',
    ),
);

export const nullableDateSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length === 0 ? null : trimmed;
    }
    return value;
  },
  z.coerce.date().nullable(),
);

export const sourceConfigSchema = z
  .record(z.string().trim().min(1), z.unknown())
  .superRefine((config, ctx) => {
    const secretKeyPath = findForbiddenSecretKeyPath(config);
    if (secretKeyPath) {
      ctx.addIssue({
        code: 'custom',
        message: `Source configuration must not contain secret or credential keys (${secretKeyPath}).`,
      });
    }
  });

export const createSourceDefinitionSchema = z
  .object({
    sourceKey: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9:_-]{3,120}$/, 'sourceKey must match [a-z0-9:_-]{3,120}'),
    name: z.string().trim().min(2).max(160),
    provider: z.enum(SOURCE_PROVIDER_VALUES),
    baseUrl: nullableHttpUrlSchema.optional().default(null),
    boardUrl: nullableHttpUrlSchema.optional().default(null),
    enabled: z.boolean().optional().default(true),
    pollIntervalMinutes: z.number().int().min(15).max(43200).optional().default(360),
    config: sourceConfigSchema.nullable().optional().default(null),
  })
  .strict();

export const rawSourceSnapshotSchema = z
  .unknown()
  .refine((payload) => payload !== undefined, 'rawPayload must be defined when provided')
  .refine((payload) => {
    if (payload === null) return true;
    try {
      const serialized = JSON.stringify(payload);
      return Buffer.byteLength(serialized, 'utf8') <= MAX_RAW_PAYLOAD_BYTES;
    } catch {
      return false;
    }
  }, `rawPayload exceeds maximum allowed compact size of ${MAX_RAW_PAYLOAD_BYTES} bytes`);

export const opportunitySkillInputSchema = z.preprocess(
  (val) => (typeof val === 'string' ? val.trim() : val),
  z.string().min(1, 'Skill name cannot be empty').max(100),
);

export const normalizedOpportunityInputSchema = z
  .object({
    sourceId: z.string().trim().min(1),
    externalId: z.string().trim().min(1).max(255),
    sourceTitle: z.string().trim().min(1).max(300).optional(),
    sourceUrl: httpUrlSchema.optional(),
    title: z.string().trim().min(1, 'Title is required').max(300),
    organization: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(255).nullable()).optional().default(null),
    category: z.enum(OPPORTUNITY_CATEGORY_VALUES).default('UNKNOWN'),
    description: z.string().trim().min(1, 'Description is required').max(20000),
    applicationUrl: httpUrlSchema,
    countryCode: countryCodeSchema.default('UNKNOWN'),
    location: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(255).nullable()).optional().default(null),
    workMode: z.enum(OPPORTUNITY_WORK_MODE_VALUES).default('UNKNOWN'),
    employmentType: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(120).nullable()).optional().default(null),
    eligibilityCriteria: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(4000).nullable()).optional().default(null),
    degreeRequirements: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
    graduationYears: z.array(z.number().int().min(2000).max(2100)).max(20).default([]),
    applicationDeadline: nullableDateSchema.optional().default(null),
    sourceDeadlineText: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(255).nullable()).optional().default(null),
    publishedAt: nullableDateSchema.optional().default(null),
    sourceUpdatedAt: nullableDateSchema.optional().default(null),
    lastVerifiedAt: nullableDateSchema.optional().default(null),
    status: z.enum(OPPORTUNITY_STATUS_VALUES).optional().default('OPEN'),
    explicitClosureEvidence: z.boolean().optional().default(false),
    explicitReopenEvidence: z.boolean().optional().default(false),
    skills: z.array(opportunitySkillInputSchema).max(100).default([]),
    rawPayload: rawSourceSnapshotSchema.nullable().optional().default(null),
  })
  .strict();

export const listOpportunitiesQuerySchema = z
  .object({
    category: z.enum(OPPORTUNITY_CATEGORY_VALUES).optional(),
    countryCode: countryCodeSchema.optional(),
    workMode: z.enum(OPPORTUNITY_WORK_MODE_VALUES).optional(),
    status: z.enum(OPPORTUNITY_STATUS_VALUES).optional(),
    search: z.preprocess(emptyStringToNull, z.string().trim().min(1).max(120).nullable()).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const opportunityIdParamSchema = z
  .object({
    opportunityId: z
      .string()
      .trim()
      .min(1, 'opportunityId is required')
      .max(120, 'opportunityId is too long'),
  })
  .strict();

export const discoverOpportunitiesQuerySchema = z
  .object({
    category: z.preprocess(emptyStringToUndefined, z.enum(OPPORTUNITY_CATEGORY_VALUES).optional()),
    countryCode: z.preprocess(emptyStringToUndefined, countryCodeSchema.optional()),
    workMode: z.preprocess(emptyStringToUndefined, z.enum(OPPORTUNITY_WORK_MODE_VALUES).optional()),
    status: z.preprocess(emptyStringToUndefined, z.enum(OPPORTUNITY_STATUS_VALUES).optional()),
    search: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).max(120).optional()),
    deadlineWithinDays: z.preprocess(
      emptyStringToUndefined,
      z.coerce.number().int().min(1).max(365).optional(),
    ),
    sortBy: z.enum(OPPORTUNITY_SORT_BY_VALUES).default('publishedAt'),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export type DiscoverOpportunitiesQuery = z.infer<typeof discoverOpportunitiesQuerySchema>;
export type OpportunityIdParam = z.infer<typeof opportunityIdParamSchema>;

const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return value;
}, z.boolean());

export const sourceIdParamSchema = z
  .object({
    sourceId: z.string().trim().min(1, 'sourceId is required').max(120),
  })
  .strict();

export const sourceRunIdParamsSchema = z
  .object({
    sourceId: z.string().trim().min(1, 'sourceId is required').max(120),
    runId: z.string().trim().min(1, 'runId is required').max(120),
  })
  .strict();

export const listSourceIngestionRunsQuerySchema = z
  .object({
    status: z.enum(['RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED']).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const sourceHealthQuerySchema = z
  .object({
    windowHours: z.coerce.number().int().min(1).max(24 * 90).default(24 * 7),
    staleThresholdMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
  })
  .strict();

export const sourceHealthOverviewQuerySchema = z
  .object({
    enabled: queryBooleanSchema.optional(),
    provider: z.enum(SOURCE_PROVIDER_VALUES).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    windowHours: z.coerce.number().int().min(1).max(24 * 90).default(24 * 7),
    staleThresholdMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
  })
  .strict();

export const staleRunsQuerySchema = z
  .object({
    sourceId: z.string().trim().min(1).optional(),
    staleThresholdMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

export const retrySourceIngestionInputSchema = z
  .object({
    runId: z.string().trim().min(1).optional(),
    allowRetryAfterSuccess: z.boolean().optional().default(false),
    dryRun: z.boolean().optional().default(false),
    missingThreshold: z.coerce.number().int().min(1).max(20).optional(),
  })
  .strict();

export const sourceRecoveryQuerySchema = z
  .object({
    staleThresholdMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
  })
  .strict();

export const recoverSourceIngestionInputSchema = z
  .object({
    runId: z.string().trim().min(1).max(120).optional(),
    reason: z
      .preprocess(emptyStringToNull, z.string().trim().min(1).max(500).nullable())
      .optional()
      .default(null),
    staleThresholdMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
  })
  .strict();

export type CreateSourceDefinitionInput = z.infer<typeof createSourceDefinitionSchema>;
export type NormalizedOpportunityInput = z.infer<typeof normalizedOpportunityInputSchema>;
export type ListOpportunitiesQuery = z.infer<typeof listOpportunitiesQuerySchema>;
export type SourceIdParam = z.infer<typeof sourceIdParamSchema>;
export type SourceRunIdParams = z.infer<typeof sourceRunIdParamsSchema>;
export type ListSourceIngestionRunsQuery = z.infer<typeof listSourceIngestionRunsQuerySchema>;
export type SourceHealthQuery = z.infer<typeof sourceHealthQuerySchema>;
export type SourceHealthOverviewQuery = z.infer<typeof sourceHealthOverviewQuerySchema>;
export type StaleRunsQuery = z.infer<typeof staleRunsQuerySchema>;
export type RetrySourceIngestionInput = z.infer<typeof retrySourceIngestionInputSchema>;
export type SourceRecoveryQuery = z.infer<typeof sourceRecoveryQuerySchema>;
export type RecoverSourceIngestionInput = z.infer<typeof recoverSourceIngestionInputSchema>;
