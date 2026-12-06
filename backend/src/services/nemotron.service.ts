import { getEnv } from '../config/env.js';
import {
  BadGatewayError,
  GatewayTimeoutError,
  TooManyRequestsError,
} from '../utils/appError.js';
import {
  extractedProfileSchema,
  type ExtractedProfileInput,
} from '../validators/profile.validator.js';

const nullableStringSchema = {
  anyOf: [{ type: 'string' }, { type: 'null' }],
};

const nullableIntegerSchema = {
  anyOf: [{ type: 'integer' }, { type: 'null' }],
};

export const CV_EXTRACTION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'fullName',
    'email',
    'phone',
    'location',
    'headline',
    'summary',
    'profileLinks',
    'educations',
    'skills',
    'projects',
    'experiences',
    'achievements',
    'interests',
    'researchWorks',
    'leadershipRoles',
    'extracurriculars',
    'competitiveProfiles',
  ],
  properties: {
    fullName: nullableStringSchema,
    email: nullableStringSchema,
    phone: nullableStringSchema,
    location: nullableStringSchema,
    headline: nullableStringSchema,
    summary: nullableStringSchema,
    profileLinks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['platform', 'label', 'url'],
        properties: {
          platform: { type: 'string' },
          label: nullableStringSchema,
          url: { type: 'string' },
        },
      },
    },
    educations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['institution', 'degree', 'fieldOfStudy', 'startDate', 'endDate', 'description'],
        properties: {
          institution: { type: 'string' },
          degree: { type: 'string' },
          fieldOfStudy: { type: 'string' },
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: nullableStringSchema,
        },
      },
    },
    skills: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'category', 'evidenceType'],
        properties: {
          name: { type: 'string' },
          category: nullableStringSchema,
          evidenceType: {
            anyOf: [{ type: 'string', enum: ['demonstrated', 'claimed'] }, { type: 'null' }],
          },
        },
      },
    },
    projects: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'description', 'technologies', 'url', 'startDate', 'endDate', 'status'],
        properties: {
          title: { type: 'string' },
          description: { type: 'string' },
          technologies: {
            type: 'array',
            items: { type: 'string' },
          },
          url: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          status: nullableStringSchema,
        },
      },
    },
    experiences: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['organization', 'role', 'description', 'startDate', 'endDate'],
        properties: {
          organization: { type: 'string' },
          role: { type: 'string' },
          description: { type: 'string' },
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
        },
      },
    },
    achievements: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'description'],
        properties: {
          title: { type: 'string' },
          description: nullableStringSchema,
        },
      },
    },
    interests: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
          name: { type: 'string' },
        },
      },
    },
    researchWorks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'type', 'domain', 'status', 'startDate', 'endDate', 'description'],
        properties: {
          title: { type: 'string' },
          type: nullableStringSchema,
          domain: nullableStringSchema,
          status: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: { type: 'string' },
        },
      },
    },
    leadershipRoles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'organization',
          'role',
          'kind',
          'location',
          'startDate',
          'endDate',
          'description',
        ],
        properties: {
          organization: { type: 'string' },
          role: { type: 'string' },
          kind: { type: 'string', enum: ['leadership', 'volunteering'] },
          location: nullableStringSchema,
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
          description: { type: 'string' },
        },
      },
    },
    extracurriculars: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'category', 'description', 'startDate', 'endDate'],
        properties: {
          title: { type: 'string' },
          category: nullableStringSchema,
          description: { type: 'string' },
          startDate: nullableStringSchema,
          endDate: nullableStringSchema,
        },
      },
    },
    competitiveProfiles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['platform', 'handle', 'profileUrl', 'problemsSolved', 'rating', 'details'],
        properties: {
          platform: { type: 'string' },
          handle: nullableStringSchema,
          profileUrl: nullableStringSchema,
          problemsSolved: nullableIntegerSchema,
          rating: nullableIntegerSchema,
          details: nullableStringSchema,
        },
      },
    },
  },
} as const;

const SYSTEM_INSTRUCTION = `You are a strict, evidence-based CV extraction engine.
Extract structured profile data ONLY from facts explicitly stated in the provided CV text.

Mandatory extraction rules:
1. Scan EVERY section of the CV from the top header line down to the very final line, small subheadings, and trailing bullet points (including "Interests & Hobbies", "Research", "Competitive Programming", "Leadership", "Volunteering", and "Athletics").
2. Never infer or fabricate missing facts, education, projects, employment, internships, skills, ratings, URLs, or achievements.
3. Never invent dates. Preserve source date wording (e.g. "Aug 2025", "May 2029 (Expected)", "Present") and return null if not explicitly stated.
4. Profile Links (profileLinks): Extract explicit LinkedIn, GitHub, portfolio, or personal links from the CV header/contact section (platform such as "linkedin", "github", "portfolio", or "other"; preserve the explicit URL or domain/path).
5. Projects (projects): Extract title, description, technologies, url (or null), and explicit startDate, endDate, and status (if a status like "Ongoing" or "Completed" is explicitly stated, otherwise null; do not invent status when only "Present" is in endDate).
6. Work Experience & Internships (experiences): Extract ONLY paid employment or internships. Never convert a course, bootcamp, workshop, research paper, campus club, or volunteering role into experiences. Return [] when no employment or internships exist.
7. Skills (skills): Preserve the distinction between demonstrated and claimed skills:
   - Set evidenceType to "demonstrated" ONLY when the CV shows the skill used in an experience, project, research work, leadership engineering work, or concrete technical achievement.
   - Set evidenceType to "claimed" when the skill is only listed in a skills section, summary, or coursework without applied project/work evidence.
8. Research & Scholarly Work (researchWorks): Extract independent research articles, papers, and inquiries with title, type, domain, status (e.g. "In Preparation", "In Progress", "Published"), startDate, endDate, and description.
9. Leadership & Volunteering (leadershipRoles): Extract campus/club leadership roles (kind="leadership") and volunteering/community service roles (kind="volunteering") with organization, role, kind, location, startDate, endDate, and description.
10. Athletics & Extracurriculars (extracurriculars): Extract sports tournaments, performing arts, and extracurricular activities (excluding plain interest lists).
11. Competitive Programming (competitiveProfiles): Extract explicit competitive programming platforms (e.g. LeetCode, Codeforces, CodeChef) with platform, handle (if stated, else null), profileUrl (if stated, else null), integer problemsSolved (e.g. 300 for "300+"), integer rating (e.g. 1600 for "1600+"), and details preserving the exact source wording (e.g. "Contest Rating 1600+; Solved 300+ problems...").
12. Interests & Hobbies (interests): Extract EVERY individual interest or hobby explicitly listed anywhere in the CV (including final bullets like "Interests & Hobbies: A, B, C" -> separate entries for A, B, C).
13. Return null for unavailable scalar fields and empty arrays [] for genuinely absent sections. Do not guess age, eligibility, or seniority from incomplete dates. If fieldOfStudy, project description, experience description, research description, leadership description, or extracurricular description is not stated, use "".
14. Output ONLY valid JSON matching the exact schema with no extra fields.`;

export type NemotronFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ExtractProfileOptions {
  fetchImpl?: NemotronFetchLike;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

interface ResolvedNemotronConfig {
  fetchImpl: NemotronFetchLike;
  apiKey: string;
  model: string;
  baseUrl: string;
  timeoutMs: number;
}

function resolveNemotronConfig(options: ExtractProfileOptions = {}): ResolvedNemotronConfig {
  const needsEnv =
    !options.apiKey || !options.model || !options.baseUrl || options.timeoutMs === undefined;
  const env = needsEnv ? getEnv() : null;

  return {
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    apiKey: options.apiKey ?? env!.NVIDIA_API_KEY,
    model: options.model ?? env!.NVIDIA_MODEL,
    baseUrl: (options.baseUrl ?? env!.NVIDIA_BASE_URL).replace(/\/+$/, ''),
    timeoutMs: options.timeoutMs ?? env!.NVIDIA_TIMEOUT_MS,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: string; message?: string; code?: string };
  const msg = (err.message ?? '').toLowerCase();
  return (
    err.name === 'AbortError' ||
    err.name === 'TimeoutError' ||
    err.code === 'ETIMEDOUT' ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted')
  );
}

export function classifyNvidiaHttpError(
  status: number,
  bodyText: string,
  model: string,
): Error {
  const normalizedBody = bodyText.toLowerCase();

  if (status === 401 || status === 403) {
    return new BadGatewayError(
      'NVIDIA API authentication or access failed. Check NVIDIA_API_KEY and project access.',
      'AI_AUTH_ERROR',
    );
  }

  if (status === 429) {
    return new TooManyRequestsError(
      'NVIDIA API rate limit exceeded. Please try again later.',
      'AI_QUOTA_EXCEEDED',
    );
  }

  if (
    status === 404 ||
    (status === 400 &&
      normalizedBody.includes('model') &&
      (normalizedBody.includes('not found') ||
        normalizedBody.includes('does not exist') ||
        normalizedBody.includes('unavailable') ||
        normalizedBody.includes('not supported') ||
        normalizedBody.includes('invalid')))
  ) {
    return new BadGatewayError(
      `Configured NVIDIA model "${model}" is unavailable or invalid for this endpoint.`,
      'AI_MODEL_UNAVAILABLE',
    );
  }

  if (status >= 500 && status < 600) {
    return new BadGatewayError(
      'NVIDIA API returned an upstream server error (5xx). Please try again later.',
      'AI_UPSTREAM_ERROR',
    );
  }

  return new BadGatewayError(
    `NVIDIA API request failed with HTTP ${status}.`,
    'AI_SERVICE_ERROR',
  );
}

interface ChatCompletionApiResponse {
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
    };
  }>;
}

function extractJsonContent(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fencedMatch && fencedMatch[1] !== undefined) {
    return fencedMatch[1].trim();
  }
  return trimmed;
}

async function postChatCompletion(
  body: Record<string, unknown>,
  config: ResolvedNemotronConfig,
): Promise<{ status: number; content: string }> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new GatewayTimeoutError('NVIDIA Nemotron request timed out. Please try again.'));
    }, config.timeoutMs);
  });

  let response: Response;
  try {
    response = await Promise.race([
      config.fetchImpl(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
  } catch (error) {
    if (error instanceof GatewayTimeoutError || isTimeoutError(error)) {
      throw new GatewayTimeoutError('NVIDIA Nemotron request timed out. Please try again.');
    }
    throw new BadGatewayError(
      'Unable to reach NVIDIA API service.',
      'AI_UPSTREAM_ERROR',
    );
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw classifyNvidiaHttpError(response.status, errorText, config.model);
  }

  let parsedEnvelope: ChatCompletionApiResponse;
  try {
    parsedEnvelope = (await response.json()) as ChatCompletionApiResponse;
  } catch {
    throw new BadGatewayError(
      'NVIDIA API returned an unreadable response envelope.',
      'AI_MALFORMED_OUTPUT',
    );
  }

  const firstChoice = parsedEnvelope.choices?.[0];
  if (firstChoice?.finish_reason === 'length') {
    throw new BadGatewayError(
      'NVIDIA Nemotron response was truncated before completion.',
      'AI_TRUNCATED_RESPONSE',
    );
  }

  const content = firstChoice?.message?.content;
  if (!content || content.trim().length === 0) {
    throw new BadGatewayError(
      'NVIDIA Nemotron returned an empty response.',
      'AI_EMPTY_RESPONSE',
    );
  }

  return {
    status: response.status,
    content: extractJsonContent(content),
  };
}

export async function checkNvidiaConnectivity(
  options: ExtractProfileOptions = {},
): Promise<{ ok: true; model: string; status: number }> {
  const config = resolveNemotronConfig(options);

  const result = await postChatCompletion(
    {
      model: config.model,
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Reply with strictly valid JSON only.' },
        { role: 'user', content: 'Return {"status":"ok"}' },
      ],
    },
    config,
  );

  try {
    JSON.parse(result.content);
  } catch {
    throw new BadGatewayError(
      'NVIDIA connectivity probe returned malformed JSON.',
      'AI_MALFORMED_OUTPUT',
    );
  }

  return {
    ok: true,
    model: config.model,
    status: result.status,
  };
}

export async function extractProfileFromCvText(
  cvText: string,
  options: ExtractProfileOptions = {},
): Promise<ExtractedProfileInput> {
  const config = resolveNemotronConfig(options);

  const result = await postChatCompletion(
    {
      model: config.model,
      temperature: 0,
      max_tokens: 24576,
      reasoning_effort: 'low',
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'cv_profile_extraction',
          strict: true,
          schema: CV_EXTRACTION_JSON_SCHEMA,
        },
      },
      messages: [
        { role: 'system', content: SYSTEM_INSTRUCTION },
        {
          role: 'user',
          content: `Extract structured profile data from the following CV text:\n\n${cvText}`,
        },
      ],
    },
    config,
  );

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(result.content);
  } catch {
    throw new BadGatewayError(
      'NVIDIA Nemotron returned malformed JSON output.',
      'AI_MALFORMED_OUTPUT',
    );
  }

  const validated = extractedProfileSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new BadGatewayError(
      'NVIDIA Nemotron response did not match the required profile schema.',
      'AI_SCHEMA_VALIDATION_FAILED',
    );
  }

  return validated.data;
}
