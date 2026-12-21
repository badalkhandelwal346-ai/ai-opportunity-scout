import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { AppError } from '../utils/appError.js';
import {
  PerHostRateLimiter,
  abortableSleep,
  extractNormalizedHost,
  type SleepFunction,
} from './rateLimiter.js';
import {
  type DnsLookupFn,
  resolveAndValidateDestination,
  SsrfValidationError,
  type ValidatedDestination,
  validateExternalUrlPolicy,
} from './ssrfProtection.js';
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
export const DEFAULT_MAX_REDIRECTS = 5;
export const MAX_ALLOWED_REDIRECTS = 10;

const RETRYABLE_5XX_STATUSES = new Set([500, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
]);

export type IngestionFetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type NodeHttpRequestFn = (
  url: URL,
  options: https.RequestOptions,
  callback: (res: http.IncomingMessage) => void,
) => http.ClientRequest;

export type IngestionHttpErrorCode =
  | 'INVALID_REQUEST_URL'
  | 'SSRF_BLOCKED'
  | 'INVALID_REDIRECT'
  | 'REDIRECT_LOOP'
  | 'TOO_MANY_REDIRECTS'
  | 'REDIRECT_PROTOCOL_DOWNGRADE'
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
  nodeRequestImpl?: NodeHttpRequestFn;
  dnsLookup?: DnsLookupFn;
  rateLimiter?: PerHostRateLimiter;
  userAgent?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRetries?: number;
  maxRedirects?: number;
  allowHttp?: boolean;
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

function isRateLimited403Response(response: Pick<RawHttpResponse, 'status' | 'headers'>): boolean {
  if (response.status !== 403) return false;
  return (
    response.headers.get('retry-after') !== null ||
    response.headers.get('x-ratelimit-remaining')?.trim() === '0'
  );
}

function resolve403RateLimitDelayMs(
  response: Pick<RawHttpResponse, 'headers'>,
  nowMs: number,
): number | null {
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

interface RawHttpResponse {
  status: number;
  headers: Headers;
  url: string;
  readBodyText: () => Promise<{ bodyText: string; byteLength: number }>;
  cancelBody: () => Promise<void>;
}

function toFetchHeaders(rawHeaders: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

async function readFetchResponseText(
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

function stripSensitiveCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_CROSS_ORIGIN_HEADERS.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function mapSsrfError(error: SsrfValidationError): IngestionHttpError {
  return new IngestionHttpError({
    message: error.message,
    statusCode: error.statusCode,
    code:
      error.ssrfCode === 'INVALID_REQUEST_URL' || error.ssrfCode === 'SSRF_BLOCKED_PROTOCOL'
        ? 'INVALID_REQUEST_URL'
        : 'SSRF_BLOCKED',
    retryable: false,
    targetHost: error.targetHost,
  });
}

function createPinnedLookup(
  pinnedAddress: string,
  pinnedFamily: 4 | 6,
): NonNullable<https.RequestOptions['lookup']> {
  return ((_hostname, options, callback) => {
    const wantsAll =
      typeof options === 'object' && options !== null && Boolean((options as { all?: boolean }).all);
    if (wantsAll) {
      const entries: LookupAddress[] = [{ address: pinnedAddress, family: pinnedFamily }];
      (callback as unknown as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(
        null,
        entries,
      );
      return;
    }
    (
      callback as unknown as (
        err: NodeJS.ErrnoException | null,
        address: string,
        family: number,
      ) => void
    )(null, pinnedAddress, pinnedFamily);
  }) as NonNullable<https.RequestOptions['lookup']>;
}

/**
 * Bounded, retry-safe, SSRF-hardened HTTP client for source adapters.
 *
 * Security & reliability guarantees:
 * - Enforces HTTPS by default (`allowHttp: false`).
 * - Blocks private, loopback, link-local, metadata, multicast, and reserved IPv4/IPv6 ranges.
 * - Resolves DNS and validates every returned address before connecting, pinning the validated
 *   IP address to the Node `http`/`https` socket `lookup` (preventing DNS rebinding TOCTOU).
 * - Disables automatic redirects and revalidates every redirect destination independently with
 *   a finite hop cap, loop detection, HTTPS downgrade prevention, and cross-origin header stripping.
 */
export class IngestionHttpClient implements IngestionHttpClientLike {
  private readonly fetchImpl?: IngestionFetchLike;
  private readonly nodeRequestImpl?: NodeHttpRequestFn;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly rateLimiter: PerHostRateLimiter;
  private readonly userAgent: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxResponseBytes: number;
  private readonly maxRetries: number;
  private readonly defaultMaxRedirects: number;
  private readonly defaultAllowHttp: boolean;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly sleep: SleepFunction;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(options: IngestionHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.nodeRequestImpl = options.nodeRequestImpl;
    this.dnsLookup = options.dnsLookup;
    this.rateLimiter = options.rateLimiter ?? new PerHostRateLimiter();
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.defaultMaxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.defaultMaxRedirects = Math.min(
      MAX_ALLOWED_REDIRECTS,
      Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS),
    );
    this.defaultAllowHttp = options.allowHttp ?? false;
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

  private async validateHopDestination(
    rawUrl: string,
    options: IngestionHttpRequestOptions,
  ): Promise<{ parsedUrl: URL; pinned?: ValidatedDestination }> {
    const allowHttp = options.allowHttp ?? this.defaultAllowHttp;

    let parsedUrl: URL;
    try {
      parsedUrl = validateExternalUrlPolicy(rawUrl, {
        allowHttp,
        allowedHosts: options.allowedHosts,
      });
    } catch (error) {
      if (error instanceof SsrfValidationError) {
        throw mapSsrfError(error);
      }
      throw error;
    }

    // Real network transport (no mocked fetchImpl) OR explicitly supplied dnsLookup ALWAYS resolves
    // DNS and validates all returned A/AAAA records before opening a socket.
    const shouldResolveDns = !this.fetchImpl || Boolean(this.dnsLookup) || Boolean(this.nodeRequestImpl);
    if (!shouldResolveDns) {
      return { parsedUrl };
    }

    try {
      const pinned = await resolveAndValidateDestination(parsedUrl.toString(), {
        allowHttp,
        allowedHosts: options.allowedHosts,
        dnsLookup: this.dnsLookup,
      });
      return { parsedUrl, pinned };
    } catch (error) {
      if (error instanceof SsrfValidationError) {
        throw mapSsrfError(error);
      }
      throw error;
    }
  }

  private async dispatchPinnedNodeRequest(
    targetUrl: URL,
    pinned: ValidatedDestination,
    headers: Record<string, string>,
    method: 'GET' | 'HEAD',
    maxBytes: number,
    controller: AbortController,
  ): Promise<RawHttpResponse> {
    const defaultRequester: NodeHttpRequestFn = (url, reqOpts, cb) =>
      url.protocol === 'https:' ? https.request(url, reqOpts, cb) : http.request(url, reqOpts, cb);
    const requester = this.nodeRequestImpl ?? defaultRequester;

    return new Promise<RawHttpResponse>((resolve, reject) => {
      let settled = false;

      const requestOptions: https.RequestOptions = {
        method,
        headers,
        signal: controller.signal,
        lookup: createPinnedLookup(pinned.pinnedAddress, pinned.pinnedFamily),
        ...(targetUrl.protocol === 'https:' ? { servername: pinned.hostname } : {}),
      };

      const req = requester(targetUrl, requestOptions, (res) => {
        if (settled) return;
        settled = true;

        const status = res.statusCode ?? 0;
        const responseHeaders = toFetchHeaders(res.headers);

        resolve({
          status,
          headers: responseHeaders,
          url: targetUrl.toString(),
          cancelBody: async () => {
            res.destroy();
          },
          readBodyText: async () => {
            const contentLengthRaw = responseHeaders.get('content-length');
            if (contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim())) {
              const declaredLength = Number.parseInt(contentLengthRaw.trim(), 10);
              if (declaredLength > maxBytes) {
                res.destroy();
                controller.abort();
                throw new IngestionHttpError({
                  message: `Response Content-Length from ${pinned.hostname} exceeded ${maxBytes} byte limit.`,
                  statusCode: 502,
                  code: 'RESPONSE_TOO_LARGE',
                  retryable: false,
                  targetHost: pinned.hostname,
                  httpStatus: status,
                });
              }
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;

            return new Promise<{ bodyText: string; byteLength: number }>((resolveBody, rejectBody) => {
              let bodySettled = false;
              const failBody = (err: unknown) => {
                if (bodySettled) return;
                bodySettled = true;
                res.destroy();
                rejectBody(err);
              };

              res.on('data', (chunk: Buffer | string) => {
                if (bodySettled) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                totalBytes += buf.byteLength;
                if (totalBytes > maxBytes) {
                  controller.abort();
                  failBody(
                    new IngestionHttpError({
                      message: `Response body from ${pinned.hostname} exceeded ${maxBytes} byte limit.`,
                      statusCode: 502,
                      code: 'RESPONSE_TOO_LARGE',
                      retryable: false,
                      targetHost: pinned.hostname,
                      httpStatus: status,
                    }),
                  );
                  return;
                }
                chunks.push(buf);
              });

              res.on('end', () => {
                if (bodySettled) return;
                bodySettled = true;
                const combined = Buffer.concat(chunks, totalBytes);
                resolveBody({
                  bodyText: combined.toString('utf8'),
                  byteLength: totalBytes,
                });
              });

              res.on('error', (err) => failBody(err));
              res.on('aborted', () =>
                failBody(new Error(`Response stream aborted from ${pinned.hostname}`)),
              );
            });
          },
        });
      });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });

      req.end();
    });
  }

  private async dispatchSingleHop(
    targetUrl: URL,
    pinned: ValidatedDestination | undefined,
    headers: Record<string, string>,
    method: 'GET' | 'HEAD',
    maxBytes: number,
    controller: AbortController,
  ): Promise<RawHttpResponse> {
    if (this.fetchImpl && !this.nodeRequestImpl) {
      const response = await this.fetchImpl(targetUrl.toString(), {
        method,
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });

      return {
        status: response.status,
        headers: response.headers,
        url: response.url || targetUrl.toString(),
        cancelBody: async () => {
          await response.body?.cancel().catch(() => undefined);
        },
        readBodyText: () =>
          readFetchResponseText(response, maxBytes, targetUrl.hostname.toLowerCase(), controller),
      };
    }

    if (!pinned) {
      throw new IngestionHttpError({
        message: `Destination IP verification was not completed for ${targetUrl.hostname}.`,
        statusCode: 502,
        code: 'SSRF_BLOCKED',
        retryable: false,
        targetHost: targetUrl.hostname.toLowerCase(),
      });
    }

    return this.dispatchPinnedNodeRequest(
      targetUrl,
      pinned,
      headers,
      method,
      maxBytes,
      controller,
    );
  }

  private async executeHopWithRedirectValidation(
    initialUrl: URL,
    options: IngestionHttpRequestOptions,
  ): Promise<{
    result?: HttpResponseResult;
    error?: IngestionHttpError;
    retryAfterMs?: number | null;
  }> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBytes = options.maxResponseBytes ?? this.defaultMaxResponseBytes;
    const maxRedirects = Math.min(
      MAX_ALLOWED_REDIRECTS,
      Math.max(0, options.maxRedirects ?? this.defaultMaxRedirects),
    );
    const method = options.method ?? 'GET';
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(options.signal?.reason);
    };

    if (options.signal) {
      if (options.signal.aborted) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${initialUrl.hostname.toLowerCase()} was cancelled by caller.`,
            statusCode: 499,
            code: 'REQUEST_ABORTED',
            retryable: false,
            targetHost: initialUrl.hostname.toLowerCase(),
          }),
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    let currentUrl = initialUrl;
    let currentHeaders: Record<string, string> = {
      Accept: 'application/json, application/xml, text/xml, text/plain;q=0.9',
      'User-Agent': this.userAgent,
      ...options.headers,
    };
    const visitedUrls = new Set<string>([currentUrl.toString()]);
    let redirectCount = 0;

    try {
      while (true) {
        const targetHost = currentUrl.hostname.toLowerCase();
        const { parsedUrl, pinned } = await this.validateHopDestination(
          currentUrl.toString(),
          options,
        );

        const rawResponse = await this.dispatchSingleHop(
          parsedUrl,
          pinned,
          currentHeaders,
          method,
          maxBytes,
          controller,
        );

        if (REDIRECT_STATUSES.has(rawResponse.status)) {
          await rawResponse.cancelBody().catch(() => undefined);

          const rawLocation = rawResponse.headers.get('location')?.trim();
          if (!rawLocation) {
            return {
              error: new IngestionHttpError({
                message: `Redirect response HTTP ${rawResponse.status} from ${targetHost} omitted Location header.`,
                statusCode: 502,
                code: 'INVALID_REDIRECT',
                retryable: false,
                targetHost,
                httpStatus: rawResponse.status,
              }),
            };
          }

          if (redirectCount >= maxRedirects) {
            return {
              error: new IngestionHttpError({
                message: `Exceeded maximum redirect limit (${maxRedirects}) starting from ${initialUrl.hostname.toLowerCase()}.`,
                statusCode: 502,
                code: 'TOO_MANY_REDIRECTS',
                retryable: false,
                targetHost,
                httpStatus: rawResponse.status,
              }),
            };
          }

          let nextUrl: URL;
          try {
            nextUrl = new URL(rawLocation, parsedUrl);
          } catch {
            return {
              error: new IngestionHttpError({
                message: `Invalid redirect Location URL returned by ${targetHost}.`,
                statusCode: 502,
                code: 'INVALID_REDIRECT',
                retryable: false,
                targetHost,
                httpStatus: rawResponse.status,
              }),
            };
          }

          if (parsedUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
            return {
              error: new IngestionHttpError({
                message: `Blocked insecure HTTPS-to-HTTP redirect downgrade from ${targetHost}.`,
                statusCode: 403,
                code: 'REDIRECT_PROTOCOL_DOWNGRADE',
                retryable: false,
                targetHost: nextUrl.hostname.toLowerCase() || targetHost,
                httpStatus: rawResponse.status,
              }),
            };
          }

          const nextUrlKey = nextUrl.toString();
          if (visitedUrls.has(nextUrlKey)) {
            return {
              error: new IngestionHttpError({
                message: `Detected redirect loop at ${sanitizeUrlForLogs(nextUrlKey)}.`,
                statusCode: 502,
                code: 'REDIRECT_LOOP',
                retryable: false,
                targetHost: nextUrl.hostname.toLowerCase() || targetHost,
                httpStatus: rawResponse.status,
              }),
            };
          }

          // Revalidate destination URL policy synchronously before mutating headers or looping;
          // DNS resolution + IP pinning will run once at the start of the next hop iteration.
          try {
            validateExternalUrlPolicy(nextUrlKey, {
              allowHttp: options.allowHttp ?? this.defaultAllowHttp,
              allowedHosts: options.allowedHosts,
            });
          } catch (error) {
            if (error instanceof SsrfValidationError) {
              return { error: mapSsrfError(error) };
            }
            throw error;
          }

          if (nextUrl.origin !== parsedUrl.origin) {
            currentHeaders = stripSensitiveCrossOriginHeaders(currentHeaders);
          }

          visitedUrls.add(nextUrlKey);
          redirectCount += 1;
          currentUrl = nextUrl;
          continue;
        }

        if (rawResponse.status === 429 || isRateLimited403Response(rawResponse)) {
          const retryAfterMs =
            rawResponse.status === 429
              ? parseRetryAfterMs(rawResponse.headers.get('retry-after'), this.now())
              : resolve403RateLimitDelayMs(rawResponse, this.now());
          await rawResponse.cancelBody().catch(() => undefined);
          return {
            retryAfterMs,
            error: new IngestionHttpError({
              message: `Upstream host ${targetHost} returned HTTP ${rawResponse.status} rate limit.`,
              statusCode: 429,
              code: 'HTTP_RATE_LIMITED',
              retryable: true,
              targetHost,
              httpStatus: rawResponse.status,
            }),
          };
        }

        if (RETRYABLE_5XX_STATUSES.has(rawResponse.status)) {
          const retryAfterMs = parseRetryAfterMs(
            rawResponse.headers.get('retry-after'),
            this.now(),
          );
          await rawResponse.cancelBody().catch(() => undefined);
          return {
            retryAfterMs,
            error: new IngestionHttpError({
              message: `Upstream host ${targetHost} returned transient HTTP ${rawResponse.status}.`,
              statusCode: 502,
              code: 'HTTP_UPSTREAM_ERROR',
              retryable: true,
              targetHost,
              httpStatus: rawResponse.status,
            }),
          };
        }

        if (rawResponse.status >= 400 || rawResponse.status < 200) {
          await rawResponse.cancelBody().catch(() => undefined);
          return {
            error: new IngestionHttpError({
              message: `Request to ${sanitizeUrlForLogs(parsedUrl.toString())} failed with HTTP ${rawResponse.status}.`,
              statusCode: 502,
              code: rawResponse.status >= 500 ? 'HTTP_UPSTREAM_ERROR' : 'HTTP_CLIENT_ERROR',
              retryable: false,
              targetHost,
              httpStatus: rawResponse.status,
            }),
          };
        }

        const { bodyText, byteLength } = await rawResponse.readBodyText();

        return {
          result: {
            status: rawResponse.status,
            headers: rawResponse.headers,
            url: parsedUrl.toString(),
            bodyText,
            byteLength,
          },
        };
      }
    } catch (error) {
      if (error instanceof IngestionHttpError) {
        return { error };
      }

      if (error instanceof SsrfValidationError) {
        return { error: mapSsrfError(error) };
      }

      const activeHost = currentUrl.hostname.toLowerCase() || initialUrl.hostname.toLowerCase();

      if (options.signal?.aborted) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${activeHost} was aborted.`,
            statusCode: 499,
            code: 'REQUEST_ABORTED',
            retryable: false,
            targetHost: activeHost,
          }),
        };
      }

      if (timedOut || isAbortOrTimeoutError(error)) {
        return {
          error: new IngestionHttpError({
            message: `Request to ${activeHost} timed out after ${timeoutMs}ms.`,
            statusCode: 504,
            code: 'REQUEST_TIMEOUT',
            retryable: true,
            targetHost: activeHost,
          }),
        };
      }

      return {
        error: new IngestionHttpError({
          message: `Network error communicating with ${activeHost}.`,
          statusCode: 502,
          code: 'NETWORK_ERROR',
          retryable: true,
          targetHost: activeHost,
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
    const allowHttp = options.allowHttp ?? this.defaultAllowHttp;
    let parsedUrl: URL;
    try {
      parsedUrl = validateExternalUrlPolicy(url, {
        allowHttp,
        allowedHosts: options.allowedHosts,
      });
    } catch (error) {
      if (error instanceof SsrfValidationError) {
        throw mapSsrfError(error);
      }
      throw error;
    }

    const targetHost = extractNormalizedHost(parsedUrl.toString());

    let lastError: IngestionHttpError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const outcome = await this.rateLimiter.schedule(
        targetHost,
        () => this.executeHopWithRedirectValidation(parsedUrl, options),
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
    const targetHost = extractNormalizedHost(response.url || url);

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
