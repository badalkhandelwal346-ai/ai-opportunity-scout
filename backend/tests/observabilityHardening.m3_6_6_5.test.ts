import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { validateEnv } from '../src/config/env.js';
import {
  createStructuredLogger,
  getCurrentRequestId,
  type LogRecord,
  runWithRequestContext,
} from '../src/config/logger.js';
import { createShutdownCoordinator } from '../src/config/shutdownCoordinator.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpError } from '../src/ingestion/httpClient.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import { classifyIngestionFailureCategory } from '../src/ingestion/runErrors.js';
import { IngestionLeaseLostError } from '../src/ingestion/sourceExecutionCoordinator.js';
import type { IngestionHttpClientLike, OpportunitySourceAdapter } from '../src/ingestion/types.js';
import { getSourceHealth, retrySourceIngestion } from '../src/services/ingestionObservability.service.js';
import { createIngestionWorker } from '../src/services/ingestionScheduler.service.js';
import { createOrUpdateSourceDefinition } from '../src/services/opportunity.service.js';
import { sanitizeLogMeta, serializeSafeError } from '../src/utils/redaction.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const TEST_JWT_SECRET = 'm3_6_6_5_observability_test_jwt_secret_min_32_chars';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeNoNetworkHttpClient(): IngestionHttpClientLike {
  const reject = async (): Promise<never> => {
    throw new Error('Network disabled');
  };
  return { fetchText: reject, fetchJson: reject };
}

describe('M3.6.6.5 — Production Observability Hardening', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Structured Logger & Redaction', () => {
    it('emits structured JSON in production and pretty lines in development with required fields and level filtering', () => {
      const prodLines: Array<{ line: string; record: LogRecord }> = [];
      const fixedNow = new Date('2026-12-22T09:00:00.000Z');

      const prodLogger = createStructuredLogger({
        service: 'ai-opportunity-scout-api',
        environment: 'production',
        level: 'info',
        now: () => fixedNow,
        sink: (_level, line, record) => {
          prodLines.push({ line, record });
        },
      });

      prodLogger.debug('ignored debug message', { secretField: 'hidden' });
      prodLogger.info('server.started', { port: 5001 });
      prodLogger.warn('worker.lag', { durationMs: 42 });

      expect(prodLines).toHaveLength(2);
      const parsed0 = JSON.parse(prodLines[0]!.line) as LogRecord;
      expect(parsed0).toEqual({
        timestamp: '2026-12-22T09:00:00.000Z',
        level: 'info',
        service: 'ai-opportunity-scout-api',
        environment: 'production',
        message: 'server.started',
        port: 5001,
      });
      expect(prodLines[1]!.record.level).toBe('warn');

      const devLines: string[] = [];
      const devLogger = createStructuredLogger({
        service: 'ai-opportunity-scout-worker',
        environment: 'development',
        level: 'debug',
        now: () => fixedNow,
        sink: (_level, line) => {
          devLines.push(line);
        },
      });

      devLogger.debug('cycle.tick', { batchLimit: 10 });
      expect(devLines[0]).toContain('[2026-12-22T09:00:00.000Z] DEBUG (ai-opportunity-scout-worker) cycle.tick');
      expect(devLines[0]).toContain('"batchLimit":10');
    });

    it('redacts secrets, DB URLs, JWTs, API keys, PII, sensitive keys, circular refs, and safely serializes errors without crashing on sink failure', () => {
      const captured: LogRecord[] = [];
      const logger = createStructuredLogger({
        service: 'redaction-test',
        environment: 'production',
        level: 'debug',
        sink: (_level, _line, record) => {
          captured.push(record);
        },
      });

      const circular: Record<string, unknown> = { ok: true };
      circular.self = circular;

      const sensitiveError = new Error(
        'Failed postgres://admin:SuperSecret99@ep-test-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require ' +
          'Bearer my-secret-jwt-token nvapi-SecretKey1234567890 napi_ReadOnlyKey1234567890 ' +
          'user@example.com +1-555-234-5678 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123',
      );
      sensitiveError.stack =
        'Error: postgresql://u:pw@db.internal:5432/prod?token=abc\n    at query (db.ts:1:1)';

      logger.error('failure.event', {
        password: 'plain-password',
        jwtSecret: 'very-secret',
        cvText: 'Full private candidate CV body',
        requestBody: { ssn: '123-45-6789' },
        apiKey: 'nvapi-abc',
        leaseToken: 'secret-lease-token',
        authorization: 'Bearer abc.def.ghi',
        email: 'candidate@private.org',
        circular,
        count: BigInt(99),
        providerUrl: 'https://api.example.com/jobs?api_key=leakme&page=1',
        error: sensitiveError,
      });

      expect(captured).toHaveLength(1);
      const jsonText = JSON.stringify(captured[0]);

      expect(jsonText).not.toContain('SuperSecret99');
      expect(jsonText).not.toContain('my-secret-jwt-token');
      expect(jsonText).not.toContain('SecretKey1234567890');
      expect(jsonText).not.toContain('ReadOnlyKey1234567890');
      expect(jsonText).not.toContain('user@example.com');
      expect(jsonText).not.toContain('555-234-5678');
      expect(jsonText).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(jsonText).not.toContain('plain-password');
      expect(jsonText).not.toContain('Full private candidate CV body');
      expect(jsonText).not.toContain('secret-lease-token');
      expect(jsonText).not.toContain('candidate@private.org');
      expect(jsonText).not.toContain('leakme');
      expect(jsonText).not.toContain('pw@db.internal');

      expect(captured[0]!.password).toBe('[REDACTED]');
      expect(captured[0]!.cvText).toBe('[REDACTED]');
      expect(captured[0]!.leaseToken).toBe('[REDACTED]');
      expect(captured[0]!.count).toBe('99');
      expect((captured[0]!.circular as Record<string, unknown>).self).toBe('[Circular]');
      expect(captured[0]!.providerUrl).toBe('https://api.example.com/jobs?[REDACTED]');

      // Pool error style serialization must redact credentials cleanly
      const serializedPoolErr = serializeSafeError(
        new Error('connection failed for postgres://pooluser:pw123@ep-1.aws.neon.tech/neondb?sslmode=require'),
        { includeStack: true },
      );
      expect(serializedPoolErr.message).not.toContain('pw123');
      expect(serializedPoolErr.message).toContain('[REDACTED]@ep-1.aws.neon.tech/neondb?[REDACTED]');

      // Map, Set, URL, deep objects, and non-Error serialization are all bounded and redacted
      const complexMeta = sanitizeLogMeta({
        secretMap: new Map([
          ['password', 'map-pass-1'],
          ['endpoint', 'https://u:p@api.test.local/path?token=xyz'],
        ]),
        urlSet: new Set([new URL('https://alice:secret@example.org/jobs?api_key=abc')]),
        deep: { a: { b: { c: { d: { e: { f: 'too-deep' } } } } } },
        nonError: serializeSafeError('raw postgres://u:pw@host/db string'),
      });
      expect(JSON.stringify(complexMeta)).not.toContain('map-pass-1');
      expect(JSON.stringify(complexMeta)).not.toContain('xyz');
      expect(JSON.stringify(complexMeta)).not.toContain('secret@example');
      expect(JSON.stringify(complexMeta)).not.toContain('pw@host');
      expect(JSON.stringify(complexMeta)).toContain('[MaxDepth]');

      // Failing sink must never throw into callers
      const brokenSinkLogger = createStructuredLogger({
        service: 'broken-sink',
        environment: 'production',
        level: 'info',
        sink: () => {
          throw new Error('stdout EPIPE');
        },
      });
      expect(() => brokenSinkLogger.info('safe.no.throw', sanitizeLogMeta({ ok: true }))).not.toThrow();
    });

    it('rejects prototype-property LOG_LEVEL values cleanly and redacts unusual URL, JSON, and key variants', () => {
      const originalLogLevel = process.env.LOG_LEVEL;
      try {
        for (const badLevel of ['constructor', 'toString', 'valueOf', '__proto__', 'verbose']) {
          process.env.LOG_LEVEL = badLevel;
          const captured: LogRecord[] = [];
          const logger = createStructuredLogger({
            service: 'proto-test',
            environment: 'production',
            sink: (_level, _line, record) => {
              captured.push(record);
            },
          });
          logger.debug('should-not-log-debug');
          logger.info('should-log-info');
          expect(captured.map((r) => r.message)).toEqual(['should-log-info']);
        }
      } finally {
        if (originalLogLevel === undefined) {
          delete process.env.LOG_LEVEL;
        } else {
          process.env.LOG_LEVEL = originalLogLevel;
        }
      }

      // Edge-case redactions: Postgres passwords with '/' and '@', IPv6, URL-encoded creds,
      // stringified JSON secrets, underscore/mixed-case keys, prototype keys
      const edgeMeta = sanitizeLogMeta({
        cv_content: 'private cv body',
        user_Email: 'alice@private.org',
        contact_phone: '555-867-5309',
        provider_response_body: { raw: 'html' },
        pgSlash:
          'postgres://pguser:pa/ss@word@ep-host.neon.tech:5432/neondb?sslmode=require&options=x',
        ipv6Url: 'http://admin:ipv6pass@[::1]:8080/api?secret=top',
        ipv6Pg: 'postgresql://u:p@[2001:db8::1]:5432/neondb?sslmode=verify-full',
        encodedUrl: 'https://u%40corp:p%3Ass@api.example.com/v1?api_key=leak99',
        jsonErr:
          'Upstream body {"password":"jsonSecret123","api_key":"ak_secret_45"} with ghu_1234567890abcdef',
      });

      const raw = JSON.stringify(edgeMeta);
      expect(raw).not.toContain('private cv body');
      expect(raw).not.toContain('alice@private.org');
      expect(raw).not.toContain('867-5309');
      expect(raw).not.toContain('pa/ss');
      expect(raw).not.toContain('pguser');
      expect(raw).not.toContain('ipv6pass');
      expect(raw).not.toContain('u:p@');
      expect(raw).not.toContain('p%3Ass');
      expect(raw).not.toContain('leak99');
      expect(raw).not.toContain('jsonSecret123');
      expect(raw).not.toContain('ak_secret_45');
      expect(raw).not.toContain('1234567890abcdef');
      expect(edgeMeta.pgSlash).toBe('postgres://[REDACTED]@ep-host.neon.tech:5432/neondb?[REDACTED]');
      expect(edgeMeta.ipv6Url).toBe('http://[REDACTED]@[::1]:8080/api?[REDACTED]');
    });
  });

  describe('2. Request Correlation IDs & Centralized HTTP Error Logging', () => {
    it('generates request IDs when absent, accepts valid IDs, replaces invalid/oversized IDs, and logs completions & 500 errors safely', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const logs: LogRecord[] = [];
      const logger = createStructuredLogger({
        service: 'ai-opportunity-scout-api',
        environment: 'production',
        level: 'info',
        sink: (_level, _line, record) => {
          logs.push(record);
        },
      });

      const app = createApp({
        db,
        frontendUrl: 'http://localhost:3000',
        nodeEnv: 'test',
        jwtSecret: TEST_JWT_SECRET,
        logger,
        profileService: {
          extractAndSaveCv: async () => {
            throw new Error(
              'Unexpected crash postgres://u:secretpass@ep-1.neon.tech/neondb token=abc',
            );
          },
          getProfile: async () => {
            throw new Error(
              'Boom connecting postgres://u:secretpass@ep-1.neon.tech/neondb?sslmode=require',
            );
          },
          updateProfile: vi.fn(),
        } as never,
      });

      // 1. Absent X-Request-Id -> generates valid UUID
      const noHeaderRes = await request(app).get('/api/v1/health?token=shouldNotLog');
      expect(noHeaderRes.status).toBe(200);
      const generatedId = noHeaderRes.headers['x-request-id'];
      expect(generatedId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      // 2. Valid incoming X-Request-Id -> preserved
      const validId = 'req-client_trace.01:abc';
      const validRes = await request(app)
        .get('/api/v1/health')
        .set('X-Request-Id', validId);
      expect(validRes.status).toBe(200);
      expect(validRes.headers['x-request-id']).toBe(validId);

      // 3. Invalid or oversized incoming X-Request-Id -> replaced with generated UUID
      const badCharRes = await request(app)
        .get('/api/v1/health')
        .set('X-Request-Id', '<script>alert(1)</script>');
      expect(badCharRes.headers['x-request-id']).not.toContain('<script>');
      expect(badCharRes.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );

      const oversizedRes = await request(app)
        .get('/api/v1/health')
        .set('X-Request-Id', 'a'.repeat(129));
      expect(oversizedRes.headers['x-request-id']).toHaveLength(36);

      // 4. Completion logs include requestId & strip query string
      const noHeaderLog = logs.find(
        (l) => l.message === 'http.request.completed' && l.requestId === generatedId,
      );
      expect(noHeaderLog).toMatchObject({
        method: 'GET',
        path: '/api/v1/health',
        statusCode: 200,
      });
      expect(JSON.stringify(noHeaderLog)).not.toContain('shouldNotLog');

      // 5. Unexpected error logged with requestId and redacted stack while client sees safe 500
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .set('Origin', 'http://localhost:3000')
        .send({ email: 'user@example.com', password: 'Password123!' });
      const cookie = String(regRes.headers['set-cookie']?.[0]).split(';')[0]!;

      const errTraceId = 'trace-err-500';
      const errRes = await request(app)
        .get('/api/v1/profile')
        .set('Cookie', cookie)
        .set('X-Request-Id', errTraceId);

      expect(errRes.status).toBe(500);
      expect(errRes.headers['x-request-id']).toBe(errTraceId);
      expect(errRes.body).toEqual({
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected internal server error occurred.',
        },
      });

      const errorLog = logs.find(
        (l) => l.message === 'http.request.unhandled_error' && l.requestId === errTraceId,
      );
      expect(errorLog).toBeDefined();
      expect(JSON.stringify(errorLog)).not.toContain('secretpass');
      expect((errorLog!.error as { stack?: string }).stack).toBeTruthy();

      // 6. 404 responses also echo X-Request-Id and include requestId in completion log
      const notFoundRes = await request(app)
        .get('/api/v1/does-not-exist?token=hiddenQuery')
        .set('X-Request-Id', 'trace-404-check');
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers['x-request-id']).toBe('trace-404-check');
      const notFoundLog = logs.find(
        (l) => l.message === 'http.request.completed' && l.requestId === 'trace-404-check',
      );
      expect(notFoundLog).toMatchObject({
        method: 'GET',
        path: '/api/v1/does-not-exist',
        statusCode: 404,
      });
      expect(JSON.stringify(notFoundLog)).not.toContain('hiddenQuery');
    });

    it('isolates request context across concurrent overlapping AsyncLocalStorage executions', async () => {
      const gateA = createDeferred<void>();
      const gateB = createDeferred<void>();
      const startedA = createDeferred<void>();
      const startedB = createDeferred<void>();
      const seenA: Array<string | undefined> = [];
      const seenB: Array<string | undefined> = [];

      const runA = runWithRequestContext({ requestId: 'req-A' }, async () => {
        seenA.push(getCurrentRequestId());
        startedA.resolve();
        await gateA.promise;
        seenA.push(getCurrentRequestId());
      });

      const runB = runWithRequestContext({ requestId: 'req-B' }, async () => {
        seenB.push(getCurrentRequestId());
        startedB.resolve();
        await gateB.promise;
        seenB.push(getCurrentRequestId());
      });

      await Promise.all([startedA.promise, startedB.promise]);
      gateB.resolve();
      await runB;
      gateA.resolve();
      await runA;

      expect(seenA).toEqual(['req-A', 'req-A']);
      expect(seenB).toEqual(['req-B', 'req-B']);
    });
  });

  describe('3. Database Readiness Endpoint (/api/v1/ready) vs Liveness (/api/v1/health)', () => {
    it('returns 200 when DB probe succeeds, keeps /health DB-free, coalesces concurrent probes, and handles failures/timeouts safely', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const queryRawSpy = vi.fn(async () => [{ '?column?': 1 }]);
      const dbMock = { ...db, $queryRaw: queryRawSpy } as unknown as typeof db;
      const logs: LogRecord[] = [];
      const logger = createStructuredLogger({
        service: 'ai-opportunity-scout-api',
        environment: 'production',
        level: 'info',
        sink: (_level, _line, record) => {
          logs.push(record);
        },
      });

      const app = createApp({
        db: dbMock,
        frontendUrl: 'http://localhost:3000',
        nodeEnv: 'test',
        jwtSecret: TEST_JWT_SECRET,
        logger,
        readinessTimeoutMs: 60,
      });

      // 1. /health does not hit database
      const healthRes = await request(app).get('/api/v1/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body).toEqual({
        success: true,
        data: { status: 'ok', service: 'ai-opportunity-scout-backend' },
      });
      expect(queryRawSpy).not.toHaveBeenCalled();

      // 2. /ready hits database and returns 200 when healthy
      const readyRes = await request(app).get('/api/v1/ready');
      expect(readyRes.status).toBe(200);
      expect(readyRes.headers['x-request-id']).toBeTruthy();
      expect(readyRes.body).toEqual({
        success: true,
        data: {
          status: 'ready',
          service: 'ai-opportunity-scout-backend',
          checks: { database: 'up' },
        },
      });
      expect(queryRawSpy).toHaveBeenCalledTimes(1);

      // 3. Concurrent probes coalesce into a single DB query
      queryRawSpy.mockClear();
      const slowGate = createDeferred<unknown[]>();
      const queryEntered = createDeferred<void>();
      queryRawSpy.mockImplementationOnce(() => {
        queryEntered.resolve();
        return slowGate.promise as never;
      });

      const allResPromise = Promise.all([
        request(app).get('/api/v1/ready'),
        request(app).get('/api/v1/ready'),
        request(app).get('/api/v1/ready'),
      ]);
      await queryEntered.promise;
      await new Promise((r) => setTimeout(r, 20));
      slowGate.resolve([{ '?column?': 1 }]);
      const concurrentResponses = await allResPromise;
      expect(queryRawSpy).toHaveBeenCalledTimes(1);
      for (const res of concurrentResponses) {
        expect(res.status).toBe(200);
      }

      // 4. Database unavailable -> 503 with zero secret/URL/stack leakage
      queryRawSpy.mockRejectedValueOnce(
        new Error('FATAL: password failed for postgres://user:SecretDbPass@ep-prod.neon.tech/neondb'),
      );
      const downRes = await request(app).get('/api/v1/ready');
      expect(downRes.status).toBe(503);
      expect(downRes.body).toEqual({
        success: false,
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Database readiness check failed.',
        },
      });
      expect(JSON.stringify(downRes.body)).not.toContain('SecretDbPass');
      expect(JSON.stringify(downRes.body)).not.toContain('ep-prod.neon.tech');

      const readyWarnLog = logs.find((l) => l.message === 'http.readiness.database_unavailable');
      expect(readyWarnLog).toBeDefined();
      expect(JSON.stringify(readyWarnLog)).not.toContain('SecretDbPass');

      // 5. Database timeout -> 503 READINESS_CHECK_TIMEOUT cleanly without unhandled rejection
      const hangingGate = createDeferred<unknown[]>();
      queryRawSpy.mockImplementationOnce(() => hangingGate.promise as never);
      const timeoutRes = await request(app).get('/api/v1/ready');
      expect(timeoutRes.status).toBe(503);
      expect(timeoutRes.body).toEqual({
        success: false,
        error: {
          code: 'READINESS_CHECK_TIMEOUT',
          message: 'Database readiness check timed out.',
        },
      });
      hangingGate.reject(new Error('Late timeout reject'));
      await Promise.resolve();
    });

    it('coalesces subsequent /api/v1/ready requests onto a single unresolved timed-out query and recovers once it settles', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const queryRawSpy = vi.fn();
      const app = createApp({
        db: { ...db, $queryRaw: queryRawSpy } as unknown as typeof db,
        frontendUrl: 'http://localhost:3000',
        nodeEnv: 'test',
        jwtSecret: TEST_JWT_SECRET,
        readinessTimeoutMs: 50,
      });

      const hungQuery1 = createDeferred<unknown[]>();
      queryRawSpy.mockImplementationOnce(() => hungQuery1.promise as never);

      // First request hits timeout while query #1 remains unresolved in PostgreSQL
      const res1 = await request(app).get('/api/v1/ready');
      expect(res1.status).toBe(503);
      expect(res1.body.error?.code).toBe('READINESS_CHECK_TIMEOUT');
      expect(queryRawSpy).toHaveBeenCalledTimes(1);

      // Concurrent new requests arriving while query #1 is STILL unresolved must NOT start query #2 or #3
      const [res2, res3] = await Promise.all([
        request(app).get('/api/v1/ready'),
        request(app).get('/api/v1/ready'),
      ]);
      expect(res2.status).toBe(503);
      expect(res2.body.error?.code).toBe('READINESS_CHECK_TIMEOUT');
      expect(res3.status).toBe(503);
      expect(res3.body.error?.code).toBe('READINESS_CHECK_TIMEOUT');
      expect(queryRawSpy).toHaveBeenCalledTimes(1);

      // Once original timed-out query settles, subsequent readiness probe starts a fresh query and recovers
      hungQuery1.resolve([{ '?column?': 1 }]);
      await hungQuery1.promise;
      await new Promise((r) => setTimeout(r, 5));

      queryRawSpy.mockResolvedValueOnce([{ '?column?': 1 }] as never);
      const resRecovered = await request(app).get('/api/v1/ready');
      expect(resRecovered.status).toBe(200);
      expect(resRecovered.body.data?.checks?.database).toBe('up');
      expect(queryRawSpy).toHaveBeenCalledTimes(2);
    });

    it('preserves 503 SERVER_SHUTTING_DOWN on /api/v1/ready during shutdown without querying DB', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const queryRawSpy = vi.fn(async () => [{ ok: 1 }]);
      const coordinator = createShutdownCoordinator({
        name: 'ready-shutdown-test',
        shutdownTimeoutMs: 100,
        forceExitTimeoutMs: 250,
        enableForceExitTimer: false,
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });

      const app = createApp({
        db: { ...db, $queryRaw: queryRawSpy } as unknown as typeof db,
        frontendUrl: 'http://localhost:3000',
        nodeEnv: 'test',
        jwtSecret: TEST_JWT_SECRET,
        shutdownCoordinator: coordinator,
      });

      const p = coordinator.initiateShutdown('SIGTERM');
      const res = await request(app)
        .get('/api/v1/ready')
        .set('X-Request-Id', 'ready-shutdown-1');

      expect(res.status).toBe(503);
      expect(res.headers.connection).toBe('close');
      expect(res.headers['x-request-id']).toBe('ready-shutdown-1');
      expect(res.body.error?.code).toBe('SERVER_SHUTTING_DOWN');
      expect(queryRawSpy).not.toHaveBeenCalled();

      await p;
    });
  });

  describe('4. Ingestion Run Correlation & Operational Diagnostics', () => {
    it('correlates sourceId and runId across lifecycle logs, classifies failure categories, and redacts provider credentials', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const logs: LogRecord[] = [];
      const logger = createStructuredLogger({
        service: 'ai-opportunity-scout-worker',
        environment: 'production',
        level: 'info',
        sink: (_level, _line, record) => {
          logs.push(record);
        },
      });

      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: 'obs-corr-src',
          name: 'Observability Correlation Source',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'obs-corr-src' },
        },
        db,
      );

      // 1. Failing provider run carrying sensitive token/URL in error message
      const failingAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          throw new IngestionHttpError({
            message:
              'HTTP 502 from https://api.greenhouse.io/v1/boards/secret?api_key=gh_secret_123 Authorization: Bearer secret_bearer_99',
            code: 'HTTP_UPSTREAM_ERROR',
            statusCode: 502,
            retryable: true,
            targetHost: 'api.greenhouse.io',
            httpStatus: 502,
          });
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'unused' }),
      };

      const failRes = await executeSourceAdapter(
        failingAdapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 60,
          config: { boardSlug: 'obs-corr-src' },
        },
        { httpClient: makeNoNetworkHttpClient() },
        { db, logger, enableHeartbeat: false },
      );

      expect(failRes.status).toBe('FAILED');
      const claimedLog = logs.find(
        (l) => l.message === 'ingestion.run.claimed' && l.runId === failRes.runId,
      );
      const startedLog = logs.find(
        (l) => l.message === 'ingestion.run.started' && l.runId === failRes.runId,
      );
      const failedLog = logs.find(
        (l) => l.message === 'ingestion.run.failed' && l.runId === failRes.runId,
      );

      expect(claimedLog).toMatchObject({ sourceId: source.id, runId: failRes.runId });
      expect(startedLog).toMatchObject({
        sourceId: source.id,
        provider: 'GREENHOUSE',
        runId: failRes.runId,
      });
      expect(failedLog).toMatchObject({
        sourceId: source.id,
        sourceKey: 'obs-corr-src',
        provider: 'GREENHOUSE',
        runId: failRes.runId,
        outcome: 'FAILED',
        errorCode: 'PROVIDER_HTTP_ERROR',
        errorCategory: 'PROVIDER_FAILURE',
      });
      expect(JSON.stringify(failedLog)).not.toContain('gh_secret_123');
      expect(JSON.stringify(failedLog)).not.toContain('secret_bearer_99');

      // 2. Operational health exposes errorCategory cleanly
      const health = await getSourceHealth(source.id, {}, db);
      expect(health.lastErrorCode).toBe('PROVIDER_HTTP_ERROR');
      expect(health.lastErrorCategory).toBe('PROVIDER_FAILURE');
      expect(health.latestAttemptedRun?.errorCategory).toBe('PROVIDER_FAILURE');

      // 3. API-triggered retry includes ALS requestId & emits ingestion.retry.dispatched + completion
      const okAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };
      const orchestrator = createSourceIngestionOrchestrator({
        db,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: okAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: makeNoNetworkHttpClient(),
        activeSourceIds: new Set(),
        logger,
      });

      const retryRes = await runWithRequestContext({ requestId: 'admin-retry-req-42' }, () =>
        retrySourceIngestion(source.id, {}, { db, orchestrator, logger, enableHeartbeat: false }),
      );

      expect(retryRes.outcome.status).toBe('SUCCESS');
      const retryLog = logs.find((l) => l.message === 'ingestion.retry.dispatched');
      expect(retryLog).toMatchObject({
        requestId: 'admin-retry-req-42',
        sourceId: source.id,
        retriedFromRunId: failRes.runId,
        runId: retryRes.outcome.summary?.runId,
      });
      const completedLog = logs.find(
        (l) =>
          l.message === 'ingestion.run.completed' &&
          l.runId === retryRes.outcome.summary?.runId,
      );
      expect(completedLog).toMatchObject({
        requestId: 'admin-retry-req-42',
        sourceId: source.id,
        provider: 'GREENHOUSE',
        outcome: 'SUCCESS',
      });
    });

    it('maps all operational failure codes and validates new env settings safely', () => {
      expect(classifyIngestionFailureCategory('PROVIDER_RATE_LIMITED')).toBe('PROVIDER_FAILURE');
      expect(classifyIngestionFailureCategory('PARTIAL_ITEM_FAILURES')).toBe('VALIDATION_FAILURE');
      expect(classifyIngestionFailureCategory('PERSISTENCE_ERROR')).toBe('DATABASE_FAILURE');
      expect(classifyIngestionFailureCategory('EXECUTION_LEASE_EXPIRED')).toBe('LEASE_EXPIRED');
      expect(classifyIngestionFailureCategory('EXECUTION_ABORTED')).toBe('SHUTDOWN_CANCELLED');
      expect(classifyIngestionFailureCategory('INVALID_SOURCE_CONFIG')).toBe('CONFIGURATION_FAILURE');
      expect(classifyIngestionFailureCategory('SOURCE_INGESTION_IN_PROGRESS')).toBe('EXECUTION_CONFLICT');
      expect(classifyIngestionFailureCategory(null)).toBeNull();

      const env = validateEnv({
        NODE_ENV: 'production',
        PORT: '5001',
        DATABASE_URL: 'postgresql://u:p@ep-1-pooler.us-east-1.aws.neon.tech/neondb',
        NVIDIA_API_KEY: 'nvapi-test',
        NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        FRONTEND_URL: 'https://app.example.com',
        JWT_SECRET: TEST_JWT_SECRET,
        LOG_LEVEL: 'warn',
        READY_CHECK_TIMEOUT_MS: '1500',
      });
      expect(env.LOG_LEVEL).toBe('warn');
      expect(env.READY_CHECK_TIMEOUT_MS).toBe(1500);
    });

    it('propagates newly claimed runId on orchestrator executor throws without double-logging lease loss and correlates worker recovery', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const logs: LogRecord[] = [];
      const logger = createStructuredLogger({
        service: 'ai-opportunity-scout-worker',
        environment: 'production',
        level: 'info',
        sink: (_level, _line, record) => {
          logs.push(record);
        },
      });

      const srcThrow = await createOrUpdateSourceDefinition(
        {
          sourceKey: 'orch-runid-throw',
          name: 'Orch RunId Throw',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'orch-runid-throw' },
        },
        db,
      );

      // 1. Orchestrator claims runId locally, then custom executeAdapter throws unexpectedly:
      //    ingestion.orchestrator.failed MUST carry the claimed runId (never null).
      const customThrowOrchestrator = createSourceIngestionOrchestrator({
        db,
        httpClient: makeNoNetworkHttpClient(),
        activeSourceIds: new Set(),
        logger,
        executeAdapter: async (_adapter, _src, _ctx, opts) => {
          throw new Error(
            `Simulated executor crash after claim for run=${opts?.preclaimedRunId} postgres://u:pw@db.local/neondb`,
          );
        },
      });

      const failOutcome = await customThrowOrchestrator.runSourceById(srcThrow.id, { db });
      expect(failOutcome.status).toBe('FAILED');
      const orchFailLog = logs.find(
        (l) => l.message === 'ingestion.orchestrator.failed' && l.sourceId === srcThrow.id,
      );
      expect(orchFailLog).toBeDefined();
      expect(orchFailLog!.runId).toBeTruthy();
      expect(JSON.stringify(orchFailLog)).not.toContain('u:pw@');

      // 2. When executeAdapter throws IngestionLeaseLostError, orchestrator must NOT emit
      //    a duplicate ingestion.orchestrator.failed record.
      logs.length = 0;
      const leaseLostOrchestrator = createSourceIngestionOrchestrator({
        db,
        httpClient: makeNoNetworkHttpClient(),
        activeSourceIds: new Set(),
        logger,
        executeAdapter: async () => {
          throw new IngestionLeaseLostError('Lease lost during test');
        },
      });
      const leaseOutcome = await leaseLostOrchestrator.runSourceById(srcThrow.id, { db });
      expect(leaseOutcome.status).toBe('FAILED');
      expect(logs.filter((l) => l.message === 'ingestion.orchestrator.failed')).toHaveLength(0);

      // 3. Worker cycle automatic stale-run recovery propagates worker logger cleanly
      logs.length = 0;
      const srcRecovery = await createOrUpdateSourceDefinition(
        {
          sourceKey: 'worker-recovery-log-src',
          name: 'Worker Recovery Log Src',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'worker-recovery-log-src' },
        },
        db,
      );
      await db.ingestionRun.create({
        data: {
          sourceId: srcRecovery.id,
          startedAt: new Date(Date.now() - 120_000),
          status: 'RUNNING',
          completedCompletely: false,
          leaseOwnerId: 'dead-worker-1',
          leaseToken: 'dead-token-1',
          leaseExpiresAt: new Date(Date.now() - 10_000),
        },
      });
      const okAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };
      const workerOrchestrator = createSourceIngestionOrchestrator({
        db,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: okAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: makeNoNetworkHttpClient(),
        activeSourceIds: new Set(),
        logger,
      });

      const worker = createIngestionWorker({
        db,
        enabled: true,
        orchestrator: workerOrchestrator,
        httpClient: makeNoNetworkHttpClient(),
        logger,
      });
      const cycleRes = await worker.runCycle();
      expect(cycleRes.discovery?.recoveredSources).toHaveLength(1);
      const recoveredLog = logs.find(
        (l) => l.message === 'ingestion.run.recovered' && l.sourceId === srcRecovery.id,
      );
      expect(recoveredLog).toMatchObject({
        service: 'ai-opportunity-scout-worker',
        sourceId: srcRecovery.id,
        recoveredCount: 1,
        errorCategory: 'LEASE_EXPIRED',
      });
      expect(logs.some((l) => l.message === 'ingestion.worker.cycle_started')).toBe(true);
    });

    it('redacts PrismaNeon pool and connection errors structurally without exposing credentials', async () => {
      vi.resetModules();
      let capturedCallbacks:
        | {
            onPoolError?: (err: Error) => void;
            onConnectionError?: (err: Error) => void;
          }
        | undefined;

      vi.doMock('@prisma/adapter-neon', () => ({
        PrismaNeon: class MockPrismaNeon {
          constructor(
            _poolConfig: unknown,
            events?: {
              onPoolError?: (err: Error) => void;
              onConnectionError?: (err: Error) => void;
            },
          ) {
            capturedCallbacks = events;
          }
        },
      }));
      vi.doMock('../src/generated/prisma/client.js', () => ({
        PrismaClient: class MockPrismaClient {
          constructor(_opts: unknown) {}
        },
      }));

      try {
        const { createPrismaClient } = await import('../src/config/prisma.js');
        const records: LogRecord[] = [];
        const logger = createStructuredLogger({
          service: 'prisma-audit',
          environment: 'production',
          level: 'error',
          sink: (_level, _line, record) => {
            records.push(record);
          },
        });

        createPrismaClient(
          'postgresql://dbadmin:SuperSecret99@ep-test-pooler.aws.neon.tech/neondb?sslmode=require',
          { logger },
        );

        expect(capturedCallbacks?.onPoolError).toBeTypeOf('function');
        expect(capturedCallbacks?.onConnectionError).toBeTypeOf('function');

        capturedCallbacks!.onPoolError!(
          new Error(
            'Pool error on postgresql://dbadmin:SuperSecret99@ep-test-pooler.aws.neon.tech/neondb?sslmode=require',
          ),
        );
        capturedCallbacks!.onConnectionError!(
          new Error(
            'Connection error for postgres://pooluser:pa/ss@ep-host.neon.tech/neondb token=secretTok',
          ),
        );

        expect(records).toHaveLength(2);
        expect(records[0]!.message).toBe('prisma.pool.error');
        expect(records[1]!.message).toBe('prisma.connection.error');
        expect(JSON.stringify(records)).not.toContain('SuperSecret99');
        expect(JSON.stringify(records)).not.toContain('pa/ss');
        expect(JSON.stringify(records)).not.toContain('secretTok');
      } finally {
        vi.doUnmock('@prisma/adapter-neon');
        vi.doUnmock('../src/generated/prisma/client.js');
        vi.resetModules();
      }
    });
  });
});
