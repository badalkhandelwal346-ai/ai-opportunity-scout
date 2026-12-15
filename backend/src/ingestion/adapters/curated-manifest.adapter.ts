import { z } from 'zod';
import { BadRequestError } from '../../utils/appError.js';
import { tryNormalizeApplicationUrl } from '../../utils/urlNormalize.js';
import {
  type CuratedOpportunityEntry,
  curatedOpportunityEntrySchema,
  curatedOpportunityManifestSchema,
  parseCuratedDate,
} from '../../validators/curatedManifest.validator.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../../validators/opportunity.validator.js';
import {
  DEFAULT_CURATED_MANIFEST_KEY,
  getRegisteredCuratedManifest,
} from '../manifests/index.js';
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  AdapterNormalizeOutcome,
  OpportunitySourceAdapter,
  SourceMetadata,
} from '../types.js';

export const curatedManifestSourceConfigSchema = z
  .object({
    manifestKey: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9][a-z0-9-]*$/, 'manifestKey must be a valid local registry key')
      .optional()
      .default(DEFAULT_CURATED_MANIFEST_KEY),
    maxEntries: z.number().int().min(1).max(500).optional().default(200),
    includeClosedOrExpired: z.boolean().optional().default(true),
  })
  .strict();

export type CuratedManifestSourceConfig = z.infer<typeof curatedManifestSourceConfigSchema>;

export type CuratedManifestLoader = (manifestKey: string) => unknown | Promise<unknown>;

export interface CuratedManifestAdapterOptions {
  manifestLoader?: CuratedManifestLoader;
}

export function resolveCuratedManifestSourceConfig(
  source: SourceMetadata,
): CuratedManifestSourceConfig {
  const parsed = curatedManifestSourceConfigSchema.safeParse(source.config ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new BadRequestError(
      `Invalid Curated Manifest source configuration for "${source.sourceKey}": ${message}`,
      'INVALID_CURATED_MANIFEST_CONFIG',
    );
  }
  return parsed.data;
}

function buildCompactRawPayload(
  entry: CuratedOpportunityEntry,
  manifestKey: string,
  description: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    source: 'curated-manifest',
    manifestKey,
    manifestId: entry.manifestId,
    programmeName: entry.programmeName,
    officialUrl: entry.officialUrl,
    applicationUrl: entry.applicationUrl,
    officialReferenceUrl: entry.officialReferenceUrl,
    applicationOpenDate: entry.applicationOpenDate,
    applicationDeadline: entry.applicationDeadline,
    programmeStartDate: entry.programmeStartDate,
    programmeEndDate: entry.programmeEndDate,
    status: entry.status,
    lastVerifiedAt: entry.lastVerifiedAt,
    descriptionExcerpt: description.slice(0, 800),
  };

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_RAW_PAYLOAD_BYTES) {
    delete payload.descriptionExcerpt;
  }
  return payload;
}

export class CuratedManifestAdapter implements OpportunitySourceAdapter<unknown> {
  readonly provider = 'CURATED_PROGRAM' as const;
  private readonly manifestLoader: CuratedManifestLoader;

  constructor(options: CuratedManifestAdapterOptions = {}) {
    this.manifestLoader = options.manifestLoader ?? getRegisteredCuratedManifest;
  }

  async fetchPublishedRecords(
    source: SourceMetadata,
    _ctx: AdapterExecutionContext,
  ): Promise<AdapterFetchResult<unknown>> {
    const config = resolveCuratedManifestSourceConfig(source);
    const rawManifest = await this.manifestLoader(config.manifestKey);

    if (rawManifest === null || rawManifest === undefined) {
      throw new BadRequestError(
        `Curated manifest "${config.manifestKey}" was not found in the local registry.`,
        'CURATED_MANIFEST_NOT_FOUND',
      );
    }

    // Validate the entire manifest upfront before ingesting any entries.
    const validatedManifest = curatedOpportunityManifestSchema.safeParse(rawManifest);
    if (!validatedManifest.success) {
      const details = validatedManifest.error.issues
        .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
        .join('; ');
      throw new BadRequestError(
        `Curated manifest "${config.manifestKey}" failed validation: ${details}`,
        'INVALID_CURATED_MANIFEST',
      );
    }

    const filteredEntries = validatedManifest.data.opportunities.filter((entry) => {
      if (!config.includeClosedOrExpired && (entry.status === 'CLOSED' || entry.status === 'EXPIRED')) {
        return false;
      }
      return true;
    });

    const truncated = filteredEntries.length > config.maxEntries;
    const bounded = truncated ? filteredEntries.slice(0, config.maxEntries) : filteredEntries;

    return {
      items: bounded.map((entry) => ({
        ...entry,
        __manifestKey: validatedManifest.data.manifestKey,
      })),
      completedCompletely: !truncated,
      fetchedCount: bounded.length,
      ...(truncated
        ? {
            warnings: [
              `Curated manifest "${config.manifestKey}" truncated at maxEntries (${config.maxEntries}).`,
            ],
          }
        : {}),
    };
  }

  extractExternalId(rawRecord: unknown): string | null {
    const parsed = curatedOpportunityEntrySchema.safeParse(stripInternalManifestKey(rawRecord));
    if (!parsed.success) {
      return null;
    }
    return `curated:${parsed.data.manifestId}`;
  }

  normalizeRecord(rawRecord: unknown, source: SourceMetadata): AdapterNormalizeOutcome {
    const config = resolveCuratedManifestSourceConfig(source);
    const internalManifestKey =
      rawRecord && typeof rawRecord === 'object' && '__manifestKey' in rawRecord
        ? String((rawRecord as { __manifestKey: unknown }).__manifestKey)
        : config.manifestKey;

    const parsed = curatedOpportunityEntrySchema.safeParse(stripInternalManifestKey(rawRecord));
    if (!parsed.success) {
      return {
        kind: 'invalid',
        reason: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'entry'}: ${i.message}`)
          .join('; '),
      };
    }

    const entry = parsed.data;
    const externalId = `curated:${entry.manifestId}`;

    const applicationUrl =
      tryNormalizeApplicationUrl(entry.applicationUrl) ??
      tryNormalizeApplicationUrl(entry.officialUrl);
    if (!applicationUrl) {
      return {
        kind: 'invalid',
        externalId,
        reason: 'Curated manifest entry lacks a valid HTTP(S) applicationUrl or officialUrl.',
      };
    }

    const sourceUrl =
      tryNormalizeApplicationUrl(entry.officialReferenceUrl) ??
      tryNormalizeApplicationUrl(entry.officialUrl) ??
      applicationUrl;

    const publishedAt = parseCuratedDate(entry.applicationOpenDate, 'start');
    const applicationDeadline = parseCuratedDate(entry.applicationDeadline, 'end');
    const lastVerifiedAt = parseCuratedDate(entry.lastVerifiedAt, 'start') ?? new Date();

    return {
      kind: 'opportunity',
      externalId,
      input: {
        sourceTitle: entry.title,
        sourceUrl,
        title: entry.title,
        organization: entry.organization,
        category: entry.category,
        description: entry.description,
        applicationUrl,
        countryCode: entry.countryCode,
        location: entry.location,
        workMode: entry.workMode,
        employmentType: null,
        eligibilityCriteria: entry.eligibilityCriteria,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline,
        sourceDeadlineText: entry.applicationDeadline,
        publishedAt,
        sourceUpdatedAt: lastVerifiedAt,
        lastVerifiedAt,
        status: entry.status,
        explicitClosureEvidence: entry.status === 'CLOSED',
        explicitReopenEvidence: entry.reopened && entry.status === 'OPEN',
        skills: entry.skills,
        rawPayload: buildCompactRawPayload(entry, internalManifestKey, entry.description),
      },
    };
  }
}

function stripInternalManifestKey(rawRecord: unknown): unknown {
  if (!rawRecord || typeof rawRecord !== 'object' || Array.isArray(rawRecord)) {
    return rawRecord;
  }
  const clone = { ...(rawRecord as Record<string, unknown>) };
  delete clone.__manifestKey;
  return clone;
}

export const curatedManifestAdapter = new CuratedManifestAdapter();
