import { getEnv } from '../config/env.js';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { defaultMetrics } from '../config/metrics.js';
import { ShutdownAbortedError } from '../config/shutdownCoordinator.js';
import { parseRetryAfterMs } from '../ingestion/httpClient.js';
import {
  PerHostRateLimiter,
  abortableSleep,
  extractNormalizedHost,
  type SleepFunction,
} from '../ingestion/rateLimiter.js';
import {
  AppError,
  BadGatewayError,
  GatewayTimeoutError,
  TooManyRequestsError,
} from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';

export const DEFAULT_NEMOTRON_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_NEMOTRON_TOTAL_TIMEOUT_MS = 45_000;
export const DEFAULT_CV_TOTAL_TIMEOUT_MS = 120_000;
export const DEFAULT_NEMOTRON_ATTEMPT_TIMEOUT_MS = 25_000;
export const DEFAULT_NEMOTRON_MAX_RETRIES = 2;
export const DEFAULT_NEMOTRON_BASE_BACKOFF_MS = 500;
export const DEFAULT_NEMOTRON_MAX_BACKOFF_MS = 15_000;
export const DEFAULT_NEMOTRON_MAX_RETRY_AFTER_MS = 60_000;
export const DEFAULT_NEMOTRON_MAX_RESPONSE_BYTES = 512 * 1024;
export const DEFAULT_NEMOTRON_MAX_REQUEST_BODY_BYTES = 128 * 1024;
export const DEFAULT_NEMOTRON_ERROR_BODY_LIMIT_BYTES = 16 * 1024;
export const MIN_ATTEMPT_REMAINING_BUDGET_MS = 50;

export type NemotronFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type NemotronErrorOrigin =
  | 'local'
  | 'provider_config'
  | 'provider_transient'
  | 'upstream_response'
  | 'cancelled';

export type NemotronFailureCategory =
  | 'local_validation'
  | 'local_budget_exceeded'
  | 'auth_failed'
  | 'permission_denied'
  | 'invalid_model'
  | 'unsupported_parameter'
  | 'invalid_payload'
  | 'rate_limited'
  | 'upstream_error'
  | 'attempt_timeout'
  | 'total_timeout'
  | 'redirect_rejected'
  | 'response_too_large'
  | 'empty_response'
  | 'truncated_response'
  | 'malformed_output'
  | 'cancelled';

export interface NemotronChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface NemotronGatewayOptions {
  fetchImpl?: NemotronFetchLike;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  rateLimiter?: PerHostRateLimiter;
  logger?: StructuredLogger;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRetryAfterMs?: number;
  defaultTotalTimeoutMs?: number;
  defaultAttemptTimeoutMs?: number;
  defaultMaxResponseBytes?: number;
  defaultMaxRequestBodyBytes?: number;
  sleep?: SleepFunction;
  now?: () => number;
  random?: () => number;
}

export interface NemotronCompletionRequest {
  operation: string;
  messages: readonly NemotronChatMessage[];
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  chatTemplateKwargs?: Record<string, unknown>;
  responseFormat?: Record<string, unknown>;
  promptVersion?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  attemptTimeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
  maxRequestBodyBytes?: number;
  fetchImpl?: NemotronFetchLike;
}

export interface NemotronUsageStats {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface NemotronCompletionResult {
  status: number;
  model: string;
  content: string;
  rawBytes: number;
  attempts: number;
  durationMs: number;
  usage?: NemotronUsageStats;
}

export interface NemotronErrorMetadata {
  origin: NemotronErrorOrigin;
  failureCategory: NemotronFailureCategory;
  retryable: boolean;
  fallbackEligible: boolean;
  httpStatus?: number;
}

interface ChatCompletionEnvelope {
  model?: unknown;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    total_tokens?: unknown;
  };
  choices?: Array<{
    finish_reason?: string | null;
    message?: {
      content?: string | null;
    };
  }>;
}

const RETRYABLE_5XX_STATUSES = new Set([500, 502, 503, 504]);

const INVALID_MODEL_PATTERN =
  /(?:\bmodel\b.*(?:\bnot found\b|\bdoes not exist\b|\bunavailable\b|\bnot supported\b)|\b(?:unknown|invalid)\s+model\b)/i;

const UNSUPPORTED_PARAM_PATTERN =
  /(?:\bunsupported\b.*\b(?:parameter|field|option|reasoning_effort|chat_template_kwargs|response_format|json_schema|temperature|max_tokens|tools)\b|\b(?:reasoning_effort|chat_template_kwargs|response_format|json_schema|extra_forbidden|unrecognized field|unknown parameter|extra inputs are not permitted)\b)/i;

export function attachNemotronErrorMetadata<T extends AppError>(
  error: T,
  meta: NemotronErrorMetadata,
): T {
  Object.assign(error, meta);
  return error;
}

const attachNemotronMetadata = attachNemotronErrorMetadata;

export function getNemotronErrorMetadata(error: unknown): NemotronErrorMetadata | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as Partial<NemotronErrorMetadata>;
  if (
    typeof candidate.origin === 'string' &&
    typeof candidate.failureCategory === 'string' &&
    typeof candidate.retryable === 'boolean' &&
    typeof candidate.fallbackEligible === 'boolean'
  ) {
    return {
      origin: candidate.origin,
      failureCategory: candidate.failureCategory,
      retryable: candidate.retryable,
      fallbackEligible: candidate.fallbackEligible,
      httpStatus: candidate.httpStatus,
    };
  }
  return null;
}

export function isNemotronFallbackEligible(error: unknown): boolean {
  if (error instanceof ShutdownAbortedError) {
    return false;
  }
  const meta = getNemotronErrorMetadata(error);
  if (meta) {
    return meta.fallbackEligible;
  }
  if (error instanceof GatewayTimeoutError || error instanceof TooManyRequestsError) {
    return true;
  }
  if (error instanceof BadGatewayError) {
    return (
      error.code !== 'AI_AUTH_ERROR' &&
      error.code !== 'AI_PERMISSION_DENIED' &&
      error.code !== 'AI_MODEL_UNAVAILABLE' &&
      error.code !== 'AI_UNSUPPORTED_PARAMETER' &&
      error.code !== 'AI_INVALID_REQUEST_PAYLOAD'
    );
  }
  return false;
}

export function extractJsonContent(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fencedMatch && fencedMatch[1] !== undefined) {
    return fencedMatch[1].trim();
  }
  return trimmed;
}

function isAbortOrTimeoutError(error: unknown): boolean {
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

function createExternalCancelError(signal?: AbortSignal): AppError {
  if (signal?.reason instanceof ShutdownAbortedError) {
    return signal.reason;
  }
  if (signal?.reason instanceof AppError && signal.reason.code === 'SHUTDOWN_ABORTED') {
    return signal.reason;
  }
  return attachNemotronMetadata(
    new AppError('NVIDIA Nemotron request was cancelled.', 499, 'REQUEST_ABORTED'),
    {
      origin: 'cancelled',
      failureCategory: 'cancelled',
      retryable: false,
      fallbackEligible: false,
    },
  );
}

function createLocalValidationError(
  message: string,
  code: 'LOCAL_REQUEST_INVALID' | 'LOCAL_BUDGET_EXCEEDED',
  category: 'local_validation' | 'local_budget_exceeded',
): AppError {
  return attachNemotronMetadata(new AppError(message, 400, code), {
    origin: 'local',
    failureCategory: category,
    retryable: false,
    fallbackEligible: false,
  });
}

/**
 * Maps an HTTP error response from NVIDIA NIM into typed operational AppError subclasses,
 * explicitly separating 401 auth, 403 permission, invalid model, unsupported parameter,
 * invalid request payload, 429 rate limits, and 5xx upstream failures.
 */
export function classifyGatewayHttpError(
  status: number,
  bodyText: string,
  model: string,
): AppError {
  const collapsedBody = bodyText.replace(/\s+/g, ' ').trim();

  if (status === 401) {
    return attachNemotronMetadata(
      new BadGatewayError(
        'NVIDIA API authentication failed (HTTP 401). Check NVIDIA_API_KEY.',
        'AI_AUTH_ERROR',
      ),
      {
        origin: 'provider_config',
        failureCategory: 'auth_failed',
        retryable: false,
        fallbackEligible: false,
        httpStatus: status,
      },
    );
  }

  if (status === 403) {
    return attachNemotronMetadata(
      new BadGatewayError(
        'NVIDIA API access denied (HTTP 403). Check NVIDIA_API_KEY permissions and project access.',
        'AI_PERMISSION_DENIED',
      ),
      {
        origin: 'provider_config',
        failureCategory: 'permission_denied',
        retryable: false,
        fallbackEligible: false,
        httpStatus: status,
      },
    );
  }

  if (status === 429) {
    return attachNemotronMetadata(
      new TooManyRequestsError(
        'NVIDIA API rate limit exceeded. Please try again later.',
        'AI_QUOTA_EXCEEDED',
      ),
      {
        origin: 'provider_transient',
        failureCategory: 'rate_limited',
        retryable: true,
        fallbackEligible: true,
        httpStatus: status,
      },
    );
  }

  if (status === 404 || (status === 400 && INVALID_MODEL_PATTERN.test(collapsedBody))) {
    return attachNemotronMetadata(
      new BadGatewayError(
        `Configured NVIDIA model "${model}" is unavailable or invalid for this endpoint.`,
        'AI_MODEL_UNAVAILABLE',
      ),
      {
        origin: 'provider_config',
        failureCategory: 'invalid_model',
        retryable: false,
        fallbackEligible: false,
        httpStatus: status,
      },
    );
  }

  if (status === 400 && UNSUPPORTED_PARAM_PATTERN.test(collapsedBody)) {
    return attachNemotronMetadata(
      new BadGatewayError(
        `NVIDIA model "${model}" rejected an unsupported request parameter.`,
        'AI_UNSUPPORTED_PARAMETER',
      ),
      {
        origin: 'provider_config',
        failureCategory: 'unsupported_parameter',
        retryable: false,
        fallbackEligible: false,
        httpStatus: status,
      },
    );
  }

  if (status === 400 || status === 422) {
    return attachNemotronMetadata(
      new BadGatewayError(
        `NVIDIA API rejected request payload (HTTP ${status}).`,
        'AI_INVALID_REQUEST_PAYLOAD',
      ),
      {
        origin: 'provider_config',
        failureCategory: 'invalid_payload',
        retryable: false,
        fallbackEligible: false,
        httpStatus: status,
      },
    );
  }

  if (status >= 500 && status < 600) {
    const retryable = RETRYABLE_5XX_STATUSES.has(status);
    return attachNemotronMetadata(
      new BadGatewayError(
        'NVIDIA API returned an upstream server error (5xx). Please try again later.',
        'AI_UPSTREAM_ERROR',
      ),
      {
        origin: 'provider_transient',
        failureCategory: 'upstream_error',
        retryable,
        fallbackEligible: true,
        httpStatus: status,
      },
    );
  }

  return attachNemotronMetadata(
    new BadGatewayError(
      `NVIDIA API request failed with HTTP ${status}.`,
      'AI_SERVICE_ERROR',
    ),
    {
      origin: 'provider_config',
      failureCategory: 'invalid_payload',
      retryable: false,
      fallbackEligible: false,
      httpStatus: status,
    },
  );
}

async function readStreamTextWithinLimit(
  response: Response,
  maxBytes: number,
  targetHost: string,
  controller: AbortController,
  failureCode: 'AI_RESPONSE_TOO_LARGE',
): Promise<{ bodyText: string; byteLength: number }> {
  const contentLengthRaw = response.headers.get('content-length');
  if (contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim())) {
    const declaredLength = Number.parseInt(contentLengthRaw.trim(), 10);
    if (declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      controller.abort();
      throw attachNemotronMetadata(
        new BadGatewayError(
          `NVIDIA response Content-Length from ${targetHost} exceeded ${maxBytes} byte limit.`,
          failureCode,
        ),
        {
          origin: 'upstream_response',
          failureCategory: 'response_too_large',
          retryable: false,
          fallbackEligible: true,
          httpStatus: response.status,
        },
      );
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw attachNemotronMetadata(
        new BadGatewayError(
          `NVIDIA response body from ${targetHost} exceeded ${maxBytes} byte limit.`,
          failureCode,
        ),
        {
          origin: 'upstream_response',
          failureCategory: 'response_too_large',
          retryable: false,
          fallbackEligible: true,
          httpStatus: response.status,
        },
      );
    }
    return {
      bodyText: new TextDecoder('utf-8').decode(buf),
      byteLength: buf.byteLength,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      controller.abort();
      throw attachNemotronMetadata(
        new BadGatewayError(
          `NVIDIA response body from ${targetHost} exceeded ${maxBytes} byte limit.`,
          failureCode,
        ),
        {
          origin: 'upstream_response',
          failureCategory: 'response_too_large',
          retryable: false,
          fallbackEligible: true,
          httpStatus: response.status,
        },
      );
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    bodyText: new TextDecoder('utf-8').decode(combined),
    byteLength: totalBytes,
  };
}

async function readBoundedErrorBodySnippet(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    try {
      const buf = new Uint8Array(await response.arrayBuffer());
      const sliced = buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
      return new TextDecoder('utf-8').decode(sliced);
    } catch {
      return '';
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let reachedEof = false;

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value) continue;
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(slice);
      totalBytes += slice.byteLength;
      if (value.byteLength > remaining) {
        break;
      }
    }
  } catch {
    // Best-effort snippet collection; reader cancellation occurs in finally.
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => undefined);
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(combined);
}

function validateAndNormalizeEndpoint(rawBaseUrl: string): { baseUrl: string; targetHost: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw createLocalValidationError(
      'NVIDIA_BASE_URL is not a valid URL.',
      'LOCAL_REQUEST_INVALID',
      'local_validation',
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw createLocalValidationError(
      'NVIDIA_BASE_URL must use https:// or http://.',
      'LOCAL_REQUEST_INVALID',
      'local_validation',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw createLocalValidationError(
      'NVIDIA_BASE_URL must not contain embedded URL credentials.',
      'LOCAL_REQUEST_INVALID',
      'local_validation',
    );
  }

  return {
    baseUrl: parsed.toString().replace(/\/+$/, ''),
    targetHost: extractNormalizedHost(parsed.toString()),
  };
}

function extractUsageStats(envelope: ChatCompletionEnvelope): NemotronUsageStats | undefined {
  const usage = envelope.usage;
  if (!usage || typeof usage !== 'object') return undefined;

  const out: NemotronUsageStats = {};
  if (typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)) {
    out.promptTokens = usage.prompt_tokens;
  }
  if (typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)) {
    out.completionTokens = usage.completion_tokens;
  }
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
    out.totalTokens = usage.total_tokens;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export class NemotronGateway {
  private readonly defaultFetchImpl: NemotronFetchLike;
  private readonly explicitApiKey?: string;
  private readonly explicitModel?: string;
  private readonly explicitBaseUrl?: string;
  private readonly rateLimiter: PerHostRateLimiter;
  private readonly logger: StructuredLogger;
  private readonly defaultMaxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly defaultTotalTimeoutMs: number;
  private readonly defaultAttemptTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;
  private readonly defaultMaxRequestBodyBytes: number;
  private readonly sleep: SleepFunction;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(options: NemotronGatewayOptions = {}) {
    this.defaultFetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.explicitApiKey = options.apiKey;
    this.explicitModel = options.model;
    this.explicitBaseUrl = options.baseUrl;
    this.rateLimiter =
      options.rateLimiter ??
      new PerHostRateLimiter({
        defaultPolicy: { maxConcurrent: 2, minDelayMs: 250 },
        now: options.now,
        sleep: options.sleep,
      });
    this.logger = options.logger ?? defaultApiLogger;
    this.defaultMaxRetries = Math.max(0, options.maxRetries ?? DEFAULT_NEMOTRON_MAX_RETRIES);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_NEMOTRON_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_NEMOTRON_MAX_BACKOFF_MS,
    );
    this.maxRetryAfterMs = Math.max(0, options.maxRetryAfterMs ?? DEFAULT_NEMOTRON_MAX_RETRY_AFTER_MS);
    this.defaultTotalTimeoutMs = Math.max(
      1,
      options.defaultTotalTimeoutMs ?? DEFAULT_NEMOTRON_TOTAL_TIMEOUT_MS,
    );
    this.defaultAttemptTimeoutMs = Math.max(
      1,
      options.defaultAttemptTimeoutMs ?? DEFAULT_NEMOTRON_ATTEMPT_TIMEOUT_MS,
    );
    this.defaultMaxResponseBytes = Math.max(
      1024,
      options.defaultMaxResponseBytes ?? DEFAULT_NEMOTRON_MAX_RESPONSE_BYTES,
    );
    this.defaultMaxRequestBodyBytes = Math.max(
      1024,
      options.defaultMaxRequestBodyBytes ?? DEFAULT_NEMOTRON_MAX_REQUEST_BODY_BYTES,
    );
    this.sleep = options.sleep ?? abortableSleep;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
  }

  private resolveCredentialsAndEndpoint(request: NemotronCompletionRequest): {
    fetchImpl: NemotronFetchLike;
    apiKey: string;
    model: string;
    baseUrl: string;
    targetHost: string;
  } {
    if (
      request.model !== undefined &&
      (typeof request.model !== 'string' || !request.model.trim())
    ) {
      throw createLocalValidationError(
        'NVIDIA model identifier must not be empty.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }
    if (
      request.model === undefined &&
      this.explicitModel !== undefined &&
      (typeof this.explicitModel !== 'string' || !this.explicitModel.trim())
    ) {
      throw createLocalValidationError(
        'NVIDIA model identifier must not be empty.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }

    const candidateApiKey = request.apiKey ?? this.explicitApiKey;
    const candidateModel = request.model ?? this.explicitModel;
    const candidateBaseUrl = request.baseUrl ?? this.explicitBaseUrl;

    const needsEnv = !candidateApiKey || !candidateModel || !candidateBaseUrl;
    const env = needsEnv ? getEnv() : null;

    const apiKey = (candidateApiKey ?? env!.NVIDIA_API_KEY).trim();
    const model = (candidateModel ?? env!.NVIDIA_MODEL).trim();
    const rawBaseUrl = candidateBaseUrl ?? env!.NVIDIA_BASE_URL;

    if (!apiKey) {
      throw createLocalValidationError(
        'NVIDIA API key must not be empty.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }
    if (!model) {
      throw createLocalValidationError(
        'NVIDIA model identifier must not be empty.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }

    const { baseUrl, targetHost } = validateAndNormalizeEndpoint(rawBaseUrl);

    return {
      fetchImpl: request.fetchImpl ?? this.defaultFetchImpl,
      apiKey,
      model,
      baseUrl,
      targetHost,
    };
  }

  private computeBackoffDelayMs(attemptIndex: number): number {
    const exponential = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attemptIndex);
    const jitter = Math.floor(this.random() * Math.max(1, Math.floor(exponential * 0.25)));
    return Math.min(this.maxBackoffMs, exponential + jitter);
  }

  private async executeSingleAttempt(params: {
    fetchImpl: NemotronFetchLike;
    endpointUrl: string;
    targetHost: string;
    apiKey: string;
    model: string;
    serializedBody: string;
    attemptTimeoutMs: number;
    maxResponseBytes: number;
    lifecycleSignal: AbortSignal;
    getAbortCause: () => 'external' | 'total_timeout' | null;
    externalSignal?: AbortSignal;
  }): Promise<{
    result?: {
      status: number;
      model: string;
      content: string;
      rawBytes: number;
      usage?: NemotronUsageStats;
    };
    error?: AppError;
    retryAfterMs?: number | null;
  }> {
    const abortCauseBeforeStart = params.getAbortCause();
    if (abortCauseBeforeStart === 'external' || params.externalSignal?.aborted) {
      return { error: createExternalCancelError(params.externalSignal) };
    }
    if (abortCauseBeforeStart === 'total_timeout' || params.lifecycleSignal.aborted) {
      return {
        error: attachNemotronMetadata(
          new GatewayTimeoutError('NVIDIA Nemotron request exceeded total deadline.'),
          {
            origin: 'provider_transient',
            failureCategory: 'total_timeout',
            retryable: false,
            fallbackEligible: true,
          },
        ),
      };
    }

    const controller = new AbortController();
    let timedOut = false;

    const onLifecycleAbort = () => {
      controller.abort(params.lifecycleSignal.reason);
    };
    params.lifecycleSignal.addEventListener('abort', onLifecycleAbort, { once: true });

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Attempt timed out'));
    }, params.attemptTimeoutMs);

    try {
      const response = await params.fetchImpl(params.endpointUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.apiKey}`,
        },
        body: params.serializedBody,
        signal: controller.signal,
      });

      // Reject 3xx redirects explicitly before touching headers/body so Bearer credentials never leak.
      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel().catch(() => undefined);
        return {
          error: attachNemotronMetadata(
            new BadGatewayError(
              'NVIDIA API returned an unexpected redirect response.',
              'AI_REDIRECT_REJECTED',
            ),
            {
              origin: 'upstream_response',
              failureCategory: 'redirect_rejected',
              retryable: false,
              fallbackEligible: true,
              httpStatus: response.status,
            },
          ),
        };
      }

      if (!response.ok) {
        const retryAfterMs =
          response.status === 429 || RETRYABLE_5XX_STATUSES.has(response.status)
            ? parseRetryAfterMs(response.headers.get('retry-after'), this.now())
            : null;
        const errorText = await readBoundedErrorBodySnippet(
          response,
          DEFAULT_NEMOTRON_ERROR_BODY_LIMIT_BYTES,
        );
        return {
          retryAfterMs,
          error: classifyGatewayHttpError(response.status, errorText, params.model),
        };
      }

      const { bodyText, byteLength } = await readStreamTextWithinLimit(
        response,
        params.maxResponseBytes,
        params.targetHost,
        controller,
        'AI_RESPONSE_TOO_LARGE',
      );

      let parsedEnvelope: ChatCompletionEnvelope;
      try {
        parsedEnvelope = JSON.parse(bodyText) as ChatCompletionEnvelope;
      } catch {
        return {
          error: attachNemotronMetadata(
            new BadGatewayError(
              'NVIDIA API returned an unreadable response envelope.',
              'AI_MALFORMED_OUTPUT',
            ),
            {
              origin: 'upstream_response',
              failureCategory: 'malformed_output',
              retryable: false,
              fallbackEligible: true,
              httpStatus: response.status,
            },
          ),
        };
      }

      const firstChoice = parsedEnvelope.choices?.[0];
      if (firstChoice?.finish_reason === 'length') {
        return {
          error: attachNemotronMetadata(
            new BadGatewayError(
              'NVIDIA Nemotron response was truncated before completion.',
              'AI_TRUNCATED_RESPONSE',
            ),
            {
              origin: 'upstream_response',
              failureCategory: 'truncated_response',
              retryable: false,
              fallbackEligible: true,
              httpStatus: response.status,
            },
          ),
        };
      }

      const content = firstChoice?.message?.content;
      if (!content || content.trim().length === 0) {
        return {
          error: attachNemotronMetadata(
            new BadGatewayError(
              'NVIDIA Nemotron returned an empty response.',
              'AI_EMPTY_RESPONSE',
            ),
            {
              origin: 'upstream_response',
              failureCategory: 'empty_response',
              retryable: false,
              fallbackEligible: true,
              httpStatus: response.status,
            },
          ),
        };
      }

      const echoedModel =
        typeof parsedEnvelope.model === 'string' && parsedEnvelope.model.trim().length > 0
          ? parsedEnvelope.model.trim()
          : params.model;

      return {
        result: {
          status: response.status,
          model: echoedModel,
          content: extractJsonContent(content),
          rawBytes: byteLength,
          usage: extractUsageStats(parsedEnvelope),
        },
      };
    } catch (error) {
      const abortCause = params.getAbortCause();
      if (abortCause === 'external' || params.externalSignal?.aborted) {
        return { error: createExternalCancelError(params.externalSignal) };
      }
      if (abortCause === 'total_timeout') {
        return {
          error: attachNemotronMetadata(
            new GatewayTimeoutError('NVIDIA Nemotron request exceeded total deadline.'),
            {
              origin: 'provider_transient',
              failureCategory: 'total_timeout',
              retryable: false,
              fallbackEligible: true,
            },
          ),
        };
      }

      const existingMeta = getNemotronErrorMetadata(error);
      if (existingMeta && error instanceof AppError) {
        return { error };
      }

      if (error instanceof GatewayTimeoutError || timedOut || isAbortOrTimeoutError(error)) {
        return {
          error: attachNemotronMetadata(
            new GatewayTimeoutError('NVIDIA Nemotron request attempt timed out.'),
            {
              origin: 'provider_transient',
              failureCategory: 'attempt_timeout',
              retryable: true,
              fallbackEligible: true,
            },
          ),
        };
      }

      return {
        error: attachNemotronMetadata(
          new BadGatewayError('Unable to reach NVIDIA API service.', 'AI_UPSTREAM_ERROR'),
          {
            origin: 'provider_transient',
            failureCategory: 'upstream_error',
            retryable: true,
            fallbackEligible: true,
          },
        ),
      };
    } finally {
      clearTimeout(timeoutHandle);
      params.lifecycleSignal.removeEventListener('abort', onLifecycleAbort);
    }
  }

  public async completeJson(
    request: NemotronCompletionRequest,
  ): Promise<NemotronCompletionResult> {
    if (!request.operation || !request.operation.trim()) {
      throw createLocalValidationError(
        'Gateway operation name is required.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw createLocalValidationError(
        'At least one chat message is required.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }
    if (!Number.isInteger(request.maxTokens) || request.maxTokens <= 0) {
      throw createLocalValidationError(
        'maxTokens must be a positive integer.',
        'LOCAL_REQUEST_INVALID',
        'local_validation',
      );
    }

    const { fetchImpl, apiKey, model, baseUrl, targetHost } =
      this.resolveCredentialsAndEndpoint(request);

    const requestBodyPayload: Record<string, unknown> = {
      model,
      temperature: request.temperature ?? 0,
      max_tokens: request.maxTokens,
      messages: request.messages,
      ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
      ...(request.chatTemplateKwargs ? { chat_template_kwargs: request.chatTemplateKwargs } : {}),
      ...(request.responseFormat ? { response_format: request.responseFormat } : {}),
    };

    const serializedBody = JSON.stringify(requestBodyPayload);
    const maxRequestBodyBytes = request.maxRequestBodyBytes ?? this.defaultMaxRequestBodyBytes;
    const requestBodyBytes = Buffer.byteLength(serializedBody, 'utf8');
    if (requestBodyBytes > maxRequestBodyBytes) {
      throw createLocalValidationError(
        `Serialized NVIDIA request body (${requestBodyBytes} bytes) exceeded limit (${maxRequestBodyBytes} bytes).`,
        'LOCAL_BUDGET_EXCEEDED',
        'local_budget_exceeded',
      );
    }

    const totalTimeoutMs = Math.max(1, request.timeoutMs ?? this.defaultTotalTimeoutMs);
    const configuredAttemptTimeoutMs = Math.max(
      1,
      request.attemptTimeoutMs ?? this.defaultAttemptTimeoutMs,
    );
    const maxRetries = Math.max(0, request.maxRetries ?? this.defaultMaxRetries);
    const maxResponseBytes = Math.max(
      1024,
      request.maxResponseBytes ?? this.defaultMaxResponseBytes,
    );

    const startedAtMs = this.now();
    const deadlineMs = startedAtMs + totalTimeoutMs;
    const endpointUrl = `${baseUrl}/chat/completions`;
    const requestId = getCurrentRequestId();

    const logFailure = (level: 'warn' | 'error', error: AppError, attemptCount: number) => {
      const meta = getNemotronErrorMetadata(error);
      defaultMetrics.recordAiCall({
        failed: true,
        rateLimited: meta?.httpStatus === 429 || meta?.failureCategory === 'rate_limited',
      });
      this.logger[level]('nemotron.gateway.failed', {
        requestId,
        operation: request.operation,
        model,
        promptVersion: request.promptVersion ?? null,
        attempts: attemptCount,
        durationMs: Math.max(0, this.now() - startedAtMs),
        origin: meta?.origin ?? 'unknown',
        failureCategory: meta?.failureCategory ?? 'unknown',
        httpStatus: meta?.httpStatus,
        error: serializeSafeError(error, { includeStack: false }),
      });
    };

    if (request.signal?.aborted) {
      const cancelErr = createExternalCancelError(request.signal);
      logFailure('warn', cancelErr, 0);
      throw cancelErr;
    }

    const lifecycleController = new AbortController();
    let abortCause: 'external' | 'total_timeout' | null = null;

    const onExternalAbort = () => {
      if (abortCause === null) {
        abortCause = 'external';
      }
      lifecycleController.abort(request.signal?.reason);
    };
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const totalDeadlineTimer = setTimeout(() => {
      if (!lifecycleController.signal.aborted) {
        abortCause = 'total_timeout';
        lifecycleController.abort(new Error('Total deadline reached'));
      }
    }, totalTimeoutMs);

    const createTotalTimeoutError = () =>
      attachNemotronMetadata(
        new GatewayTimeoutError('NVIDIA Nemotron request exceeded total deadline.'),
        {
          origin: 'provider_transient',
          failureCategory: 'total_timeout',
          retryable: false,
          fallbackEligible: true,
        },
      );

    let lastError: AppError | null = null;
    let attemptsMade = 0;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        if (abortCause === 'external' || request.signal?.aborted) {
          const cancelErr = createExternalCancelError(request.signal);
          logFailure('warn', cancelErr, attemptsMade);
          throw cancelErr;
        }

        const remainingBeforeRateLimiter = deadlineMs - this.now();
        if (abortCause === 'total_timeout' || remainingBeforeRateLimiter <= 0) {
          const timeoutErr = createTotalTimeoutError();
          logFailure('warn', timeoutErr, attemptsMade);
          throw timeoutErr;
        }

        attemptsMade = attempt + 1;

        let outcome: Awaited<ReturnType<NemotronGateway['executeSingleAttempt']>>;
        try {
          outcome = await this.rateLimiter.schedule(
            targetHost,
            async () => {
              if (abortCause === 'external' || request.signal?.aborted) {
                return { error: createExternalCancelError(request.signal) };
              }
              const remainingInsideLock = deadlineMs - this.now();
              if (abortCause === 'total_timeout' || remainingInsideLock <= 0) {
                return { error: createTotalTimeoutError() };
              }

              const effectiveAttemptTimeoutMs = Math.max(
                1,
                Math.min(configuredAttemptTimeoutMs, remainingInsideLock),
              );

              return this.executeSingleAttempt({
                fetchImpl,
                endpointUrl,
                targetHost,
                apiKey,
                model,
                serializedBody,
                attemptTimeoutMs: effectiveAttemptTimeoutMs,
                maxResponseBytes,
                lifecycleSignal: lifecycleController.signal,
                getAbortCause: () => abortCause,
                externalSignal: request.signal,
              });
            },
            lifecycleController.signal,
          );
        } catch {
          if (abortCause === 'external' || request.signal?.aborted) {
            const cancelErr = createExternalCancelError(request.signal);
            logFailure('warn', cancelErr, attemptsMade);
            throw cancelErr;
          }
          const timeoutErr = createTotalTimeoutError();
          logFailure('warn', timeoutErr, attemptsMade);
          throw timeoutErr;
        }

        if (outcome.result) {
          defaultMetrics.recordAiCall({ failed: false });
          const durationMs = Math.max(0, this.now() - startedAtMs);
          this.logger.info('nemotron.gateway.completed', {
            requestId,
            operation: request.operation,
            model: outcome.result.model,
            promptVersion: request.promptVersion ?? null,
            attempts: attemptsMade,
            statusCode: outcome.result.status,
            durationMs,
            rawBytes: outcome.result.rawBytes,
            ...(outcome.result.usage ? { usage: outcome.result.usage } : {}),
          });

          return {
            status: outcome.result.status,
            model: outcome.result.model,
            content: outcome.result.content,
            rawBytes: outcome.result.rawBytes,
            attempts: attemptsMade,
            durationMs,
            ...(outcome.result.usage ? { usage: outcome.result.usage } : {}),
          };
        }

        const err = outcome.error!;
        const meta = getNemotronErrorMetadata(err);

        // External abort must propagate immediately without wrapping as timeout or fallback.
        if (meta?.origin === 'cancelled' || abortCause === 'external' || request.signal?.aborted) {
          const cancelErr = createExternalCancelError(request.signal);
          logFailure('warn', cancelErr, attemptsMade);
          throw cancelErr;
        }

        lastError = err;

        // Never retry non-retryable failures or exhausted attempts.
        if (!meta?.retryable || attempt >= maxRetries || abortCause === 'total_timeout') {
          const level = meta?.origin === 'provider_config' ? 'error' : 'warn';
          logFailure(level, err, attemptsMade);
          throw err;
        }

        if (
          outcome.retryAfterMs !== null &&
          outcome.retryAfterMs !== undefined &&
          outcome.retryAfterMs > this.maxRetryAfterMs
        ) {
          const limitErr = attachNemotronMetadata(
            new TooManyRequestsError(
              `NVIDIA Retry-After delay (${outcome.retryAfterMs}ms) exceeded maximum (${this.maxRetryAfterMs}ms).`,
              err.code,
            ),
            {
              origin: 'provider_transient',
              failureCategory: meta.failureCategory,
              retryable: false,
              fallbackEligible: true,
              httpStatus: meta.httpStatus,
            },
          );
          logFailure('warn', limitErr, attemptsMade);
          throw limitErr;
        }

        const backoffMs = this.computeBackoffDelayMs(attempt);
        const waitMs =
          outcome.retryAfterMs !== null && outcome.retryAfterMs !== undefined
            ? Math.max(backoffMs, outcome.retryAfterMs)
            : backoffMs;

        if (
          outcome.retryAfterMs !== null &&
          outcome.retryAfterMs !== undefined &&
          outcome.retryAfterMs > 0
        ) {
          this.rateLimiter.setCooldown(targetHost, outcome.retryAfterMs);
        }

        const remainingAfterAttempt = deadlineMs - this.now();
        if (waitMs + MIN_ATTEMPT_REMAINING_BUDGET_MS > remainingAfterAttempt) {
          const finalBudgetErr =
            meta.failureCategory === 'attempt_timeout' ? createTotalTimeoutError() : err;
          logFailure('warn', finalBudgetErr, attemptsMade);
          throw finalBudgetErr;
        }

        this.logger.warn('nemotron.gateway.retrying', {
          requestId,
          operation: request.operation,
          model,
          attempt: attemptsMade,
          retryDelayMs: waitMs,
          failureCategory: meta.failureCategory,
          httpStatus: meta.httpStatus,
        });

        try {
          await this.sleep(waitMs, lifecycleController.signal);
        } catch {
          if (abortCause === 'external' || request.signal?.aborted) {
            const cancelErr = createExternalCancelError(request.signal);
            logFailure('warn', cancelErr, attemptsMade);
            throw cancelErr;
          }
          const timeoutErr = createTotalTimeoutError();
          logFailure('warn', timeoutErr, attemptsMade);
          throw timeoutErr;
        }
      }

      const terminalErr =
        lastError ??
        attachNemotronMetadata(
          new BadGatewayError('NVIDIA Nemotron request exhausted retries.', 'AI_UPSTREAM_ERROR'),
          {
            origin: 'provider_transient',
            failureCategory: 'upstream_error',
            retryable: false,
            fallbackEligible: true,
          },
        );
      logFailure('warn', terminalErr, attemptsMade);
      throw terminalErr;
    } finally {
      clearTimeout(totalDeadlineTimer);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}

export const defaultNemotronGateway = new NemotronGateway();
