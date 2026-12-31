import type { NextConfig } from 'next';

const SECURITY_HEADERS = [
  {
    key: 'X-Frame-Options',
    value: 'DENY',
  },
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=()',
  },
];

/**
 * Resolves and validates the server-side `BACKEND_ORIGIN` used for Vercel same-origin `/api/*` rewrites.
 *
 * - Production builds (`NODE_ENV === 'production'`) unconditionally require a valid `https://`
 *   `BACKEND_ORIGIN` (without wildcards, credentials, paths, query strings, or fragments).
 *   `NEXT_PUBLIC_API_URL` cannot bypass or replace `BACKEND_ORIGIN` in production.
 * - Development and test runs allow `http://` local origins and omit rewrites cleanly when unset.
 */
export function resolveBackendRewriteOrigin(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const isProduction = env.NODE_ENV === 'production';
  const rawOrigin = env.BACKEND_ORIGIN;

  if (rawOrigin === undefined) {
    if (isProduction) {
      throw new Error(
        'BACKEND_ORIGIN must be configured with a valid https:// origin in production so /api/* rewrites route safely (NEXT_PUBLIC_API_URL cannot bypass BACKEND_ORIGIN in production).',
      );
    }
    return null;
  }

  if (typeof rawOrigin !== 'string' || rawOrigin.trim().length === 0) {
    throw new Error('BACKEND_ORIGIN must be a non-empty valid origin URL when set.');
  }

  const trimmed = rawOrigin.trim();
  if (trimmed.includes('*')) {
    throw new Error('BACKEND_ORIGIN must not contain wildcard characters ("*").');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('BACKEND_ORIGIN must be a valid URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('BACKEND_ORIGIN must use http:// or https:// protocol.');
  }

  if (isProduction && parsed.protocol !== 'https:') {
    throw new Error('BACKEND_ORIGIN must use https:// in production.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('BACKEND_ORIGIN must not contain embedded URL credentials.');
  }

  if (parsed.search || parsed.hash) {
    throw new Error('BACKEND_ORIGIN must not contain query parameters or URL fragments.');
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('BACKEND_ORIGIN must be an origin URL without a path component.');
  }

  return parsed.origin;
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: SECURITY_HEADERS,
      },
    ];
  },
  async rewrites() {
    const backendOrigin = resolveBackendRewriteOrigin(process.env);
    if (!backendOrigin) {
      return [];
    }
    return [
      {
        source: '/api/:path*',
        destination: `${backendOrigin}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
