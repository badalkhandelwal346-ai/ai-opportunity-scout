import { afterEach, describe, expect, it, vi } from 'vitest';
import nextConfig, { resolveBackendRewriteOrigin } from '../next.config';
import { getApiBaseUrl } from '../src/lib/api';

describe('M4.6 / M4.7.2 Frontend Production Security & Proxy Config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('disables X-Powered-By header and configures essential security headers', async () => {
    expect(nextConfig.reactStrictMode).toBe(true);
    expect(nextConfig.poweredByHeader).toBe(false);

    const headerRules = await nextConfig.headers?.();
    expect(headerRules).toBeDefined();
    expect(headerRules?.length).toBeGreaterThanOrEqual(1);

    const catchAllRule = headerRules?.[0];
    expect(catchAllRule?.source).toBe('/(.*)');
    const headerMap = new Map(
      (catchAllRule?.headers ?? []).map((entry) => [entry.key, entry.value]),
    );

    expect(headerMap.get('X-Frame-Options')).toBe('DENY');
    expect(headerMap.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headerMap.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(headerMap.get('Permissions-Policy')).toBe(
      'camera=(), microphone=(), geolocation=()',
    );
  });

  it('enforces same-origin relative URLs in production even if NEXT_PUBLIC_API_URL is set, while preserving dev/test overrides', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://api.example.com///');
    expect(getApiBaseUrl()).toBe('');
    expect(getApiBaseUrl()).not.toContain('localhost');
    expect(getApiBaseUrl()).not.toContain('api.example.com');

    delete process.env.NEXT_PUBLIC_API_URL;
    expect(getApiBaseUrl()).toBe('');

    vi.stubEnv('NODE_ENV', 'development');
    expect(getApiBaseUrl()).toBe('http://localhost:5001');

    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://override.example.com/');
    expect(getApiBaseUrl()).toBe('https://override.example.com');

    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://127.0.0.1:5055///');
    expect(getApiBaseUrl()).toBe('http://127.0.0.1:5055');
  });

  it('requires valid HTTPS BACKEND_ORIGIN in production regardless of NEXT_PUBLIC_API_URL and configures /api/:path* rewrites', async () => {
    expect(
      resolveBackendRewriteOrigin({
        NODE_ENV: 'production',
        BACKEND_ORIGIN: 'https://api-staging.onrender.com/',
      }),
    ).toBe('https://api-staging.onrender.com');

    expect(
      resolveBackendRewriteOrigin({
        NODE_ENV: 'development',
        BACKEND_ORIGIN: 'http://localhost:5001',
      }),
    ).toBe('http://localhost:5001');

    expect(
      resolveBackendRewriteOrigin({
        NODE_ENV: 'development',
      }),
    ).toBeNull();

    // Production without BACKEND_ORIGIN must fail loudly even when NEXT_PUBLIC_API_URL is configured
    expect(() =>
      resolveBackendRewriteOrigin({
        NODE_ENV: 'production',
        NEXT_PUBLIC_API_URL: 'https://api.example.com',
      }),
    ).toThrow(/BACKEND_ORIGIN/);

    expect(() =>
      resolveBackendRewriteOrigin({
        NODE_ENV: 'production',
      }),
    ).toThrow(/BACKEND_ORIGIN/);

    vi.stubEnv('NODE_ENV', 'production');
    delete process.env.BACKEND_ORIGIN;
    await expect(nextConfig.rewrites?.()).rejects.toThrow(/BACKEND_ORIGIN/);

    // Malformed, non-HTTPS prod, wildcard, credential, path, query, fragment, and empty origins fail loudly
    for (const invalidOrigin of [
      '',
      '   ',
      'http://api-staging.onrender.com',
      'https://*.onrender.com',
      'https://user:pass@api-staging.onrender.com',
      'https://api-staging.onrender.com/api',
      'https://api-staging.onrender.com?x=1',
      'https://api-staging.onrender.com#hash',
      'ftp://api-staging.onrender.com',
      'not-a-url',
    ]) {
      expect(() =>
        resolveBackendRewriteOrigin({
          NODE_ENV: 'production',
          BACKEND_ORIGIN: invalidOrigin,
        }),
      ).toThrow();
    }

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('BACKEND_ORIGIN', 'https://api-staging.onrender.com');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://override-should-not-win.example.com');
    expect(await nextConfig.rewrites?.()).toEqual([
      {
        source: '/api/:path*',
        destination: 'https://api-staging.onrender.com/api/:path*',
      },
    ]);
    expect(getApiBaseUrl()).toBe('');

    vi.stubEnv('NODE_ENV', 'test');
    delete process.env.BACKEND_ORIGIN;
    expect(await nextConfig.rewrites?.()).toEqual([]);
  });
});
