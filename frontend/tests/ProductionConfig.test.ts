import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';
import { getApiBaseUrl } from '../src/lib/api';

describe('M4.6 Frontend Production Security & Config', () => {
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

  it('normalizes NEXT_PUBLIC_API_URL without exposing private server credentials', () => {
    const previous = process.env.NEXT_PUBLIC_API_URL;
    try {
      process.env.NEXT_PUBLIC_API_URL = 'https://api.example.com/';
      expect(getApiBaseUrl()).toBe('https://api.example.com');
    } finally {
      if (previous === undefined) {
        delete process.env.NEXT_PUBLIC_API_URL;
      } else {
        process.env.NEXT_PUBLIC_API_URL = previous;
      }
    }
  });
});
