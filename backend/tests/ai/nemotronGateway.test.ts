import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEMOTRON_ATTEMPT_TIMEOUT_MS,
  DEFAULT_NEMOTRON_MAX_RETRIES,
  DEFAULT_NEMOTRON_TOTAL_TIMEOUT_MS,
  NemotronGateway,
  getNemotronErrorMetadata,
  isNemotronFallbackEligible,
  type NemotronFetchLike,
} from '../../src/ai/nemotronGateway.js';
import { createStructuredLogger, type LogRecord } from '../../src/config/logger.js';
import { ShutdownAbortedError } from '../../src/config/shutdownCoordinator.js';
import { PerHostRateLimiter } from '../../src/ingestion/rateLimiter.js';
import {
  BadGatewayError,
  GatewayTimeoutError,
  TooManyRequestsError,
} from '../../src/utils/appError.js';

function createClockHarness(startMs = 1_000_000) {
  let currentMs = startMs;
  const sleeps: number[] = [];

  const now = () => currentMs;
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    sleeps.push(ms);
    currentMs += ms;
  };
  const advance = (ms: number) => {
    currentMs += ms;
  };

  return { now, sleep, sleeps, advance };
}

function envelope(content: string | null, opts: { finishReason?: string; model?: string; usage?: Record<string, number> } = {}) {
  return JSON.stringify({
    model: opts.model ?? 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    usage: opts.usage ?? { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
    choices: [
      {
        index: 0,
        finish_reason: opts.finishReason ?? 'stop',
        message: { role: 'assistant', content },
      },
    ],
  });
}

function createGatewayFixture(options: {
  fetchImpl: NemotronFetchLike;
  maxRetries?: number;
  maxRetryAfterMs?: number;
  defaultTotalTimeoutMs?: number;
  defaultAttemptTimeoutMs?: number;
  defaultMaxResponseBytes?: number;
  defaultMaxRequestBodyBytes?: number;
}) {
  const clock = createClockHarness();
  const records: Array<{ level: string; line: string; record: LogRecord }> = [];
  const logger = createStructuredLogger({
    service: 'test-nemotron-gateway',
    environment: 'test',
    level: 'debug',
    format: 'json',
    sink: (level, line, record) => {
      records.push({ level, line, record });
    },
    now: () => new Date(clock.now()),
  });

  const rateLimiter = new PerHostRateLimiter({
    defaultPolicy: { maxConcurrent: 2, minDelayMs: 0 },
    now: clock.now,
    sleep: clock.sleep,
  });

  const gateway = new NemotronGateway({
    fetchImpl: options.fetchImpl,
    apiKey: 'nvapi-secret-test-key-123456',
    model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter,
    logger,
    maxRetries: options.maxRetries ?? DEFAULT_NEMOTRON_MAX_RETRIES,
    baseBackoffMs: 500,
    maxBackoffMs: 15_000,
    maxRetryAfterMs: options.maxRetryAfterMs ?? 60_000,
    defaultTotalTimeoutMs: options.defaultTotalTimeoutMs ?? DEFAULT_NEMOTRON_TOTAL_TIMEOUT_MS,
    defaultAttemptTimeoutMs: options.defaultAttemptTimeoutMs ?? DEFAULT_NEMOTRON_ATTEMPT_TIMEOUT_MS,
    defaultMaxResponseBytes: options.defaultMaxResponseBytes ?? 512 * 1024,
    defaultMaxRequestBodyBytes: options.defaultMaxRequestBodyBytes ?? 128 * 1024,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0,
  });

  return { gateway, clock, records, rateLimiter };
}

describe('M4.2.3.1 NemotronGateway', () => {
  it('enforces defaults (45s total, 25s attempt, 2 retries), redirect manual, Bearer auth, and redacted logging', async () => {
    expect(DEFAULT_NEMOTRON_TOTAL_TIMEOUT_MS).toBe(45_000);
    expect(DEFAULT_NEMOTRON_ATTEMPT_TIMEOUT_MS).toBe(25_000);
    expect(DEFAULT_NEMOTRON_MAX_RETRIES).toBe(2);

    const spy = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(envelope('{"ok":true}'), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const { gateway, records } = createGatewayFixture({
      fetchImpl: spy as unknown as NemotronFetchLike,
    });

    const result = await gateway.completeJson({
      operation: 'semantic_matching',
      promptVersion: 'm4.2.3-prompt-v1',
      maxTokens: 2048,
      messages: [
        { role: 'system', content: 'SECRET_SYSTEM_PROMPT_DO_NOT_LOG' },
        { role: 'user', content: 'SENSITIVE_CV_CONTENT_DO_NOT_LOG user@example.com' },
      ],
    });

    expect(result.status).toBe(200);
    expect(result.content).toBe('{"ok":true}');
    expect(result.attempts).toBe(1);
    expect(result.usage).toEqual({
      promptTokens: 120,
      completionTokens: 45,
      totalTokens: 165,
    });

    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer nvapi-secret-test-key-123456',
    );

    const serializedLogs = JSON.stringify(records);
    expect(serializedLogs).toContain('nemotron.gateway.completed');
    expect(serializedLogs).toContain('m4.2.3-prompt-v1');
    expect(serializedLogs).not.toContain('nvapi-secret-test-key-123456');
    expect(serializedLogs).not.toContain('SECRET_SYSTEM_PROMPT_DO_NOT_LOG');
    expect(serializedLogs).not.toContain('SENSITIVE_CV_CONTENT_DO_NOT_LOG');
    expect(serializedLogs).not.toContain('user@example.com');
  });

  it('rejects local validation and request-budget errors loudly with zero HTTP requests and no fallback', async () => {
    const spy = vi.fn(async () => new Response('{}', { status: 200 }));
    const { gateway } = createGatewayFixture({
      fetchImpl: spy as unknown as NemotronFetchLike,
      defaultMaxRequestBodyBytes: 1024,
    });

    await expect(
      gateway.completeJson({
        operation: '',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });

    await expect(
      gateway.completeJson({
        operation: 'semantic_matching',
        baseUrl: 'https://user:pass@integrate.api.nvidia.com/v1',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });

    for (const badModel of [null as unknown as string, '', '   ']) {
      await expect(
        gateway.completeJson({
          operation: 'semantic_matching',
          model: badModel,
          maxTokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });

      const badExplicitGateway = new NemotronGateway({
        fetchImpl: spy as unknown as NemotronFetchLike,
        apiKey: 'nvapi-secret-test-key-123456',
        model: badModel,
        baseUrl: 'https://integrate.api.nvidia.com/v1',
      });
      await expect(
        badExplicitGateway.completeJson({
          operation: 'semantic_matching',
          maxTokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });
    }

    try {
      await gateway.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'x'.repeat(2000) }],
      });
      expect.unreachable('Expected budget error');
    } catch (error) {
      expect(error).toMatchObject({ code: 'LOCAL_BUDGET_EXCEEDED', statusCode: 400 });
      expect(getNemotronErrorMetadata(error)?.origin).toBe('local');
      expect(isNemotronFallbackEligible(error)).toBe(false);
    }

    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects 3xx and opaqueredirect responses without following Location or retrying, cancelling body', async () => {
    for (const status of [301, 302, 307, 308]) {
      const cancelSpy = vi.fn(async () => undefined);
      const mockResp = {
        status,
        type: 'default',
        headers: new Headers({ Location: 'https://evil.example/steal-key' }),
        body: { cancel: cancelSpy },
      } as unknown as Response;

      const spy = vi.fn(async () => mockResp);
      const { gateway } = createGatewayFixture({
        fetchImpl: spy as unknown as NemotronFetchLike,
      });

      await expect(
        gateway.completeJson({
          operation: 'semantic_matching',
          maxTokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'AI_REDIRECT_REJECTED',
      });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    }

    const opaqueCancelSpy = vi.fn(async () => undefined);
    const opaqueMock = {
      status: 0,
      type: 'opaqueredirect',
      headers: new Headers(),
      body: { cancel: opaqueCancelSpy },
    } as unknown as Response;
    const opaqueSpy = vi.fn(async () => opaqueMock);
    const { gateway } = createGatewayFixture({
      fetchImpl: opaqueSpy as unknown as NemotronFetchLike,
    });

    await expect(
      gateway.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'AI_REDIRECT_REJECTED' });
    expect(opaqueSpy).toHaveBeenCalledTimes(1);
    expect(opaqueCancelSpy).toHaveBeenCalledTimes(1);
  });

  it('classifies 401, 403, 404, 400 variants (invalid model / unsupported param / invalid payload), and 422 distinctly with zero retries', async () => {
    const cases: Array<{
      status: number;
      body: unknown;
      expectedCode: string;
      expectedCategory: string;
    }> = [
      { status: 401, body: { error: { message: 'Invalid API key' } }, expectedCode: 'AI_AUTH_ERROR', expectedCategory: 'auth_failed' },
      { status: 403, body: { error: { message: 'Permission denied for project' } }, expectedCode: 'AI_PERMISSION_DENIED', expectedCategory: 'permission_denied' },
      { status: 404, body: { error: { message: 'Not found' } }, expectedCode: 'AI_MODEL_UNAVAILABLE', expectedCategory: 'invalid_model' },
      { status: 400, body: { error: { message: 'Requested model does not exist' } }, expectedCode: 'AI_MODEL_UNAVAILABLE', expectedCategory: 'invalid_model' },
      { status: 400, body: { error: { message: 'Unsupported parameter reasoning_effort' } }, expectedCode: 'AI_UNSUPPORTED_PARAMETER', expectedCategory: 'unsupported_parameter' },
      { status: 400, body: { error: { message: 'messages array exceeds context limit' } }, expectedCode: 'AI_INVALID_REQUEST_PAYLOAD', expectedCategory: 'invalid_payload' },
      { status: 422, body: { detail: 'Unprocessable entity' }, expectedCode: 'AI_INVALID_REQUEST_PAYLOAD', expectedCategory: 'invalid_payload' },
    ];

    for (const c of cases) {
      const spy = vi.fn(
        async () =>
          new Response(JSON.stringify(c.body), {
            status: c.status,
            headers: { 'Content-Type': 'application/json' },
          }),
      );
      const { gateway } = createGatewayFixture({
        fetchImpl: spy as unknown as NemotronFetchLike,
      });

      try {
        await gateway.completeJson({
          operation: 'semantic_matching',
          maxTokens: 100,
          messages: [{ role: 'user', content: 'hi' }],
        });
        expect.unreachable(`Expected error for status ${c.status}`);
      } catch (err) {
        expect(err).toBeInstanceOf(BadGatewayError);
        expect((err as BadGatewayError).code).toBe(c.expectedCode);
        expect(getNemotronErrorMetadata(err)?.failureCategory).toBe(c.expectedCategory);
        expect(getNemotronErrorMetadata(err)?.retryable).toBe(false);
        expect(isNemotronFallbackEligible(err)).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('retries transient 429 (honoring Retry-After) and 5xx/network failures up to max 2 retries and recovers cleanly', async () => {
    let call = 0;
    const spy = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '2' },
        });
      }
      if (call === 2) {
        throw new Error('ECONNRESET transient socket failure');
      }
      return new Response(envelope('{"recovered":true}'), { status: 200 });
    });

    const { gateway, clock } = createGatewayFixture({
      fetchImpl: spy as unknown as NemotronFetchLike,
    });

    const result = await gateway.completeJson({
      operation: 'semantic_matching',
      maxTokens: 100,
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(result.attempts).toBe(3);
    expect(result.content).toBe('{"recovered":true}');
    // First retry honored Retry-After: 2s (max(500, 2000)); second used backoff attemptIndex=1 (1000ms)
    expect(clock.sleeps).toEqual([2000, 1000]);

    // Exhausting retries on persistent 503 throws retry-exhausted BadGatewayError marked fallbackEligible
    const persistent503 = vi.fn(async () => new Response('down', { status: 503 }));
    const { gateway: g2 } = createGatewayFixture({
      fetchImpl: persistent503 as unknown as NemotronFetchLike,
    });
    try {
      await g2.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect.unreachable('Expected upstream 503');
    } catch (err) {
      expect(persistent503).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
      expect(err).toMatchObject({ statusCode: 502, code: 'AI_UPSTREAM_ERROR' });
      expect(isNemotronFallbackEligible(err)).toBe(true);
    }
  });

  it('rejects immediately without sleeping when Retry-After exceeds maxRetryAfterMs', async () => {
    const spy = vi.fn(
      async () =>
        new Response('too busy', {
          status: 429,
          headers: { 'Retry-After': '120' },
        }),
    );
    const { gateway, clock } = createGatewayFixture({
      fetchImpl: spy as unknown as NemotronFetchLike,
      maxRetryAfterMs: 60_000,
    });

    await expect(
      gateway.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('enforces per-attempt timeout and total-operation deadline cleanly', async () => {
    const hangingFetch: NemotronFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });

    const { gateway } = createGatewayFixture({
      fetchImpl: hangingFetch,
      defaultTotalTimeoutMs: 45,
      defaultAttemptTimeoutMs: 15,
      maxRetries: 2,
    });

    try {
      await gateway.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect.unreachable('Expected GatewayTimeoutError');
    } catch (err) {
      expect(err).toBeInstanceOf(GatewayTimeoutError);
      expect(isNemotronFallbackEligible(err)).toBe(true);
    }
  });

  it('propagates external caller abort and ShutdownCoordinator abort immediately without retries or fallback', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new ShutdownAbortedError('Worker draining'));

    const spy = vi.fn(async () => new Response(envelope('{}'), { status: 200 }));
    const { gateway } = createGatewayFixture({
      fetchImpl: spy as unknown as NemotronFetchLike,
    });

    try {
      await gateway.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        signal: preAborted.signal,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect.unreachable('Expected ShutdownAbortedError');
    } catch (err) {
      expect(err).toBeInstanceOf(ShutdownAbortedError);
      expect(isNemotronFallbackEligible(err)).toBe(false);
    }
    expect(spy).not.toHaveBeenCalled();

    // Abort mid-flight
    const inFlightController = new AbortController();
    const slowFetch: NemotronFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    const { gateway: g2 } = createGatewayFixture({
      fetchImpl: slowFetch,
    });

    setTimeout(() => inFlightController.abort(), 10);

    try {
      await g2.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        signal: inFlightController.signal,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect.unreachable('Expected REQUEST_ABORTED');
    } catch (err) {
      expect(err).toMatchObject({ statusCode: 499, code: 'REQUEST_ABORTED' });
      expect(isNemotronFallbackEligible(err)).toBe(false);
    }
  });

  it('enforces incremental stream byte limit without buffering oversized payloads or trusting absent Content-Length', async () => {
    // 1. Early rejection from declared Content-Length
    const cancelDeclared = vi.fn(async () => undefined);
    const declaredBig = {
      status: 200,
      ok: true,
      type: 'default',
      headers: new Headers({ 'Content-Length': '50000' }),
      body: { cancel: cancelDeclared },
    } as unknown as Response;

    const { gateway: g1 } = createGatewayFixture({
      fetchImpl: (async () => declaredBig) as unknown as NemotronFetchLike,
      defaultMaxResponseBytes: 2048,
    });

    await expect(
      g1.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'AI_RESPONSE_TOO_LARGE', statusCode: 502 });
    expect(cancelDeclared).toHaveBeenCalledTimes(1);

    // 2. Streaming chunk limit without Content-Length (cancels reader when cumulative chunks > limit)
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkedStream = new ReadableStream<Uint8Array>(
      {
        pull(ctrl) {
          chunksPulled += 1;
          ctrl.enqueue(new Uint8Array(1024).fill(97)); // 1 KB per chunk
        },
        cancel() {
          streamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );

    const streamResp = new Response(chunkedStream, { status: 200 });
    const { gateway: g2 } = createGatewayFixture({
      fetchImpl: (async () => streamResp) as unknown as NemotronFetchLike,
      defaultMaxResponseBytes: 2048, // allows 2 KB max, fails on 3rd chunk (3072 > 2048)
    });

    await expect(
      g2.completeJson({
        operation: 'semantic_matching',
        maxTokens: 100,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ code: 'AI_RESPONSE_TOO_LARGE', statusCode: 502 });
    expect(chunksPulled).toBe(3);
    expect(streamCancelled).toBe(true);
  });
});
