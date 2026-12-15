import { AppError } from '../utils/appError.js';
import {
  PerHostRateLimiter,
  abortableSleep,
  extractNormalizedHost,
  type SleepFunction,
} from './rateLimiter.js';
import type {
  HttpResponseResult,
  IngestionHttpClientLike,
  IngestionHttpRequestOptions,
} from './types.js';

export const DEFAULT_USER_AGENT =
  'AI-Opportunity-Scout/1.0 (+https://github.com/ai-opportunity-scout; polite-ingestion)';
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;

const RETRYABLE_5XX_STATUSES = new Set([500, 502, 503, 504]);
const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export type IngestionFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type IngestionHttpErrorCode =
  | 'INVALID_REQUEST_URL'
  | 'REQUEST_ABORTED'
  | 'REQUEST_TIMEOUT'
  | 'NETWORK_ERROR'
  | 'HTTP_RATE_LIMITED'
  | 'HTTP_CLIENT_ERROR'
  | 'HTTP_UPSTREAM_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_JSON';

export class IngestionHttpError extends AppError {
  public readonly retryable: boolean;
  public readonly httpStatus?: number;
  public readonly targetHost: string;

  constructor(options: {
    message: string;
    statusCode: number;
    code: IngestionHttpErrorCode;
    retryable: boolean;
    targetHost: string;
    httpStatus?: number;
  }) {
    super(options.message, options.statusCode, options.code);
    this.retryable = options.retryable;
    this.httpStatus = options.httpStatus;
    this.targetHost = options.targetHost;
  }
}

export interface IngestionHttpClientOptions {
  fetchImpl?: IngestionFetchLike;
  rateLimiter?: PerHostRateLimiter;
  userAgent?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRetryAfterMs?: number;
  sleep?: SleepFunction;
  random?: () => number;
  now?: () => number;
}

/**
 * Parses HTTP Retry-After header values (integer seconds or HTTP-date) into milliseconds.
 * Returns null if header is missing, negative, or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return seconds * 1000;
  }

  const targetTime = Date.parse(trimmed);
  if (!Number.isFinite(targetTime)) {
    return null;
  }
  return Math.max(0, targetTime - nowMs);
}

function isRateLimited403Response(response: Response): boolean {
  if (response.status !== 403) return false;
  return (
    response.headers.get('retry-after') !== null ||
    response.headers.get('x-ratelimit-remaining')?.trim() === '0'
  );
}

function resolve403RateLimitDelayMs(response: Response, nowMs: number): number | null {
  const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'), nowMs);
  if (retryAfter !== null) {
    return retryAfter;
  }

  const resetHeader = response.headers.get('x-ratelimit-reset')?.trim();
  if (resetHeader && /^\d+$/.test(resetHeader)) {
    const resetEpochSec = Number.parseInt(resetHeader, 10);
    if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
      return Math.max(0, resetEpochSec * 1000 - nowMs);
    }
  }

  return null;
}

function sanitizeUrlForLogs(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function validateTargetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new IngestionHttpError({
      message: 'Target request URL is invalid.',
      statusCode: 400,
      code: 'INVALID_REQUEST_URL',
      retryable: false,
      targetHost: 'unknown',
    });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new IngestionHttpError({
      message: 'Target request URL must use http:// or https://.',
      statusCode: 400,
      code: 'INVALID_REQUEST_URL',
      retryable: false,
      targetHost: parsed.hostname.toLowerCase() || 'unknown',
    });
  }

  return parsed;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  targetHost: string,
  controller: AbortController,
): Promise<{ bodyText: string; byteLength: number }> {
  const contentLengthRaw = response.headers.get('content-length');
  if (contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim())) {
    const declaredLength = Number.parseInt(contentLengthRaw.trim(), 10);
    if (declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      controller.abort();
      throw new IngestionHttpError({
        message: `Response Content-Length from ${targetHost} exceeded ${maxBytes} byte limit.`,
        statusCode: 502,
        code: 'RESPONSE_TOO_LARGE',
        retryable: false,
        targetHost,
        httpStatus: response.status,
      });
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new IngestionHttpError({
        message: `Response body from ${targetHost} exceeded ${maxBytes} byte limit.`,
        statusCode: 502,
        code: 'RESPONSE_TOO_LARGE',
        retryable: false,
        targetHost,
        httpStatus: response.status,
      });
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
      throw new IngestionHttpError({
        message: `Response body from ${targetHost} exceeded ${maxBytes} byte limit.`,
        statusCode: 502,
        code: 'RESPONSE_TOO_LARGE',
        retryable: false,
        targetHost,
        httpStatus: response.status,
      });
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

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { name?: string; code?: string; message?: string };
  const msg = (record.message ?? '').toLowerCase();
  return (
    record.name === 'AbortError' ||
    record.name === 'TimeoutError' ||
    record.code === 'ETIMEDOUT' ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('aborted')
  );
}

/**
 * Bounded, retry-safe HTTP client for source adapters.
 * Enforces TLS verification (native Node fetch), per-host throttling, timeouts across
 * headers + body reads, response size caps, Retry-After compliance, and exponential backoff with jitter.
 */
export class IngestionHttpClient implements IngestionHttpClientLike {
  private readonly fetchImpl: IngestionFetchLike;
  private readonly rateLimiter: PerHostRateLimiter;
  private readonly userAgent: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly sleep: SleepFunction;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(options: IngestionHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.rateLimiter = options.rateLimiter ?? new PerHostRateLimiter();
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.defaultMaxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.maxRetryAfterMs = Math.max(0, options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS);
    this.sleep = options.sleep ?? abortableSleep;
    this.random = options.random ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
  }

  private computeBackoffDelayMs(attemptIndex: number): number {
    const exponential = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attemptIndex);
    const jitter = Math.floor(this.random() * Math.max(1, Math.floor(exponential * 0.25)));
    return Math.min(this.maxBackoffMs, exponential + jitter);
  }

  private async executeSingleAttempt(
    targetUrl: string,
    targetHost: string,
    options: IngestionHttpRequestOptions,
  ): Promise<{
    result?: HttpResponseResult;
    error?: IngestionHttpError;
    retryAfterMs?: number | null;
  }> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBytes = options.maxResponseBytes ?? this.defaultMaxResponseBytes;
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(options.signal?.reason);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${targetHost} was cancelled by caller.`,
            statusCode: 499,
            code: 'REQUEST_ABORTED',
            retryable: false,
            targetHost,
          }),
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const response = await this.fetchImpl(targetUrl, {
        method: options.method ?? 'GET',
        headers: {
          Accept: 'application/json, application/xml, text/xml, text/plain;q=0.9',
          'User-Agent': this.userAgent,
          ...options.headers,
        },
        signal: controller.signal,
      });

      if (response.status === 429 || isRateLimited403Response(response)) {
        const retryAfterMs =
          response.status === 429
            ? parseRetryAfterMs(response.headers.get('retry-after'), this.now())
            : resolve403RateLimitDelayMs(response, this.now());
        await response.body?.cancel().catch(() => undefined);
        return {
          retryAfterMs,
          error: new IngestionHttpError({
            message: `Upstream host ${targetHost} returned HTTP ${response.status} rate limit.`,
            statusCode: 429,
            code: 'HTTP_RATE_LIMITED',
            retryable: true,
            targetHost,
            httpStatus: response.status,
          }),
        };
      }

      if (RETRYABLE_5XX_STATUSES.has(response.status)) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), this.now());
        await response.body?.cancel().catch(() => undefined);
        return {
          retryAfterMs,
          error: new IngestionHttpError({
            message: `Upstream host ${targetHost} returned transient HTTP ${response.status}.`,
            statusCode: 502,
            code: 'HTTP_UPSTREAM_ERROR',
            retryable: true,
            targetHost,
            httpStatus: response.status,
          }),
        };
      }

      if (response.status >= 400) {
        await response.body?.cancel().catch(() => undefined);
        return {
          error: new IngestionHttpError({
            message: `Request to ${sanitizeUrlForLogs(targetUrl)} failed with HTTP ${response.status}.`,
            statusCode: 502,
            code: response.status >= 500 ? 'HTTP_UPSTREAM_ERROR' : 'HTTP_CLIENT_ERROR',
            retryable: false,
            targetHost,
            httpStatus: response.status,
          }),
        };
      }

      const { bodyText, byteLength } = await readBoundedResponseText(
        response,
        maxBytes,
        targetHost,
        controller,
      );

      return {
        result: {
          status: response.status,
          headers: response.headers,
          url: response.url || targetUrl,
          bodyText,
          byteLength,
        },
      };
    } catch (error) {
      if (error instanceof IngestionHttpError) {
        return { error };
      }

      if (options.signal?.aborted) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${targetHost} was aborted.`,
            statusCode: 499,
            code: 'REQUEST_ABORTED',
            retryable: false,
            targetHost,
          }),
        };
      }

      if (timedOut || isAbortOrTimeoutError(error)) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${targetHost} timed out after ${timeoutMs}ms.`,
            statusCode: 504,
            code: 'REQUEST_TIMEOUT',
            retryable: true,
            targetHost,
          }),
        };
      }

      return {
        error: new IngestionHttpError({
          message: `Network error communicating with ${targetHost}.`,
          statusCode: 502,
          code: 'NETWORK_ERROR',
          retryable: true,
          targetHost,
        }),
      };
    } finally {
      clearTimeout(timeoutHandle);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  public async fetchText(
    url: string,
    options: IngestionHttpRequestOptions = {},
  ): Promise<HttpResponseResult> {
    const parsedUrl = validateTargetUrl(url);
    const targetHost = extractNormalizedHost(parsedUrl.toString());

    let lastError: IngestionHttpError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const outcome = await this.rateLimiter.schedule(
        targetHost,
        () => this.executeSingleAttempt(parsedUrl.toString(), targetHost, options),
        options.signal,
      );

      if (outcome.result) {
        return outcome.result;
      }

      const err = outcome.error!;
      lastError = err;

      if (!err.retryable || attempt >= this.maxRetries) {
        throw err;
      }

      if (
        outcome.retryAfterMs !== null &&
        outcome.retryAfterMs !== undefined &&
        outcome.retryAfterMs > this.maxRetryAfterMs
      ) {
        throw new IngestionHttpError({
          message: `Retry-After delay (${outcome.retryAfterMs}ms) from ${targetHost} exceeds limit (${this.maxRetryAfterMs}ms).`,
          statusCode: err.statusCode,
          code: err.code as IngestionHttpErrorCode,
          retryable: false,
          targetHost,
          httpStatus: err.httpStatus,
        });
      }

      const computedBackoff = this.computeBackoffDelayMs(attempt);
      const waitMs =
        outcome.retryAfterMs !== null && outcome.retryAfterMs !== undefined
          ? Math.max(computedBackoff, outcome.retryAfterMs)
          : computedBackoff;

      if (outcome.retryAfterMs !== null && outcome.retryAfterMs !== undefined && outcome.retryAfterMs > 0) {
        this.rateLimiter.setCooldown(targetHost, outcome.retryAfterMs);
      }

      await this.sleep(waitMs, options.signal);
    }

    throw (
      lastError ??
      new IngestionHttpError({
        message: `Request to ${targetHost} exhausted retries.`,
        statusCode: 502,
        code: 'NETWORK_ERROR',
        retryable: false,
        targetHost,
      })
    );
  }

  public async fetchJson<T = unknown>(
    url: string,
    options: IngestionHttpRequestOptions = {},
  ): Promise<{ data: T; response: HttpResponseResult }> {
    const response = await this.fetchText(url, options);
    const targetHost = extractNormalizedHost(url);

    try {
      const data = JSON.parse(response.bodyText) as T;
      return { data, response };
    } catch {
      throw new IngestionHttpError({
        message: `Response from ${targetHost} was not valid JSON.`,
        statusCode: 502,
        code: 'INVALID_JSON',
        retryable: false,
        targetHost,
        httpStatus: response.status,
      });
    }
  }
}
