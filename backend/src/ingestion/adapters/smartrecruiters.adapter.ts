import { z } from 'zod';
import { BadRequestError } from '../../utils/appError.js';
import { tryNormalizeApplicationUrl } from '../../utils/urlNormalize.js';
import {
  countryCodeSchema,
  MAX_RAW_PAYLOAD_BYTES,
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_WORK_MODE_VALUES,
} from '../../validators/opportunity.validator.js';
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  AdapterNormalizeOutcome,
  OpportunitySourceAdapter,
  SourceMetadata,
} from '../types.js';

type OpportunityCategory = (typeof OPPORTUNITY_CATEGORY_VALUES)[number];
type OpportunityWorkMode = (typeof OPPORTUNITY_WORK_MODE_VALUES)[number];

export const SMARTRECRUITERS_DEFAULT_API_ORIGIN = 'https://api.smartrecruiters.com';
export const SMARTRECRUITERS_DEFAULT_PAGE_SIZE = 100;
export const SMARTRECRUITERS_MAX_PAGE_SIZE = 100;
export const SMARTRECRUITERS_DEFAULT_MAX_PAGES = 20;
export const SMARTRECRUITERS_MAX_ALLOWED_PAGES = 100;
export const SMARTRECRUITERS_DEFAULT_MAX_DESCRIPTION_LENGTH = 16000;

const IDENTIFIER_SLUG_PATTERN = /^[a-zA-Z0-9._-]+$/;

export const smartRecruitersSourceConfigSchema = z
  .object({
    companyIdentifier: z
      .string()
      .trim()
      .min(1, 'SmartRecruiters companyIdentifier is required')
      .max(120, 'SmartRecruiters companyIdentifier is too long')
      .regex(
        IDENTIFIER_SLUG_PATTERN,
        'companyIdentifier may only contain letters, digits, dots, underscores, and hyphens',
      )
      .refine((value) => !value.includes('..'), 'companyIdentifier must not contain ".."'),
    organizationName: z.string().trim().min(1).max(255).optional(),
    defaultCountryCode: countryCodeSchema.optional(),
    includeOtherRoles: z.boolean().optional().default(false),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(SMARTRECRUITERS_MAX_PAGE_SIZE)
      .optional()
      .default(SMARTRECRUITERS_DEFAULT_PAGE_SIZE),
    maxPages: z
      .number()
      .int()
      .min(1)
      .max(SMARTRECRUITERS_MAX_ALLOWED_PAGES)
      .optional()
      .default(SMARTRECRUITERS_DEFAULT_MAX_PAGES),
    maxDescriptionLength: z
      .number()
      .int()
      .min(200)
      .max(20000)
      .optional()
      .default(SMARTRECRUITERS_DEFAULT_MAX_DESCRIPTION_LENGTH),
  })
  .strict();

export type SmartRecruitersSourceConfig = z.infer<typeof smartRecruitersSourceConfigSchema>;

const smartRecruitersIdSchema = z
  .union([z.string(), z.number().transform((value) => String(value))])
  .nullable()
  .optional();

const labelValueSchema = z
  .object({
    id: smartRecruitersIdSchema,
    label: z.string().nullable().optional(),
  })
  .passthrough();

const smartRecruitersLocationSchema = z
  .object({
    city: z.string().nullable().optional(),
    region: z.string().nullable().optional(),
    country: z.string().nullable().optional(),
    countryCode: z.string().nullable().optional(),
    remote: z.boolean().nullable().optional(),
    hybrid: z.boolean().nullable().optional(),
    manual: z.boolean().nullable().optional(),
  })
  .passthrough();

const jobAdSectionSchema = z.union([
  z.string(),
  z
    .object({
      title: z.string().nullable().optional(),
      text: z.string().nullable().optional(),
    })
    .passthrough(),
]);

const smartRecruitersJobAdSchema = z
  .object({
    sections: z
      .object({
        companyDescription: jobAdSectionSchema.nullable().optional(),
        jobDescription: jobAdSectionSchema.nullable().optional(),
        qualifications: jobAdSectionSchema.nullable().optional(),
        additionalInformation: jobAdSectionSchema.nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    companyDescription: jobAdSectionSchema.nullable().optional(),
    jobDescription: jobAdSectionSchema.nullable().optional(),
    qualifications: jobAdSectionSchema.nullable().optional(),
    additionalInformation: jobAdSectionSchema.nullable().optional(),
  })
  .passthrough();

const customFieldEntrySchema = z
  .object({
    fieldId: smartRecruitersIdSchema,
    fieldLabel: z.string().nullable().optional(),
    valueId: smartRecruitersIdSchema,
    valueLabel: z.string().nullable().optional(),
  })
  .passthrough();

const smartRecruitersPostingSchema = z
  .object({
    id: z.string().optional(),
    uuid: z.string().nullable().optional(),
    name: z.string().optional(),
    refNumber: z.string().nullable().optional(),
    company: z
      .object({
        identifier: z.string().nullable().optional(),
        name: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    releasedDate: z.string().nullable().optional(),
    unpublishOn: z.string().nullable().optional(),
    location: smartRecruitersLocationSchema.nullable().optional(),
    department: labelValueSchema.nullable().optional(),
    function: labelValueSchema.nullable().optional(),
    typeOfEmployment: labelValueSchema.nullable().optional(),
    experienceLevel: labelValueSchema.nullable().optional(),
    customField: z.array(customFieldEntrySchema).nullable().optional(),
    jobAd: smartRecruitersJobAdSchema.nullable().optional(),
    jobAdUrl: z.string().nullable().optional(),
    postingUrl: z.string().nullable().optional(),
    applyUrl: z.string().nullable().optional(),
    ref: z.string().nullable().optional(),
    // Internal adapter marker when fetching individual posting details fails cleanly.
    __detailFetchError: z.string().optional(),
  })
  .passthrough();

type SmartRecruitersPosting = z.infer<typeof smartRecruitersPostingSchema>;

const smartRecruitersListEnvelopeSchema = z
  .object({
    offset: z.number().int().min(0),
    limit: z.number().int().min(1),
    totalFound: z.number().int().min(0),
    content: z.array(z.unknown()),
  })
  .passthrough();

const HTML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&ndash;': '-',
  '&mdash;': '-',
  '&bull;': '*',
};

const FELLOWSHIP_PATTERN = /\b(fellowship|fellow)\b/i;
const FALSE_FELLOW_PATTERN = /\bfellow\s+(employees|engineers|builders|team\s+members)\b/i;
const INTERNSHIP_PATTERN =
  /\b(intern|interns|internship|internships|co-?op|apprentice|apprenticeship|summer\s+analyst|student\s+trainee|industrial\s+placement|studentships?|(?:summer|technical|administrative)\s+students?)\b/i;
const STUDENT_PROGRAMME_LABEL_PATTERN =
  /^(technical students|administrative students|summer students|trainees?)$/i;
const DOCTORAL_STUDENT_PATTERN = /\bdoctoral\s+students?(?:hips?)?\b/i;
const AMBIGUOUS_RESEARCH_PATTERN =
  /\b(research\s+resident|ai\s+resident|residency|student\s+opportunity|early\s+talent)\b/i;
const REGULAR_ROLE_PATTERN =
  /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|vice\s+president|head\s+of|architect|executive)\b/i;

const COUNTRY_ALIAS_TO_ISO: Record<string, string> = {
  GLOBAL: 'GLOBAL',
  WORLDWIDE: 'GLOBAL',
  INTERNATIONAL: 'GLOBAL',
  IN: 'IN',
  IND: 'IN',
  INDIA: 'IN',
  US: 'US',
  USA: 'US',
  'U.S.': 'US',
  'U.S.A.': 'US',
  'UNITED STATES': 'US',
  'UNITED STATES OF AMERICA': 'US',
  GB: 'GB',
  GBR: 'GB',
  UK: 'GB',
  'U.K.': 'GB',
  'UNITED KINGDOM': 'GB',
  'GREAT BRITAIN': 'GB',
  CA: 'CA',
  CAN: 'CA',
  CANADA: 'CA',
  DE: 'DE',
  DEU: 'DE',
  GERMANY: 'DE',
  DEUTSCHLAND: 'DE',
  FR: 'FR',
  FRA: 'FR',
  FRANCE: 'FR',
  SG: 'SG',
  SGP: 'SG',
  SINGAPORE: 'SG',
  AU: 'AU',
  AUS: 'AU',
  AUSTRALIA: 'AU',
  NL: 'NL',
  NLD: 'NL',
  NETHERLANDS: 'NL',
  'THE NETHERLANDS': 'NL',
  IE: 'IE',
  IRL: 'IE',
  IRELAND: 'IE',
  JP: 'JP',
  JPN: 'JP',
  JAPAN: 'JP',
  CH: 'CH',
  CHE: 'CH',
  SWITZERLAND: 'CH',
  SE: 'SE',
  SWE: 'SE',
  SWEDEN: 'SE',
  ES: 'ES',
  ESP: 'ES',
  SPAIN: 'ES',
  IT: 'IT',
  ITA: 'IT',
  ITALY: 'IT',
  PL: 'PL',
  POL: 'PL',
  POLAND: 'PL',
  BR: 'BR',
  BRA: 'BR',
  BRAZIL: 'BR',
  MX: 'MX',
  MEX: 'MX',
  MEXICO: 'MX',
  IL: 'IL',
  ISR: 'IL',
  ISRAEL: 'IL',
  AE: 'AE',
  ARE: 'AE',
  UAE: 'AE',
  'UNITED ARAB EMIRATES': 'AE',
  KR: 'KR',
  KOR: 'KR',
  'SOUTH KOREA': 'KR',
  CN: 'CN',
  CHN: 'CN',
  CHINA: 'CN',
  NZ: 'NZ',
  NZL: 'NZ',
  'NEW ZEALAND': 'NZ',
  PT: 'PT',
  PRT: 'PT',
  PORTUGAL: 'PT',
  AT: 'AT',
  AUT: 'AT',
  AUSTRIA: 'AT',
  BE: 'BE',
  BEL: 'BE',
  BELGIUM: 'BE',
  DK: 'DK',
  DNK: 'DK',
  DENMARK: 'DK',
  FI: 'FI',
  FIN: 'FI',
  FINLAND: 'FI',
  NO: 'NO',
  NOR: 'NO',
  NORWAY: 'NO',
};

const VALID_ISO_ALPHA2 = new Intl.DisplayNames(['en'], { type: 'region' });

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|[a-zA-Z]+);/g, (entity, dec, hex) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : entity;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : entity;
    }
    return HTML_ENTITY_MAP[entity.toLowerCase()] ?? entity;
  });
}

/**
 * Sanitizes SmartRecruiters HTML fragments into normalized plain text.
 */
export function extractSmartRecruitersPlainText(rawHtmlOrText: string | null | undefined): string {
  if (!rawHtmlOrText || rawHtmlOrText.trim().length === 0) {
    return '';
  }

  let text = decodeHtmlEntities(rawHtmlOrText);
  text = text.replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ');
  text = text.replace(/<\s*br\s*\/?>/gi, '\n');
  text = text.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/\s*(?:p|div|li|ul|ol|h[1-6]|tr|section|article|blockquote)\s*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeHtmlEntities(text).replace(/<[^>]+>/g, ' ');

  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, index, arr) => line.length > 0 || (index > 0 && arr[index - 1] !== ''));

  return lines.join('\n').trim();
}

function validateSmartRecruitersOrigin(baseUrl: string | null | undefined): string {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return SMARTRECRUITERS_DEFAULT_API_ORIGIN;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new BadRequestError(
      'Invalid SmartRecruiters baseUrl configuration.',
      'SMARTRECRUITERS_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError(
      'SmartRecruiters baseUrl must use HTTPS protocol.',
      'SMARTRECRUITERS_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.hostname.toLowerCase() !== 'api.smartrecruiters.com') {
    throw new BadRequestError(
      'SmartRecruiters baseUrl must point to official host api.smartrecruiters.com.',
      'SMARTRECRUITERS_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError(
      'SmartRecruiters baseUrl must not contain custom ports, credentials, query parameters, or fragments.',
      'SMARTRECRUITERS_UNTRUSTED_BASE_URL',
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath !== '' && normalizedPath !== '/v1' && normalizedPath !== '/v1/companies') {
    throw new BadRequestError(
      'SmartRecruiters baseUrl path must stay rooted at /v1/companies.',
      'SMARTRECRUITERS_UNTRUSTED_BASE_URL',
    );
  }

  return SMARTRECRUITERS_DEFAULT_API_ORIGIN;
}

export function resolveSmartRecruitersSourceConfig(
  source: SourceMetadata,
): SmartRecruitersSourceConfig {
  const parsed = smartRecruitersSourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid SmartRecruiters source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_SMARTRECRUITERS_CONFIG',
    );
  }
  return parsed.data;
}

export interface SmartRecruitersPaginationParams {
  limit?: number;
  offset?: number;
}

export function buildSmartRecruitersPostingsUrl(
  config: SmartRecruitersSourceConfig,
  sourceBaseUrl?: string | null,
  pagination: SmartRecruitersPaginationParams = {},
): string {
  const origin = validateSmartRecruitersOrigin(sourceBaseUrl);
  const limit = pagination.limit ?? config.pageSize;
  const offset = pagination.offset ?? 0;

  if (!Number.isInteger(limit) || limit < 1 || limit > SMARTRECRUITERS_MAX_PAGE_SIZE) {
    throw new BadRequestError(
      `SmartRecruiters pagination limit must be an integer between 1 and ${SMARTRECRUITERS_MAX_PAGE_SIZE}.`,
      'INVALID_SMARTRECRUITERS_PAGINATION',
    );
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new BadRequestError(
      'SmartRecruiters pagination offset must be a non-negative integer.',
      'INVALID_SMARTRECRUITERS_PAGINATION',
    );
  }

  const url = new URL(
    `${origin}/v1/companies/${encodeURIComponent(config.companyIdentifier)}/postings`,
  );
  url.searchParams.set('destination', 'PUBLIC');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String(offset));
  return url.toString();
}

export function buildSmartRecruitersPostingDetailUrl(
  companyIdentifier: string,
  postingId: string,
  sourceBaseUrl?: string | null,
): string {
  const origin = validateSmartRecruitersOrigin(sourceBaseUrl);
  if (!IDENTIFIER_SLUG_PATTERN.test(postingId) || postingId.includes('..')) {
    throw new BadRequestError(
      'SmartRecruiters postingId contains unsafe characters.',
      'INVALID_SMARTRECRUITERS_POSTING_ID',
    );
  }

  return `${origin}/v1/companies/${encodeURIComponent(companyIdentifier)}/postings/${encodeURIComponent(postingId)}`;
}

function isValidIsoCountryCode(code: string): boolean {
  if (!/^[A-Z]{2}$/.test(code) || code === 'XX' || code === 'ZZ') {
    return false;
  }
  try {
    const resolved = VALID_ISO_ALPHA2.of(code);
    // Intl.DisplayNames returns the raw input code when unknown in CLDR.
    return Boolean(resolved && resolved !== code);
  } catch {
    return false;
  }
}

function normalizeCountryToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const upper = trimmed.toUpperCase();
  if (COUNTRY_ALIAS_TO_ISO[upper]) {
    return COUNTRY_ALIAS_TO_ISO[upper];
  }

  if (isValidIsoCountryCode(upper)) {
    return upper;
  }

  return null;
}

function resolveSmartRecruitersCountryCode(
  location: SmartRecruitersPosting['location'],
  defaultCountryCode: string | undefined,
): string {
  const fromCode = normalizeCountryToken(location?.countryCode);
  if (fromCode) {
    return fromCode;
  }

  const fromName = normalizeCountryToken(location?.country);
  if (fromName) {
    return fromName;
  }

  return defaultCountryCode ?? 'UNKNOWN';
}

function normalizeSmartRecruitersLocationText(
  location: SmartRecruitersPosting['location'],
): string | null {
  if (!location) return null;

  const countryLabel = location.country?.trim() || location.countryCode?.trim().toUpperCase() || null;
  const parts = [location.city?.trim(), location.region?.trim(), countryLabel]
    .filter((value): value is string => Boolean(value && value.length > 0))
    .filter((value, index, arr) => arr.indexOf(value) === index);

  if (parts.length === 0) return null;
  return parts.join(', ').slice(0, 255);
}

function normalizeSmartRecruitersWorkMode(
  location: SmartRecruitersPosting['location'],
): OpportunityWorkMode {
  if (!location) {
    return 'UNKNOWN';
  }

  if (location.hybrid === true) {
    return 'HYBRID';
  }

  if (location.remote === true) {
    return 'REMOTE';
  }

  if (location.remote === false) {
    const hasPhysicalLocation = Boolean(
      location.city?.trim() || location.country?.trim() || location.countryCode?.trim(),
    );
    if (location.hybrid === false || hasPhysicalLocation) {
      return 'ONSITE';
    }
  }

  return 'UNKNOWN';
}

function normalizeReleasedDate(rawDate: string | null | undefined): Date | null {
  if (!rawDate || rawDate.trim().length === 0) {
    return null;
  }
  const parsed = new Date(rawDate.trim());
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed;
}

function hasFellowshipSignal(text: string): boolean {
  if (!FELLOWSHIP_PATTERN.test(text)) {
    return false;
  }
  return !FALSE_FELLOW_PATTERN.test(text);
}

function extractProgrammeLabel(
  customField: SmartRecruitersPosting['customField'],
): string | null {
  if (!customField || customField.length === 0) {
    return null;
  }
  const match = customField.find((entry) => {
    const label = entry.fieldLabel?.trim().toLowerCase();
    return label === 'programme' || label === 'program';
  });
  const value = match?.valueLabel?.trim();
  return value && value.length > 0 ? value : null;
}

function classifySmartRecruitersRole(
  posting: SmartRecruitersPosting,
  includeOtherRoles: boolean,
): { include: boolean; category: OpportunityCategory; reason: string } {
  const title = posting.name?.trim() ?? '';
  const employmentLabel = posting.typeOfEmployment?.label?.trim() ?? '';
  const experienceLabel = posting.experienceLevel?.label?.trim() ?? '';
  const departmentLabel = posting.department?.label?.trim() ?? '';
  const functionLabel = posting.function?.label?.trim() ?? '';
  const programmeLabel = extractProgrammeLabel(posting.customField) ?? '';

  if (
    hasFellowshipSignal(title) ||
    hasFellowshipSignal(employmentLabel) ||
    hasFellowshipSignal(experienceLabel) ||
    hasFellowshipSignal(programmeLabel)
  ) {
    return {
      include: true,
      category: 'FELLOWSHIP',
      reason: 'Matched explicit fellowship signal in posting title or metadata.',
    };
  }

  if (
    !REGULAR_ROLE_PATTERN.test(title) &&
    (INTERNSHIP_PATTERN.test(title) ||
      INTERNSHIP_PATTERN.test(employmentLabel) ||
      INTERNSHIP_PATTERN.test(experienceLabel) ||
      STUDENT_PROGRAMME_LABEL_PATTERN.test(programmeLabel))
  ) {
    return {
      include: true,
      category: 'INTERNSHIP',
      reason: 'Matched explicit internship/studentship/co-op/apprenticeship signal in posting title or metadata.',
    };
  }

  const orgLabels = [departmentLabel, functionLabel].filter(Boolean).join(' ');
  if (
    !REGULAR_ROLE_PATTERN.test(title) &&
    (AMBIGUOUS_RESEARCH_PATTERN.test(title) ||
      DOCTORAL_STUDENT_PATTERN.test(title) ||
      DOCTORAL_STUDENT_PATTERN.test(programmeLabel) ||
      (orgLabels.length > 0 && hasFellowshipSignal(orgLabels)))
  ) {
    return {
      include: true,
      category: 'UNKNOWN',
      reason: 'Matched ambiguous residency/doctoral student signal without explicit category.',
    };
  }

  if (includeOtherRoles) {
    return {
      include: true,
      category: 'OTHER',
      reason: 'Included non-internship/fellowship role because includeOtherRoles is enabled.',
    };
  }

  return {
    include: false,
    category: 'OTHER',
    reason: 'Filtered regular/unrelated role (includeOtherRoles is false).',
  };
}

function extractSectionText(
  section: z.infer<typeof jobAdSectionSchema> | null | undefined,
): { title: string | null; text: string } | null {
  if (!section) return null;
  if (typeof section === 'string') {
    const plain = extractSmartRecruitersPlainText(section);
    return plain ? { title: null, text: plain } : null;
  }
  const plain = extractSmartRecruitersPlainText(section.text);
  if (!plain) return null;
  return {
    title: section.title?.trim() || null,
    text: plain,
  };
}

function buildSmartRecruitersDescription(
  posting: SmartRecruitersPosting,
  maxDescriptionLength: number,
): string | null {
  const jobAd = posting.jobAd;
  if (!jobAd) return null;

  const sectionsSource = jobAd.sections ?? jobAd;
  const orderedKeys: Array<{
    key: 'jobDescription' | 'qualifications' | 'additionalInformation' | 'companyDescription';
    defaultHeading: string;
  }> = [
    { key: 'jobDescription', defaultHeading: 'Job Description' },
    { key: 'qualifications', defaultHeading: 'Qualifications' },
    { key: 'additionalInformation', defaultHeading: 'Additional Information' },
    { key: 'companyDescription', defaultHeading: 'Company Description' },
  ];

  const blocks: string[] = [];
  const seenTexts = new Set<string>();

  for (const { key, defaultHeading } of orderedKeys) {
    const extracted = extractSectionText(
      sectionsSource[key] ?? jobAd[key],
    );
    if (!extracted || seenTexts.has(extracted.text)) {
      continue;
    }
    seenTexts.add(extracted.text);

    const heading = extracted.title ?? defaultHeading;
    if (key === 'jobDescription' && blocks.length === 0) {
      blocks.push(extracted.text);
    } else {
      blocks.push(`${heading}\n${extracted.text}`);
    }
  }

  if (blocks.length === 0) {
    return null;
  }

  return blocks.join('\n\n').slice(0, maxDescriptionLength).trim() || null;
}

function extractPostingExternalId(posting: SmartRecruitersPosting): string | null {
  if (posting.id !== undefined) {
    const trimmed = posting.id.trim();
    return trimmed.length > 0 && trimmed.length <= 255 ? trimmed : null;
  }

  if (typeof posting.uuid === 'string' && posting.uuid.trim().length > 0) {
    const trimmedUuid = posting.uuid.trim();
    return trimmedUuid.length <= 255 ? trimmedUuid : null;
  }

  return null;
}

function hasSufficientDetailInListPosting(posting: SmartRecruitersPosting): boolean {
  const hasDescription = buildSmartRecruitersDescription(posting, 20000) !== null;
  const hasPublicUrl = Boolean(
    tryNormalizeApplicationUrl(posting.applyUrl) ??
      tryNormalizeApplicationUrl(posting.jobAdUrl) ??
      tryNormalizeApplicationUrl(posting.postingUrl),
  );
  return hasDescription && hasPublicUrl;
}

function mergePostingWithDetails(
  listItem: SmartRecruitersPosting,
  detailItem: SmartRecruitersPosting,
): SmartRecruitersPosting {
  return {
    ...listItem,
    ...detailItem,
    location:
      listItem.location || detailItem.location
        ? {
            ...listItem.location,
            ...detailItem.location,
          }
        : null,
    company:
      listItem.company || detailItem.company
        ? {
            ...listItem.company,
            ...detailItem.company,
          }
        : null,
    jobAd: detailItem.jobAd ?? listItem.jobAd ?? null,
  };
}

function buildCompactRawPayload(
  posting: SmartRecruitersPosting,
  description: string,
): Record<string, unknown> {
  // Never store creator or personal contact data in rawPayload.
  const payload: Record<string, unknown> = {
    source: 'smartrecruiters',
    id: posting.id ?? null,
    uuid: posting.uuid ?? null,
    refNumber: posting.refNumber ?? null,
    name: posting.name ?? null,
    releasedDate: posting.releasedDate ?? null,
    unpublishOn: posting.unpublishOn ?? null,
    programme: extractProgrammeLabel(posting.customField),
    company: posting.company
      ? {
          identifier: posting.company.identifier ?? null,
          name: posting.company.name ?? null,
        }
      : null,
    location: posting.location
      ? {
          city: posting.location.city ?? null,
          region: posting.location.region ?? null,
          country: posting.location.country ?? null,
          countryCode: posting.location.countryCode ?? null,
          remote: posting.location.remote ?? null,
          hybrid: posting.location.hybrid ?? null,
        }
      : null,
    department: posting.department?.label ?? null,
    function: posting.function?.label ?? null,
    typeOfEmployment: posting.typeOfEmployment?.label ?? null,
    experienceLevel: posting.experienceLevel?.label ?? null,
    jobAdUrl: posting.jobAdUrl ?? posting.postingUrl ?? null,
    applyUrl: posting.applyUrl ?? null,
    descriptionExcerpt: description.slice(0, 1000),
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.descriptionExcerpt;
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.location;
  }

  return payload;
}

export class SmartRecruitersAdapter implements OpportunitySourceAdapter<unknown> {
  readonly provider = 'SMARTRECRUITERS' as const;

  async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveSmartRecruitersSourceConfig(source);
    const listItems: unknown[] = [];
    const seenIds = new Set<string>();
    const warnings: string[] = [];

    let offset = 0;
    let totalFound: number | null = null;
    let completedCompletely = false;
    let skippedOrFailedPages = 0;

    for (let pageIndex = 0; pageIndex < config.maxPages; pageIndex += 1) {
      const pageUrl = buildSmartRecruitersPostingsUrl(config, source.baseUrl, {
        limit: config.pageSize,
        offset,
      });

      let rawPageData: unknown;
      try {
        const result = await ctx.httpClient.fetchJson<unknown>(pageUrl, {
          signal: ctx.signal,
          allowedHosts: ['api.smartrecruiters.com'],
        });
        rawPageData = result.data;
      } catch (error) {
        if (pageIndex === 0) {
          throw error;
        }
        skippedOrFailedPages += 1;
        warnings.push(
          `SmartRecruiters list fetch stopped at offset=${offset}: ${
            error instanceof Error ? error.message : 'Unknown fetch error'
          }`,
        );
        completedCompletely = false;
        break;
      }

      if (typeof rawPageData !== 'object' || rawPageData === null || Array.isArray(rawPageData)) {
        const errorMessage = `SmartRecruiters response for "${source.sourceKey}" must be a pagination object.`;
        if (pageIndex === 0) {
          throw new BadRequestError(errorMessage, 'SMARTRECRUITERS_INVALID_RESPONSE');
        }
        skippedOrFailedPages += 1;
        warnings.push(`${errorMessage} (offset=${offset})`);
        completedCompletely = false;
        break;
      }

      const parsedPage = smartRecruitersListEnvelopeSchema.safeParse(rawPageData);
      if (!parsedPage.success) {
        const errorMessage = `SmartRecruiters pagination envelope failed validation for "${source.sourceKey}".`;
        if (pageIndex === 0) {
          throw new BadRequestError(errorMessage, 'SMARTRECRUITERS_INVALID_RESPONSE');
        }
        skippedOrFailedPages += 1;
        warnings.push(`${errorMessage} (offset=${offset})`);
        completedCompletely = false;
        break;
      }

      const page = parsedPage.data;
      if (page.offset !== offset) {
        const errorMessage = `SmartRecruiters returned mismatched offset=${page.offset} (expected ${offset}).`;
        if (pageIndex === 0) {
          throw new BadRequestError(errorMessage, 'SMARTRECRUITERS_INVALID_PAGINATION');
        }
        skippedOrFailedPages += 1;
        warnings.push(errorMessage);
        completedCompletely = false;
        break;
      }

      totalFound = page.totalFound;

      if (page.content.length === 0) {
        if (offset === 0 && page.totalFound === 0) {
          completedCompletely = true;
        } else if (offset >= page.totalFound) {
          completedCompletely = true;
        } else {
          skippedOrFailedPages += 1;
          warnings.push(
            `SmartRecruiters returned empty page at offset=${offset} while totalFound=${page.totalFound}.`,
          );
          completedCompletely = false;
        }
        break;
      }

      let validIdsOnPage = 0;
      let newIdsOnPage = 0;
      for (const entry of page.content) {
        const entryId = this.extractExternalId(entry);
        if (entryId) {
          validIdsOnPage += 1;
          if (!seenIds.has(entryId)) {
            newIdsOnPage += 1;
          }
        }
      }

      if (pageIndex > 0 && validIdsOnPage > 0 && newIdsOnPage === 0) {
        skippedOrFailedPages += 1;
        warnings.push(
          `Detected repeated SmartRecruiters page at offset=${offset}; halting pagination.`,
        );
        completedCompletely = false;
        break;
      }

      for (const entry of page.content) {
        const entryId = this.extractExternalId(entry);
        if (entryId) {
          seenIds.add(entryId);
        }
        listItems.push(entry);
      }

      const nextOffset = offset + page.content.length;
      if (nextOffset > page.totalFound) {
        skippedOrFailedPages += 1;
        warnings.push(
          `SmartRecruiters returned ${nextOffset} cumulative items exceeding reported totalFound=${page.totalFound}.`,
        );
        completedCompletely = false;
        break;
      }

      if (nextOffset === page.totalFound) {
        completedCompletely = true;
        break;
      }

      offset = nextOffset;

      if (pageIndex === config.maxPages - 1) {
        warnings.push(
          `Reached configured maxPages safety limit (${config.maxPages}) at offset=${offset}/${totalFound}.`,
        );
        completedCompletely = false;
      }
    }

    const enrichedItems: unknown[] = [];

    for (const rawItem of listItems) {
      const parsedItem = smartRecruitersPostingSchema.safeParse(rawItem);
      if (!parsedItem.success) {
        enrichedItems.push(rawItem);
        continue;
      }

      const posting = parsedItem.data;
      const externalId = extractPostingExternalId(posting);
      if (!externalId || !posting.name?.trim()) {
        enrichedItems.push(rawItem);
        continue;
      }

      const classification = classifySmartRecruitersRole(posting, config.includeOtherRoles);
      if (!classification.include || hasSufficientDetailInListPosting(posting)) {
        enrichedItems.push(posting);
        continue;
      }

      // List endpoint does not include full jobAd sections/applyUrl; enrich eligible postings individually.
      const detailId = posting.id?.trim() || posting.uuid?.trim();
      if (!detailId) {
        enrichedItems.push(posting);
        continue;
      }

      try {
        const detailUrl = buildSmartRecruitersPostingDetailUrl(
          config.companyIdentifier,
          detailId,
          source.baseUrl,
        );
        const detailRes = await ctx.httpClient.fetchJson<unknown>(detailUrl, {
          signal: ctx.signal,
          allowedHosts: ['api.smartrecruiters.com'],
        });
        const parsedDetail = smartRecruitersPostingSchema.safeParse(detailRes.data);
        if (!parsedDetail.success) {
          warnings.push(`SmartRecruiters detail response for "${detailId}" was malformed.`);
          enrichedItems.push({
            ...posting,
            __detailFetchError: 'SmartRecruiters posting detail payload was malformed.',
          });
          continue;
        }
        enrichedItems.push(mergePostingWithDetails(posting, parsedDetail.data));
      } catch (detailError) {
        const message =
          detailError instanceof Error ? detailError.message : 'Posting detail request failed';
        warnings.push(`SmartRecruiters detail fetch failed for "${detailId}": ${message}`);
        enrichedItems.push({
          ...posting,
          __detailFetchError: message,
        });
      }
    }

    return {
      items: enrichedItems,
      completedCompletely,
      fetchedCount: enrichedItems.length,
      ...(skippedOrFailedPages > 0 ? { skippedOrFailedPages } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  extractExternalId(rawRecord: unknown): string | null {
    const parsed = smartRecruitersPostingSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return null;
    }
    return extractPostingExternalId(parsed.data);
  }

  normalizeRecord(rawRecord: unknown, source: SourceMetadata): AdapterNormalizeOutcome {
    const config = resolveSmartRecruitersSourceConfig(source);

    const parsed = smartRecruitersPostingSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return {
        kind: 'invalid',
        reason: 'SmartRecruiters posting record does not match expected schema.',
      };
    }

    const posting = parsed.data;
    const externalId = extractPostingExternalId(posting);
    if (!externalId) {
      return {
        kind: 'invalid',
        reason: 'SmartRecruiters posting is missing a valid external identifier (id or uuid).',
      };
    }

    if (posting.__detailFetchError) {
      return {
        kind: 'invalid',
        externalId,
        reason: `SmartRecruiters detail fetch failed: ${posting.__detailFetchError}`,
      };
    }

    const title = posting.name?.trim();
    if (!title) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'SmartRecruiters posting is missing a non-empty name/title.',
      };
    }

    const classification = classifySmartRecruitersRole(posting, config.includeOtherRoles);
    if (!classification.include) {
      return {
        kind: 'filtered',
        externalId,
        reason: classification.reason,
      };
    }

    const normalizedApplyUrl = tryNormalizeApplicationUrl(posting.applyUrl);
    const normalizedJobAdUrl =
      tryNormalizeApplicationUrl(posting.jobAdUrl) ??
      tryNormalizeApplicationUrl(posting.postingUrl);

    const applicationUrl = normalizedApplyUrl ?? normalizedJobAdUrl;
    if (!applicationUrl) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'SmartRecruiters posting is missing a valid HTTP(S) applyUrl or jobAdUrl.',
      };
    }

    const description = buildSmartRecruitersDescription(posting, config.maxDescriptionLength);
    if (!description) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'SmartRecruiters posting is missing jobAd description content.',
      };
    }

    const location = normalizeSmartRecruitersLocationText(posting.location);
    const workMode = normalizeSmartRecruitersWorkMode(posting.location);
    const countryCode = resolveSmartRecruitersCountryCode(
      posting.location,
      config.defaultCountryCode,
    );
    const organization =
      config.organizationName ??
      (posting.company?.name?.trim() || source.name.trim() || null);
    const employmentType = posting.typeOfEmployment?.label?.trim()
      ? posting.typeOfEmployment.label.trim().slice(0, 120)
      : null;
    const publishedAt = normalizeReleasedDate(posting.releasedDate);
    const sourceUrl = normalizedJobAdUrl ?? applicationUrl;
    const rawPayload = buildCompactRawPayload(posting, description);

    return {
      kind: 'opportunity',
      externalId,
      input: {
        sourceTitle: title.slice(0, 300),
        sourceUrl,
        title: title.slice(0, 300),
        organization: organization ? organization.slice(0, 255) : null,
        category: classification.category,
        description,
        applicationUrl,
        countryCode,
        location,
        workMode,
        employmentType,
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline: null,
        sourceDeadlineText: null,
        publishedAt,
        sourceUpdatedAt: null,
        lastVerifiedAt: new Date(),
        status: 'OPEN',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills: [],
        rawPayload,
      },
    };
  }
}

export const smartRecruitersAdapter = new SmartRecruitersAdapter();
