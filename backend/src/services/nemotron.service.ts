import {
  DEFAULT_CV_TOTAL_TIMEOUT_MS,
  NemotronGateway,
  classifyGatewayHttpError,
  defaultNemotronGateway,
  type NemotronFetchLike,
} from '../ai/nemotronGateway.js';
import { getEnv } from '../config/env.js';
import { defaultApiLogger, getCurrentRequestId } from '../config/logger.js';
import { BadGatewayError } from '../utils/appError.js';
import {
  extractedProfileSchema,
  type ExtractedProfileInput,
} from '../validators/profile.validator.js';

export type { NemotronFetchLike };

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
13. Return null for unavailable scalar fields (never placeholder strings like "N/A" or "none", and never "mailto:" URLs in profileLinks) and empty arrays [] for genuinely absent sections. Do not guess age, eligibility, or seniority from incomplete dates. If fieldOfStudy, project description, experience description, research description, leadership description, or extracurricular description is not stated, use "".
14. Output ONLY valid JSON matching the exact schema with no extra fields.`;

export const CV_EXTRACTION_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB cap for rich CV payloads
export const CV_EXTRACTION_MAX_REQUEST_BODY_BYTES = 256 * 1024; // 256 KB request cap for CV text + schema

export interface ExtractProfileOptions {
  fetchImpl?: NemotronFetchLike;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  gateway?: NemotronGateway;
}

function resolveCvTimeoutMs(explicitTimeoutMs?: number): number {
  if (explicitTimeoutMs !== undefined) {
    return explicitTimeoutMs;
  }
  try {
    return getEnv().NVIDIA_TIMEOUT_MS;
  } catch {
    return DEFAULT_CV_TOTAL_TIMEOUT_MS;
  }
}

export function classifyNvidiaHttpError(
  status: number,
  bodyText: string,
  model: string,
): Error {
  const err = classifyGatewayHttpError(status, bodyText, model);
  if (err instanceof BadGatewayError && err.code === 'AI_PERMISSION_DENIED') {
    return new BadGatewayError(
      'NVIDIA API authentication or access failed. Check NVIDIA_API_KEY and project access.',
      'AI_AUTH_ERROR',
    );
  }
  return err;
}

function normalizeLegacyCvAuthError(error: unknown): never {
  if (error instanceof BadGatewayError && error.code === 'AI_PERMISSION_DENIED') {
    throw new BadGatewayError(
      'NVIDIA API authentication or access failed. Check NVIDIA_API_KEY and project access.',
      'AI_AUTH_ERROR',
    );
  }
  throw error;
}

export async function checkNvidiaConnectivity(
  options: ExtractProfileOptions = {},
): Promise<{ ok: true; model: string; status: number }> {
  const gateway = options.gateway ?? defaultNemotronGateway;

  try {
    const result = await gateway.completeJson({
      operation: 'connectivity_probe',
      fetchImpl: options.fetchImpl,
      apiKey: options.apiKey,
      model: options.model,
      baseUrl: options.baseUrl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      temperature: 0,
      maxTokens: 256,
      maxRetries: 0,
      maxResponseBytes: 64 * 1024,
      responseFormat: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Reply with strictly valid JSON only.' },
        { role: 'user', content: 'Return {"status":"ok"}' },
      ],
    });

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
      model: result.model,
      status: result.status,
    };
  } catch (error) {
    normalizeLegacyCvAuthError(error);
  }
}

export async function extractProfileFromCvText(
  cvText: string,
  options: ExtractProfileOptions = {},
): Promise<ExtractedProfileInput> {
  const gateway = options.gateway ?? defaultNemotronGateway;
  const cvTimeoutMs = resolveCvTimeoutMs(options.timeoutMs);
  const attemptTimeoutMs = cvTimeoutMs > 60_000 ? 60_000 : cvTimeoutMs;

  const baseGatewayRequest = {
    operation: 'cv_extraction',
    fetchImpl: options.fetchImpl,
    apiKey: options.apiKey,
    model: options.model,
    baseUrl: options.baseUrl,
    timeoutMs: cvTimeoutMs,
    attemptTimeoutMs,
    signal: options.signal,
    temperature: 0,
    maxTokens: 16384,
    maxResponseBytes: CV_EXTRACTION_MAX_RESPONSE_BYTES,
    maxRequestBodyBytes: CV_EXTRACTION_MAX_REQUEST_BODY_BYTES,
    responseFormat: {
      type: 'json_schema',
      json_schema: {
        name: 'cv_profile_extraction',
        strict: true,
        schema: CV_EXTRACTION_JSON_SCHEMA,
      },
    },
    messages: [
      { role: 'system' as const, content: SYSTEM_INSTRUCTION },
      {
        role: 'user' as const,
        content: `Extract structured profile data from the following CV text:\n\n${cvText}`,
      },
    ],
  };

  let result;
  try {
    try {
      // Disable hidden reasoning/thinking tokens for deterministic JSON extraction so real
      // multi-page CVs complete in ~10-15s instead of burning >100s in reasoning tokens.
      result = await gateway.completeJson({
        ...baseGatewayRequest,
        chatTemplateKwargs: { enable_thinking: false },
      });
    } catch (error) {
      if (error instanceof BadGatewayError && error.code === 'AI_UNSUPPORTED_PARAMETER') {
        result = await gateway.completeJson({
          ...baseGatewayRequest,
          reasoningEffort: 'low',
        });
      } else {
        throw error;
      }
    }
  } catch (error) {
    normalizeLegacyCvAuthError(error);
  }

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
    defaultApiLogger.warn('nemotron.cv_extraction.schema_validation_failed', {
      requestId: getCurrentRequestId(),
      model: result.model,
      issueCount: validated.error.issues.length,
      issues: validated.error.issues.slice(0, 10).map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    });
    throw new BadGatewayError(
      'NVIDIA Nemotron response did not match the required profile schema.',
      'AI_SCHEMA_VALIDATION_FAILED',
    );
  }

  return validated.data;
}
