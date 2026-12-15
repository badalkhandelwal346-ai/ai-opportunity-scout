import { describe, expect, it, vi } from 'vitest';
import {
  CuratedManifestAdapter,
  curatedManifestAdapter,
  curatedManifestSourceConfigSchema,
  resolveCuratedManifestSourceConfig,
} from '../src/ingestion/adapters/curated-manifest.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient } from '../src/ingestion/httpClient.js';
import {
  DEFAULT_CURATED_MANIFEST_KEY,
  DEFAULT_CURATED_PROGRAMMES_MANIFEST,
  getRegisteredCuratedManifest,
  listCuratedManifestKeys,
} from '../src/ingestion/manifests/index.js';
import {
  buildCuratedSourceDefinitionInput,
  CURATED_SOURCE_KEY,
  registerCuratedSource,
} from '../src/ingestion/registry/curated.source.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import {
  getOpportunityById,
  listOpportunities,
} from '../src/services/opportunity.service.js';
import {
  type CuratedOpportunityManifest,
  curatedOpportunityManifestSchema,
  isValidCuratedDateString,
  parseCuratedDate,
} from '../src/validators/curatedManifest.validator.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createCuratedSource(overrides: Partial<SourceMetadata> = {}): SourceMetadata {
  return {
    id: 'src_curated_1',
    sourceKey: CURATED_SOURCE_KEY,
    name: 'Curated India & International Fellowships',
    provider: 'CURATED_PROGRAM',
    baseUrl: null,
    boardUrl: null,
    pollIntervalMinutes: 1440,
    config: {
      manifestKey: DEFAULT_CURATED_MANIFEST_KEY,
      maxEntries: 200,
      includeClosedOrExpired: true,
    },
    ...overrides,
  };
}

function createNoopHttpClient(): IngestionHttpClient {
  return new IngestionHttpClient({
    fetchImpl: async () => {
      throw new Error('CuratedManifestAdapter must not make external HTTP calls');
    },
  });
}

describe('Curated opportunity manifest validation & controlled registry', () => {
  it('validates the default 11-programme curated manifest with conservative UNKNOWN status and no fabricated deadlines', () => {
    expect(listCuratedManifestKeys()).toContain(DEFAULT_CURATED_MANIFEST_KEY);
    const loaded = getRegisteredCuratedManifest(DEFAULT_CURATED_MANIFEST_KEY);
    expect(loaded).not.toBeNull();

    const parsed = curatedOpportunityManifestSchema.parse(loaded);
    expect(parsed.opportunities).toHaveLength(11);

    const programmeNames = parsed.opportunities.map((o) => o.programmeName);
    for (const expectedName of [
      'Outreachy',
      'Google Summer of Code (GSoC)',
      'Mitacs Globalink',
      'DAAD RISE',
      'Science Academies SRFP',
      'RBI Summer Placement',
      'PRS LAMP Fellowship',
      'NITI Aayog Internship',
      'TIFR VSRP',
      'JNCASR SRFP',
      'SBI Youth for India',
    ]) {
      expect(programmeNames).toContain(expectedName);
    }

    for (const entry of parsed.opportunities) {
      expect(entry.status).toBe('UNKNOWN');
      expect(entry.applicationOpenDate).toBeNull();
      expect(entry.applicationDeadline).toBeNull();
      expect(entry.programmeStartDate).toBeNull();
      expect(entry.programmeEndDate).toBeNull();
      expect(entry.officialReferenceUrl).toMatch(/^https:\/\//);
    }
  });

  it('rejects invalid dates, invalid date ranges, duplicate manifestIds, missing refs, and credential config keys', () => {
    expect(isValidCuratedDateString('2026-12-15')).toBe(true);
    expect(isValidCuratedDateString('2027-01-15T18:30:00+05:30')).toBe(true);
    expect(isValidCuratedDateString('2026-02-30')).toBe(false);
    expect(isValidCuratedDateString('2026-12-15T10:00:00')).toBe(false);

    expect(parseCuratedDate('2027-01-10', 'start')?.toISOString()).toBe('2027-01-10T00:00:00.000Z');
    expect(parseCuratedDate('2027-01-10', 'end')?.toISOString()).toBe('2027-01-10T23:59:59.000Z');

    const baseEntry = {
      manifestId: 'test-prog-1',
      programmeName: 'Test Prog',
      title: 'Test Fellowship',
      category: 'FELLOWSHIP' as const,
      description: 'Valid description.',
      officialUrl: 'https://example.org/prog',
      officialReferenceUrl: 'https://example.org/ref',
      status: 'OPEN' as const,
      lastVerifiedAt: '2026-12-15',
    };

    // Invalid application range: deadline before open date
    expect(() =>
      curatedOpportunityManifestSchema.parse({
        manifestVersion: '1',
        manifestKey: 'test-manifest',
        title: 'Test Manifest',
        updatedAt: '2026-12-15',
        opportunities: [
          {
            ...baseEntry,
            applicationOpenDate: '2027-02-15',
            applicationDeadline: '2027-02-01',
          },
        ],
      }),
    ).toThrow(/applicationDeadline/i);

    // Invalid programme range: end before start
    expect(() =>
      curatedOpportunityManifestSchema.parse({
        manifestVersion: '1',
        manifestKey: 'test-manifest',
        title: 'Test Manifest',
        updatedAt: '2026-12-15',
        opportunities: [
          {
            ...baseEntry,
            programmeStartDate: '2027-06-01',
            programmeEndDate: '2027-05-01',
          },
        ],
      }),
    ).toThrow(/programmeEndDate/i);

    // Duplicate manifestId rejected upfront
    expect(() =>
      curatedOpportunityManifestSchema.parse({
        manifestVersion: '1',
        manifestKey: 'test-manifest',
        title: 'Test Manifest',
        updatedAt: '2026-12-15',
        opportunities: [baseEntry, { ...baseEntry, title: 'Second Copy' }],
      }),
    ).toThrow(/Duplicate manifestId/i);

    // Source config rejects path traversal, arbitrary file paths, credentials, prototype keys, and unknown keys
    expect(() => curatedManifestSourceConfigSchema.parse({ manifestKey: '../secret' })).toThrow();
    expect(() => curatedManifestSourceConfigSchema.parse({ manifestKey: '__proto__' })).toThrow();
    expect(getRegisteredCuratedManifest('constructor')).toBeNull();
    expect(() =>
      curatedManifestSourceConfigSchema.parse({ filePath: '/etc/passwd' }),
    ).toThrow();
    expect(() => curatedManifestSourceConfigSchema.parse({ apiKey: 'secret' })).toThrow();
    expect(() => resolveCuratedManifestSourceConfig(createCuratedSource())).not.toThrow();
  });

  it('supports dry-run and idempotent curated source registration disabled by default', async () => {
    const validated = buildCuratedSourceDefinitionInput();
    expect(validated.definition.sourceKey).toBe('curated-programmes-v1');
    expect(validated.definition.provider).toBe('CURATED_PROGRAM');
    expect(validated.definition.enabled).toBe(false);

    const { client, getSources, getIngestionRuns, getOpportunities } = createInMemoryPrismaMock();
    const dry1 = await registerCuratedSource({ db: client, dryRun: true });
    expect(dry1.action).toBe('would_create');
    expect(getSources()).toHaveLength(0);

    const apply1 = await registerCuratedSource({ db: client, dryRun: false });
    expect(apply1.action).toBe('created');
    expect(apply1.source?.enabled).toBe(false);

    const apply2 = await registerCuratedSource({ db: client, dryRun: false });
    expect(apply2.action).toBe('updated');
    expect(apply2.source?.id).toBe(apply1.source?.id);
    expect(getSources()).toHaveLength(1);
    expect(getIngestionRuns()).toHaveLength(0);
    expect(getOpportunities()).toHaveLength(0);
  });
});

describe('CuratedManifestAdapter ingestion, upfront validation, idempotency & non-destructive updates', () => {
  it('ingests default curated manifest cleanly with stable source-scoped IDs and idempotent re-runs', async () => {
    const {
      client,
      getOpportunities,
      getOpportunitySourceRecords,
    } = createInMemoryPrismaMock();

    const reg = await registerCuratedSource({ db: client, dryRun: false });
    const sourceMeta = createCuratedSource({ id: reg.source!.id });
    const httpClient = createNoopHttpClient();

    const run1 = await executeSourceAdapter(
      curatedManifestAdapter,
      sourceMeta,
      { httpClient },
      { db: client },
    );
    expect(run1.status).toBe('SUCCESS');
    expect(run1.completedCompletely).toBe(true);
    expect(run1.fetchedCount).toBe(11);
    expect(run1.createdCount).toBe(11);
    expect(getOpportunities()).toHaveLength(11);
    expect(getOpportunitySourceRecords()).toHaveLength(11);

    const prsLamp = getOpportunities().find((o) =>
      o.title.includes('Legislative Assistants to Members of Parliament'),
    );
    expect(prsLamp).toBeDefined();
    expect(prsLamp?.category).toBe('FELLOWSHIP');
    expect(prsLamp?.countryCode).toBe('IN');
    expect(prsLamp?.status).toBe('UNKNOWN');
    expect(prsLamp?.statusReason).toBe('DISCOVERED_UNKNOWN');
    // Programme dates must never fabricate an application deadline
    expect(prsLamp?.applicationDeadline).toBeNull();

    const detail = await getOpportunityById(prsLamp!.id, client);
    expect(detail.sourceRecords[0]?.externalId).toBe('curated:prs-lamp-fellowship');
    expect(detail.sourceRecords[0]?.sourceUrl).toBe('https://prsindia.org/lamp');

    for (const sr of getOpportunitySourceRecords()) {
      expect(Buffer.byteLength(JSON.stringify(sr.rawPayload), 'utf8')).toBeLessThanOrEqual(
        MAX_RAW_PAYLOAD_BYTES,
      );
    }

    // Second run updates idempotently without duplicating opportunities
    const run2 = await executeSourceAdapter(
      curatedManifestAdapter,
      sourceMeta,
      { httpClient },
      { db: client },
    );
    expect(run2.status).toBe('SUCCESS');
    expect(run2.createdCount).toBe(0);
    expect(run2.updatedCount).toBe(11);
    expect(getOpportunities()).toHaveLength(11);
    expect(getOpportunitySourceRecords()).toHaveLength(11);
  });

  it('rejects corrupt manifest upfront before ingestion and respects maxEntries partial boundary', async () => {
    const { client, getOpportunities, getIngestionRuns } = createInMemoryPrismaMock();
    const reg = await registerCuratedSource({ db: client, dryRun: false });
    const sourceMeta = createCuratedSource({ id: reg.source!.id });
    const httpClient = createNoopHttpClient();

    const invalidAdapter = new CuratedManifestAdapter({
      manifestLoader: () => ({
        manifestVersion: '1',
        manifestKey: 'default-curated-programmes',
        title: 'Broken Manifest',
        updatedAt: '2026-12-15',
        opportunities: [
          {
            manifestId: 'valid-1',
            programmeName: 'P1',
            title: 'Valid Role',
            category: 'INTERNSHIP',
            description: 'Valid description.',
            officialUrl: 'https://example.org/1',
            officialReferenceUrl: 'https://example.org/ref-1',
            status: 'OPEN',
            lastVerifiedAt: '2026-12-15',
          },
          {
            manifestId: 'broken-bad-date',
            programmeName: 'P2',
            title: 'Broken Role',
            category: 'FELLOWSHIP',
            description: 'Broken date range.',
            officialUrl: 'https://example.org/2',
            officialReferenceUrl: 'https://example.org/ref-2',
            applicationOpenDate: '2027-03-01',
            applicationDeadline: '2027-02-01',
            status: 'OPEN',
            lastVerifiedAt: '2026-12-15',
          },
        ],
      }),
    });

    const failedRun = await executeSourceAdapter(
      invalidAdapter,
      sourceMeta,
      { httpClient },
      { db: client },
    );
    expect(failedRun.status).toBe('FAILED');
    expect(failedRun.completedCompletely).toBe(false);
    // Entire manifest rejected upfront -> 0 opportunities created!
    expect(getOpportunities()).toHaveLength(0);
    expect(getIngestionRuns()[0]?.status).toBe('FAILED');

    // maxEntries truncation marks run PARTIAL cleanly and skips missing-record reconciliation
    const truncatedRun = await executeSourceAdapter(
      curatedManifestAdapter,
      createCuratedSource({
        id: reg.source!.id,
        config: { manifestKey: DEFAULT_CURATED_MANIFEST_KEY, maxEntries: 3 },
      }),
      { httpClient },
      { db: client },
    );
    expect(truncatedRun.status).toBe('PARTIAL');
    expect(truncatedRun.completedCompletely).toBe(false);
    expect(truncatedRun.createdCount).toBe(3);
    expect(truncatedRun.markedMissingCount).toBe(0);
  });

  it('does not overwrite richer existing opportunity fields with empty manifest fields on re-sync', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-05T12:00:00.000Z'));

    const { client, getOpportunities, getOpportunitySkills } = createInMemoryPrismaMock();
    const reg = await registerCuratedSource({ db: client, dryRun: false });
    const sourceMeta = createCuratedSource({ id: reg.source!.id });
    const httpClient = createNoopHttpClient();

    let currentManifest: CuratedOpportunityManifest = {
      ...DEFAULT_CURATED_PROGRAMMES_MANIFEST,
      opportunities: [
        {
          manifestId: 'prs-lamp-fellowship',
          programmeName: 'PRS LAMP Fellowship',
          title: 'Legislative Assistants to Members of Parliament (LAMP) Fellowship',
          category: 'FELLOWSHIP',
          description: 'Detailed fellowship description.',
          organization: 'PRS Legislative Research',
          officialUrl: 'https://prsindia.org/lamp',
          applicationUrl: 'https://prsindia.org/lamp',
          officialReferenceUrl: 'https://prsindia.org/lamp',
          countryCode: 'IN',
          location: 'New Delhi, India',
          workMode: 'ONSITE',
          eligibilityCriteria: 'Indian citizens <= 25 years holding a Bachelor degree.',
          skills: ['Public Policy', 'Legislative Research'],
          applicationOpenDate: '2027-01-01',
          applicationDeadline: '2027-01-25',
          programmeStartDate: '2027-06-15',
          programmeEndDate: '2028-05-15',
          status: 'UNKNOWN',
          lastVerifiedAt: '2027-01-05',
          reopened: false,
        },
      ],
    };

    const dynamicAdapter = new CuratedManifestAdapter({
      manifestLoader: () => currentManifest,
    });

    const firstRun = await executeSourceAdapter(
      dynamicAdapter,
      sourceMeta,
      { httpClient },
      { db: client },
    );
    expect(firstRun.status).toBe('SUCCESS');
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunitySkills()).toHaveLength(2);

    // Subsequent sparser manifest update omits optional fields & skills while reopening/updating description
    currentManifest = {
      ...currentManifest,
      opportunities: [
        {
          manifestId: 'prs-lamp-fellowship',
          programmeName: 'PRS LAMP Fellowship',
          title: 'Legislative Assistants to Members of Parliament (LAMP) Fellowship',
          category: 'UNKNOWN',
          description: 'Updated concise programme summary for 2027-28 cycle.',
          organization: null,
          officialUrl: 'https://prsindia.org/lamp',
          applicationUrl: null,
          officialReferenceUrl: 'https://prsindia.org/lamp',
          countryCode: 'UNKNOWN',
          location: null,
          workMode: 'UNKNOWN',
          eligibilityCriteria: null,
          skills: [],
          applicationOpenDate: null,
          applicationDeadline: null,
          programmeStartDate: null,
          programmeEndDate: null,
          status: 'OPEN',
          lastVerifiedAt: '2027-01-06',
          reopened: true,
        },
      ],
    };

    const secondRun = await executeSourceAdapter(
      dynamicAdapter,
      sourceMeta,
      { httpClient },
      { db: client },
    );
    expect(secondRun.status).toBe('SUCCESS');
    expect(secondRun.updatedCount).toBe(1);

    const preserved = (await listOpportunities({}, client)).items[0]!;
    expect(preserved.description).toBe('Updated concise programme summary for 2027-28 cycle.');
    expect(preserved.category).toBe('FELLOWSHIP');
    expect(preserved.organization).toBe('PRS Legislative Research');
    expect(preserved.countryCode).toBe('IN');
    expect(preserved.location).toBe('New Delhi, India');
    expect(preserved.workMode).toBe('ONSITE');
    expect(preserved.eligibilityCriteria).toBe(
      'Indian citizens <= 25 years holding a Bachelor degree.',
    );
    expect(preserved.applicationDeadline?.toISOString()).toBe('2027-01-25T23:59:59.000Z');
    expect(preserved.publishedAt?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(preserved.status).toBe('OPEN');
    expect(preserved.skills.map((s) => s.name)).toEqual(['Legislative Research', 'Public Policy']);

    vi.useRealTimers();
  });
});
