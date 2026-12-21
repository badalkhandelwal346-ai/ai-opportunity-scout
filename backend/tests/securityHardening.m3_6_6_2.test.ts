import type http from 'node:http';
import type https from 'node:https';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { validateEnv } from '../src/config/env.js';
import {
  areOriginsSameSite,
  assertSameSiteDeploymentCompatibility,
  MAX_TRUSTED_PROXY_HOPS,
  resolveTrustedProxyHops,
  validateOriginUrl,
} from '../src/config/securityConfig.js';
import { buildAuthCookieOptions } from '../src/controllers/auth.controller.js';
import {
  buildGreenhouseJobsUrl,
  GreenhouseAdapter,
  resolveGreenhouseSourceConfig,
  validateGreenhouseBaseUrl,
} from '../src/ingestion/adapters/greenhouse.adapter.js';
import {
  IngestionHttpClient,
  type IngestionFetchLike,
  type NodeHttpRequestFn,
} from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import { adapterRegistry } from '../src/ingestion/registry/adapterRegistry.js';
import {
  isDisallowedIpAddress,
  resolveAndValidateDestination,
  SsrfValidationError,
  validateExternalUrlPolicy,
  type DnsLookupFn,
} from '../src/ingestion/ssrfProtection.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import { createAuthService } from '../src/services/auth.service.js';
import { BadRequestError } from '../src/utils/appError.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const TEST_JWT_SECRET = 'm3_6_6_2_test_jwt_secret_minimum_32_characters_long';

function makeFastLimiter() {
  return new PerHostRateLimiter({
    defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
    sleep: async () => undefined,
  });
}

function makeMockNodeResponse(options: {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = new PassThrough() as unknown as http.IncomingMessage & PassThrough;
  stream.statusCode = options.status;
  stream.headers = options.headers ?? {};
  queueMicrotask(() => {
    if (options.body) {
      stream.write(options.body);
    }
    stream.end();
  });
  return stream;
}

function makeValidProdEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PORT: '5001',
    DATABASE_URL: 'postgresql://appUser:mockPass@ep-mock-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
    NVIDIA_API_KEY: 'nvapi-mock-test-key-only',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'https://app.example.com',
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_EXPIRES_IN: '24h',
    AUTH_COOKIE_NAME: 'aos_token',
    ...overrides,
  };
}

function createRateLimitTestApp(trustedProxyHops?: number | string) {
  const { client: db } = createInMemoryPrismaMock();
  const authService = createAuthService(db, {
    secret: TEST_JWT_SECRET,
    expiresIn: '24h',
  });

  return createApp({
    frontendUrl: 'http://localhost:3000',
    trustedProxyHops,
    db,
    authService,
    jwtSecret: TEST_JWT_SECRET,
    // Keep rate-limiter tight (max 2 requests per IP per endpoint) for deterministic testing
    loginRateLimiter: undefined,
    registerRateLimiter: undefined,
  });
}

describe('M3.6.6.2 Section 1: Reverse-proxy-aware rate limiting', () => {
  it('validates TRUSTED_PROXY_HOPS strictly and rejects malformed/negative/excessive configs', () => {
    expect(resolveTrustedProxyHops(undefined)).toBe(0);
    expect(resolveTrustedProxyHops(null)).toBe(0);
    expect(resolveTrustedProxyHops(0)).toBe(0);
    expect(resolveTrustedProxyHops('2')).toBe(2);
    expect(resolveTrustedProxyHops(MAX_TRUSTED_PROXY_HOPS)).toBe(MAX_TRUSTED_PROXY_HOPS);

    for (const invalid of [
      -1,
      1.5,
      MAX_TRUSTED_PROXY_HOPS + 1,
      '',
      '   ',
      'true',
      'false',
      'all',
      '1.5',
      '1, 2',
      '127.0.0.1',
    ]) {
      expect(() => resolveTrustedProxyHops(invalid)).toThrow();
      expect(() =>
        validateEnv(makeValidProdEnv({ TRUSTED_PROXY_HOPS: String(invalid) })),
      ).toThrow(/TRUSTED_PROXY_HOPS/i);
      expect(() =>
        createApp({ frontendUrl: 'http://localhost:3000', trustedProxyHops: invalid }),
      ).toThrow(/TRUSTED_PROXY_HOPS/i);
    }
  });

  it('ignores spoofed X-Forwarded-For headers when trust proxy is disabled (hops=0)', async () => {
    const app = createRateLimitTestApp(0);
    expect(app.get('trust proxy')).toBe(false);

    // Exhaust /login (20 req / 15m) with rotating spoofed X-Forwarded-For headers:
    // Because trust proxy is disabled, all 20 hit the same direct socket IP bucket.
    for (let i = 0; i < 20; i += 1) {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', `198.51.100.${i + 1}`)
        .send({ email: 'nobody@example.com', password: 'Password123' });
      expect(res.status).toBe(401);
    }

    const blocked = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:3000')
      .set('X-Forwarded-For', '203.0.113.250')
      .send({ email: 'nobody@example.com', password: 'Password123' });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('tracks client IPs behind a trusted 1-hop proxy and prevents leftmost X-Forwarded-For spoofing', async () => {
    const app = createRateLimitTestApp(1);
    expect(app.get('trust proxy')).toBe(1);

    // Client A real IP seen by the 1 trusted proxy = 203.0.113.10.
    // Even if Client A prepends rotating spoofed leftmost X-Forwarded-For entries,
    // Express with trust proxy = 1 resolves the rightmost proxy entry (203.0.113.10).
    for (let i = 0; i < 20; i += 1) {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', `198.51.100.${i + 1}, 203.0.113.10`)
        .send({ email: 'nobody@example.com', password: 'Password123' });
      expect(res.status).toBe(401);
    }

    const clientABlocked = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:3000')
      .set('X-Forwarded-For', '198.51.100.250, 203.0.113.10')
      .send({ email: 'nobody@example.com', password: 'Password123' });
    expect(clientABlocked.status).toBe(429);

    // Distinct legitimate Client B (203.0.113.11) behind the same proxy still has quota
    const clientBOk = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:3000')
      .set('X-Forwarded-For', '203.0.113.11')
      .send({ email: 'nobody@example.com', password: 'Password123' });
    expect(clientBOk.status).toBe(401);
  });
});

describe('M3.6.6.2 Section 2: Greenhouse source URL & redirect validation', () => {
  const validConfig = { boardSlug: 'acme-india', includeOtherRoles: false, maxDescriptionLength: 16000 };

  function makeGhSource(baseUrl: string | null): SourceMetadata {
    return {
      id: 'src-gh-1',
      sourceKey: 'gh:acme',
      name: 'Acme',
      provider: 'GREENHOUSE',
      baseUrl,
      boardUrl: null,
      pollIntervalMinutes: 360,
      config: { boardSlug: 'acme-india' },
    };
  }

  it('accepts valid Greenhouse baseUrls and normalizes /v1/boards/{slug}/jobs?content=true', () => {
    expect(validateGreenhouseBaseUrl(null)).toBe('https://boards-api.greenhouse.io');
    expect(validateGreenhouseBaseUrl('https://boards-api.greenhouse.io')).toBe(
      'https://boards-api.greenhouse.io',
    );
    expect(validateGreenhouseBaseUrl('https://boards-api.greenhouse.io/v1/boards/acme-india')).toBe(
      'https://boards-api.greenhouse.io',
    );

    expect(buildGreenhouseJobsUrl(makeGhSource(null), validConfig)).toBe(
      'https://boards-api.greenhouse.io/v1/boards/acme-india/jobs?content=true',
    );
    expect(
      buildGreenhouseJobsUrl(makeGhSource('https://boards-api.greenhouse.io/v1/boards/'), validConfig),
    ).toBe('https://boards-api.greenhouse.io/v1/boards/acme-india/jobs?content=true');
  });

  it('rejects arbitrary hosts, http://, credentials, custom ports, unexpected paths, and malformed baseUrls', () => {
    const rejectedBaseUrls = [
      'not-a-url',
      'http://boards-api.greenhouse.io/v1/boards/acme/jobs',
      'https://evil.example.com/v1/boards/acme/jobs',
      'https://127.0.0.1/v1/boards/acme/jobs',
      'https://169.254.169.254/latest/meta-data',
      'https://user:pass@boards-api.greenhouse.io/v1/boards/acme/jobs',
      'https://boards-api.greenhouse.io:8443/v1/boards/acme/jobs',
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs?evil=1',
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs#frag',
      'https://boards-api.greenhouse.io/v1/internal/admin',
      'https://boards-api.greenhouse.io/v1/boards/acme/secret',
    ];

    for (const badBaseUrl of rejectedBaseUrls) {
      const source = makeGhSource(badBaseUrl);
      expect(() => validateGreenhouseBaseUrl(badBaseUrl)).toThrow(BadRequestError);
      expect(() => resolveGreenhouseSourceConfig(source)).toThrow(BadRequestError);
      expect(() => adapterRegistry.validateSourceConfig(source)).toThrow(BadRequestError);
    }
  });

  it('prevents Greenhouse redirects from escaping boards-api.greenhouse.io or hitting internal targets', async () => {
    const adapter = new GreenhouseAdapter();
    const source = makeGhSource(null);

    const escapeFetch = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example.com/v1/boards/acme/jobs' },
      });
    }) as unknown as IngestionFetchLike;

    const httpClient = new IngestionHttpClient({
      fetchImpl: escapeFetch,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });

    await expect(adapter.fetchPublishedRecords(source, { httpClient })).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
      retryable: false,
    });
  });
});

describe('M3.6.6.2 Section 3: Shared HTTP transport SSRF protection & DNS pinning', () => {
  it('blocks non-public IPv4, IPv6, IPv4-mapped IPv6, and metadata IP addresses while permitting public IPs', () => {
    const blockedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '100.100.100.200',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.10',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fe80::1',
      'fe80::1%eth0',
      'fc00::1',
      'fd00:ec2::254',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.5',
      '::127.0.0.1',
      'not-an-ip',
    ];

    for (const ip of blockedIps) {
      expect(isDisallowedIpAddress(ip), `Expected blocked IP: ${ip}`).toBe(true);
    }

    expect(isDisallowedIpAddress('93.184.216.34')).toBe(false);
    expect(isDisallowedIpAddress('8.8.8.8')).toBe(false);
    expect(isDisallowedIpAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('rejects HTTP by default, embedded credentials, non-standard ports, metadata hostnames, and literal private IPs before fetch', async () => {
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as IngestionFetchLike;
    const client = new IngestionHttpClient({
      fetchImpl: fetchMock,
      maxRetries: 1,
      rateLimiter: makeFastLimiter(),
    });

    const blockedUrls = [
      'http://boards-api.greenhouse.io/v1/boards/acme/jobs',
      'ftp://boards-api.greenhouse.io/jobs',
      'https://user:pass@boards-api.greenhouse.io/jobs',
      'https://boards-api.greenhouse.io:8080/jobs',
      'https://localhost/admin',
      'https://sub.localhost/admin',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://service.internal/secret',
      'https://127.0.0.1/admin',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.15/status',
      'https://[::1]/admin',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
    ];

    for (const url of blockedUrls) {
      expect(() => validateExternalUrlPolicy(url)).toThrow(SsrfValidationError);
      await expect(client.fetchText(url)).rejects.toThrow();
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when DNS resolution fails, returns empty records, or returns any non-public IP in multi-record responses', async () => {
    const failingDns: DnsLookupFn = async () => {
      throw new Error('ENOTFOUND');
    };
    await expect(
      resolveAndValidateDestination('https://boards-api.greenhouse.io/v1/boards/acme/jobs', {
        dnsLookup: failingDns,
      }),
    ).rejects.toMatchObject({ ssrfCode: 'SSRF_DNS_RESOLUTION_FAILED' });

    const emptyDns: DnsLookupFn = async () => [];
    await expect(
      resolveAndValidateDestination('https://boards-api.greenhouse.io/v1/boards/acme/jobs', {
        dnsLookup: emptyDns,
      }),
    ).rejects.toMatchObject({ ssrfCode: 'SSRF_DNS_RESOLUTION_FAILED' });

    // Multi-record DNS containing a valid public IP AND a private IP must fail closed
    const mixedDns: DnsLookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await expect(
      resolveAndValidateDestination('https://boards-api.greenhouse.io/v1/boards/acme/jobs', {
        dnsLookup: mixedDns,
      }),
    ).rejects.toMatchObject({ ssrfCode: 'SSRF_BLOCKED_IP' });
  });

  it('pins the validated DNS IP to the actual Node socket lookup callback (prevents DNS rebinding TOCTOU)', async () => {
    let dnsCallCount = 0;
    // Simulates a rebinding attacker DNS server: 1st query returns public IP, 2nd query would return 127.0.0.1
    const rebindingDns: DnsLookupFn = async () => {
      dnsCallCount += 1;
      if (dnsCallCount === 1) {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      return [{ address: '127.0.0.1', family: 4 }];
    };

    const observedSocketConnections: Array<{
      servername?: string;
      resolvedAddress: string;
      resolvedFamily: number;
      resolvedAll?: unknown;
    }> = [];

    const mockNodeRequest: NodeHttpRequestFn = (_url, reqOpts, cb) => {
      // Invoke the socket `lookup` function passed to https.request — proving no second OS DNS lookup occurs
      const lookupFn = reqOpts.lookup as (
        hostname: string,
        opts: unknown,
        callback: (err: Error | null, addressOrList: unknown, family?: number) => void,
      ) => void;

      let singleIp = '';
      let singleFamily = 0;
      lookupFn('boards-api.greenhouse.io', {}, (_err, addr, fam) => {
        singleIp = String(addr);
        singleFamily = fam ?? 0;
      });

      let allList: unknown;
      lookupFn('boards-api.greenhouse.io', { all: true }, (_err, list) => {
        allList = list;
      });

      observedSocketConnections.push({
        servername: (reqOpts as https.RequestOptions).servername,
        resolvedAddress: singleIp,
        resolvedFamily: singleFamily,
        resolvedAll: allList,
      });

      const fakeReq = new EventEmitter() as unknown as http.ClientRequest;
      fakeReq.end = (() => {
        cb(
          makeMockNodeResponse({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jobs: [] }),
          }),
        );
        return fakeReq;
      }) as unknown as http.ClientRequest['end'];
      return fakeReq;
    };

    const client = new IngestionHttpClient({
      dnsLookup: rebindingDns,
      nodeRequestImpl: mockNodeRequest,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });

    const { data } = await client.fetchJson<{ jobs: unknown[] }>(
      'https://boards-api.greenhouse.io/v1/boards/acme/jobs',
    );
    expect(data.jobs).toEqual([]);
    expect(dnsCallCount).toBe(1);
    expect(observedSocketConnections).toEqual([
      {
        servername: 'boards-api.greenhouse.io',
        resolvedAddress: '93.184.216.34',
        resolvedFamily: 4,
        resolvedAll: [{ address: '93.184.216.34', family: 4 }],
      },
    ]);
  });
});

describe('M3.6.6.2 Section 4: Redirect validation & sensitive-header stripping', () => {
  const publicDns: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

  it('allows safe same-origin redirects and strips sensitive headers across approved cross-origin redirects', async () => {
    const seenRequests: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];

    const redirectFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const hdrs = Object.fromEntries(new Headers(init?.headers).entries());
      seenRequests.push({ url: String(url), headers: hdrs, redirect: init?.redirect });

      if (String(url) === 'https://api.example.com/start') {
        return new Response(null, {
          status: 302,
          headers: { Location: '/same-origin-hop' },
        });
      }
      if (String(url) === 'https://api.example.com/same-origin-hop') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://cdn.example.com/final.json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: redirectFetch,
      dnsLookup: publicDns,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });

    const { data, response } = await client.fetchJson<{ ok: boolean }>('https://api.example.com/start', {
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=secret-cookie',
        'X-API-Key': 'secret-api-key',
        'X-Custom-Trace': 'trace-123',
      },
      allowedHosts: ['api.example.com', 'cdn.example.com'],
    });

    expect(data.ok).toBe(true);
    expect(response.url).toBe('https://cdn.example.com/final.json');
    expect(seenRequests).toHaveLength(3);
    expect(seenRequests.every((r) => r.redirect === 'manual')).toBe(true);

    // Same-origin redirect keeps headers
    expect(seenRequests[1]?.headers.authorization).toBe('Bearer secret-token');
    expect(seenRequests[1]?.headers.cookie).toBe('sid=secret-cookie');

    // Cross-origin redirect strips Authorization, Cookie, and X-API-Key while preserving non-sensitive headers
    expect(seenRequests[2]?.headers.authorization).toBeUndefined();
    expect(seenRequests[2]?.headers.cookie).toBeUndefined();
    expect(seenRequests[2]?.headers['x-api-key']).toBeUndefined();
    expect(seenRequests[2]?.headers['x-custom-trace']).toBe('trace-123');
    expect(seenRequests[2]?.headers['user-agent']).toBeDefined();
  });

  it('blocks redirects to localhost, private IPv4/IPv6, metadata endpoints, HTTPS->HTTP downgrades, loops, and hop limits', async () => {
    const blockedTargets = [
      { target: 'https://localhost/admin', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://127.0.0.1/admin', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://10.0.0.1/internal', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://192.168.1.1/router', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://169.254.169.254/latest/meta-data/', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://[::1]/admin', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://[::ffff:169.254.169.254]/latest/meta-data/', expectedCode: 'SSRF_BLOCKED' },
      { target: 'https://[fd00:ec2::254]/latest/meta-data/', expectedCode: 'SSRF_BLOCKED' },
      { target: 'http://api.example.com/downgrade', expectedCode: 'REDIRECT_PROTOCOL_DOWNGRADE' },
    ];

    for (const { target, expectedCode } of blockedTargets) {
      const mockFetch = vi.fn(async (url: string | URL | Request) => {
        if (String(url) === 'https://api.example.com/start') {
          return new Response(null, { status: 302, headers: { Location: target } });
        }
        return new Response('should-never-reach', { status: 200 });
      }) as unknown as IngestionFetchLike;

      const client = new IngestionHttpClient({
        fetchImpl: mockFetch,
        dnsLookup: publicDns,
        maxRetries: 0,
        rateLimiter: makeFastLimiter(),
      });

      await expect(client.fetchText('https://api.example.com/start')).rejects.toMatchObject({
        code: expectedCode,
        retryable: false,
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }

    // Redirect loop detection (A -> B -> A)
    const loopFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith('/a')) {
        return new Response(null, { status: 302, headers: { Location: 'https://api.example.com/b' } });
      }
      return new Response(null, { status: 302, headers: { Location: 'https://api.example.com/a' } });
    }) as unknown as IngestionFetchLike;
    const loopClient = new IngestionHttpClient({
      fetchImpl: loopFetch,
      dnsLookup: publicDns,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });
    await expect(loopClient.fetchText('https://api.example.com/a')).rejects.toMatchObject({
      code: 'REDIRECT_LOOP',
    });

    // Redirect hop limit exceeded (> maxRedirects)
    let hop = 0;
    const endlessFetch = vi.fn(async () => {
      hop += 1;
      return new Response(null, {
        status: 302,
        headers: { Location: `https://api.example.com/hop-${hop}` },
      });
    }) as unknown as IngestionFetchLike;
    const limitedClient = new IngestionHttpClient({
      fetchImpl: endlessFetch,
      dnsLookup: publicDns,
      maxRedirects: 2,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });
    await expect(limitedClient.fetchText('https://api.example.com/hop-0')).rejects.toMatchObject({
      code: 'TOO_MANY_REDIRECTS',
    });
    expect(endlessFetch).toHaveBeenCalledTimes(3); // initial + 2 redirects followed, blocked on 3rd 302
  });

  it('blocks redirects whose resolved DNS turns out to be a private IP', async () => {
    const sneakyDns: DnsLookupFn = async (hostname) => {
      if (hostname === 'public.example.com') {
        return [{ address: '93.184.216.34', family: 4 }];
      }
      if (hostname === 'rebound.example.com') {
        return [{ address: '172.16.0.50', family: 4 }];
      }
      throw new Error('ENOTFOUND');
    };

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).startsWith('https://public.example.com')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://rebound.example.com/secret' },
        });
      }
      return new Response('should-never-connect', { status: 200 });
    }) as unknown as IngestionFetchLike;

    const client = new IngestionHttpClient({
      fetchImpl: mockFetch,
      dnsLookup: sneakyDns,
      maxRetries: 0,
      rateLimiter: makeFastLimiter(),
    });

    await expect(client.fetchText('https://public.example.com/feed')).rejects.toMatchObject({
      code: 'SSRF_BLOCKED',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('M3.6.6.2 Section 5: Cookie, CORS, and CSRF deployment compatibility', () => {
  it('accepts valid same-origin and same-site subdomain production deployments and rejects cross-site/insecure configs', () => {
    expect(areOriginsSameSite('https://app.example.com', 'https://app.example.com')).toBe(true);
    expect(areOriginsSameSite('https://app.example.com', 'https://api.example.com')).toBe(true);
    expect(areOriginsSameSite('http://localhost:3000', 'http://localhost:5001')).toBe(true);

    expect(areOriginsSameSite('https://app.vercel.app', 'https://api.onrender.com')).toBe(false);
    expect(areOriginsSameSite('https://app-a.onrender.com', 'https://api-b.onrender.com')).toBe(false);
    expect(areOriginsSameSite('https://app.example.com', 'http://api.example.com')).toBe(false);

    // Valid same-site production env passes
    const validProd = validateEnv(
      makeValidProdEnv({
        FRONTEND_URL: 'https://app.example.com',
        PUBLIC_BACKEND_URL: 'https://api.example.com',
        TRUSTED_PROXY_HOPS: '1',
      }),
    );
    expect(validProd.FRONTEND_URL).toBe('https://app.example.com');
    expect(validProd.PUBLIC_BACKEND_URL).toBe('https://api.example.com');
    expect(validProd.TRUSTED_PROXY_HOPS).toBe(1);

    // Rejects insecure http:// origin in production
    expect(() =>
      validateEnv(makeValidProdEnv({ FRONTEND_URL: 'http://app.example.com' })),
    ).toThrow(/https:\/\//i);

    // Rejects cross-site deployment incompatible with SameSite=Lax cookies
    expect(() =>
      validateEnv(
        makeValidProdEnv({
          FRONTEND_URL: 'https://scout.vercel.app',
          PUBLIC_BACKEND_URL: 'https://scout-api.onrender.com',
        }),
      ),
    ).toThrow(/Cross-site deployment detected/i);

    expect(() =>
      assertSameSiteDeploymentCompatibility('https://a.vercel.app', 'https://b.vercel.app'),
    ).toThrow(/Cross-site deployment detected/i);

    // Rejects wildcards, credentials, paths, query/hash in origins
    for (const badOrigin of [
      '*',
      'https://*.example.com',
      'https://user:pass@app.example.com',
      'https://app.example.com/subpath',
      'https://app.example.com?foo=bar',
      'ftp://app.example.com',
    ]) {
      expect(() => validateOriginUrl(badOrigin, { requireHttps: false })).toThrow();
      expect(() => createApp({ frontendUrl: badOrigin })).toThrow();
    }
  });

  it('enforces HttpOnly, Secure (in production), SameSite=Lax, exact CORS origin, and strict CSRF checks', async () => {
    expect(buildAuthCookieOptions(true)).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      path: '/',
    });
    expect(buildAuthCookieOptions(false)).toEqual({
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      path: '/',
    });

    const app = createApp({
      frontendUrl: 'https://app.example.com',
      publicBackendUrl: 'https://api.example.com',
      nodeEnv: 'production',
      trustedProxyHops: 1,
      jwtSecret: TEST_JWT_SECRET,
    });

    // Disallowed CORS origin does not receive Access-Control-Allow-Origin
    const disallowedCors = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example');
    expect(disallowedCors.status).toBe(200);
    expect(disallowedCors.headers['access-control-allow-origin']).toBeUndefined();

    // Approved origin receives exact Access-Control-Allow-Origin (never '*') + credentials=true
    const allowedCors = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://app.example.com');
    expect(allowedCors.status).toBe(200);
    expect(allowedCors.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(allowedCors.headers['access-control-allow-credentials']).toBe('true');

    // Cookie-authenticated state-changing request without Origin/Referer is still blocked with 403
    const missingOriginCsrf = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', ['aos_token=some-session-cookie']);
    expect(missingOriginCsrf.status).toBe(403);
    expect(missingOriginCsrf.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');
  });
});
