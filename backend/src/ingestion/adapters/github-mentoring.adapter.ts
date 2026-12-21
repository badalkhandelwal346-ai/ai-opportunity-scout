import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BadRequestError } from '../../utils/appError.js';
import { tryNormalizeApplicationUrl } from '../../utils/urlNormalize.js';
import {
  MAX_RAW_PAYLOAD_BYTES,
  OPPORTUNITY_CATEGORY_VALUES,
  OPPORTUNITY_STATUS_VALUES,
} from '../../validators/opportunity.validator.js';
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  AdapterNormalizeOutcome,
  OpportunitySourceAdapter,
  SourceMetadata,
} from '../types.js';

type OpportunityCategory = (typeof OPPORTUNITY_CATEGORY_VALUES)[number];
type OpportunityStatus = (typeof OPPORTUNITY_STATUS_VALUES)[number];

export const GITHUB_API_ORIGIN = 'https://api.github.com';
export const GITHUB_RAW_ORIGIN = 'https://raw.githubusercontent.com';
export const GITHUB_WEB_ORIGIN = 'https://github.com';
export const GITHUB_DEFAULT_OWNER = 'cncf';
export const GITHUB_DEFAULT_REPO = 'mentoring';
export const GITHUB_DEFAULT_BRANCH = 'main';
export const GITHUB_DEFAULT_PROGRAM_PATH = 'programs/lfx-mentorship';
export const GITHUB_DEFAULT_MAX_TERMS = 3;
export const GITHUB_DEFAULT_MAX_PROJECTS = 200;
export const GITHUB_DEFAULT_MAX_DESCRIPTION_LENGTH = 16000;
const GITHUB_MAX_PAGINATION_PAGES = 10;

const GITHUB_OWNER_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9._-]+$/;
const SAFE_RELATIVE_PATH_PATTERN = /^[a-zA-Z0-9._/-]+$/;
const LFX_UUID_PATTERN =
  /https?:\/\/mentorship\.lfx\.linuxfoundation\.org\/project\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export const githubMentoringSourceConfigSchema = z
  .object({
    owner: z
      .string()
      .trim()
      .min(1)
      .max(39)
      .regex(GITHUB_OWNER_PATTERN, 'Invalid GitHub repository owner identifier')
      .optional()
      .default(GITHUB_DEFAULT_OWNER),
    repo: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(GITHUB_REPO_PATTERN, 'Invalid GitHub repository name')
      .refine((v) => !v.includes('..'), 'Repository name must not contain ".."')
      .optional()
      .default(GITHUB_DEFAULT_REPO),
    branch: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(SAFE_RELATIVE_PATH_PATTERN, 'Invalid GitHub branch reference')
      .refine(
        (v) => !v.includes('..') && !v.startsWith('/') && !v.endsWith('/'),
        'Branch reference must be clean',
      )
      .optional()
      .default(GITHUB_DEFAULT_BRANCH),
    programPath: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(SAFE_RELATIVE_PATH_PATTERN, 'Invalid repository programPath')
      .refine(
        (v) => !v.includes('..') && !v.startsWith('/') && !v.endsWith('/'),
        'programPath must be a clean relative path',
      )
      .optional()
      .default(GITHUB_DEFAULT_PROGRAM_PATH),
    programmeName: z.string().trim().min(1).max(120).optional(),
    maxTerms: z.number().int().min(1).max(20).optional().default(GITHUB_DEFAULT_MAX_TERMS),
    maxProjects: z.number().int().min(1).max(500).optional().default(GITHUB_DEFAULT_MAX_PROJECTS),
    maxDescriptionLength: z
      .number()
      .int()
      .min(200)
      .max(20000)
      .optional()
      .default(GITHUB_DEFAULT_MAX_DESCRIPTION_LENGTH),
    includeCompletedTerms: z.boolean().optional().default(false),
    includeUpcomingTerms: z.boolean().optional().default(true),
  })
  .strict();

export type GitHubMentoringSourceConfig = z.infer<typeof githubMentoringSourceConfigSchema>;

const githubContentItemSchema = z
  .object({
    name: z.string().min(1),
    path: z.string().min(1),
    type: z.enum(['file', 'dir', 'symlink', 'submodule']),
    download_url: z.string().nullable().optional(),
    html_url: z.string().nullable().optional(),
  })
  .passthrough();

const githubContentsResponseSchema = z.array(githubContentItemSchema);
type GitHubContentItem = z.infer<typeof githubContentItemSchema>;

export interface ParsedTermCycleInfo {
  termId: string;
  termLabel: string;
  status: 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN';
  detailsPath: string;
}

export interface ParsedTimelineWindow {
  applicationOpenAt: Date | null;
  applicationDeadline: Date | null;
  mentorshipStartAt: Date | null;
  mentorshipEndAt: Date | null;
}

export interface DiscoveredMentorshipProject {
  kind: 'parsed_project' | 'malformed_project';
  programmeName: string;
  termId: string;
  termLabel: string | null;
  termStatus: 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN';
  repoFilePath: string;
  cncfProject: string | null;
  title: string | null;
  projectUuid: string | null;
  lfxUrl: string | null;
  upstreamIssueUrl: string | null;
  applyUrl: string | null;
  description: string | null;
  expectedOutcome: string | null;
  skills: string[];
  eligibilityCriteria: string | null;
  timeline: ParsedTimelineWindow;
  errorReason?: string;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const TZ_OFFSET_MINUTES: Record<string, number> = {
  UTC: 0,
  GMT: 0,
  Z: 0,
  PST: -8 * 60,
  PDT: -7 * 60,
  EST: -5 * 60,
  EDT: -4 * 60,
  CST: -6 * 60,
  CDT: -5 * 60,
  IST: 5 * 60 + 30,
  CET: 60,
  CEST: 2 * 60,
};

const FELLOWSHIP_TITLE_PATTERN = /\b(fellowship|fellow)\b/i;
const INTERNSHIP_TITLE_PATTERN = /\b(intern|interns|internship|internships|co-?op)\b/i;

function readGitHubTokenFromEnv(): string | null {
  const token = process.env.GITHUB_TOKEN?.trim();
  return token && token.length > 0 ? token : null;
}

function validateGitHubBaseUrl(baseUrl: string | null | undefined): void {
  if (!baseUrl || baseUrl.trim().length === 0) return;

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new BadRequestError('Invalid GitHub baseUrl configuration.', 'GITHUB_UNTRUSTED_BASE_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError('GitHub baseUrl must use HTTPS protocol.', 'GITHUB_UNTRUSTED_BASE_URL');
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'api.github.com' && host !== 'raw.githubusercontent.com') {
    throw new BadRequestError(
      'GitHub baseUrl must target api.github.com or raw.githubusercontent.com.',
      'GITHUB_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError(
      'GitHub baseUrl must not contain custom ports, credentials, query params, or fragments.',
      'GITHUB_UNTRUSTED_BASE_URL',
    );
  }
}

export function resolveGitHubMentoringSourceConfig(
  source: SourceMetadata,
): GitHubMentoringSourceConfig {
  validateGitHubBaseUrl(source.baseUrl);
  const parsed = githubMentoringSourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid GitHub Mentoring source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_GITHUB_MENTORING_CONFIG',
    );
  }
  return parsed.data;
}

function encodePathSegments(relativePath: string): string {
  return relativePath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

export function buildGitHubContentsUrl(
  config: GitHubMentoringSourceConfig,
  subPath: string = config.programPath,
): string {
  const encodedOwner = encodeURIComponent(config.owner);
  const encodedRepo = encodeURIComponent(config.repo);
  const encodedPath = encodePathSegments(subPath);
  const url = new URL(`${GITHUB_API_ORIGIN}/repos/${encodedOwner}/${encodedRepo}/contents/${encodedPath}`);
  url.searchParams.set('ref', config.branch);
  url.searchParams.set('per_page', '100');
  return url.toString();
}

export function buildGitHubRawUrl(
  config: GitHubMentoringSourceConfig,
  repoFilePath: string,
): string {
  const encodedOwner = encodeURIComponent(config.owner);
  const encodedRepo = encodeURIComponent(config.repo);
  const encodedBranch = encodePathSegments(config.branch);
  const encodedPath = encodePathSegments(repoFilePath);
  return `${GITHUB_RAW_ORIGIN}/${encodedOwner}/${encodedRepo}/${encodedBranch}/${encodedPath}`;
}

function parseLinkNextUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (!match?.[1]) continue;
    try {
      const parsed = new URL(match[1].trim());
      if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.github.com') {
        return parsed.toString();
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Redacts email addresses and removes raw HTML tags/scripts while preserving clean readable text.
 */
export function sanitizeMentorshipText(rawText: string | null | undefined): string {
  if (!rawText || rawText.trim().length === 0) {
    return '';
  }

  let text = rawText
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s*>\s?/gm, '');

  // Strip mentor/contributor email addresses completely.
  text = text.replace(EMAIL_PATTERN, '[redacted-email]');

  // Clean Markdown links [label](url) -> label (url) or label if empty url
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');

  const cleanedLines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1] !== ''));

  return cleanedLines.join('\n').trim();
}

function parseSingleDateToken(
  rawToken: string,
  fallbackYear: number | null,
  defaultEndOfDay: boolean,
): Date | null {
  const cleaned = rawToken
    .replace(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+/i, '')
    .trim();

  // Prefer explicit parenthetical UTC clock when both local + UTC are given, e.g. "11AM PST (19:00 UTC)".
  const utcParenMatch = cleaned.match(/\((\d{1,2}):(\d{2})\s*(UTC|GMT)\)/i);
  const withoutParen = cleaned.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();

  const dateMatch = withoutParen.match(
    /([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,\s*(\d{4}))?(?:,?\s+(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\s*(UTC|GMT|PST|PDT|EST|EDT|CST|CDT|IST|CET|CEST)?)?/i,
  );
  if (!dateMatch) return null;

  const monthIdx = MONTH_INDEX[dateMatch[1]!.toLowerCase()];
  if (monthIdx === undefined) return null;

  const day = Number.parseInt(dateMatch[2]!, 10);
  const yearStr = dateMatch[3] ?? null;
  const year = yearStr ? Number.parseInt(yearStr, 10) : fallbackYear;
  if (!year || !Number.isInteger(day) || day < 1 || day > 31) {
    return null;
  }

  let hour = defaultEndOfDay ? 23 : 0;
  let minute = defaultEndOfDay ? 59 : 0;
  let second = defaultEndOfDay ? 59 : 0;
  let offsetMinutes = 0;

  if (utcParenMatch) {
    hour = Number.parseInt(utcParenMatch[1]!, 10);
    minute = Number.parseInt(utcParenMatch[2]!, 10);
    second = 0;
    offsetMinutes = 0;
  } else if (dateMatch[4]) {
    let parsedHour = Number.parseInt(dateMatch[4]!, 10);
    const parsedMinute = dateMatch[5] ? Number.parseInt(dateMatch[5], 10) : 0;
    const ampm = dateMatch[6]?.toUpperCase();
    const tzToken = dateMatch[7]?.toUpperCase();

    if (ampm === 'PM' && parsedHour < 12) parsedHour += 12;
    if (ampm === 'AM' && parsedHour === 12) parsedHour = 0;

    hour = parsedHour;
    minute = parsedMinute;
    second = 0;
    offsetMinutes = tzToken && tzToken in TZ_OFFSET_MINUTES ? TZ_OFFSET_MINUTES[tzToken]! : 0;
  }

  const utcMs = Date.UTC(year, monthIdx, day, hour, minute, second) - offsetMinutes * 60 * 1000;
  const result = new Date(utcMs);
  return Number.isNaN(result.getTime()) ? null : result;
}

/**
 * Normalizes mentorship date strings or date ranges (e.g. "Mon, Aug 3, 00:00 UTC – Tue, Aug 18, 23:59 UTC")
 * into UTC Date boundaries using only explicitly stated years/timezones.
 */
export function parseMentorshipDateOrRange(
  rawText: string,
  fallbackYear: number | null = null,
  defaultEndOfDay = false,
): { start: Date | null; end: Date | null } {
  const normalized = rawText.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const explicitYearMatch = normalized.match(/\b(20\d{2})\b/);
  const effectiveYear = explicitYearMatch
    ? Number.parseInt(explicitYearMatch[1]!, 10)
    : fallbackYear;

  const rangeSplit = normalized.split(/\s+[–—-]\s+/);
  if (rangeSplit.length >= 2) {
    const rightRaw = rangeSplit[rangeSplit.length - 1]!;
    const leftRaw = rangeSplit[0]!;
    const rightYearMatch = rightRaw.match(/\b(20\d{2})\b/);
    const sharedYear = rightYearMatch ? Number.parseInt(rightYearMatch[1]!, 10) : effectiveYear;
    return {
      start: parseSingleDateToken(leftRaw, sharedYear, false),
      end: parseSingleDateToken(rightRaw, sharedYear, true),
    };
  }

  const single = parseSingleDateToken(normalized, effectiveYear, defaultEndOfDay);
  return { start: single, end: single };
}

function parseRootCycleIndex(markdown: string, programPath: string): ParsedTermCycleInfo[] {
  const results: ParsedTermCycleInfo[] = [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');

  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line
      .split('|')
      .map((cell) => cell.trim())
      .filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);

    if (cells.length < 3) continue;
    const yearCell = cells[0]!;
    const termCell = cells[1]!;
    const statusCell = cells[2]!;
    const detailsCell = cells[cells.length - 1]!;

    if (!/^\d{4}$/.test(yearCell)) continue;
    const linkMatch = detailsCell.match(/\[[^\]]+\]\(([^)]+)\)/);
    if (!linkMatch?.[1]) continue;

    const cleanRel = linkMatch[1].trim().replace(/^\.\//, '');
    const detailsPath = cleanRel.startsWith(programPath)
      ? cleanRel
      : `${programPath}/${cleanRel}`;
    const termDirMatch = cleanRel.match(/^(\d{4}\/[^/]+)\//);
    const termId = termDirMatch
      ? termDirMatch[1]!.replace('/', '-')
      : `${yearCell}-${termCell.replace(/[^a-zA-Z0-9]+/g, '-')}`;

    const lowerStatus = statusCell.toLowerCase();
    let status: ParsedTermCycleInfo['status'] = 'UNKNOWN';
    if (lowerStatus.includes('completed')) status = 'COMPLETED';
    else if (lowerStatus.includes('progress')) status = 'IN_PROGRESS';
    else if (lowerStatus.includes('upcoming') || lowerStatus.includes('open')) status = 'UPCOMING';

    results.push({
      termId,
      termLabel: `${yearCell} ${termCell}`,
      status,
      detailsPath,
    });
  }

  return results;
}

function extractRootEligibility(markdown: string): string | null {
  const match = markdown.match(/#{2,6}\s+Eligibility\b([\s\S]*?)(?:\n#{1,5}\s|\s*$)/i);
  if (!match?.[1]) return null;
  const cleaned = sanitizeMentorshipText(match[1]);
  return cleaned.length > 0 ? cleaned.slice(0, 4000) : null;
}

function parseTimelineFromTermMarkdown(
  markdown: string,
  fallbackYear: number | null,
): ParsedTimelineWindow {
  const window: ParsedTimelineWindow = {
    applicationOpenAt: null,
    applicationDeadline: null,
    mentorshipStartAt: null,
    mentorshipEndAt: null,
  };

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  let headerYear = fallbackYear;

  for (const line of lines) {
    if (!line.trim().startsWith('|')) continue;

    const headerYearMatch = line.match(/Dates?\s*\((\d{4})\)/i);
    if (headerYearMatch?.[1]) {
      headerYear = Number.parseInt(headerYearMatch[1], 10);
      continue;
    }

    const cells = line
      .split('|')
      .map((cell) => cell.trim())
      .filter((_, idx, arr) => idx > 0 && idx < arr.length - 1);

    if (cells.length < 2) continue;
    const activity = cells[0]!.replace(/\*\*/g, '').toLowerCase();
    const dateValue = cells[1]!;

    if (activity.includes('mentee applications open') || activity.includes('application window')) {
      const parsed = parseMentorshipDateOrRange(dateValue, headerYear);
      window.applicationOpenAt = parsed.start;
      window.applicationDeadline = parsed.end;
    } else if (
      activity.includes('mentorship program begins') ||
      activity.includes('mentorship begins')
    ) {
      const parsed = parseMentorshipDateOrRange(dateValue, headerYear);
      window.mentorshipStartAt = parsed.start;
    } else if (activity.includes('last day of term') || activity.includes('mentorship ends')) {
      const parsed = parseMentorshipDateOrRange(dateValue, headerYear, true);
      window.mentorshipEndAt = parsed.end ?? parsed.start;
    }
  }

  return window;
}

function parseTermStatusFromMarkdown(
  markdown: string,
  cycleInfoStatus?: ParsedTermCycleInfo['status'],
): 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN' {
  const match = markdown.match(/^\s*(?:\*\*Status\*\*:|Status:)\s*(.+)$/im);
  if (match?.[1]) {
    const val = match[1].toLowerCase();
    if (val.includes('completed')) return 'COMPLETED';
    if (val.includes('progress')) return 'IN_PROGRESS';
    if (val.includes('upcoming') || val.includes('open')) return 'UPCOMING';
  }
  return cycleInfoStatus ?? 'UNKNOWN';
}

function parseSkillsList(rawSkillLines: string[]): string[] {
  const collected: string[] = [];
  const seen = new Set<string>();

  for (const line of rawSkillLines) {
    const cleanedLine = sanitizeMentorshipText(
      line
        .replace(/^\s*[-*]\s*/, '')
        .replace(/^(?:Recommended\s+)?Skills\s*:\s*/i, '')
        .replace(/^Technologies\s*:\s*/i, ''),
    );
    if (!cleanedLine) continue;

    // Drop pure reference sentences / URLs rather than treating full sentences as skills.
    if (/https?:\/\//i.test(cleanedLine) || cleanedLine.length > 90) {
      continue;
    }

    for (const token of cleanedLine.split(/[,;/]/)) {
      const trimmed = token.replace(/[`*]/g, '').trim();
      if (!trimmed || trimmed.length > 60) continue;
      const key = trimmed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        collected.push(trimmed);
      }
    }
  }

  return collected.slice(0, 25);
}

function extractUrlValue(line: string): string | null {
  const mdLinkMatch = line.match(/\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/);
  if (mdLinkMatch?.[1]) {
    return tryNormalizeApplicationUrl(mdLinkMatch[1]);
  }
  const urlMatch = line.match(/https?:\/\/[^\s)>]+/);
  return urlMatch ? tryNormalizeApplicationUrl(urlMatch[0]) : null;
}

export interface ParseTermMarkdownOptions {
  repoFilePath: string;
  termId?: string;
  termLabel?: string | null;
  termStatus?: 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN';
  programmeName?: string;
  defaultEligibility?: string | null;
}

/**
 * Parses a CNCF LFX Mentorship (or compatible repository) Markdown document into project candidates.
 * Handles both multi-project READMEs (`## Accepted Projects` -> `### Org` -> `#### Title`)
 * and single-project Markdown files while stripping mentor emails/PII.
 */
export function parseMentorshipTermMarkdown(
  markdown: string,
  options: ParseTermMarkdownOptions,
): DiscoveredMentorshipProject[] {
  if (!markdown || markdown.trim().length === 0) {
    return [];
  }

  // Skip stub notice files cleanly.
  if (/^\s*#\s+Project proposals have moved\b/im.test(markdown)) {
    return [];
  }

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const h1Title = lines.find((l) => /^#\s+/.test(l))?.replace(/^#\s+/, '').trim() ?? null;
  const yearMatch = (options.termId ?? h1Title ?? options.repoFilePath).match(/\b(20\d{2})\b/);
  const fallbackYear = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : null;

  const termId =
    options.termId ??
    options.repoFilePath
      .replace(/^.*?(\d{4}\/[^/]+).*$/, '$1')
      .replace('/', '-');
  const termLabel = options.termLabel ?? h1Title;
  const termStatus = parseTermStatusFromMarkdown(markdown, options.termStatus);
  const timeline = parseTimelineFromTermMarkdown(markdown, fallbackYear);
  const programmeName = options.programmeName ?? 'CNCF LFX Mentorship';

  const hasAcceptedHeading = lines.some((l) => /^##\s+(?:Accepted\s+)?Projects?\b/i.test(l));
  let inProjectsSection = !hasAcceptedHeading;
  let currentOrg: string | null = null;
  let currentTitle: string | null = null;
  let currentLines: string[] = [];

  const blocks: Array<{ org: string | null; title: string; bodyLines: string[] }> = [];

  const flushProject = () => {
    if (currentTitle) {
      blocks.push({
        org: currentOrg,
        title: currentTitle,
        bodyLines: currentLines,
      });
    }
    currentTitle = null;
    currentLines = [];
  };

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      flushProject();
      const heading = h2[1]!.trim();
      if (/^(?:Accepted\s+)?Projects?\b/i.test(heading)) {
        inProjectsSection = true;
        continue;
      }
      if (!hasAcceptedHeading && !/^(Table of Contents|Timeline|Project instructions|Application instructions)\b/i.test(heading)) {
        inProjectsSection = true;
        currentTitle = heading;
        continue;
      }
      if (inProjectsSection) {
        inProjectsSection = false;
      }
      continue;
    }

    if (!inProjectsSection) continue;

    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      flushProject();
      currentOrg = h3[1]!.trim();
      continue;
    }

    const h4 = line.match(/^####\s+(.+)$/);
    if (h4) {
      flushProject();
      currentTitle = h4[1]!.trim();
      continue;
    }

    if (currentTitle) {
      currentLines.push(line);
    }
  }
  flushProject();

  return blocks.map((block) => parseProjectBlock(block, {
    programmeName,
    termId,
    termLabel,
    termStatus,
    repoFilePath: options.repoFilePath,
    timeline,
    defaultEligibility: options.defaultEligibility ?? null,
  }));
}

function parseProjectBlock(
  block: { org: string | null; title: string; bodyLines: string[] },
  meta: {
    programmeName: string;
    termId: string;
    termLabel: string | null;
    termStatus: 'UPCOMING' | 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN';
    repoFilePath: string;
    timeline: ParsedTimelineWindow;
    defaultEligibility: string | null;
  },
): DiscoveredMentorshipProject {
  const descriptionLines: string[] = [];
  const outcomeLines: string[] = [];
  const skillLines: string[] = [];
  const eligibilityLines: string[] = [];

  let activeField: 'description' | 'outcome' | 'skills' | 'eligibility' | 'mentor_pii' | null = null;
  let lfxUrl: string | null = null;
  let upstreamIssueUrl: string | null = null;
  let applyUrl: string | null = null;
  let explicitUuid: string | null = null;
  let explicitOrg = block.org;

  for (const rawLine of block.bodyLines) {
    const trimmed = rawLine.trim();

    if (/^[-*]\s*\*?\*?Mentor\(?s\)?\*?\*?\s*:/i.test(trimmed) || /^[-*]\s*Maintainer\(?s\)?\s*:/i.test(trimmed)) {
      activeField = 'mentor_pii';
      continue;
    }
    if (/^[-*]\s*LFX URL\s*:/i.test(trimmed)) {
      activeField = null;
      lfxUrl = extractUrlValue(trimmed) ?? lfxUrl;
      continue;
    }
    if (/^[-*]\s*(?:Apply|Application)\s*URL\s*:/i.test(trimmed)) {
      activeField = null;
      applyUrl = extractUrlValue(trimmed) ?? applyUrl;
      continue;
    }
    if (/^[-*]\s*Upstream Issue\s*:/i.test(trimmed)) {
      activeField = null;
      upstreamIssueUrl = extractUrlValue(trimmed) ?? upstreamIssueUrl;
      continue;
    }
    if (/^[-*]\s*(?:Project\s*)?(?:UUID|ID)\s*:\s*(.+)$/i.test(trimmed)) {
      activeField = null;
      explicitUuid = trimmed.replace(/^[-*]\s*(?:Project\s*)?(?:UUID|ID)\s*:\s*/i, '').trim() || explicitUuid;
      continue;
    }
    if (/^[-*]\s*(?:Organization|Project)\s*:\s*(.+)$/i.test(trimmed)) {
      activeField = null;
      explicitOrg = trimmed.replace(/^[-*]\s*(?:Organization|Project)\s*:\s*/i, '').trim() || explicitOrg;
      continue;
    }
    if (/^[-*]\s*Eligibility\s*:/i.test(trimmed)) {
      activeField = 'eligibility';
      const rest = trimmed.replace(/^[-*]\s*Eligibility\s*:\s*/i, '').trim();
      if (rest) eligibilityLines.push(rest);
      continue;
    }
    if (/^[-*]\s*Description\s*:/i.test(trimmed)) {
      activeField = 'description';
      const rest = trimmed.replace(/^[-*]\s*Description\s*:\s*/i, '').trim();
      if (rest) descriptionLines.push(rest);
      continue;
    }
    if (/^[-*]\s*Expected Outcome(?:s)?\s*:/i.test(trimmed)) {
      activeField = 'outcome';
      const rest = trimmed.replace(/^[-*]\s*Expected Outcome(?:s)?\s*:\s*/i, '').trim();
      if (rest) outcomeLines.push(rest);
      continue;
    }
    if (/^[-*]\s*(?:Recommended\s+)?(?:Skills|Technologies)\s*:/i.test(trimmed)) {
      activeField = 'skills';
      const rest = trimmed
        .replace(/^[-*]\s*(?:Recommended\s+)?(?:Skills|Technologies)\s*:\s*/i, '')
        .trim();
      if (rest) skillLines.push(rest);
      continue;
    }

    // Subheadings inside blockquoted description (2026 format: `> ## Description`, `> ## Expected Outcome`)
    if (/^>\s*#{1,6}\s*Expected Outcome/i.test(trimmed)) {
      activeField = 'outcome';
      continue;
    }
    if (/^>\s*#{1,6}\s*Description/i.test(trimmed)) {
      activeField = 'description';
      continue;
    }
    if (/^>\s*#{1,6}\s*Eligibility/i.test(trimmed)) {
      activeField = 'eligibility';
      continue;
    }

    if (activeField === 'mentor_pii') {
      continue;
    } else if (activeField === 'description') {
      descriptionLines.push(rawLine);
    } else if (activeField === 'outcome') {
      outcomeLines.push(rawLine);
    } else if (activeField === 'skills') {
      skillLines.push(rawLine);
    } else if (activeField === 'eligibility') {
      eligibilityLines.push(rawLine);
    }
  }

  const lfxUuidMatch = (lfxUrl ?? '').match(LFX_UUID_PATTERN);
  const projectUuid = explicitUuid ?? (lfxUuidMatch?.[1]?.toLowerCase() || null);

  const sanitizedDescription = sanitizeMentorshipText(descriptionLines.join('\n'));
  const sanitizedOutcome = sanitizeMentorshipText(outcomeLines.join('\n'));
  const combinedDescription = [
    sanitizedDescription,
    sanitizedOutcome ? `Expected Outcome\n${sanitizedOutcome}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .trim();

  const eligibilityText = sanitizeMentorshipText(eligibilityLines.join('\n'));
  const eligibilityCriteria =
    eligibilityText.length > 0 ? eligibilityText : meta.defaultEligibility;

  return {
    kind: 'parsed_project',
    programmeName: meta.programmeName,
    termId: meta.termId,
    termLabel: meta.termLabel,
    termStatus: meta.termStatus,
    repoFilePath: meta.repoFilePath,
    cncfProject: explicitOrg,
    title: sanitizeMentorshipText(block.title),
    projectUuid,
    lfxUrl,
    upstreamIssueUrl,
    applyUrl,
    description: combinedDescription.length > 0 ? combinedDescription : null,
    expectedOutcome: sanitizedOutcome.length > 0 ? sanitizedOutcome : null,
    skills: parseSkillsList(skillLines),
    eligibilityCriteria,
    timeline: meta.timeline,
  };
}

function deriveCycleScopedExternalId(project: DiscoveredMentorshipProject): string | null {
  if (!project.termId || project.termId.trim().length === 0) {
    return null;
  }

  if (project.projectUuid) {
    return `${project.termId}:${project.projectUuid}`.slice(0, 255);
  }

  const title = project.title?.trim();
  if (!title) {
    return null;
  }

  const identityPayload = [
    project.repoFilePath,
    project.termId,
    project.cncfProject ?? '',
    project.upstreamIssueUrl ?? '',
    title.toLowerCase(),
  ].join('|');

  const digest = createHash('sha256').update(identityPayload, 'utf8').digest('hex').slice(0, 32);
  return `${project.termId}:gh_${digest}`.slice(0, 255);
}

function classifyMentorshipProject(project: DiscoveredMentorshipProject): OpportunityCategory {
  const title = project.title ?? '';
  if (FELLOWSHIP_TITLE_PATTERN.test(title)) {
    return 'FELLOWSHIP';
  }
  if (INTERNSHIP_TITLE_PATTERN.test(title)) {
    return 'INTERNSHIP';
  }
  return 'OTHER';
}

function resolveMentorshipStatus(
  project: DiscoveredMentorshipProject,
  now: Date,
): {
  status: OpportunityStatus;
  explicitClosureEvidence: boolean;
  explicitReopenEvidence: boolean;
} {
  if (
    project.termStatus === 'COMPLETED' ||
    (project.timeline.mentorshipEndAt && now.getTime() > project.timeline.mentorshipEndAt.getTime())
  ) {
    return {
      status: 'CLOSED',
      explicitClosureEvidence: true,
      explicitReopenEvidence: false,
    };
  }

  if (
    project.timeline.applicationDeadline &&
    now.getTime() > project.timeline.applicationDeadline.getTime()
  ) {
    return {
      status: 'EXPIRED',
      explicitClosureEvidence: false,
      explicitReopenEvidence: false,
    };
  }

  if (project.termStatus === 'UPCOMING' || project.termStatus === 'IN_PROGRESS') {
    return {
      status: 'OPEN',
      explicitClosureEvidence: false,
      explicitReopenEvidence: false,
    };
  }

  return {
    status: project.timeline.applicationDeadline ? 'OPEN' : 'UNKNOWN',
    explicitClosureEvidence: false,
    explicitReopenEvidence: false,
  };
}

function buildCompactRawPayload(
  project: DiscoveredMentorshipProject,
  description: string,
): Record<string, unknown> {
  // Never store mentor emails or credentials.
  const payload: Record<string, unknown> = {
    source: 'github-mentoring',
    programKind: 'OPEN_SOURCE_MENTORSHIP',
    programmeName: project.programmeName,
    termId: project.termId,
    termLabel: project.termLabel,
    termStatus: project.termStatus,
    cncfProject: project.cncfProject,
    projectUuid: project.projectUuid,
    repoFilePath: project.repoFilePath,
    lfxUrl: project.lfxUrl,
    upstreamIssueUrl: project.upstreamIssueUrl,
    applicationOpenAt: project.timeline.applicationOpenAt?.toISOString() ?? null,
    applicationDeadline: project.timeline.applicationDeadline?.toISOString() ?? null,
    mentorshipStartAt: project.timeline.mentorshipStartAt?.toISOString() ?? null,
    mentorshipEndAt: project.timeline.mentorshipEndAt?.toISOString() ?? null,
    descriptionExcerpt: description.slice(0, 800),
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.descriptionExcerpt;
  }
  return payload;
}

function compareYearDesc(a: string, b: string): number {
  return Number.parseInt(b, 10) - Number.parseInt(a, 10);
}

function compareTermNameDesc(a: string, b: string): number {
  return b.localeCompare(a);
}

export class GitHubMentoringAdapter implements OpportunitySourceAdapter<unknown> {
  readonly provider = 'GITHUB_REPO' as const;

  private async fetchGitHubApiDirectory(
    url: string,
    ctx: AdapterExecutionContext,
  ): Promise<GitHubContentItem[]> {
    const token = readGitHubTokenFromEnv();
    const apiHeaders: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const allItems: GitHubContentItem[] = [];
    const visitedUrls = new Set<string>();
    let nextUrl: string | null = url;

    for (let page = 0; page < GITHUB_MAX_PAGINATION_PAGES && nextUrl; page += 1) {
      if (visitedUrls.has(nextUrl)) {
        break;
      }
      visitedUrls.add(nextUrl);

      const { data, response } = await ctx.httpClient.fetchJson<unknown>(nextUrl, {
        headers: apiHeaders,
        signal: ctx.signal,
        allowedHosts: ['api.github.com'],
      });

      const parsed = githubContentsResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new BadRequestError(
          'GitHub contents endpoint did not return a repository directory array.',
          'GITHUB_INVALID_RESPONSE',
        );
      }

      allItems.push(...parsed.data);
      nextUrl = parseLinkNextUrl(response.headers.get('link'));
    }

    return allItems;
  }

  async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveGitHubMentoringSourceConfig(source);
    const rootUrl = buildGitHubContentsUrl(config, config.programPath);
    const rootEntries = await this.fetchGitHubApiDirectory(rootUrl, ctx);

    if (rootEntries.length === 0) {
      return {
        items: [],
        completedCompletely: true,
        fetchedCount: 0,
      };
    }

    const warnings: string[] = [];
    let skippedOrFailedPages = 0;

    // Fetch root README if present to learn cycle statuses & global eligibility guidance.
    const rootReadmeEntry = rootEntries.find(
      (entry) => entry.type === 'file' && entry.name.toLowerCase() === 'readme.md',
    );
    let cycleIndex: ParsedTermCycleInfo[] = [];
    let defaultEligibility: string | null = null;
    const programmeName = config.programmeName ?? `${config.owner.toUpperCase()} LFX Mentorship`;

    if (rootReadmeEntry) {
      try {
        const rootReadmeRes = await ctx.httpClient.fetchText(
          buildGitHubRawUrl(config, rootReadmeEntry.path),
          { signal: ctx.signal, allowedHosts: ['raw.githubusercontent.com'] },
        );
        cycleIndex = parseRootCycleIndex(rootReadmeRes.bodyText, config.programPath);
        defaultEligibility = extractRootEligibility(rootReadmeRes.bodyText);
      } catch (err) {
        warnings.push(
          `Unable to read root mentorship README (${rootReadmeEntry.path}): ${
            err instanceof Error ? err.message : 'Unknown error'
          }`,
        );
      }
    }

    const cycleByPath = new Map<string, ParsedTermCycleInfo>();
    for (const cycle of cycleIndex) {
      cycleByPath.set(cycle.detailsPath, cycle);
    }

    // Collect candidate term paths sorted newest-first without fetching stale historical archives unnecessarily.
    const yearDirs = rootEntries
      .filter((entry) => entry.type === 'dir' && /^\d{4}$/.test(entry.name))
      .sort((a, b) => compareYearDesc(a.name, b.name));

    const directTermDirs = rootEntries
      .filter((entry) => entry.type === 'dir' && !/^\d{4}$/.test(entry.name))
      .sort((a, b) => compareTermNameDesc(a.name, b.name));

    const candidateTerms: Array<{ termId: string; dirPath: string; dirName: string }> = [];

    for (const yearDir of yearDirs) {
      if (candidateTerms.length >= config.maxTerms) break;
      try {
        const yearEntries = await this.fetchGitHubApiDirectory(
          buildGitHubContentsUrl(config, yearDir.path),
          ctx,
        );
        const termDirs = yearEntries
          .filter((entry) => entry.type === 'dir')
          .sort((a, b) => compareTermNameDesc(a.name, b.name));

        for (const termDir of termDirs) {
          const termReadmePath = `${termDir.path}/README.md`;
          const indexed = cycleByPath.get(termReadmePath);
          if (indexed) {
            if (indexed.status === 'COMPLETED' && !config.includeCompletedTerms) continue;
            if (indexed.status === 'UPCOMING' && !config.includeUpcomingTerms) continue;
          }
          candidateTerms.push({
            termId: indexed?.termId ?? `${yearDir.name}-${termDir.name}`,
            dirPath: termDir.path,
            dirName: `${yearDir.name}/${termDir.name}`,
          });
          if (candidateTerms.length >= config.maxTerms) break;
        }
      } catch (err) {
        skippedOrFailedPages += 1;
        warnings.push(
          `Failed to list year directory ${yearDir.path}: ${
            err instanceof Error ? err.message : 'Unknown error'
          }`,
        );
      }
    }

    for (const termDir of directTermDirs) {
      if (candidateTerms.length >= config.maxTerms) break;
      candidateTerms.push({
        termId: termDir.name,
        dirPath: termDir.path,
        dirName: termDir.name,
      });
    }

    const projects: unknown[] = [];
    let reachedProjectCap = false;

    for (const term of candidateTerms) {
      if (reachedProjectCap) break;

      let termFiles: GitHubContentItem[];
      try {
        termFiles = await this.fetchGitHubApiDirectory(
          buildGitHubContentsUrl(config, term.dirPath),
          ctx,
        );
      } catch (err) {
        skippedOrFailedPages += 1;
        warnings.push(
          `Failed to inspect term directory ${term.dirPath}: ${
            err instanceof Error ? err.message : 'Unknown error'
          }`,
        );
        continue;
      }

      const readmeFile = termFiles.find(
        (f) => f.type === 'file' && f.name.toLowerCase() === 'readme.md',
      );
      const otherMdFiles = termFiles.filter(
        (f) =>
          f.type === 'file' &&
          f.name.toLowerCase().endsWith('.md') &&
          f.name.toLowerCase() !== 'readme.md',
      );

      const filesToFetch = readmeFile ? [readmeFile, ...otherMdFiles] : otherMdFiles;

      for (const file of filesToFetch) {
        if (reachedProjectCap) break;

        let rawMarkdown: string;
        try {
          const fileRes = await ctx.httpClient.fetchText(buildGitHubRawUrl(config, file.path), {
            signal: ctx.signal,
            allowedHosts: ['raw.githubusercontent.com'],
          });
          rawMarkdown = fileRes.bodyText;
        } catch (err) {
          skippedOrFailedPages += 1;
          warnings.push(
            `Failed to fetch mentorship Markdown ${file.path}: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`,
          );
          continue;
        }

        const indexed = cycleByPath.get(file.path);
        const parsedProjects = parseMentorshipTermMarkdown(rawMarkdown, {
          repoFilePath: file.path,
          termId: indexed?.termId ?? term.termId,
          termLabel: indexed?.termLabel ?? null,
          termStatus: indexed?.status ?? 'UNKNOWN',
          programmeName,
          defaultEligibility,
        });

        for (const parsedProject of parsedProjects) {
          if (parsedProject.termStatus === 'COMPLETED' && !config.includeCompletedTerms) {
            continue;
          }
          if (parsedProject.termStatus === 'UPCOMING' && !config.includeUpcomingTerms) {
            continue;
          }

          if (projects.length >= config.maxProjects) {
            reachedProjectCap = true;
            warnings.push(
              `Reached configured maxProjects limit (${config.maxProjects}); marking run incomplete.`,
            );
            break;
          }

          projects.push(parsedProject);
        }
      }
    }

    // Also support flat Markdown files placed directly in root programPath (if no subdirs yielded items).
    if (candidateTerms.length === 0) {
      const flatMdFiles = rootEntries.filter(
        (f) =>
          f.type === 'file' &&
          f.name.toLowerCase().endsWith('.md') &&
          f.name.toLowerCase() !== 'readme.md',
      );

      for (const file of flatMdFiles) {
        if (reachedProjectCap) break;
        try {
          const fileRes = await ctx.httpClient.fetchText(buildGitHubRawUrl(config, file.path), {
            signal: ctx.signal,
            allowedHosts: ['raw.githubusercontent.com'],
          });
          const parsedProjects = parseMentorshipTermMarkdown(fileRes.bodyText, {
            repoFilePath: file.path,
            termId: file.name.replace(/\.md$/i, ''),
            programmeName,
            defaultEligibility,
          });
          for (const parsedProject of parsedProjects) {
            if (projects.length >= config.maxProjects) {
              reachedProjectCap = true;
              break;
            }
            projects.push(parsedProject);
          }
        } catch (err) {
          skippedOrFailedPages += 1;
          warnings.push(
            `Failed to fetch flat mentorship file ${file.path}: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`,
          );
        }
      }
    }

    const completedCompletely = skippedOrFailedPages === 0 && !reachedProjectCap;

    return {
      items: projects,
      completedCompletely,
      fetchedCount: projects.length,
      ...(skippedOrFailedPages > 0 ? { skippedOrFailedPages } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  extractExternalId(rawRecord: unknown): string | null {
    if (!rawRecord || typeof rawRecord !== 'object') {
      return null;
    }
    const candidate = rawRecord as DiscoveredMentorshipProject;
    if (candidate.kind !== 'parsed_project') {
      return null;
    }
    return deriveCycleScopedExternalId(candidate);
  }

  normalizeRecord(rawRecord: unknown, source: SourceMetadata): AdapterNormalizeOutcome {
    const config = resolveGitHubMentoringSourceConfig(source);

    if (!rawRecord || typeof rawRecord !== 'object') {
      return {
        kind: 'invalid',
        reason: 'Mentorship record is not an object.',
      };
    }

    const project = rawRecord as DiscoveredMentorshipProject;
    if (project.kind === 'malformed_project') {
      return {
        kind: 'invalid',
        reason: project.errorReason ?? 'Malformed mentorship Markdown project.',
      };
    }

    const externalId = deriveCycleScopedExternalId(project);
    if (!externalId) {
      return {
        kind: 'invalid',
        reason: 'Mentorship project is missing a stable external identifier.',
      };
    }

    const title = project.title?.trim();
    if (!title) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Mentorship project is missing a title.',
      };
    }

    const description = project.description?.trim().slice(0, config.maxDescriptionLength);
    if (!description) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Mentorship project is missing description content.',
      };
    }

    const rawBlobFallback = buildGitHubRawUrl(config, project.repoFilePath);
    const githubBlobUrl = `${GITHUB_WEB_ORIGIN}/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}/blob/${encodePathSegments(config.branch)}/${encodePathSegments(project.repoFilePath)}`;
    const applicationUrl =
      tryNormalizeApplicationUrl(project.applyUrl) ??
      tryNormalizeApplicationUrl(project.lfxUrl) ??
      tryNormalizeApplicationUrl(project.upstreamIssueUrl) ??
      tryNormalizeApplicationUrl(githubBlobUrl) ??
      rawBlobFallback;

    const sourceUrl = tryNormalizeApplicationUrl(githubBlobUrl) ?? applicationUrl;
    const now = new Date();
    const statusResolution = resolveMentorshipStatus(project, now);
    const organization = project.cncfProject
      ? `${project.programmeName} — ${project.cncfProject}`
      : project.programmeName;

    return {
      kind: 'opportunity',
      externalId,
      input: {
        sourceTitle: title.slice(0, 300),
        sourceUrl,
        title: title.slice(0, 300),
        organization: organization.slice(0, 255),
        category: classifyMentorshipProject(project),
        description,
        applicationUrl,
        countryCode: 'GLOBAL',
        location: 'Remote (Global)',
        workMode: 'REMOTE',
        employmentType: 'Open-Source Mentorship',
        eligibilityCriteria: project.eligibilityCriteria
          ? project.eligibilityCriteria.slice(0, 4000)
          : null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline: project.timeline.applicationDeadline,
        sourceDeadlineText: project.timeline.applicationDeadline
          ? project.timeline.applicationDeadline.toISOString()
          : null,
        publishedAt: project.timeline.applicationOpenAt,
        sourceUpdatedAt: null,
        lastVerifiedAt: now,
        status: statusResolution.status,
        explicitClosureEvidence: statusResolution.explicitClosureEvidence,
        explicitReopenEvidence: statusResolution.explicitReopenEvidence,
        skills: project.skills,
        rawPayload: buildCompactRawPayload(project, description),
      },
    };
  }
}

export const githubMentoringAdapter = new GitHubMentoringAdapter();
