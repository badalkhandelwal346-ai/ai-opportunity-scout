import { BadRequestError } from './appError.js';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
  'vero_id',
  'yclid',
  'gh_src',
  'lever-source',
  'lever-origin',
  'trk',
  'ref_src',
]);

function isTrackingQueryParam(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower);
}

/**
 * Normalizes an opportunity application/source URL into a canonical HTTP/HTTPS representation:
 * - Rejects malformed URLs, embedded credentials, and non-HTTP(S) protocols.
 * - Lowercases protocol and hostname; removes default ports (:80 / :443).
 * - Strips URL fragments (#...).
 * - Removes known tracking/attribution parameters (utm_*, gh_src, lever-source, fbclid, etc.)
 *   while preserving meaningful job/application query parameters (such as gh_jid, ashby_jid, id).
 * - Sorts remaining query parameters deterministically.
 * - Trims a redundant trailing slash from non-root paths without altering path case.
 */
export function normalizeApplicationUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new BadRequestError('Application URL cannot be empty.', 'INVALID_URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadRequestError('Invalid application URL format.', 'INVALID_URL');
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new BadRequestError(
      'Application URL must use http:// or https:// protocol.',
      'UNSUPPORTED_URL_PROTOCOL',
    );
  }

  if (parsed.username || parsed.password) {
    throw new BadRequestError(
      'Application URL must not contain embedded credentials.',
      'INVALID_URL',
    );
  }

  // Strip fragment
  parsed.hash = '';

  // Remove default ports explicitly (URL also drops default ports on serialization)
  if (
    (parsed.protocol === 'http:' && parsed.port === '80') ||
    (parsed.protocol === 'https:' && parsed.port === '443')
  ) {
    parsed.port = '';
  }

  // Filter tracking parameters and sort meaningful ones deterministically
  const preservedParams = Array.from(parsed.searchParams.entries())
    .filter(([key]) => !isTrackingQueryParam(key))
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));

  const canonicalSearch = new URLSearchParams();
  for (const [key, value] of preservedParams) {
    canonicalSearch.append(key, value);
  }
  const searchString = canonicalSearch.toString();
  parsed.search = searchString.length > 0 ? `?${searchString}` : '';

  // Remove trailing slash for non-root paths (keep '/' for root)
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  }

  return parsed.toString();
}

export function tryNormalizeApplicationUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return null;
  }

  try {
    return normalizeApplicationUrl(rawUrl);
  } catch {
    return null;
  }
}

/**
 * Returns true when a normalized URL points to a specific path or query rather than a bare homepage.
 */
export function hasSpecificUrlPath(normalizedUrl: string): boolean {
  try {
    const parsed = new URL(normalizedUrl);
    return parsed.pathname !== '/' || parsed.search.length > 0;
  } catch {
    return false;
  }
}
