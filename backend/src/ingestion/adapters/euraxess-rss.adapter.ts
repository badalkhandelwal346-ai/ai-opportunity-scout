import { createHash } from 'node:crypto';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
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

export const EURAXESS_ALLOWED_ORIGIN = 'https://euraxess.ec.europa.eu';
export const EURAXESS_ALLOWED_FEED_PATH = '/job-feed';
export const EURAXESS_DEFAULT_FEED_URL = `${EURAXESS_ALLOWED_ORIGIN}${EURAXESS_ALLOWED_FEED_PATH}`;
export const EURAXESS_DEFAULT_MAX_FEED_BYTES = 2 * 1024 * 1024;
export const EURAXESS_DEFAULT_MAX_ITEMS = 100;
export const EURAXESS_DEFAULT_MAX_DESCRIPTION_LENGTH = 8000;
const MAX_FIELD_INPUT_LENGTH = 50000;

export const euraxessSourceConfigSchema = z
  .object({
    feedUrl: z
      .string()
      .trim()
      .url('feedUrl must be a valid URL')
      .optional()
      .default(EURAXESS_DEFAULT_FEED_URL)
      .refine((value) => {
        try {
          const parsed = new URL(value);
          return (
            parsed.protocol === 'https:' &&
            parsed.hostname.toLowerCase() === 'euraxess.ec.europa.eu' &&
            !parsed.port &&
            !parsed.username &&
            !parsed.password &&
            !parsed.search &&
            !parsed.hash &&
            parsed.pathname === EURAXESS_ALLOWED_FEED_PATH
          );
        } catch {
          return false;
        }
      }, 'EURAXESS feedUrl must strictly target https://euraxess.ec.europa.eu/job-feed with no query params or prohibited paths'),
    includeOtherRoles: z.boolean().optional().default(false),
    maxFeedBytes: z
      .number()
      .int()
      .min(1024)
      .max(5 * 1024 * 1024)
      .optional()
      .default(EURAXESS_DEFAULT_MAX_FEED_BYTES),
    maxItems: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .default(EURAXESS_DEFAULT_MAX_ITEMS),
    maxDescriptionLength: z
      .number()
      .int()
      .min(200)
      .max(20000)
      .optional()
      .default(EURAXESS_DEFAULT_MAX_DESCRIPTION_LENGTH),
  })
  .strict();

export type EuraxessSourceConfig = z.infer<typeof euraxessSourceConfigSchema>;

export interface EuraxessParsedRssItem {
  title: string | null;
  link: string | null;
  guid: string | null;
  guidIsPermaLink: boolean | null;
  descriptionHtmlOrText: string | null;
  pubDateRaw: string | null;
  deadlineRaw: string | null;
  creator: string | null;
  location: string | null;
  countryRaw: string | null;
  workModeRaw: string | null;
  categories: string[];
  feedTitle: string | null;
  feedLink: string | null;
}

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

const PROHIBITED_DTD_OR_ENTITY_PATTERN = /<!(?:DOCTYPE|ENTITY)\b/i;

const FELLOWSHIP_PATTERN =
  /\b(fellowship|fellow|research\s+fellowship|postdoctoral\s+fellow|marie\s+(?:sk[lł]odowska[- ]curie|curie)|msca)\b/i;
const INTERNSHIP_PATTERN =
  /\b(intern|interns|internship|internships|trainee|traineeship|co-?op|student\s+placement)\b/i;
const REGULAR_FACULTY_OR_EXEC_PATTERN =
  /\b(full\s+professor|associate\s+professor|assistant\s+professor|professor|lecturer|chair\s+in|dean|head\s+of|director|chief\s+\w+\s+officer)\b/i;
const RESEARCH_PROGRAM_PATTERN =
  /\b(phd|doctoral|pre-?doc|post-?doc|postdoctoral|research\s+grant|research\s+scholarship|bolsa\s+de\s+investiga[çc][ãa]o|researcher|early[\s-]stage\s+researcher)\b/i;

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  AT: 'AT',
  AUSTRIA: 'AT',
  BE: 'BE',
  BELGIUM: 'BE',
  BG: 'BG',
  BULGARIA: 'BG',
  CH: 'CH',
  SWITZERLAND: 'CH',
  CY: 'CY',
  CYPRUS: 'CY',
  CZ: 'CZ',
  CZECHIA: 'CZ',
  'CZECH REPUBLIC': 'CZ',
  DE: 'DE',
  GERMANY: 'DE',
  DK: 'DK',
  DENMARK: 'DK',
  EE: 'EE',
  ESTONIA: 'EE',
  ES: 'ES',
  SPAIN: 'ES',
  FI: 'FI',
  FINLAND: 'FI',
  FR: 'FR',
  FRANCE: 'FR',
  GB: 'GB',
  UK: 'GB',
  'UNITED KINGDOM': 'GB',
  GR: 'GR',
  GREECE: 'GR',
  HR: 'HR',
  CROATIA: 'HR',
  HU: 'HU',
  HUNGARY: 'HU',
  IE: 'IE',
  IRELAND: 'IE',
  IL: 'IL',
  ISRAEL: 'IL',
  IS: 'IS',
  ICELAND: 'IS',
  IT: 'IT',
  ITALY: 'IT',
  LT: 'LT',
  LITHUANIA: 'LT',
  LU: 'LU',
  LUXEMBOURG: 'LU',
  LV: 'LV',
  LATVIA: 'LV',
  NL: 'NL',
  NETHERLANDS: 'NL',
  NO: 'NO',
  NORWAY: 'NO',
  PL: 'PL',
  POLAND: 'PL',
  PT: 'PT',
  PORTUGAL: 'PT',
  RO: 'RO',
  ROMANIA: 'RO',
  SE: 'SE',
  SWEDEN: 'SE',
  SI: 'SI',
  SLOVENIA: 'SI',
  SK: 'SK',
  SLOVAKIA: 'SK',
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
 * Sanitizes RSS descriptions containing HTML markup or double-escaped entities into plain text.
 */
export function extractEuraxessPlainText(rawHtmlOrText: string | null | undefined): string {
  if (!rawHtmlOrText || rawHtmlOrText.trim().length === 0) {
    return '';
  }

  let text = rawHtmlOrText.slice(0, MAX_FIELD_INPUT_LENGTH);
  text = decodeHtmlEntities(text);
  text = text.replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ');
  text = text.replace(/<\s*br\s*\/?>/gi, '\n');
  text = text.replace(/<\s*li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/\s*(?:p|div|li|ul|ol|h[1-6]|tr|section|article|blockquote)\s*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = decodeHtmlEntities(text).replace(/<[^>]+>/g, ' ');

  const lines = text
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ''));

  return lines.join('\n').trim();
}

function validateEuraxessBaseUrl(baseUrl: string | null | undefined): void {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new BadRequestError('Invalid EURAXESS baseUrl configuration.', 'EURAXESS_UNTRUSTED_BASE_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError('EURAXESS baseUrl must use HTTPS protocol.', 'EURAXESS_UNTRUSTED_BASE_URL');
  }

  if (parsed.hostname.toLowerCase() !== 'euraxess.ec.europa.eu') {
    throw new BadRequestError(
      'EURAXESS baseUrl must target euraxess.ec.europa.eu.',
      'EURAXESS_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError(
      'EURAXESS baseUrl must not contain custom ports, credentials, query parameters, or fragments.',
      'EURAXESS_UNTRUSTED_BASE_URL',
    );
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath !== '' && cleanPath !== EURAXESS_ALLOWED_FEED_PATH) {
    throw new BadRequestError(
      'EURAXESS baseUrl cannot target disallowed paths such as /jobs/* or /api/*.',
      'EURAXESS_PROHIBITED_ENDPOINT',
    );
  }
}

export function resolveEuraxessSourceConfig(source: SourceMetadata): EuraxessSourceConfig {
  validateEuraxessBaseUrl(source.baseUrl);
  const parsed = euraxessSourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid EURAXESS source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_EURAXESS_CONFIG',
    );
  }
  return parsed.data;
}

export function buildEuraxessFeedUrl(
  config: EuraxessSourceConfig,
  sourceBaseUrl?: string | null,
): string {
  validateEuraxessBaseUrl(sourceBaseUrl);
  const parsed = new URL(config.feedUrl);
  if (parsed.pathname !== EURAXESS_ALLOWED_FEED_PATH) {
    throw new BadRequestError(
      'EURAXESS feedUrl must stay restricted to /job-feed.',
      'EURAXESS_PROHIBITED_ENDPOINT',
    );
  }
  return parsed.toString();
}

function readXmlTextValue(node: unknown): string | null {
  let raw: string | null = null;
  if (typeof node === 'string') {
    raw = node;
  } else if (typeof node === 'number' || typeof node === 'boolean') {
    raw = String(node);
  } else if (node && typeof node === 'object' && !Array.isArray(node)) {
    const textVal = (node as Record<string, unknown>)['#text'];
    if (typeof textVal === 'string') {
      raw = textVal;
    } else if (typeof textVal === 'number') {
      raw = String(textVal);
    }
  }

  if (!raw) return null;
  const trimmed = decodeHtmlEntities(raw.slice(0, MAX_FIELD_INPUT_LENGTH)).trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_FIELD_INPUT_LENGTH) : null;
}

function readXmlCategoryValues(rawCategory: unknown): string[] {
  const nodes = Array.isArray(rawCategory) ? rawCategory : rawCategory ? [rawCategory] : [];
  const collected: string[] = [];
  const seen = new Set<string>();

  for (const node of nodes) {
    const value = readXmlTextValue(node);
    if (!value || value.length > 60) continue;
    const normalized = value.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      collected.push(value);
    }
  }
  return collected.slice(0, 15);
}

/**
 * Parses an RSS 2.0 XML document after rejecting prohibited DTD/ENTITY declarations and malformed syntax.
 */
export function parseEuraxessRssFeedXml(
  xmlBody: string,
  maxFeedBytes: number = EURAXESS_DEFAULT_MAX_FEED_BYTES,
): EuraxessParsedRssItem[] {
  if (!xmlBody || xmlBody.trim().length === 0) {
    throw new BadRequestError('EURAXESS RSS feed response was empty.', 'EURAXESS_EMPTY_XML');
  }

  if (Buffer.byteLength(xmlBody, 'utf8') > maxFeedBytes) {
    throw new BadRequestError(
      `EURAXESS RSS payload exceeded ${maxFeedBytes} byte limit.`,
      'EURAXESS_FEED_TOO_LARGE',
    );
  }

  if (PROHIBITED_DTD_OR_ENTITY_PATTERN.test(xmlBody)) {
    throw new BadRequestError(
      'EURAXESS XML payload contains prohibited DOCTYPE or ENTITY declarations.',
      'EURAXESS_PROHIBITED_XML_DTD',
    );
  }

  const validation = XMLValidator.validate(xmlBody, {
    allowBooleanAttributes: true,
  });
  if (validation !== true) {
    throw new BadRequestError(
      `Malformed XML in EURAXESS RSS feed: ${validation.err.msg} (line ${validation.err.line}).`,
      'EURAXESS_MALFORMED_XML',
    );
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    processEntities: false,
    parseTagValue: false,
    trimValues: true,
    isArray: (tagName) => tagName === 'item',
  });

  const parsedDoc = parser.parse(xmlBody) as Record<string, unknown> | null;
  if (!parsedDoc || typeof parsedDoc !== 'object' || !('rss' in parsedDoc)) {
    throw new BadRequestError(
      'EURAXESS feed root must be a valid RSS 2.0 <rss> element.',
      'EURAXESS_INVALID_RSS_STRUCTURE',
    );
  }

  const rssNode = parsedDoc.rss as Record<string, unknown> | undefined;
  const channelNode =
    rssNode && typeof rssNode === 'object' && !Array.isArray(rssNode)
      ? (rssNode.channel as Record<string, unknown> | undefined)
      : undefined;

  if (!channelNode || typeof channelNode !== 'object' || Array.isArray(channelNode)) {
    throw new BadRequestError(
      'EURAXESS RSS response is missing a valid <channel> element.',
      'EURAXESS_INVALID_RSS_STRUCTURE',
    );
  }

  const feedTitle = readXmlTextValue(channelNode.title);
  const feedLink = readXmlTextValue(channelNode.link);

  const rawItems = channelNode.item;
  if (rawItems === undefined) {
    return [];
  }
  if (!Array.isArray(rawItems)) {
    throw new BadRequestError(
      'EURAXESS RSS <channel> items could not be normalized cleanly.',
      'EURAXESS_INVALID_RSS_STRUCTURE',
    );
  }

  return rawItems.map((entry): EuraxessParsedRssItem => {
    const obj = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const guidNode = obj.guid;
    const guidAttr =
      guidNode && typeof guidNode === 'object' && !Array.isArray(guidNode)
        ? (guidNode as Record<string, unknown>)['@_isPermaLink']
        : undefined;

    const guidIsPermaLink =
      guidAttr === 'false' ? false : guidAttr === 'true' ? true : null;

    const combinedCategories = [
      ...readXmlCategoryValues(obj.category),
      ...readXmlCategoryValues(obj['dc:subject']),
    ];

    return {
      title: readXmlTextValue(obj.title),
      link: readXmlTextValue(obj.link),
      guid: readXmlTextValue(guidNode),
      guidIsPermaLink,
      descriptionHtmlOrText:
        readXmlTextValue(obj['content:encoded']) ?? readXmlTextValue(obj.description),
      pubDateRaw: readXmlTextValue(obj.pubDate) ?? readXmlTextValue(obj['dc:date']),
      deadlineRaw:
        readXmlTextValue(obj['euraxess:deadline']) ??
        readXmlTextValue(obj.deadline) ??
        readXmlTextValue(obj.closingDate) ??
        readXmlTextValue(obj.validThrough),
      creator:
        readXmlTextValue(obj['dc:creator']) ??
        readXmlTextValue(obj.creator) ??
        readXmlTextValue(obj.author),
      location:
        readXmlTextValue(obj['euraxess:location']) ?? readXmlTextValue(obj.location),
      countryRaw:
        readXmlTextValue(obj['euraxess:country']) ?? readXmlTextValue(obj.country),
      workModeRaw:
        readXmlTextValue(obj['euraxess:workMode']) ?? readXmlTextValue(obj.workMode),
      categories: Array.from(new Set(combinedCategories)).slice(0, 15),
      feedTitle,
      feedLink,
    };
  });
}

const RSS_MONTH_MAP: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const RSS_TZ_OFFSETS: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  UT: 0,
  Z: 0,
  CET: 60,
  CEST: 120,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  PST: -480,
  PDT: -420,
  IST: 330,
};

/**
 * Parses RFC 822 / RFC 2822 (including 2-digit EURAXESS years like "30 Nov 26 15:45:52 +0100")
 * and ISO-8601 timestamps into UTC Date objects safely.
 */
export function parseEuraxessDate(rawDate: string | null | undefined): Date | null {
  if (!rawDate || rawDate.trim().length === 0) {
    return null;
  }

  const trimmed = rawDate.trim();
  const rfcMatch = trimmed.match(
    /^(?:[A-Za-z]{3},\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}|\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?(?:\s+([+-]\d{4}|[A-Za-z]{1,4}))?$/i,
  );
  if (rfcMatch) {
    const day = Number.parseInt(rfcMatch[1]!, 10);
    const monthIdx = RSS_MONTH_MAP[rfcMatch[2]!.toLowerCase()];
    const rawYear = rfcMatch[3]!;
    const year =
      rawYear.length === 2
        ? (Number.parseInt(rawYear, 10) >= 70 ? 1900 : 2000) + Number.parseInt(rawYear, 10)
        : Number.parseInt(rawYear, 10);
    const hour = Number.parseInt(rfcMatch[4]!, 10);
    const minute = Number.parseInt(rfcMatch[5]!, 10);
    const second = rfcMatch[6] ? Number.parseInt(rfcMatch[6], 10) : 0;
    const tzToken = rfcMatch[7]?.toUpperCase() ?? 'UTC';

    if (monthIdx === undefined || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }

    let offsetMinutes = 0;
    if (/^[+-]\d{4}$/.test(tzToken)) {
      const sign = tzToken.startsWith('-') ? -1 : 1;
      const tzHours = Number.parseInt(tzToken.slice(1, 3), 10);
      const tzMins = Number.parseInt(tzToken.slice(3, 5), 10);
      offsetMinutes = sign * (tzHours * 60 + tzMins);
    } else if (tzToken in RSS_TZ_OFFSETS) {
      offsetMinutes = RSS_TZ_OFFSETS[tzToken]!;
    } else {
      return null;
    }

    const ms = Date.UTC(year, monthIdx, day, hour, minute, second) - offsetMinutes * 60 * 1000;
    const parsed = new Date(ms);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // Fallback for ISO-8601 dates such as dc:date
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  return null;
}

function sanitizeOrganization(rawCreator: string | null): string | null {
  if (!rawCreator) return null;
  const trimmed = rawCreator.trim();
  if (!trimmed) return null;
  // Do not persist bare personal email strings as organization names.
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return null;
  }
  return trimmed.slice(0, 255);
}

function normalizeCountry(rawCountry: string | null): string {
  if (!rawCountry) return 'UNKNOWN';
  const upper = rawCountry.trim().toUpperCase();
  if (COUNTRY_NAME_TO_ISO[upper]) {
    return COUNTRY_NAME_TO_ISO[upper];
  }
  const checked = countryCodeSchema.safeParse(upper);
  if (checked.success && /^[A-Z]{2}$/.test(checked.data)) {
    const display = VALID_ISO_ALPHA2.of(checked.data);
    if (display && display !== checked.data) {
      return checked.data;
    }
  }
  return 'UNKNOWN';
}

function normalizeWorkMode(rawWorkMode: string | null): OpportunityWorkMode {
  if (!rawWorkMode) return 'UNKNOWN';
  const normalized = rawWorkMode.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (normalized === 'remote') return 'REMOTE';
  if (normalized === 'hybrid') return 'HYBRID';
  if (normalized === 'onsite' || normalized === 'inoffice') return 'ONSITE';
  return 'UNKNOWN';
}

function classifyEuraxessItem(
  title: string,
  description: string,
  includeOtherRoles: boolean,
): { include: boolean; category: OpportunityCategory } {
  // Check lead snippet (~400 chars) + title so unrelated institutional boilerplate does not dominate.
  const leadText = `${title}\n${description.slice(0, 400)}`;

  if (FELLOWSHIP_PATTERN.test(leadText)) {
    return { include: true, category: 'FELLOWSHIP' };
  }

  if (!REGULAR_FACULTY_OR_EXEC_PATTERN.test(title) && INTERNSHIP_PATTERN.test(title)) {
    return { include: true, category: 'INTERNSHIP' };
  }

  if (REGULAR_FACULTY_OR_EXEC_PATTERN.test(title)) {
    return includeOtherRoles
      ? { include: true, category: 'OTHER' }
      : { include: false, category: 'OTHER' };
  }

  if (RESEARCH_PROGRAM_PATTERN.test(leadText)) {
    return { include: true, category: 'UNKNOWN' };
  }

  return includeOtherRoles
    ? { include: true, category: 'OTHER' }
    : { include: false, category: 'OTHER' };
}

function deriveEuraxessExternalId(item: EuraxessParsedRssItem): string | null {
  if (item.guid && item.guid.trim().length > 0) {
    return item.guid.trim().slice(0, 255);
  }

  const normalizedLink = tryNormalizeApplicationUrl(item.link);
  if (normalizedLink) {
    const idSeed = `${normalizedLink}|${(item.title ?? '').trim().toLowerCase()}`;
    const digest = createHash('sha256').update(idSeed, 'utf8').digest('hex').slice(0, 32);
    return `euraxess_${digest}`;
  }

  return null;
}

function buildCompactRawPayload(
  item: EuraxessParsedRssItem,
  description: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source: 'euraxess-rss',
    guid: item.guid,
    guidIsPermaLink: item.guidIsPermaLink,
    link: item.link,
    title: item.title,
    creator: item.creator,
    pubDate: item.pubDateRaw,
    deadlineRaw: item.deadlineRaw,
    categories: item.categories,
    descriptionExcerpt: description.slice(0, 800),
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.descriptionExcerpt;
  }
  return payload;
}

export class EuraxessRssAdapter implements OpportunitySourceAdapter<unknown> {
  readonly provider = 'EURAXESS' as const;

  async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveEuraxessSourceConfig(source);
    const feedUrl = buildEuraxessFeedUrl(config, source.baseUrl);

    const response = await ctx.httpClient.fetchText(feedUrl, {
      headers: {
        Accept: 'application/rss+xml, application/xml, text/xml;q=0.9',
      },
      maxResponseBytes: config.maxFeedBytes,
      signal: ctx.signal,
      allowedHosts: ['euraxess.ec.europa.eu'],
    });

    const parsedItems = parseEuraxessRssFeedXml(response.bodyText, config.maxFeedBytes);
    const truncated = parsedItems.length > config.maxItems;
    const boundedItems = truncated ? parsedItems.slice(0, config.maxItems) : parsedItems;

    return {
      items: boundedItems,
      completedCompletely: !truncated,
      fetchedCount: boundedItems.length,
      ...(truncated
        ? {
            warnings: [
              `EURAXESS feed returned ${parsedItems.length} items exceeding maxItems (${config.maxItems}); marking run incomplete.`,
            ],
          }
        : {}),
    };
  }

  extractExternalId(rawRecord: unknown): string | null {
    if (!rawRecord || typeof rawRecord !== 'object') {
      return null;
    }
    return deriveEuraxessExternalId(rawRecord as EuraxessParsedRssItem);
  }

  normalizeRecord(rawRecord: unknown, source: SourceMetadata): AdapterNormalizeOutcome {
    const config = resolveEuraxessSourceConfig(source);

    if (!rawRecord || typeof rawRecord !== 'object') {
      return {
        kind: 'invalid',
        reason: 'EURAXESS RSS item must be an object.',
      };
    }

    const item = rawRecord as EuraxessParsedRssItem;
    const externalId = deriveEuraxessExternalId(item);
    if (!externalId) {
      return {
        kind: 'invalid',
        reason: 'EURAXESS RSS item is missing both <guid> and valid <link>.',
      };
    }

    const title = extractEuraxessPlainText(item.title).replace(/\s+/g, ' ').trim();
    if (!title) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'EURAXESS RSS item is missing a non-empty <title>.',
      };
    }

    const applicationUrl = tryNormalizeApplicationUrl(item.link);
    if (!applicationUrl) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'EURAXESS RSS item is missing a valid HTTP(S) <link>.',
      };
    }

    const description = extractEuraxessPlainText(item.descriptionHtmlOrText).slice(
      0,
      config.maxDescriptionLength,
    );
    if (!description) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'EURAXESS RSS item is missing <description> content.',
      };
    }

    const classification = classifyEuraxessItem(title, description, config.includeOtherRoles);
    if (!classification.include) {
      return {
        kind: 'filtered',
        externalId,
        reason: 'Filtered faculty/executive EURAXESS RSS item (includeOtherRoles is false).',
      };
    }

    const publishedAt = parseEuraxessDate(item.pubDateRaw);
    const applicationDeadline = parseEuraxessDate(item.deadlineRaw);
    const organization = sanitizeOrganization(item.creator);
    const countryCode = normalizeCountry(item.countryRaw);
    const location = item.location?.trim() ? item.location.trim().slice(0, 255) : null;
    const workMode = normalizeWorkMode(item.workModeRaw);

    return {
      kind: 'opportunity',
      externalId,
      input: {
        sourceTitle: title.slice(0, 300),
        sourceUrl: applicationUrl,
        title: title.slice(0, 300),
        organization,
        category: classification.category,
        description,
        applicationUrl,
        countryCode,
        location,
        workMode,
        employmentType: null,
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline,
        sourceDeadlineText: item.deadlineRaw ? item.deadlineRaw.slice(0, 255) : null,
        publishedAt,
        sourceUpdatedAt: null,
        lastVerifiedAt: new Date(),
        status: 'OPEN',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills: item.categories,
        rawPayload: buildCompactRawPayload(item, description),
      },
    };
  }
}

export const euraxessRssAdapter = new EuraxessRssAdapter();
