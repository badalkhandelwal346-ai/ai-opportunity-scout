import { z } from 'zod';
import {
  countryCodeSchema,
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_STATUS_VALUES,
  OPPORTUNITY_WORK_MODE_VALUES,
} from './opportunity.validator.js';

export const MAX_MATCH_RECOMPUTE_BATCH_LIMIT = 20;
export const DEFAULT_MATCH_RECOMPUTE_BATCH_LIMIT = 10;

export const MATCH_ELIGIBILITY_STATUS_VALUES = [
  'ELIGIBLE',
  'ELIGIBILITY_UNKNOWN',
  'INELIGIBLE',
] as const;

export const MATCH_CONFIDENCE_VALUES = ['HIGH', 'MEDIUM', 'LOW'] as const;

export const MATCH_FRESHNESS_STATUS_VALUES = ['CURRENT', 'STALE'] as const;

export const AI_FAILURE_MODE_VALUES = ['resilient', 'strict'] as const;

export const MATCH_SORT_BY_VALUES = ['score', 'computedAt', 'deadline'] as const;

const emptyStringToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  }
  return val;
};

export const matchOpportunityIdParamSchema = z
  .object({
    opportunityId: z
      .string()
      .trim()
      .min(1, 'opportunityId is required')
      .max(120, 'opportunityId is too long'),
  })
  .strict();

export const listMatchesQuerySchema = z
  .object({
    eligibilityStatus: z.enum(MATCH_ELIGIBILITY_STATUS_VALUES).optional(),
    confidence: z.enum(MATCH_CONFIDENCE_VALUES).optional(),
    freshnessStatus: z.enum(MATCH_FRESHNESS_STATUS_VALUES).optional(),
    minScore: z.coerce.number().int().min(0).max(100).optional(),
    category: z.enum(OPPORTUNITY_CATEGORY_VALUES).optional(),
    workMode: z.enum(OPPORTUNITY_WORK_MODE_VALUES).optional(),
    countryCode: z.preprocess(emptyStringToUndefined, countryCodeSchema.optional()),
    search: z.preprocess(emptyStringToUndefined, z.string().trim().min(1).max(120).optional()),
    deadlineWithinDays: z.preprocess(
      emptyStringToUndefined,
      z.coerce.number().int().min(1).max(365).optional(),
    ),
    sortBy: z.enum(MATCH_SORT_BY_VALUES).default('score'),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();

export const recomputeMatchBodySchema = z
  .object({
    force: z.boolean().optional().default(false),
    aiFailureMode: z.enum(AI_FAILURE_MODE_VALUES).optional().default('resilient'),
  })
  .strict();

export const recomputeBatchMatchesBodySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1, 'limit must be at least 1')
      .max(
        MAX_MATCH_RECOMPUTE_BATCH_LIMIT,
        `limit cannot exceed ${MAX_MATCH_RECOMPUTE_BATCH_LIMIT}`,
      )
      .optional()
      .default(DEFAULT_MATCH_RECOMPUTE_BATCH_LIMIT),
    force: z.boolean().optional().default(false),
    includeIneligible: z.boolean().optional().default(false),
    aiFailureMode: z.enum(AI_FAILURE_MODE_VALUES).optional().default('resilient'),
    category: z.enum(OPPORTUNITY_CATEGORY_VALUES).optional(),
    workMode: z.enum(OPPORTUNITY_WORK_MODE_VALUES).optional(),
    countryCode: z.preprocess(emptyStringToUndefined, countryCodeSchema.optional()),
    status: z.enum(OPPORTUNITY_STATUS_VALUES).optional(),
    opportunityIds: z
      .array(z.string().trim().min(1, 'opportunityId must not be empty').max(120))
      .min(1, 'opportunityIds must contain at least one ID when provided')
      .max(
        MAX_MATCH_RECOMPUTE_BATCH_LIMIT,
        `opportunityIds cannot exceed ${MAX_MATCH_RECOMPUTE_BATCH_LIMIT} items`,
      )
      .optional(),
  })
  .strict();

export type MatchOpportunityIdParam = z.infer<typeof matchOpportunityIdParamSchema>;
export type ListMatchesQuery = z.infer<typeof listMatchesQuerySchema>;
export type RecomputeMatchBody = z.infer<typeof recomputeMatchBodySchema>;
export type RecomputeBatchMatchesBody = z.infer<typeof recomputeBatchMatchesBodySchema>;
