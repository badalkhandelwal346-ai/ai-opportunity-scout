import { z } from 'zod';
import { tryNormalizeApplicationUrl } from '../../utils/urlNormalize.js';
import {
  MAX_RAW_PAYLOAD_BYTES,
  countryCodeSchema,
  type OPPORTUNITY_CATEGORY_VALUES,
  type OPPORTUNITY_WORK_MODE_VALUES,
} from '../../validators/opportunity.validator.js';
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  AdapterNormalizeOutcome,
  OpportunitySourceAdapter,
  SourceMetadata,
} from '../types.js';

export const LEVER_ALLOWED_HOSTS = {
  global: 'api.lever.co',
  eu: 'api.eu.lever.co',
} as const;

export const LEVER_DEFAULT_PAGE_SIZE = 100;
export const LEVER_MAX_PAGE_SIZE = 100;
export const LEVER_DEFAULT_MAX_PAGES = 20;
export const LEVER_MAX_ALLOWED_PAGES = 100;

export const leverSourceConfigSchema = z
  .object({
    siteSlug: z
      .string()
      .trim()
      .min(1, 'siteSlug is required')
      .max(100)
      .regex(/^[a-zA-Z0-9._-]+$/, 'siteSlug must match [a-zA-Z0-9._-]+'),
    region: z.enum(['global', 'eu']).optional().default('global'),
    organizationName: z.string().trim().min(1).max(200).optional(),
    defaultCountryCode: countryCodeSchema.optional(),
    includeOtherRoles: z.boolean().optional().default(false),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(LEVER_MAX_PAGE_SIZE)
      .optional()
      .default(LEVER_DEFAULT_PAGE_SIZE),
    maxPages: z
      .number()
      .int()
      .min(1)
      .max(LEVER_MAX_ALLOWED_PAGES)
      .optional()
      .default(LEVER_DEFAULT_MAX_PAGES),
    maxDescriptionLength: z.number().int().min(200).max(20000).optional().default(16000),
  })
  .strict();

export type LeverSourceConfig = z.infer<typeof leverSourceConfigSchema>;

const leverListResponseSchema = z.array(z.unknown());

const leverPostingSchema = z
  .object({
    id: z.string().trim().min(1, 'Posting id is required'),
    text: z.string().trim().min(1, 'Posting title (text) is required'),
    createdAt: z.number().finite().nonnegative().nullable().optional(),
    hostedUrl: z.string().nullable().optional(),
    applyUrl: z.string().nullable().optional(),
    country: z.string().nullable().optional(),
    workplaceType: z.string().nullable().optional(),
    descriptionPlain: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    additionalPlain: z.string().nullable().optional(),
    additional: z.string().nullable().optional(),
    categories: z
      .object({
        team: z.string().nullable().optional(),
        department: z.string().nullable().optional(),
        location: z.string().nullable().optional(),
        commitment: z.string().nullable().optional(),
        allLocations: z.array(z.string()).nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    lists: z
      .array(
        z
          .object({
            text: z.string().nullable().optional(),
            content: z.string().nullable().optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
    tags: z.array(z.string()).nullable().optional(),
  })
  .passthrough();

type LeverPosting = z.infer<typeof leverPostingSchema>;
type OpportunityCategory = (typeof OPPORTUNITY_CATEGORY_VALUES)[number];
type OpportunityWorkMode = (typeof OPPORTUNITY_WORK_MODE_VALUES)[number];

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeHtmlEntities(input: string): string {
  let current = input;
  for (let pass = 0; pass < 2; pass += 1) {
    const decoded = current
      .replace(/&#(\d+);/g, (_m, dec) => {
        const code = Number.parseInt(dec, 10);
        return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      })
      .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      })
      .replace(/&([a-zA-Z]+);/g, (full, name: string) => {
        return HTML_NAMED_ENTITIES[name.toLowerCase()] ?? full;
      });
    if (decoded === current) break;
    current = decoded;
  }
  return current;
}

export function extractLeverPlainText(rawHtmlOrText: string | null | undefined): string {
  if (!rawHtmlOrText || rawHtmlOrText.trim().length === 0) {
    return '';
  }

  const decoded = decodeHtmlEntities(rawHtmlOrText);
  const withBreaks = decoded
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, '\n');

  const stripped = withBreaks.replace(/<[^>]+>/g, ' ');
  return stripped
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildLeverDescription(posting: LeverPosting, location: string | null): string {
  const sections: string[] = [];

  const mainText =
    posting.descriptionPlain && posting.descriptionPlain.trim().length > 0
      ? posting.descriptionPlain.trim()
      : extractLeverPlainText(posting.description);
  if (mainText) {
    sections.push(mainText);
  }

  for (const list of posting.lists ?? []) {
    const heading = list.text?.trim();
    const listBody = extractLeverPlainText(list.content);
    if (heading && listBody) {
      sections.push(`${heading}\n${listBody}`);
    } else if (listBody) {
      sections.push(listBody);
    } else if (heading) {
      sections.push(heading);
    }
  }

  const additionalText =
    posting.additionalPlain && posting.additionalPlain.trim().length > 0
      ? posting.additionalPlain.trim()
      : extractLeverPlainText(posting.additional);
  if (additionalText) {
    sections.push(additionalText);
  }

  const team = posting.categories?.team?.trim();
  const department = posting.categories?.department?.trim();
  const metadataContext = [
    department ? `Department: ${department}` : null,
    team ? `Team: ${team}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  if (sections.length > 0) {
    if (metadataContext) {
      sections.push(metadataContext);
    }
    return sections.join('\n\n').trim();
  }

  return [
    posting.text.trim(),
    location ? `Location: ${location}` : null,
    metadataContext || null,
  ]
    .filter(Boolean)
    .join(' — ');
}

function parseLeverCreatedAt(rawCreatedAt: number | null | undefined): Date | null {
  if (rawCreatedAt === null || rawCreatedAt === undefined || !Number.isFinite(rawCreatedAt)) {
    return null;
  }
  const parsed = new Date(rawCreatedAt);
  const year = parsed.getUTCFullYear();
  if (Number.isNaN(parsed.getTime()) || year < 1995 || year > 2100) {
    return null;
  }
  return parsed;
}

const FELLOWSHIP_PATTERN = /\bfellowship\b|\bfellow\b/i;
const INTERNSHIP_PATTERN =
  /\bintern(ship|s)?\b|\bco-?op\b|\bsummer\s+analyst\b|\bapprentice(ship)?\b|\bstudent\s+(program|programme|researcher)\b|\btrainee\b/i;
const AMBIGUOUS_RESEARCH_PATTERN = /\bvisiting\s+researcher\b|\bresearch\s+residency\b/i;
const REGULAR_ROLE_PATTERN =
  /\bsenior\b|\bstaff\b|\bprincipal\b|\bdirector\b|\bvice\s+president\b|\bvp\b|\bhead\s+of\b|\bmanager\b/i;

function classifyLeverRole(
  posting: LeverPosting,
  commitment: string | null,
  includeOtherRoles: boolean,
): { include: boolean; category: OpportunityCategory; reason: string } {
  const departmentText = [
    posting.categories?.department ?? '',
    posting.categories?.team ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (
    FELLOWSHIP_PATTERN.test(posting.text) ||
    (commitment && FELLOWSHIP_PATTERN.test(commitment))
  ) {
    return {
      include: true,
      category: 'FELLOWSHIP',
      reason: 'Matched explicit fellowship signal in title or commitment.',
    };
  }

  if (
    INTERNSHIP_PATTERN.test(posting.text) ||
    (commitment && INTERNSHIP_PATTERN.test(commitment))
  ) {
    return {
      include: true,
      category: 'INTERNSHIP',
      reason: 'Matched explicit internship/co-op/apprenticeship signal in title or commitment.',
    };
  }

  if (
    !REGULAR_ROLE_PATTERN.test(posting.text) &&
    (AMBIGUOUS_RESEARCH_PATTERN.test(posting.text) || FELLOWSHIP_PATTERN.test(departmentText))
  ) {
    return {
      include: true,
      category: 'UNKNOWN',
      reason: 'Matched ambiguous research residency or fellowship department signal.',
    };
  }

  if (includeOtherRoles) {
    return {
      include: true,
      category: 'OTHER',
      reason: 'Included unrelated role because includeOtherRoles is enabled.',
    };
  }

  return {
    include: false,
    category: 'OTHER',
    reason: 'Role title and commitment did not match internship or fellowship criteria.',
  };
}

function normalizeLeverWorkplaceType(
  rawWorkplaceType: string | null | undefined,
  locationText: string | null,
): OpportunityWorkMode {
  const normalized = rawWorkplaceType?.trim().toLowerCase() ?? '';
  if (normalized === 'remote') return 'REMOTE';
  if (normalized === 'hybrid') return 'HYBRID';
  if (normalized === 'onsite' || normalized === 'on-site' || normalized === 'in-office') {
    return 'ONSITE';
  }
  if (normalized && normalized !== 'unspecified') {
    return 'UNKNOWN';
  }

  if (locationText) {
    if (/\bhybrid\b/i.test(locationText)) return 'HYBRID';
    if (/\bremote\b|\bdistributed\b|\bwork\s+from\s+home\b|\banywhere\b/i.test(locationText)) {
      return 'REMOTE';
    }
    if (/\bon-?site\b|\bin-?office\b|\bin-?person\b/i.test(locationText)) {
      return 'ONSITE';
    }
  }

  return 'UNKNOWN';
}

const COUNTRY_RULES: Array<{ code: string; pattern: RegExp }> = [
  {
    code: 'IN',
    pattern:
      /\bindia\b|,\s*in\b|\bbengaluru\b|\bbangalore\b|\bhyderabad\b|\bmumbai\b|\bnew\s+delhi\b|\bdelhi\b|\bgurugram\b|\bgurgaon\b|\bnoida\b|\bpune\b|\bchennai\b/i,
  },
  {
    code: 'US',
    pattern:
      /\bunited\s+states\b|\busa\b|,\s*us\b|\bsan\s+francisco\b|\bnew\s+york\b|\bseattle\b|\baustin\b|,\s*(ca|ny|tx|wa|ma|il)\b/i,
  },
  {
    code: 'GB',
    pattern: /\bunited\s+kingdom\b|,\s*uk\b|,\s*gb\b|\blondon\b/i,
  },
  {
    code: 'CA',
    pattern: /\bcanada\b|\btoronto\b|\bvancouver\b|\bmontreal\b/i,
  },
  {
    code: 'DE',
    pattern: /\bgermany\b|\bberlin\b|\bmunich\b/i,
  },
  {
    code: 'SG',
    pattern: /\bsingapore\b/i,
  },
  {
    code: 'CH',
    pattern: /\bswitzerland\b|\bzurich\b|\bgeneva\b/i,
  },
  {
    code: 'GLOBAL',
    pattern: /\bglobal\b|\bworldwide\b|\banywhere\b/i,
  },
];

function resolveLeverCountryCode(
  rawCountry: string | null | undefined,
  locationText: string | null,
  allLocations: string[] | null | undefined,
  workMode: OpportunityWorkMode,
  defaultCountryCode?: string,
): string {
  if (rawCountry) {
    const trimmed = rawCountry.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(trimmed)) {
      return trimmed;
    }
  }

  if (locationText) {
    for (const rule of COUNTRY_RULES) {
      if (rule.pattern.test(locationText)) {
        return rule.code;
      }
    }
  }

  if (workMode !== 'REMOTE' && allLocations && allLocations.length > 0) {
    const joined = allLocations.join(' | ');
    for (const rule of COUNTRY_RULES) {
      if (rule.pattern.test(joined)) {
        return rule.code;
      }
    }
  }

  return defaultCountryCode ?? 'UNKNOWN';
}

const EXPLICIT_SKILL_MATCHERS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'TypeScript', pattern: /\btypescript\b/i },
  { name: 'JavaScript', pattern: /\bjavascript\b/i },
  { name: 'Python', pattern: /\bpython\b/i },
  { name: 'Java', pattern: /\bjava\b/i },
  { name: 'C++', pattern: /(?:^|[\s,(/])c\+\+(?=$|[\s,.)/])/i },
  {
    name: 'Go',
    pattern:
      /\b[Gg][Oo][Ll][Aa][Nn][Gg]\b|\b[Gg][Oo]\s+[Pp]rogramming\b|(?:,\s*|\/\s*|\b(?:in|with|using)\s+)Go(?=$|[\s,.)/])/,
  },
  { name: 'Rust', pattern: /\brust\b/i },
  { name: 'SQL', pattern: /\bsql\b/i },
  { name: 'PostgreSQL', pattern: /\bpostgres(ql)?\b/i },
  { name: 'React', pattern: /\breact(\.js)?\b/i },
  { name: 'Next.js', pattern: /\bnext\.?js\b/i },
  { name: 'Node.js', pattern: /\bnode\.?js\b/i },
  { name: 'PyTorch', pattern: /\bpytorch\b/i },
  { name: 'TensorFlow', pattern: /\btensorflow\b/i },
  { name: 'Kubernetes', pattern: /\bkubernetes\b/i },
  { name: 'Docker', pattern: /\bdocker\b/i },
];

function extractLeverSkills(posting: LeverPosting, descriptionText: string): string[] {
  const found = new Map<string, string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!found.has(key)) found.set(key, trimmed);
  };

  for (const tag of posting.tags ?? []) {
    add(tag);
  }

  for (const matcher of EXPLICIT_SKILL_MATCHERS) {
    if (matcher.pattern.test(descriptionText)) {
      add(matcher.name);
    }
  }

  return Array.from(found.values());
}

function buildCompactRawSnapshot(posting: LeverPosting): Record<string, unknown> {
  const compact: Record<string, unknown> = {
    id: posting.id,
    text: posting.text,
    createdAt: posting.createdAt ?? null,
    hostedUrl: posting.hostedUrl ?? null,
    applyUrl: posting.applyUrl ?? null,
    country: posting.country ?? null,
    workplaceType: posting.workplaceType ?? null,
    categories: posting.categories ?? null,
    tags: posting.tags ?? null,
    listsCount: posting.lists?.length ?? 0,
  };

  if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_RAW_PAYLOAD_BYTES) {
    return compact;
  }

  return {
    id: posting.id,
    text: posting.text,
    createdAt: posting.createdAt ?? null,
    hostedUrl: posting.hostedUrl ?? null,
    applyUrl: posting.applyUrl ?? null,
    country: posting.country ?? null,
    workplaceType: posting.workplaceType ?? null,
  };
}

export function resolveLeverSourceConfig(source: SourceMetadata): LeverSourceConfig {
  return leverSourceConfigSchema.parse(source.config ?? {});
}

export interface LeverPaginationParams {
  skip?: number;
  limit?: number;
}

/**
 * Constructs and validates the public Lever v0 Postings URL.
 * Enforces HTTPS and restricts hostnames strictly to `api.lever.co` (global) or `api.eu.lever.co` (eu).
 */
export function buildLeverPostingsUrl(
  source: SourceMetadata,
  config: LeverSourceConfig,
  pagination: LeverPaginationParams = {},
): string {
  const expectedHost = LEVER_ALLOWED_HOSTS[config.region];
  let targetUrl: URL;

  if (source.baseUrl && source.baseUrl.trim().length > 0) {
    const parsed = new URL(source.baseUrl.trim());
    if (parsed.protocol !== 'https:') {
      throw new Error('Lever source baseUrl must use https:// protocol.');
    }
    if (parsed.hostname.toLowerCase() !== expectedHost) {
      throw new Error(
        `Lever baseUrl host "${parsed.hostname}" does not match configured region "${config.region}" (${expectedHost}).`,
      );
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!cleanPath.startsWith('/v0/postings/')) {
      throw new Error(
        `Lever baseUrl path "${parsed.pathname}" must target /v0/postings/{site}.`,
      );
    }
    targetUrl = new URL(`https://${expectedHost}${cleanPath}`);
  } else {
    targetUrl = new URL(
      `https://${expectedHost}/v0/postings/${encodeURIComponent(config.siteSlug)}`,
    );
  }

  const limit = pagination.limit ?? config.pageSize;
  const skip = pagination.skip ?? 0;

  targetUrl.searchParams.set('mode', 'json');
  targetUrl.searchParams.set('limit', String(limit));
  targetUrl.searchParams.set('skip', String(skip));
  return targetUrl.toString();
}

export class LeverAdapter implements OpportunitySourceAdapter<unknown> {
  public readonly provider = 'LEVER' as const;

  public async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveLeverSourceConfig(source);
    const items: unknown[] = [];
    const seenPageIds = new Set<string>();
    const warnings: string[] = [];

    let completedCompletely = false;
    let skippedOrFailedPages = 0;

    for (let pageIndex = 0; pageIndex < config.maxPages; pageIndex += 1) {
      const skip = pageIndex * config.pageSize;
      const pageUrl = buildLeverPostingsUrl(source, config, {
        skip,
        limit: config.pageSize,
      });

      let rawPageData: unknown;
      try {
        const result = await ctx.httpClient.fetchJson<unknown>(pageUrl, {
          signal: ctx.signal,
          allowedHosts: [LEVER_ALLOWED_HOSTS[config.region]],
        });
        rawPageData = result.data;
      } catch (error) {
        // First page failure is fatal; later page failures preserve earlier items and mark PARTIAL.
        if (pageIndex === 0) {
          throw error;
        }
        skippedOrFailedPages += 1;
        warnings.push(
          `Lever pagination stopped at skip=${skip} due to fetch failure: ${
            error instanceof Error ? error.message : 'Unknown error'
          }`,
        );
        completedCompletely = false;
        break;
      }

      const parsedPage = leverListResponseSchema.safeParse(rawPageData);
      if (!parsedPage.success) {
        if (pageIndex === 0) {
          throw new Error(
            `Lever board "${config.siteSlug}" returned a non-array response instead of /v0/postings JSON array.`,
          );
        }
        skippedOrFailedPages += 1;
        warnings.push(
          `Lever pagination stopped at skip=${skip} due to non-array page response.`,
        );
        completedCompletely = false;
        break;
      }

      const pageItems = parsedPage.data;
      if (pageItems.length === 0) {
        completedCompletely = true;
        break;
      }

      // Detect infinite/repeated page loops when skip > 0 returns only previously seen posting IDs.
      let newIdsOnPage = 0;
      let validIdsOnPage = 0;
      for (const entry of pageItems) {
        const entryId = this.extractExternalId(entry);
        if (entryId) {
          validIdsOnPage += 1;
          if (!seenPageIds.has(entryId)) {
            newIdsOnPage += 1;
          }
        }
      }

      if (pageIndex > 0 && validIdsOnPage > 0 && newIdsOnPage === 0) {
        skippedOrFailedPages += 1;
        warnings.push(
          `Detected repeated Lever postings page at skip=${skip}; halting pagination.`,
        );
        completedCompletely = false;
        break;
      }

      for (const entry of pageItems) {
        const entryId = this.extractExternalId(entry);
        if (entryId) {
          seenPageIds.add(entryId);
        }
        items.push(entry);
      }

      if (pageItems.length < config.pageSize) {
        completedCompletely = true;
        break;
      }

      if (pageIndex === config.maxPages - 1) {
        warnings.push(
          `Reached configured maxPages safety limit (${config.maxPages}); Lever board may have additional postings.`,
        );
        completedCompletely = false;
      }
    }

    return {
      items,
      completedCompletely,
      fetchedCount: items.length,
      ...(skippedOrFailedPages > 0 ? { skippedOrFailedPages } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  public extractExternalId(rawRecord: unknown): string | null {
    if (!rawRecord || typeof rawRecord !== 'object') return null;
    const maybeId = (rawRecord as { id?: unknown }).id;
    if (typeof maybeId === 'string' && maybeId.trim().length > 0) {
      return maybeId.trim();
    }
    return null;
  }

  public normalizeRecord(
    rawRecord: unknown,
    source: SourceMetadata,
  ): AdapterNormalizeOutcome {
    const config = resolveLeverSourceConfig(source);
    const externalId = this.extractExternalId(rawRecord);

    const parsed = leverPostingSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return {
        kind: 'invalid',
        ...(externalId ? { externalId } : {}),
        reason: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'record'}: ${i.message}`)
          .join('; '),
      };
    }

    const posting = parsed.data;
    const resolvedExternalId = posting.id;

    // Validate URLs strictly before accepting record; reject unsafe/malformed provided URLs.
    const rawApply = posting.applyUrl?.trim() || null;
    const rawHosted = posting.hostedUrl?.trim() || null;
    const normalizedApply = rawApply ? tryNormalizeApplicationUrl(rawApply) : null;
    const normalizedHosted = rawHosted ? tryNormalizeApplicationUrl(rawHosted) : null;

    if (rawApply && !normalizedApply) {
      return {
        kind: 'invalid',
        externalId: resolvedExternalId,
        reason: 'applyUrl failed HTTP/HTTPS URL validation.',
      };
    }
    if (rawHosted && !normalizedHosted) {
      return {
        kind: 'invalid',
        externalId: resolvedExternalId,
        reason: 'hostedUrl failed HTTP/HTTPS URL validation.',
      };
    }

    const applicationUrl = normalizedApply ?? normalizedHosted;
    if (!applicationUrl) {
      return {
        kind: 'invalid',
        externalId: resolvedExternalId,
        reason: 'Posting must provide a valid applyUrl or hostedUrl.',
      };
    }

    const commitment = posting.categories?.commitment?.trim() || null;
    const classification = classifyLeverRole(posting, commitment, config.includeOtherRoles);
    if (!classification.include) {
      return {
        kind: 'filtered',
        externalId: resolvedExternalId,
        reason: classification.reason,
      };
    }

    const location = posting.categories?.location?.trim() || null;
    const description = buildLeverDescription(posting, location).slice(
      0,
      config.maxDescriptionLength,
    );
    const workMode = normalizeLeverWorkplaceType(posting.workplaceType, location);
    const countryCode = resolveLeverCountryCode(
      posting.country,
      location,
      posting.categories?.allLocations,
      workMode,
      config.defaultCountryCode,
    );
    const publishedAt = parseLeverCreatedAt(posting.createdAt);
    const organization = config.organizationName ?? source.name;
    const skills = extractLeverSkills(posting, description);

    return {
      kind: 'opportunity',
      externalId: resolvedExternalId,
      input: {
        sourceTitle: posting.text,
        sourceUrl: normalizedHosted ?? applicationUrl,
        title: posting.text,
        organization,
        category: classification.category,
        description,
        applicationUrl,
        countryCode,
        location,
        workMode,
        employmentType: commitment,
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline: null,
        sourceDeadlineText: null,
        publishedAt,
        sourceUpdatedAt: null,
        lastVerifiedAt: null,
        status: 'OPEN',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills,
        rawPayload: buildCompactRawSnapshot(posting),
      },
    };
  }
}

export const leverAdapter = new LeverAdapter();
