import { z } from 'zod';
import { BadRequestError } from '../../utils/appError.js';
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

export const GREENHOUSE_DEFAULT_API_ORIGIN = 'https://boards-api.greenhouse.io';
export const GREENHOUSE_DEFAULT_API_BASE = `${GREENHOUSE_DEFAULT_API_ORIGIN}/v1/boards`;
const GREENHOUSE_SLUG_PATTERN = /^[a-zA-Z0-9_-]+$/;

export const greenhouseSourceConfigSchema = z
  .object({
    boardSlug: z
      .string()
      .trim()
      .min(1, 'boardSlug is required')
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/, 'boardSlug must match [a-zA-Z0-9_-]+'),
    organizationName: z.string().trim().min(1).max(200).optional(),
    defaultCountryCode: countryCodeSchema.optional(),
    includeOtherRoles: z.boolean().optional().default(false),
    maxDescriptionLength: z.number().int().min(200).max(20000).optional().default(16000),
  })
  .strict();

export type GreenhouseSourceConfig = z.infer<typeof greenhouseSourceConfigSchema>;

const greenhouseMetaSchema = z
  .object({
    total: z.number().int().nonnegative().optional(),
  })
  .passthrough();

const greenhouseListResponseSchema = z
  .object({
    jobs: z.array(z.unknown()),
    meta: greenhouseMetaSchema.optional(),
  })
  .passthrough();

const greenhouseJobSchema = z
  .object({
    id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
    internal_job_id: z.union([z.number().int(), z.string()]).nullable().optional(),
    title: z.string().trim().min(1, 'Job title is required'),
    absolute_url: z.string().trim().min(1, 'absolute_url is required'),
    first_published: z.string().nullable().optional(),
    updated_at: z.string().nullable().optional(),
    requisition_id: z.string().nullable().optional(),
    language: z.string().nullable().optional(),
    location: z
      .object({
        name: z.string().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    content: z.string().nullable().optional(),
    departments: z
      .array(
        z
          .object({
            name: z.string().nullable().optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
    offices: z
      .array(
        z
          .object({
            name: z.string().nullable().optional(),
            location: z.string().nullable().optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
    metadata: z
      .array(
        z
          .object({
            id: z.union([z.number(), z.string()]).optional(),
            name: z.string().nullable().optional(),
            value: z.unknown().optional(),
          })
          .passthrough(),
      )
      .nullable()
      .optional(),
  })
  .passthrough();

type GreenhouseJob = z.infer<typeof greenhouseJobSchema>;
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
  // Greenhouse commonly encodes HTML markup as entities (e.g., &lt;p&gt;); decode up to 2 passes.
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

export function extractGreenhousePlainText(rawContent: string | null | undefined): string {
  if (!rawContent || rawContent.trim().length === 0) {
    return '';
  }

  const decoded = decodeHtmlEntities(rawContent);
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

function parseOptionalIsoDate(raw: string | null | undefined): Date | null {
  if (!raw || raw.trim().length === 0) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed);
}

function findMetadataStringValue(
  metadata: GreenhouseJob['metadata'],
  fieldNames: string[],
): string | null {
  if (!metadata || metadata.length === 0) return null;
  const lowerTargets = new Set(fieldNames.map((n) => n.toLowerCase()));

  for (const entry of metadata) {
    const key = entry.name?.trim().toLowerCase();
    if (!key || !lowerTargets.has(key)) continue;
    if (typeof entry.value === 'string' && entry.value.trim().length > 0) {
      return entry.value.trim();
    }
  }
  return null;
}

const FELLOWSHIP_PATTERN = /\bfellowship\b|\bfellow\b/i;
const INTERNSHIP_PATTERN =
  /\bintern(ship|s)?\b|\bco-?op\b|\bsummer\s+analyst\b|\bapprentice(ship)?\b|\bstudent\s+(program|programme|researcher)\b|\btrainee\b/i;
const EARLY_CAREER_UNKNOWN_PATTERN = /\bvisiting\s+researcher\b|\bresearch\s+residency\b/i;
const SENIOR_OR_REGULAR_PATTERN =
  /\bsenior\b|\bstaff\b|\bprincipal\b|\bdirector\b|\bvice\s+president\b|\bvp\b|\bhead\s+of\b|\bmanager\b/i;

function classifyGreenhouseRole(
  job: GreenhouseJob,
  employmentType: string | null,
  includeOtherRoles: boolean,
): { include: boolean; category: OpportunityCategory; reason: string } {
  const departmentText = (job.departments ?? [])
    .map((d) => d.name ?? '')
    .filter(Boolean)
    .join(' ');
  const combinedHeader = [job.title, employmentType ?? '', departmentText].join(' ');

  if (FELLOWSHIP_PATTERN.test(job.title) || (employmentType && FELLOWSHIP_PATTERN.test(employmentType))) {
    return {
      include: true,
      category: 'FELLOWSHIP',
      reason: 'Matched fellowship signal in title or employment metadata.',
    };
  }

  if (
    INTERNSHIP_PATTERN.test(job.title) ||
    (employmentType && INTERNSHIP_PATTERN.test(employmentType))
  ) {
    return {
      include: true,
      category: 'INTERNSHIP',
      reason: 'Matched internship/co-op/apprenticeship signal in title or employment metadata.',
    };
  }

  if (
    !SENIOR_OR_REGULAR_PATTERN.test(job.title) &&
    (EARLY_CAREER_UNKNOWN_PATTERN.test(job.title) || FELLOWSHIP_PATTERN.test(departmentText))
  ) {
    return {
      include: true,
      category: 'UNKNOWN',
      reason: 'Matched ambiguous research residency/fellowship department signal.',
    };
  }

  if (includeOtherRoles) {
    return {
      include: true,
      category: 'OTHER',
      reason: `Included non-intern/fellowship role (${combinedHeader.slice(0, 60)}) per board config.`,
    };
  }

  return {
    include: false,
    category: 'OTHER',
    reason: 'Role title and employment metadata did not match internship or fellowship criteria.',
  };
}

function inferWorkMode(
  locationText: string | null,
  metadataWorkMode: string | null,
): OpportunityWorkMode {
  const signal = [metadataWorkMode ?? '', locationText ?? ''].join(' ').trim();
  if (!signal) return 'UNKNOWN';
  if (/\bhybrid\b/i.test(signal)) return 'HYBRID';
  if (/\bremote\b|\bdistributed\b|\bwork\s+from\s+home\b|\banywhere\b/i.test(signal)) {
    return 'REMOTE';
  }
  if (/\bon-?site\b|\bin-?office\b|\bin-?person\b/i.test(signal)) {
    return 'ONSITE';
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

function inferCountryCode(
  locationName: string | null,
  offices: GreenhouseJob['offices'],
  workMode: OpportunityWorkMode,
  defaultCountryCode?: string,
): string {
  if (locationName && locationName.trim().length > 0) {
    for (const rule of COUNTRY_RULES) {
      if (rule.pattern.test(locationName)) {
        return rule.code;
      }
    }
  }

  // Avoid assuming an office HQ country for bare "Remote" listings unless explicitly stated.
  if (workMode !== 'REMOTE' && offices && offices.length > 0) {
    const officeText = offices.map((o) => [o.location ?? '', o.name ?? ''].join(' ')).join(' | ');
    for (const rule of COUNTRY_RULES) {
      if (rule.pattern.test(officeText)) {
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

function extractExplicitSkills(job: GreenhouseJob, descriptionText: string): string[] {
  const found = new Map<string, string>();
  const addSkill = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!found.has(key)) found.set(key, trimmed);
  };

  for (const entry of job.metadata ?? []) {
    const key = entry.name?.trim().toLowerCase();
    if (key === 'skills' || key === 'tech stack' || key === 'technologies') {
      if (Array.isArray(entry.value)) {
        for (const item of entry.value) {
          if (typeof item === 'string') addSkill(item);
        }
      } else if (typeof entry.value === 'string') {
        for (const part of entry.value.split(',')) {
          addSkill(part);
        }
      }
    }
  }

  for (const matcher of EXPLICIT_SKILL_MATCHERS) {
    if (matcher.pattern.test(descriptionText)) {
      addSkill(matcher.name);
    }
  }

  return Array.from(found.values());
}

function buildCompactRawSnapshot(job: GreenhouseJob): Record<string, unknown> {
  const compact: Record<string, unknown> = {
    id: job.id,
    internal_job_id: job.internal_job_id ?? null,
    title: job.title,
    absolute_url: job.absolute_url,
    first_published: job.first_published ?? null,
    updated_at: job.updated_at ?? null,
    requisition_id: job.requisition_id ?? null,
    language: job.language ?? null,
    location: job.location ?? null,
    departments: (job.departments ?? []).map((d) => ({ id: d.id ?? null, name: d.name ?? null })),
    offices: (job.offices ?? []).map((o) => ({
      id: o.id ?? null,
      name: o.name ?? null,
      location: o.location ?? null,
    })),
    metadata: job.metadata ?? null,
  };

  if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_RAW_PAYLOAD_BYTES) {
    return compact;
  }

  // Fallback minimal provenance if custom metadata was unusually large
  return {
    id: job.id,
    internal_job_id: job.internal_job_id ?? null,
    title: job.title,
    absolute_url: job.absolute_url,
    first_published: job.first_published ?? null,
    updated_at: job.updated_at ?? null,
    location: job.location ?? null,
  };
}

export function validateGreenhouseBaseUrl(baseUrl: string | null | undefined): string {
  if (!baseUrl || baseUrl.trim().length === 0) {
    return GREENHOUSE_DEFAULT_API_ORIGIN;
  }

  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new BadRequestError(
      'Invalid Greenhouse baseUrl configuration.',
      'GREENHOUSE_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new BadRequestError(
      'Greenhouse baseUrl must use HTTPS protocol.',
      'GREENHOUSE_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.hostname.toLowerCase() !== 'boards-api.greenhouse.io') {
    throw new BadRequestError(
      'Greenhouse baseUrl must target official host boards-api.greenhouse.io.',
      'GREENHOUSE_UNTRUSTED_BASE_URL',
    );
  }

  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new BadRequestError(
      'Greenhouse baseUrl must not contain custom ports, credentials, query parameters, or fragments.',
      'GREENHOUSE_UNTRUSTED_BASE_URL',
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const isRootOrBoardsPrefix =
    normalizedPath === '' || normalizedPath === '/v1' || normalizedPath === '/v1/boards';

  if (!isRootOrBoardsPrefix) {
    const boardPathMatch = normalizedPath.match(/^\/v1\/boards\/([a-zA-Z0-9_-]+)(?:\/jobs)?$/);
    if (!boardPathMatch?.[1] || !GREENHOUSE_SLUG_PATTERN.test(boardPathMatch[1])) {
      throw new BadRequestError(
        'Greenhouse baseUrl path must stay rooted at /v1/boards/{boardSlug}/jobs.',
        'GREENHOUSE_UNTRUSTED_BASE_URL',
      );
    }
  }

  return GREENHOUSE_DEFAULT_API_ORIGIN;
}

export function resolveGreenhouseSourceConfig(source: SourceMetadata): GreenhouseSourceConfig {
  validateGreenhouseBaseUrl(source.baseUrl);
  const parsed = greenhouseSourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid Greenhouse source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_GREENHOUSE_CONFIG',
    );
  }
  return parsed.data;
}

export function buildGreenhouseJobsUrl(
  source: SourceMetadata,
  config: GreenhouseSourceConfig,
): string {
  const origin = validateGreenhouseBaseUrl(source.baseUrl);
  let targetPath = `/v1/boards/${encodeURIComponent(config.boardSlug)}/jobs`;

  if (source.baseUrl && source.baseUrl.trim().length > 0) {
    const parsed = new URL(source.baseUrl.trim());
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    const boardMatch = normalizedPath.match(/^\/v1\/boards\/([a-zA-Z0-9_-]+)(?:\/jobs)?$/);
    if (boardMatch?.[1]) {
      targetPath = `/v1/boards/${encodeURIComponent(boardMatch[1])}/jobs`;
    }
  }

  const targetUrl = new URL(`${origin}${targetPath}`);
  targetUrl.searchParams.set('content', 'true');
  return targetUrl.toString();
}

export class GreenhouseAdapter implements OpportunitySourceAdapter<unknown> {
  public readonly provider = 'GREENHOUSE' as const;

  public async fetchPublishedRecords(
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveGreenhouseSourceConfig(source);
    const endpointUrl = buildGreenhouseJobsUrl(source, config);

    const { data } = await ctx.httpClient.fetchJson<unknown>(endpointUrl, {
      signal: ctx.signal,
      allowedHosts: ['boards-api.greenhouse.io'],
    });

    const parsed = greenhouseListResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(
        `Greenhouse board "${config.boardSlug}" returned an unexpected response envelope.`,
      );
    }

    const jobs = parsed.data.jobs;
    const expectedTotal = parsed.data.meta?.total;
    const completedCompletely =
      expectedTotal === undefined || jobs.length >= expectedTotal;

    return {
      items: jobs,
      completedCompletely,
      fetchedCount: jobs.length,
      ...(completedCompletely
        ? {}
        : {
            warnings: [
              `Greenhouse reported meta.total=${expectedTotal} but returned ${jobs.length} job entries.`,
            ],
          }),
    };
  }

  public extractExternalId(rawRecord: unknown): string | null {
    if (!rawRecord || typeof rawRecord !== 'object') return null;
    const maybeId = (rawRecord as { id?: unknown }).id;
    if (typeof maybeId === 'number' && Number.isInteger(maybeId) && maybeId > 0) {
      return String(maybeId);
    }
    if (typeof maybeId === 'string' && maybeId.trim().length > 0) {
      return maybeId.trim();
    }
    return null;
  }

  public normalizeRecord(
    rawRecord: unknown,
    source: SourceMetadata,
  ): AdapterNormalizeOutcome {
    const config = resolveGreenhouseSourceConfig(source);
    const externalId = this.extractExternalId(rawRecord);

    const parsed = greenhouseJobSchema.safeParse(rawRecord);
    if (!parsed.success) {
      return {
        kind: 'invalid',
        ...(externalId ? { externalId } : {}),
        reason: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'record'}: ${i.message}`)
          .join('; '),
      };
    }

    const job = parsed.data;
    const resolvedExternalId = String(job.id);
    const employmentType = findMetadataStringValue(job.metadata, [
      'Employment Type',
      'Job Type',
      'Type',
      'Time Type',
    ]);
    const classification = classifyGreenhouseRole(
      job,
      employmentType,
      config.includeOtherRoles,
    );

    if (!classification.include) {
      return {
        kind: 'filtered',
        externalId: resolvedExternalId,
        reason: classification.reason,
      };
    }

    const plainTextContent = extractGreenhousePlainText(job.content);
    const locationName = job.location?.name?.trim() || null;
    const fallbackDescription = [
      job.title,
      locationName ? `Location: ${locationName}` : null,
    ]
      .filter(Boolean)
      .join(' — ');
    const description = (plainTextContent || fallbackDescription).slice(
      0,
      config.maxDescriptionLength,
    );

    const metadataWorkMode = findMetadataStringValue(job.metadata, [
      'Work Mode',
      'Workplace Type',
      'Remote',
    ]);
    const workMode = inferWorkMode(locationName, metadataWorkMode);
    const countryCode = inferCountryCode(
      locationName,
      job.offices,
      workMode,
      config.defaultCountryCode,
    );

    // Only map deadline if an explicit structured metadata field is present & parseable; never invent.
    const explicitDeadlineRaw = findMetadataStringValue(job.metadata, [
      'Application Deadline',
      'Deadline',
      'Closing Date',
    ]);
    const parsedDeadline = parseOptionalIsoDate(explicitDeadlineRaw);

    const organization = config.organizationName ?? source.name;
    const skills = extractExplicitSkills(job, description);

    return {
      kind: 'opportunity',
      externalId: resolvedExternalId,
      input: {
        sourceTitle: job.title,
        sourceUrl: job.absolute_url,
        title: job.title,
        organization,
        category: classification.category,
        description,
        applicationUrl: job.absolute_url,
        countryCode,
        location: locationName,
        workMode,
        employmentType,
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline: parsedDeadline,
        sourceDeadlineText: explicitDeadlineRaw,
        publishedAt: parseOptionalIsoDate(job.first_published),
        sourceUpdatedAt: parseOptionalIsoDate(job.updated_at),
        lastVerifiedAt: null,
        status: 'OPEN',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills,
        rawPayload: buildCompactRawSnapshot(job),
      },
    };
  }
}

export const greenhouseAdapter = new GreenhouseAdapter();
