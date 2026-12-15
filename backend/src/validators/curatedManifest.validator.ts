import { z } from 'zod';
import {
  countryCodeSchema,
  httpUrlSchema,
  nullableHttpUrlSchema,
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_STATUS_VALUES,
  OPPORTUNITY_WORK_MODE_VALUES,
} from './opportunity.validator.js';

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidCalendarDateOnly(value: string): boolean {
  if (!DATE_ONLY_PATTERN.test(value)) return false;
  const [yStr, mStr, dStr] = value.split('-');
  const year = Number.parseInt(yStr!, 10);
  const month = Number.parseInt(mStr!, 10);
  const day = Number.parseInt(dStr!, 10);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Validates either an ISO date-only string (`YYYY-MM-DD`) or a full ISO-8601 datetime with explicit timezone (`Z` or `±HH:MM`).
 */
export function isValidCuratedDateString(value: string): boolean {
  const trimmed = value.trim();
  if (DATE_ONLY_PATTERN.test(trimmed)) {
    return isValidCalendarDateOnly(trimmed);
  }
  if (ISO_DATETIME_WITH_TZ_PATTERN.test(trimmed)) {
    const parsed = new Date(trimmed);
    return !Number.isNaN(parsed.getTime());
  }
  return false;
}

/**
 * Parses a validated curated date string into a UTC Date.
 * Date-only values map cleanly to day boundaries (`00:00:00.000Z` for start, `23:59:59.000Z` for end).
 */
export function parseCuratedDate(
  value: string | null | undefined,
  boundary: 'start' | 'end' = 'start',
): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!isValidCuratedDateString(trimmed)) {
    return null;
  }

  if (DATE_ONLY_PATTERN.test(trimmed)) {
    return new Date(
      boundary === 'end' ? `${trimmed}T23:59:59.000Z` : `${trimmed}T00:00:00.000Z`,
    );
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

const curatedDateStringSchema = z
  .string()
  .trim()
  .refine(
    isValidCuratedDateString,
    'Date must be YYYY-MM-DD or full ISO-8601 datetime with explicit timezone (Z or ±HH:MM)',
  );

const nullableCuratedDateSchema = z.preprocess((value) => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim().length === 0) return null;
  return value;
}, curatedDateStringSchema.nullable());

const nullableTrimmedText = (maxLen: number) =>
  z.preprocess((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' && value.trim().length === 0) return null;
    return value;
  }, z.string().trim().min(1).max(maxLen).nullable());

export const curatedOpportunityEntrySchema = z
  .object({
    manifestId: z
      .string()
      .trim()
      .min(2, 'manifestId is required')
      .max(120, 'manifestId is too long')
      .regex(
        /^[a-z0-9]+(?:[-_:][a-z0-9]+)*$/,
        'manifestId must be lowercase alphanumeric slug segments separated by -, _, or :',
      ),
    programmeName: z.string().trim().min(1).max(150),
    title: z.string().trim().min(1).max(300),
    category: z.enum(OPPORTUNITY_CATEGORY_VALUES),
    description: z.string().trim().min(1).max(20000),
    organization: nullableTrimmedText(255).optional().default(null),
    officialUrl: httpUrlSchema,
    applicationUrl: nullableHttpUrlSchema.optional().default(null),
    officialReferenceUrl: httpUrlSchema,
    countryCode: countryCodeSchema.default('UNKNOWN'),
    location: nullableTrimmedText(255).optional().default(null),
    workMode: z.enum(OPPORTUNITY_WORK_MODE_VALUES).optional().default('UNKNOWN'),
    eligibilityCriteria: nullableTrimmedText(4000).optional().default(null),
    skills: z.array(z.string().trim().min(1).max(80)).max(50).optional().default([]),
    applicationOpenDate: nullableCuratedDateSchema.optional().default(null),
    applicationDeadline: nullableCuratedDateSchema.optional().default(null),
    programmeStartDate: nullableCuratedDateSchema.optional().default(null),
    programmeEndDate: nullableCuratedDateSchema.optional().default(null),
    status: z.enum(OPPORTUNITY_STATUS_VALUES),
    lastVerifiedAt: curatedDateStringSchema,
    reopened: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const appOpen = parseCuratedDate(entry.applicationOpenDate, 'start');
    const appDeadline = parseCuratedDate(entry.applicationDeadline, 'end');
    const progStart = parseCuratedDate(entry.programmeStartDate, 'start');
    const progEnd = parseCuratedDate(entry.programmeEndDate, 'end');

    if (appOpen && appDeadline && appDeadline.getTime() < appOpen.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['applicationDeadline'],
        message: 'applicationDeadline must not precede applicationOpenDate',
      });
    }

    if (progStart && progEnd && progEnd.getTime() < progStart.getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['programmeEndDate'],
        message: 'programmeEndDate must not precede programmeStartDate',
      });
    }

    if (appDeadline && progEnd && progEnd.getTime() < appOpenOrDeadline(appOpen, appDeadline).getTime()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['programmeEndDate'],
        message: 'programmeEndDate must not precede application window dates',
      });
    }
  });

function appOpenOrDeadline(open: Date | null, deadline: Date): Date {
  return open ?? deadline;
}

export const curatedOpportunityManifestSchema = z
  .object({
    manifestVersion: z.literal('1'),
    manifestKey: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'manifestKey must be a lowercase kebab-case identifier'),
    title: z.string().trim().min(1).max(200),
    updatedAt: curatedDateStringSchema,
    opportunities: z.array(curatedOpportunityEntrySchema).max(500),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenIds = new Set<string>();
    for (let i = 0; i < manifest.opportunities.length; i += 1) {
      const id = manifest.opportunities[i]!.manifestId;
      if (seenIds.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['opportunities', i, 'manifestId'],
          message: `Duplicate manifestId "${id}" in curated manifest`,
        });
      }
      seenIds.add(id);
    }
  });

export type CuratedOpportunityEntry = z.infer<typeof curatedOpportunityEntrySchema>;
export type CuratedOpportunityManifest = z.infer<typeof curatedOpportunityManifestSchema>;
