import net from 'node:net';

export const MAX_TRUSTED_PROXY_HOPS = 5;

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'co.in',
  'org.in',
  'ac.in',
  'gov.in',
  'edu.in',
  'com.au',
  'net.au',
  'org.au',
  'edu.au',
  'co.jp',
  'or.jp',
  'ac.jp',
  'com.br',
  'co.za',
  'vercel.app',
  'onrender.com',
  'herokuapp.com',
  'netlify.app',
  'pages.dev',
  'fly.dev',
  'github.io',
  'workers.dev',
  'run.app',
  'appspot.com',
  'railway.app',
  'up.railway.app',
  'azurewebsites.net',
  'cloudfront.net',
]);

/**
 * Parses and bounds `TRUSTED_PROXY_HOPS` strictly.
 *
 * - `undefined` / `null` resolves to `0` (`trust proxy` disabled).
 * - Non-integer, negative, boolean (`true`/`false`), CIDR/string, or `> MAX_TRUSTED_PROXY_HOPS`
 *   configurations are rejected fail-closed so `trust proxy` can never be enabled blindly.
 */
export function resolveTrustedProxyHops(
  rawValue: number | string | undefined | null,
): number {
  if (rawValue === undefined || rawValue === null) {
    return 0;
  }

  if (typeof rawValue === 'number') {
    if (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > MAX_TRUSTED_PROXY_HOPS) {
      throw new Error(
        `TRUSTED_PROXY_HOPS must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}.`,
      );
    }
    return rawValue;
  }

  if (typeof rawValue !== 'string') {
    throw new Error(
      `TRUSTED_PROXY_HOPS must be an integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}.`,
    );
  }

  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid TRUSTED_PROXY_HOPS value "${trimmed}": must be a non-negative integer between 0 and ${MAX_TRUSTED_PROXY_HOPS}.`,
    );
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_TRUSTED_PROXY_HOPS) {
    throw new Error(
      `TRUSTED_PROXY_HOPS must be between 0 and ${MAX_TRUSTED_PROXY_HOPS} (received ${parsed}).`,
    );
  }

  return parsed;
}

export interface ValidateOriginOptions {
  name?: string;
  requireHttps?: boolean;
}

/**
 * Validates and normalizes an explicit browser origin (no wildcards, credentials, paths, query, or hash).
 */
export function validateOriginUrl(
  rawValue: string | undefined | null,
  options: ValidateOriginOptions = {},
): string {
  const fieldName = options.name ?? 'Origin URL';
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new Error(`${fieldName} must be a non-empty valid origin URL.`);
  }

  const trimmed = rawValue.trim();
  if (trimmed === '*' || trimmed.includes('*')) {
    throw new Error(`${fieldName} must not contain wildcard origins ("*").`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${fieldName} must be a valid URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${fieldName} must use http:// or https:// protocol.`);
  }

  if (options.requireHttps && parsed.protocol !== 'https:') {
    throw new Error(
      `${fieldName} must use https:// in production so HttpOnly Secure cookies and CSRF Origin validation operate safely.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${fieldName} must not contain embedded credentials.`);
  }

  if (parsed.search || parsed.hash) {
    throw new Error(`${fieldName} must not contain query parameters or URL fragments.`);
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`${fieldName} must specify an origin without a path component.`);
  }

  return parsed.origin;
}

/**
 * Derives a conservative registrable site identifier (eTLD+1) for same-site cookie compatibility checks.
 * Treats IP literals as distinct unless identical, and honors common multi-label/PaaS public suffixes.
 */
export function extractRegistrableSite(rawHostname: string): string {
  const hostname = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) return '';

  if (net.isIP(hostname) !== 0) {
    return hostname;
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return 'localhost';
  }

  const labels = hostname.split('.').filter(Boolean);
  if (labels.length <= 2) {
    return labels.join('.');
  }

  const lastTwo = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return `${labels[labels.length - 3]}.${lastTwo}`;
  }

  return lastTwo;
}

/**
 * Returns true if two URLs/origins are same-site for `SameSite=Lax` cookies (matching scheme and registrable site).
 * Note: `https://` and `http://` of the same host are treated as schemeful cross-site per modern browser behavior.
 */
export function areOriginsSameSite(originA: string, originB: string): boolean {
  const a = new URL(originA);
  const b = new URL(originB);

  if (a.protocol !== b.protocol) {
    return false;
  }

  const siteA = extractRegistrableSite(a.hostname);
  const siteB = extractRegistrableSite(b.hostname);
  return siteA.length > 0 && siteA === siteB;
}

/**
 * Enforces that frontend and backend public origins share the same site (`SameSite=Lax` compatible).
 */
export function assertSameSiteDeploymentCompatibility(
  frontendOrigin: string,
  backendOrigin: string,
): void {
  if (!areOriginsSameSite(frontendOrigin, backendOrigin)) {
    throw new Error(
      `Cross-site deployment detected (${frontendOrigin} vs ${backendOrigin}): SameSite=Lax HttpOnly authentication cookies require frontend and backend to be same-origin or same-site subdomains sharing a registrable parent domain.`,
    );
  }
}
