import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BadRequestError } from '../../utils/appError.js';
import { tryNormalizeApplicationUrl } from '../../utils/urlNormalize.js';
import {
  countryCodeSchema,
  MAX_RAW_PAYLOAD_BYTES,
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_WORK_MODE_VALUES,
} from '../../validators/opportunity.validator.js';

type OpportunityCategory = (typeof OPPORTUNITY_CATEGORY_VALUES)[number];
type OpportunityWorkMode = (typeof OPPORTUNITY_WORK_MODE_VALUES)[number];
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  AdapterNormalizeOutcome,
  OpportunitySourceAdapter,
  SourceMetadata,
} from '../types.js';

export const ASHBY_DEFAULT_API_ORIGIN = 'https://api.ashbyhq.com';
export const ASHBY_DEFAULT_MAX_DESCRIPTION_LENGTH = 16000;

const BOARD_SLUG_PATTERN = /^[a-zA-Z0-9._-]+$/;

export const ashbySourceConfigSchema = z
  .object({
    boardName: z
      .string()
      .trim()
      .min(1, 'Ashby boardName is required')
      .max(120, 'Ashby boardName is too long')
      .regex(
        BOARD_SLUG_PATTERN,
        'Ashby boardName may only contain letters, digits, dots, underscores, and hyphens',
      ),
    organizationName: z.string().trim().min(1).max(255).optional(),
    defaultCountryCode: countryCodeSchema.optional(),
    includeOtherRoles: z.boolean().optional().default(false),
    includeCompensation: z.boolean().optional().default(false),
    maxDescriptionLength: z
      .number()
      .int()
      .min(200)
      .max(20000)
      .optional()
      .default(ASHBY_DEFAULT_MAX_DESCRIPTION_LENGTH),
  })
  .strict();

export type AshbySourceConfig = z.infer<typeof ashbySourceConfigSchema>;

const ashbyPostalAddressSchema = z
  .object({
    addressLocality: z.string().nullable().optional(),
    addressRegion: z.string().nullable().optional(),
    addressCountry: z.string().nullable().optional(),
  })
  .passthrough();

const ashbySecondaryLocationSchema = z
  .object({
    location: z.string().nullable().optional(),
    address: ashbyPostalAddressSchema.nullable().optional(),
  })
  .passthrough();

const ashbyJobSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    location: z.string().nullable().optional(),
    secondaryLocations: z.array(ashbySecondaryLocationSchema).nullable().optional(),
    department: z.string().nullable().optional(),
    team: z.string().nullable().optional(),
    isListed: z.boolean().nullable().optional(),
    isRemote: z.boolean().nullable().optional(),
    workplaceType: z.string().nullable().optional(),
    descriptionHtml: z.string().nullable().optional(),
    descriptionPlain: z.string().nullable().optional(),
    publishedAt: z.string().nullable().optional(),
    employmentType: z.string().nullable().optional(),
    address: z
      .object({
        postalAddress: ashbyPostalAddressSchema.nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    jobUrl: z.string().nullable().optional(),
    applyUrl: z.string().nullable().optional(),
    compensation: z
      .object({
        compensationTierSummary: z.string().nullable().optional(),
        scrapeableCompensationSalarySummary: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export type AshbyJobPosting = z.infer<typeof ashbyJobSchema>;

const ashbyBoardEnvelopeSchema = z
  .object({
    apiVersion: z.union([z.string().min(1), z.number()]).optional(),
    jobs: z.array(z.unknown()),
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
  /\b(intern|interns|internship|internships|co-?op|apprentice|apprenticeship|summer\s+analyst|student\s+trainee|industrial\s+placement)\b/i;
const AMBIGUOUS_RESEARCH_PATTERN = /\b(research\s+resident|ai\s+resident|residency)\b/i;
const REGULAR_ROLE_PATTERN =
  /\b(senior|sr\.?|staff|principal|lead|manager|director|vp|vice\s+president|head\s+of|architect|executive)\b/i;

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  GLOBAL: 'GLOBAL',
  WORLDWIDE: 'GLOBAL',
  INTERNATIONAL: 'GLOBAL',
  ANYWHERE: 'GLOBAL',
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
};

const LOCATION_COUNTRY_PATTERNS: Array<{ pattern: RegExp; code: string }> = [
  { pattern: /\b(worldwide|global|remote\s*[-–]\s*global|anywhere)\b/i, code: 'GLOBAL' },
  { pattern: /\b(india|bengaluru|bangalore|mumbai|hyderabad|delhi|ncr|pune|chennai)\b/i, code: 'IN' },
  { pattern: /\b(united states|u\.s\.a\.?|usa)\b/i, code: 'US' },
  { pattern: /(?:,\s*|[-–(]\s*)(us)(?:\s*[)]|$)/i, code: 'US' },
  { pattern: /\b(united kingdom|uk|london,\s*uk)\b/i, code: 'GB' },
  { pattern: /(?:,\s*|[-–(]\s*)(uk)(?:\s*[)]|$)/i, code: 'GB' },
  { pattern: /\bcanada\b/i, code: 'CA' },
  { pattern: /\bgermany\b/i, code: 'DE' },
  { pattern: /\bfrance\b/i, code: 'FR' },
  { pattern: /\bsingapore\b/i, code: 'SG' },
  { pattern: /\baustralia\b/i, code: 'AU' },
  { pattern: /\bnetherlands\b/i, code: 'NL' },
  { pattern: /\bireland\b/i, code: 'IE' },
  { pattern: /\bjapan\b/i, code: 'JP' },
  { pattern: /\bswitzerland\b/i, code: 'CH' },
];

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
 * Sanitizes HTML/plain descriptions from Ashby postings into readable plain text.
 * Strips script/style content, translates block tags into structural newlines, removes remaining tags,
 * decodes HTML entities, and collapses redundant whitespace.
 */
export function extractAshbyPlainText(rawHtmlOrText: string | null | undefined): string {
  if (!rawHtmlOrText || rawHtmlOrText.trim().length === 0) {
    return '';
  }

  let text = decodeHtmlEntities(rawHtmlOrText);
  text = text.replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ');
  text = text.replace(/<\s*br\s*\/?>/gi, '\n');
  text = text.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/\s*(?:p|div|li|ul|ol|h[1-6]|tr|section|article|blockquote)\s*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  // Decode a second time in case Ashby escaped HTML markup inside text nodes.
  text = decodeHtmlEntities(text).replace(/<[^>]+>/g, ' ');

  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, index, arr) => line.length > 0 || (index > 0 && arr[index - 1] !== ''));

  return lines.join('\n').trim();
}

function normalizeCountryToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const upper = trimmed.toUpperCase();
  if (COUNTRY_NAME_TO_ISO[upper]) {
    return COUNTRY_NAME_TO_ISO[upper];
  }

  // Only pass through exact 2-letter uppercase tokens if they are plausible ISO-2 codes
  // mapped above or well-formed alpha-2 codes excluding ambiguous placeholders.
  if (/^[A-Z]{2}$/.test(upper) && upper !== 'XX' && upper !== 'ZZ') {
    return upper;
  }

  return null;
}

function extractLocationCountriesFromSecondary(
  secondaryLocations: AshbyJobPosting['secondaryLocations'],
): string | null {
  if (!secondaryLocations || secondaryLocations.length === 0) {
    return null;
  }

  const resolved = new Set<string>();
  for (const loc of secondaryLocations) {
    const direct = normalizeCountryToken(loc.address?.addressCountry);
    if (direct) {
      resolved.add(direct);
      continue;
    }

    if (loc.location) {
      let matched: string | null = null;
      for (const entry of LOCATION_COUNTRY_PATTERNS) {
        if (entry.pattern.test(loc.location)) {
          matched = entry.code;
          break;
        }
      }
      if (!matched) {
        return null;
      }
      resolved.add(matched);
    } else {
      return null;
    }
  }

  // Only infer a single country when every secondary location agrees on one country.
  if (resolved.size === 1) {
    return Array.from(resolved)[0] ?? null;
  }
  return null;
}

function resolveAshbyCountryCode(
  posting: AshbyJobPosting,
  locationText: string | null,
  defaultCountryCode: string | undefined,
): string {
  const postalCountry = normalizeCountryToken(posting.address?.postalAddress?.addressCountry);
  if (postalCountry) {
    return postalCountry;
  }

  if (locationText) {
    for (const entry of LOCATION_COUNTRY_PATTERNS) {
      if (entry.pattern.test(locationText)) {
        return entry.code;
      }
    }
  }

  const unifiedSecondaryCountry = extractLocationCountriesFromSecondary(posting.secondaryLocations);
  if (unifiedSecondaryCountry) {
    return unifiedSecondaryCountry;
  }

  return defaultCountryCode ?? 'UNKNOWN';
}

function normalizeAshbyWorkMode(
  workplaceType: string | null | undefined,
  isRemote: boolean | null | undefined,
  locationText: string | null,
): OpportunityWorkMode {
  if (workplaceType) {
    const normalized = workplaceType.trim().toLowerCase().replace(/[\s_-]+/g, '');
    if (normalized === 'remote') return 'REMOTE';
    if (normalized === 'hybrid') return 'HYBRID';
    if (normalized === 'onsite' || normalized === 'inoffice') return 'ONSITE';
  }

  if (isRemote === true) {
    return 'REMOTE';
  }

  if (locationText) {
    if (/\bhybrid\b/i.test(locationText)) return 'HYBRID';
    if (/\bremote\b/i.test(locationText)) return 'REMOTE';
    if (/\bon[\s-]?site\b/i.test(locationText)) return 'ONSITE';
  }

  return 'UNKNOWN';
}

function normalizeAshbyLocation(posting: AshbyJobPosting): string | null {
  const direct = posting.location?.trim();
  if (direct && direct.length > 0) {
    return direct.slice(0, 255);
  }

  const postal = posting.address?.postalAddress;
  if (!postal) return null;

  const parts = [postal.addressLocality, postal.addressRegion, postal.addressCountry]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value && value.length > 0));

  if (parts.length === 0) return null;
  return parts.join(', ').slice(0, 255);
}

function normalizePublishedAt(rawPublishedAt: string | null | undefined): Date | null {
  if (!rawPublishedAt || rawPublishedAt.trim().length === 0) {
    return null;
  }

  const parsed = new Date(rawPublishedAt.trim());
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

function classifyAshbyRole(
  title: string,
  employmentType: string | null,
  department: string | null,
  team: string | null,
  includeOtherRoles: boolean,
): { include: boolean; category: OpportunityCategory; reason: string } {
  const isInternEmployment = employmentType?.toLowerCase() === 'intern';

  if (
    hasFellowshipSignal(title) ||
    (employmentType && hasFellowshipSignal(employmentType))
  ) {
    return {
      include: true,
      category: 'FELLOWSHIP',
      reason: 'Matched explicit fellowship signal in title or employmentType.',
    };
  }

  if (
    isInternEmployment ||
    INTERNSHIP_PATTERN.test(title) ||
    (employmentType && INTERNSHIP_PATTERN.test(employmentType))
  ) {
    return {
      include: true,
      category: 'INTERNSHIP',
      reason: 'Matched explicit internship/co-op/apprenticeship signal in title or employmentType.',
    };
  }

  const orgTeamText = [department ?? '', team ?? ''].filter(Boolean).join(' ');
  if (
    !REGULAR_ROLE_PATTERN.test(title) &&
    (AMBIGUOUS_RESEARCH_PATTERN.test(title) ||
      (orgTeamText.length > 0 && hasFellowshipSignal(orgTeamText)))
  ) {
    return {
      include: true,
      category: 'UNKNOWN',
      reason: 'Matched ambiguous residency or fellowship department signal.',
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
    reason: 'Filtered unrelated full-time/regular role (includeOtherRoles is false).',
  };
}

function buildAshbyDescription(
  posting: AshbyJobPosting,
  maxDescriptionLength: number,
): string | null {
  const plainText = extractAshbyPlainText(posting.descriptionPlain);
  if (plainText.length > 0) {
    return plainText.slice(0, maxDescriptionLength);
  }

  const htmlText = extractAshbyPlainText(posting.descriptionHtml);
  if (htmlText.length > 0) {
    return htmlText.slice(0, maxDescriptionLength);
  }

  return null;
}

function buildCompactRawPayload(
  posting: AshbyJobPosting,
  description: string,
  includeCompensation: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source: 'ashby',
    id: posting.id ?? null,
    title: posting.title ?? null,
    location: posting.location ?? null,
    department: posting.department ?? null,
    team: posting.team ?? null,
    isListed: posting.isListed ?? null,
    isRemote: posting.isRemote ?? null,
    workplaceType: posting.workplaceType ?? null,
    employmentType: posting.employmentType ?? null,
    publishedAt: posting.publishedAt ?? null,
    jobUrl: posting.jobUrl ?? null,
    applyUrl: posting.applyUrl ?? null,
    address: posting.address?.postalAddress ?? null,
    descriptionExcerpt: description.slice(0, 1000),
  };

  if (posting.secondaryLocations && posting.secondaryLocations.length > 0) {
    payload.secondaryLocations = posting.secondaryLocations.slice(0, 10).map((loc) => ({
      location: loc.location ?? null,
      addressCountry: loc.address?.addressCountry ?? null,
    }));
  }

  if (includeCompensation && posting.compensation) {
    payload.compensation = {
      compensationTierSummary: posting.compensation.compensationTierSummary ?? null,
      scrapeableCompensationSalarySummary:
        posting.compensation.scrapeableCompensationSalarySummary ?? null,
    };
  }

  const measureBytes = (obj: Record<string, unknown>): number =>
    Buffer.byteLength(JSON.stringify(obj), 'utf8');

  if (measureBytes(payload) > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.descriptionExcerpt;
  }
  if (measureBytes(payload) > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.secondaryLocations;
  }
  if (measureBytes(payload) > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.compensation;
  }

  return payload;
}

function deriveFallbackExternalIdFromUrl(normalizedJobUrl: string): string {
  if (normalizedJobUrl.length <= 255) {
    return normalizedJobUrl;
  }
  const digest = createHash('sha256').update(normalizedJobUrl).digest('hex');
  return `ashby_url_${digest}`;
}

function extractPostingExternalId(posting: AshbyJobPosting): string | null {
  if (posting.id !== undefined) {
    const trimmedId = posting.id.trim();
    return trimmedId.length > 0 ? trimmedId.slice(0, 255) : null;
  }

  const normalizedJobUrl = tryNormalizeApplicationUrl(posting.jobUrl);
  if (normalizedJobUrl) {
    return deriveFallbackExternalIdFromUrl(normalizedJobUrl);
  }

  return null;
}

function validateAshbyOrigin(baseUrl: string | null): string {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return ASHBY_DEFAULT_API_ORIGIN;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new BadRequestError('Invalid Ashby baseUrl configuration.', 'ASHBY_UNTRUSTED_BASE_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError(
      'Ashby baseUrl must use HTTPS protocol.',
      'ASHBY_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.hostname.toLowerCase() !== 'api.ashbyhq.com') {
    throw new BadRequestError(
      'Ashby baseUrl must point to official host api.ashbyhq.com.',
      'ASHBY_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError(
      'Ashby baseUrl must not contain custom ports, credentials, query parameters, or fragments.',
      'ASHBY_UNTRUSTED_BASE_URL',
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (
    normalizedPath !== '' &&
    normalizedPath !== '/posting-api' &&
    normalizedPath !== '/posting-api/job-board'
  ) {
    throw new BadRequestError(
      'Ashby baseUrl path must stay rooted at /posting-api/job-board.',
      'ASHBY_UNTRUSTED_BASE_URL',
    );
  }

  return ASHBY_DEFAULT_API_ORIGIN;
}

export function resolveAshbySourceConfig(source: SourceMetadata): AshbySourceConfig {
  const parsed = ashbySourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid Ashby source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_ASHBY_CONFIG',
    );
  }
  return parsed.data;
}

export function buildAshbyJobsUrl(config: AshbySourceConfig, sourceBaseUrl?: string | null): string {
  const origin = validateAshbyOrigin(sourceBaseUrl ?? null);
  const url = new URL(`${origin}/posting-api/job-board/${encodeURIComponent(config.boardName)}`);
  if (config.includeCompensation) {
    url.searchParams.set('includeCompensation', 'true');
  }
  return url.toString();
}

export class AshbyAdapter implements OpportunitySourceAdapter<unknown> {
  readonly provider = 'ASHBY' as const;

  async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveAshbySourceConfig(source);
    const requestUrl = buildAshbyJobsUrl(config, source.baseUrl);

    const { data } = await ctx.httpClient.fetchJson<unknown>(requestUrl, {
      signal: ctx.signal,
      allowedHosts: ['api.ashbyhq.com'],
    });

    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new BadRequestError(
        `Ashby response for "${source.sourceKey}" must be a JSON object with a jobs array.`,
        'ASHBY_INVALID_RESPONSE',
      );
    }

    const parsedEnvelope = ashbyBoardEnvelopeSchema.safeParse(data);
    if (!parsedEnvelope.success) {
      throw new BadRequestError(
        `Ashby response envelope for "${source.sourceKey}" failed validation.`,
        'ASHBY_INVALID_RESPONSE',
      );
    }

    const warnings: string[] = [];
    if (parsedEnvelope.data.apiVersion === undefined) {
      warnings.push('Ashby response omitted apiVersion field.');
    }

    return {
      items: parsedEnvelope.data.jobs,
      completedCompletely: true,
      fetchedCount: parsedEnvelope.data.jobs.length,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  extractExternalId(rawRecord: unknown): string | null {
    const parsed = ashbyJobSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return null;
    }
    return extractPostingExternalId(parsed.data);
  }

  normalizeRecord(rawRecord: unknown, source: SourceMetadata): AdapterNormalizeOutcome {
    const config = resolveAshbySourceConfig(source);

    const parsed = ashbyJobSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return {
        kind: 'invalid',
        reason: 'Ashby posting record does not match expected object schema.',
      };
    }

    const posting = parsed.data;
    const externalId = extractPostingExternalId(posting);
    if (!externalId) {
      return {
        kind: 'invalid',
        reason: 'Ashby posting is missing a valid external identifier (id or jobUrl).',
      };
    }

    if (posting.isListed === false) {
      return {
        kind: 'filtered',
        externalId,
        reason: 'Ashby posting is unlisted (isListed: false).',
      };
    }

    const title = posting.title?.trim();
    if (!title) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Ashby posting is missing a non-empty title.',
      };
    }

    const normalizedJobUrl = tryNormalizeApplicationUrl(posting.jobUrl);
    const normalizedApplyUrl = tryNormalizeApplicationUrl(posting.applyUrl);
    const applicationUrl = normalizedApplyUrl ?? normalizedJobUrl;
    if (!applicationUrl) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Ashby posting is missing a valid HTTP(S) applyUrl or jobUrl.',
      };
    }

    const description = buildAshbyDescription(posting, config.maxDescriptionLength);
    if (!description) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Ashby posting is missing descriptionPlain and descriptionHtml content.',
      };
    }

    const employmentType = posting.employmentType?.trim()
      ? posting.employmentType.trim().slice(0, 120)
      : null;
    const department = posting.department?.trim() || null;
    const team = posting.team?.trim() || null;

    const classification = classifyAshbyRole(
      title,
      employmentType,
      department,
      team,
      config.includeOtherRoles,
    );

    if (!classification.include) {
      return {
        kind: 'filtered',
        externalId,
        reason: classification.reason,
      };
    }

    const location = normalizeAshbyLocation(posting);
    const workMode = normalizeAshbyWorkMode(posting.workplaceType, posting.isRemote, location);
    const countryCode = resolveAshbyCountryCode(posting, location, config.defaultCountryCode);
    const organization = config.organizationName ?? (source.name.trim() || null);
    const publishedAt = normalizePublishedAt(posting.publishedAt);
    const sourceUrl = normalizedJobUrl ?? applicationUrl;
    const rawPayload = buildCompactRawPayload(posting, description, config.includeCompensation);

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

export const ashbyAdapter = new AshbyAdapter();
