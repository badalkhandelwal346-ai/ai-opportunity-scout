import { createHash } from 'node:crypto';
import { hasSpecificUrlPath, tryNormalizeApplicationUrl } from './urlNormalize.js';

export type HashFunction = (input: string) => string;

export interface DedupeKeyInput {
  sourceKey: string;
  externalId: string;
  title: string;
  organization?: string | null;
  applicationUrl?: string | null;
}

export interface DedupeKeyResult {
  dedupeKey: string;
  strategy: 'CANONICAL_URL' | 'SOURCE_SCOPED_FALLBACK';
  canonicalApplicationUrl: string | null;
}

export function defaultSha256Hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizeComparisonText(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes a stable deduplication key for an incoming opportunity.
 *
 * Strategy:
 * 1. Never dedupe on `title` alone.
 * 2. When a valid, specific non-root `canonicalApplicationUrl` exists, prefer URL-based identity
 *    so the same opportunity discovered across multiple sources maps cleanly to one record
 *    (even if tracking parameters differ).
 * 3. When the URL is missing, malformed, or points to a bare homepage (`/`), the identity is
 *    ambiguous across postings/sources — keep it source-scoped (`sourceKey + externalId`) so
 *    distinct opportunities are never silently merged.
 */
export function computeOpportunityDedupeKey(
  input: DedupeKeyInput,
  hashFn: HashFunction = defaultSha256Hash,
): DedupeKeyResult {
  const canonicalUrl = tryNormalizeApplicationUrl(input.applicationUrl);

  if (canonicalUrl && hasSpecificUrlPath(canonicalUrl)) {
    return {
      dedupeKey: `url:${hashFn(canonicalUrl)}`,
      strategy: 'CANONICAL_URL',
      canonicalApplicationUrl: canonicalUrl,
    };
  }

  const normalizedOrg = normalizeComparisonText(input.organization);
  const normalizedTitle = normalizeComparisonText(input.title);
  const sourcePayload = [
    input.sourceKey.trim().toLowerCase(),
    input.externalId.trim(),
    normalizedOrg,
    normalizedTitle,
  ].join('|');

  return {
    dedupeKey: `src:${hashFn(sourcePayload)}`,
    strategy: 'SOURCE_SCOPED_FALLBACK',
    canonicalApplicationUrl: canonicalUrl,
  };
}

export interface CompatibilityCheckTarget {
  title: string;
  organization: string | null;
  canonicalApplicationUrl: string;
}

/**
 * Verifies that an incoming record is genuinely compatible with an existing canonical record
 * before merging on a matching `dedupeKey`. Protects against accidental hash collisions
 * or two distinct employers reusing an identical URL path.
 */
export function areOpportunitiesCompatible(
  existing: CompatibilityCheckTarget,
  incoming: CompatibilityCheckTarget,
): boolean {
  if (existing.canonicalApplicationUrl !== incoming.canonicalApplicationUrl) {
    return false;
  }

  const existingOrg = normalizeComparisonText(existing.organization);
  const incomingOrg = normalizeComparisonText(incoming.organization);

  if (existingOrg && incomingOrg && existingOrg !== incomingOrg) {
    return false;
  }

  const existingTitle = normalizeComparisonText(existing.title);
  const incomingTitle = normalizeComparisonText(incoming.title);
  if (existingTitle && incomingTitle && existingTitle !== incomingTitle) {
    // Allow minor punctuation/spacing differences (already stripped by normalizeComparisonText),
    // but refuse to merge completely different role titles if URL was collided or reused.
    const existingTokens = new Set(existingTitle.split(' '));
    const incomingTokens = new Set(incomingTitle.split(' '));
    let overlap = 0;
    for (const token of existingTokens) {
      if (incomingTokens.has(token)) overlap += 1;
    }
    const minSize = Math.min(existingTokens.size, incomingTokens.size);
    if (minSize > 0 && overlap / minSize < 0.5) {
      return false;
    }
  }

  return true;
}

/**
 * Produces a deterministic disambiguated dedupeKey when an unexpected hash/URL collision
 * occurs between two incompatible opportunities.
 */
export function buildCollisionFallbackDedupeKey(
  sourceKey: string,
  externalId: string,
  organization: string | null,
  hashFn: HashFunction = defaultSha256Hash,
): string {
  const payload = [
    sourceKey.trim().toLowerCase(),
    externalId.trim(),
    normalizeComparisonText(organization),
  ].join('|');
  return `col:${hashFn(payload)}`;
}
