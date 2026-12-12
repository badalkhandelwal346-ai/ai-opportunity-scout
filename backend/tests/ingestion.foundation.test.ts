import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import {
  DEFAULT_USER_AGENT,
  IngestionHttpClient,
  IngestionHttpError,
  parseRetryAfterMs,
  type IngestionFetchLike,
} from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import type { OpportunitySourceAdapter, SourceMetadata } from '../src/ingestion/types.js';
import { createOrUpdateSourceDefinition, listOpportunities } from '../src/services/opportunity.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('IngestionHttpClient & PerHostRateLimiter (M3.3.1)', () => {
  it('1. fetches JSON successfully with explicit User-Agent and verifies HTTPS requirement', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('User-Agent')).toBe(DEFAULT_USER_AGENT);
      return new Response(JSON.stringify({ jobs: [{ id: 1, title: 'Intern' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: fetchMock,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    const { data, response } = await client.fetchJson<{ jobs: Array<{ id: number; title: string }> }>(
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs',
    );
    expect(response.status).toBe(200);
    expect(data.jobs).toHaveLength(1);
    expect(data.jobs[0]?.title).toBe('Intern');

    await expect(client.fetchText('ftp://files.example.com/jobs.json')).rejects.toMatchObject({
      code: 'INVALID_REQUEST_URL',
      retryable: false,
    });
  });

  it('2. rejects invalid JSON without retrying', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response('<html>not json</html>', { status: 200 });
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: fetchMock,
      maxRetries: 3,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    await expect(client.fetchJson('https://api.example.com/jobs')).rejects.toMatchObject({
      code: 'INVALID_JSON',
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('3. aborts oversized responses via Content-Length and streaming body limits without retrying', async () => {
    const headerOversizedFetch = vi.fn(async () => {
      return new Response('small', {
        status: 200,
        headers: { 'Content-Length': '5000' },
      });
    }) as unknown as IngestionFetchLike;

    const clientHeader = new IngestionHttpClient({
      fetchImpl: headerOversizedFetch,
      maxResponseBytes: 1024,
      maxRetries: 2,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    await expect(clientHeader.fetchText('https://api.example.com/big-header')).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
      retryable: false,
    });
    expect(headerOversizedFetch).toHaveBeenCalledTimes(1);

    const streamOversizedFetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(600));
          controller.enqueue(new Uint8Array(600));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as IngestionFetchLike;

    const clientStream = new IngestionHttpClient({
      fetchImpl: streamOversizedFetch,
      maxResponseBytes: 1024,
      maxRetries: 2,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    await expect(clientStream.fetchText('https://api.example.com/big-stream')).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
      retryable: false,
    });
    expect(streamOversizedFetch).toHaveBeenCalledTimes(1);
  });

  it('4. retries transient request timeouts and respects caller AbortSignal without retrying', async () => {
    vi.useFakeTimers();

    let attempts = 0;
    const timeoutFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('Aborted due to timeout');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: timeoutFetch,
      timeoutMs: 100,
      baseBackoffMs: 50,
      maxRetries: 2,
      random: () => 0,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    const promise = client.fetchJson<{ ok: boolean }>('https://slow.example.com/feed');
    await vi.advanceTimersByTimeAsync(200);
    const res = await promise;
    expect(res.data.ok).toBe(true);
    expect(attempts).toBe(2);

    // Caller cancel must fail immediately without retries
    const callerController = new AbortController();
    callerController.abort(new Error('Cancelled'));
    const cancelFetch = vi.fn(async () => new Response('ok')) as unknown as IngestionFetchLike;
    const cancelClient = new IngestionHttpClient({ fetchImpl: cancelFetch, maxRetries: 3 });

    await expect(
      cancelClient.fetchText('https://api.example.com/data', { signal: callerController.signal }),
    ).rejects.toMatchObject({
      code: 'REQUEST_ABORTED',
      retryable: false,
    });
    expect(cancelFetch).not.toHaveBeenCalled();
  });

  it('5. handles HTTP 429 with Retry-After and refuses excessive Retry-After waits', async () => {
    vi.useFakeTimers();

    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(parseRetryAfterMs('invalid')).toBeNull();
    expect(
      parseRetryAfterMs(
        'Wed, 21 Oct 2015 07:28:00 GMT',
        Date.parse('Wed, 21 Oct 2015 07:27:55 GMT'),
      ),
    ).toBe(5000);

    let attempt = 0;
    const attemptTimes: number[] = [];
    const rateLimitedFetch = vi.fn(async () => {
      attempt += 1;
      attemptTimes.push(Date.now());
      if (attempt === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '2' },
        });
      }
      return new Response('{"items":[]}', { status: 200 });
    }) as unknown as IngestionFetchLike;

    const rateLimiter = new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
    });
    const client = new IngestionHttpClient({
      fetchImpl: rateLimitedFetch,
      rateLimiter,
      baseBackoffMs: 100,
      maxRetryAfterMs: 10_000,
      random: () => 0,
    });

    const reqPromise = client.fetchJson<{ items: unknown[] }>('https://throttled.example.com/api');
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const { data } = await reqPromise;

    expect(data.items).toEqual([]);
    expect(attempt).toBe(2);
    expect((attemptTimes[1] ?? 0) - (attemptTimes[0] ?? 0)).toBeGreaterThanOrEqual(2000);

    // Excessive Retry-After header fails fast rather than sleeping for hours
    const hugeRetryFetch = vi.fn(async () => {
      return new Response('rate limited', {
        status: 429,
        headers: { 'Retry-After': '3600' },
      });
    }) as unknown as IngestionFetchLike;

    const boundedClient = new IngestionHttpClient({
      fetchImpl: hugeRetryFetch,
      maxRetryAfterMs: 10_000,
      maxRetries: 2,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    await expect(boundedClient.fetchText('https://throttled.example.com/api')).rejects.toMatchObject({
      code: 'HTTP_RATE_LIMITED',
      retryable: false,
    });
    expect(hugeRetryFetch).toHaveBeenCalledTimes(1);
  });

  it('6-7. retries 500 upstream errors with exponential backoff and does not retry 400/401/403/404', async () => {
    vi.useFakeTimers();
    const recordedSleeps: number[] = [];

    let serverAttempts = 0;
    const retry500Fetch = vi.fn(async () => {
      serverAttempts += 1;
      if (serverAttempts <= 3) {
        return new Response('upstream error', { status: 500 });
      }
      return new Response('{"recovered":true}', { status: 200 });
    }) as unknown as IngestionFetchLike;

    const retryClient = new IngestionHttpClient({
      fetchImpl: retry500Fetch,
      maxRetries: 3,
      baseBackoffMs: 500,
      maxBackoffMs: 10_000,
      random: () => 0.5,
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
      sleep: async (ms) => {
        recordedSleeps.push(ms);
      },
    });

    const recovered = await retryClient.fetchJson<{ recovered: boolean }>(
      'https://api.example.com/v1/jobs',
    );
    expect(recovered.data.recovered).toBe(true);
    expect(serverAttempts).toBe(4);
    // Attempt 0: 500 + floor(0.5 * 125)=62 -> 562; Attempt 1: 1000 + 125 -> 1125; Attempt 2: 2000 + 250 -> 2250
    expect(recordedSleeps).toEqual([562, 1125, 2250]);

    for (const status of [400, 401, 403, 404]) {
      const nonRetryFetch = vi.fn(async () => {
        return new Response(`secret-body-must-not-leak-${status}`, { status });
      }) as unknown as IngestionFetchLike;

      const noRetryClient = new IngestionHttpClient({
        fetchImpl: nonRetryFetch,
        maxRetries: 3,
        rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
      });

      let caught: IngestionHttpError | null = null;
      try {
        await noRetryClient.fetchText('https://api.example.com/jobs?token=supersecret');
      } catch (err) {
        caught = err as IngestionHttpError;
      }

      expect(caught).toBeInstanceOf(IngestionHttpError);
      expect(caught?.retryable).toBe(false);
      expect(caught?.httpStatus).toBe(status);
      expect(caught?.message).not.toContain('supersecret');
      expect(caught?.message).not.toContain('secret-body-must-not-leak');
      expect(nonRetryFetch).toHaveBeenCalledTimes(1);
    }
  });

  it('8-10. enforces per-host throttling via fake timers and isolates independent hosts', async () => {
    vi.useFakeTimers();

    const limiter = new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 1, minDelayMs: 500 },
    });

    const events: Array<{ host: string; at: number }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      events.push({ host: parsed.hostname, at: Date.now() });
      return new Response('ok', { status: 200 });
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: fetchMock,
      rateLimiter: limiter,
      maxRetries: 0,
    });

    const p1 = client.fetchText('https://host-a.example/1');
    const p2 = client.fetchText('https://host-a.example/2');
    const p3 = client.fetchText('https://host-b.example/1');

    // Immediately advance 0ms -> host-a/1 and host-b/1 both start at t=0 without waiting on each other
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter((e) => e.host === 'host-a.example')).toHaveLength(1);
    expect(events.filter((e) => e.host === 'host-b.example')).toHaveLength(1);

    // host-a/2 waits until minDelayMs (500ms) elapses
    await vi.advanceTimersByTimeAsync(499);
    expect(events.filter((e) => e.host === 'host-a.example')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([p1, p2, p3]);

    const hostATimes = events.filter((e) => e.host === 'host-a.example').map((e) => e.at);
    expect(hostATimes).toHaveLength(2);
    expect((hostATimes[1] ?? 0) - (hostATimes[0] ?? 0)).toBeGreaterThanOrEqual(500);

    // Cooldown on host-a must not block host-b
    limiter.setCooldown('host-a.example', 5000);
    const pHostBNow = client.fetchText('https://host-b.example/2');
    await vi.advanceTimersByTimeAsync(500);
    await expect(pHostBNow).resolves.toMatchObject({ status: 200 });
  });
});

describe('Adapter Executor & Zod Boundary Validation (M3.3.1)', () => {
  it('11. isolates malformed individual records, persists valid ones, and marks run PARTIAL without closing valid records', async () => {
    const { client: db, getOpportunities, getIngestionRuns } = createInMemoryPrismaMock();

    const createdSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'greenhouse:test-board',
        name: 'Test Greenhouse Board',
        provider: 'GREENHOUSE',
        baseUrl: 'https://boards-api.greenhouse.io/v1/boards/test/jobs',
      },
      db,
    );

    const sourceMeta: SourceMetadata = {
      id: createdSource.id,
      sourceKey: createdSource.sourceKey,
      name: createdSource.name,
      provider: 'GREENHOUSE',
      baseUrl: createdSource.baseUrl,
      boardUrl: createdSource.boardUrl,
      pollIntervalMinutes: createdSource.pollIntervalMinutes,
      config: null,
    };

    interface MockRawItem {
      id: string;
      mode: 'valid' | 'filtered' | 'bad_url' | 'throws';
    }

    const adapter: OpportunitySourceAdapter<MockRawItem> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return {
          items: [
            { id: 'job_valid', mode: 'valid' },
            { id: 'job_senior', mode: 'filtered' },
            { id: 'job_bad_url', mode: 'bad_url' },
            { id: 'job_throws', mode: 'throws' },
          ],
          completedCompletely: true,
          fetchedCount: 4,
        };
      },
      extractExternalId(raw) {
        return raw.id;
      },
      normalizeRecord(raw) {
        if (raw.mode === 'filtered') {
          return {
            kind: 'filtered',
            externalId: raw.id,
            reason: 'Senior full-time role excluded by internship/fellowship filter.',
          };
        }
        if (raw.mode === 'throws') {
          throw new Error('Unexpected null payload inside record');
        }
        if (raw.mode === 'bad_url') {
          return {
            kind: 'opportunity',
            externalId: raw.id,
            input: {
              title: 'Malformed URL Intern',
              organization: 'Test Corp',
              category: 'INTERNSHIP',
              description: 'Has unsafe javascript URL.',
              applicationUrl: 'javascript:alert(1)',
              countryCode: 'IN',
              location: 'Bengaluru',
              workMode: 'ONSITE',
              employmentType: null,
              eligibilityCriteria: null,
              degreeRequirements: [],
              graduationYears: [],
              applicationDeadline: null,
              sourceDeadlineText: null,
              publishedAt: null,
              sourceUpdatedAt: null,
              lastVerifiedAt: null,
              status: 'OPEN',
              explicitClosureEvidence: false,
              explicitReopenEvidence: false,
              skills: ['TypeScript'],
              rawPayload: { id: raw.id },
            },
          };
        }
        return {
          kind: 'opportunity',
          externalId: raw.id,
          input: {
            title: 'Backend Engineering Intern',
            organization: 'Test Corp',
            category: 'INTERNSHIP',
            description: 'Build ingestion adapters.',
            applicationUrl: 'https://boards.greenhouse.io/test/jobs/job_valid',
            countryCode: 'IN',
            location: 'Bengaluru',
            workMode: 'HYBRID',
            employmentType: 'Internship',
            eligibilityCriteria: null,
            degreeRequirements: [],
            graduationYears: [],
            applicationDeadline: null,
            sourceDeadlineText: null,
            publishedAt: null,
            sourceUpdatedAt: null,
            lastVerifiedAt: null,
            status: 'OPEN',
            explicitClosureEvidence: false,
            explicitReopenEvidence: false,
            skills: ['TypeScript', 'PostgreSQL'],
            rawPayload: { id: raw.id },
          },
        };
      },
    };

    const httpClient = new IngestionHttpClient({
      rateLimiter: new PerHostRateLimiter({ defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 } }),
    });

    const summary = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db });

    expect(summary.status).toBe('PARTIAL');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.fetchedCount).toBe(4);
    expect(summary.createdCount).toBe(1);
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(2);
    expect(summary.itemErrors.map((e) => e.externalId)).toEqual(['job_bad_url', 'job_throws']);
    expect(summary.itemErrors[0]?.code).toBe('VALIDATION_ERROR');
    expect(summary.itemErrors[1]?.code).toBe('ITEM_PROCESSING_ERROR');

    // Valid opportunity was saved while invalid ones were rejected
    const saved = await listOpportunities({}, db);
    expect(saved.total).toBe(1);
    expect(saved.items[0]?.title).toBe('Backend Engineering Intern');

    const runs = getIngestionRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('PARTIAL');
    expect(runs[0]?.completedCompletely).toBe(false);

    // Fatal fetch failure records FAILED and leaves existing opportunities intact
    const failingAdapter: OpportunitySourceAdapter<MockRawItem> = {
      ...adapter,
      async fetchPublishedRecords() {
        throw new IngestionHttpError({
          message: 'Upstream returned 404',
          statusCode: 502,
          code: 'HTTP_CLIENT_ERROR',
          retryable: false,
          targetHost: 'boards-api.greenhouse.io',
          httpStatus: 404,
        });
      },
    };

    const failedSummary = await executeSourceAdapter(
      failingAdapter,
      sourceMeta,
      { httpClient },
      { db },
    );

    expect(failedSummary.status).toBe('FAILED');
    expect(failedSummary.completedCompletely).toBe(false);
    expect(failedSummary.markedMissingCount).toBe(0);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunities()[0]?.status).toBe('OPEN');
  });
});
