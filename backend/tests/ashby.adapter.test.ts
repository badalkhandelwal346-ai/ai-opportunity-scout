import { describe, expect, it, vi } from 'vitest';
import {
  AshbyAdapter,
  ashbyAdapter,
  ashbySourceConfigSchema,
  buildAshbyJobsUrl,
  extractAshbyPlainText,
  resolveAshbySourceConfig,
} from '../src/ingestion/adapters/ashby.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import { createOrUpdateSourceDefinition, getOpportunityById, listOpportunities } from '../src/services/opportunity.service.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createAshbySource(overrides: Partial<SourceMetadata> = {}): SourceMetadata {
  return {
    id: 'src_ashby_1',
    sourceKey: 'ashby-acme',
    name: 'Acme AI',
    provider: 'ASHBY',
    baseUrl: null,
    boardUrl: 'https://jobs.ashbyhq.com/acme-ai',
    pollIntervalMinutes: 360,
    config: {
      boardName: 'acme-ai',
      organizationName: 'Acme AI',
      includeOtherRoles: false,
      includeCompensation: false,
    },
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function createFastHttpClient(fetchImpl: IngestionFetchLike): IngestionHttpClient {
  return new IngestionHttpClient({
    fetchImpl,
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { minDelayMs: 0, maxConcurrent: 4 },
      sleep: async () => {},
    }),
    sleep: async () => {},
    baseBackoffMs: 5,
    maxBackoffMs: 20,
    random: () => 0.5,
  });
}

describe('Ashby source configuration and URL validation', () => {
  it('validates minimal and full Ashby configurations strictly', () => {
    const minimal = ashbySourceConfigSchema.parse({ boardName: 'notion' });
    expect(minimal).toEqual({
      boardName: 'notion',
      includeOtherRoles: false,
      includeCompensation: false,
      maxDescriptionLength: 16000,
    });

    const full = ashbySourceConfigSchema.parse({
      boardName: 'acme_ai.labs',
      organizationName: 'Acme AI Labs',
      defaultCountryCode: 'in',
      includeOtherRoles: true,
      includeCompensation: true,
      maxDescriptionLength: 8000,
    });
    expect(full).toEqual({
      boardName: 'acme_ai.labs',
      organizationName: 'Acme AI Labs',
      defaultCountryCode: 'IN',
      includeOtherRoles: true,
      includeCompensation: true,
      maxDescriptionLength: 8000,
    });
  });

  it('rejects invalid slugs, unknown properties, and credential-like config keys', async () => {
    expect(() => ashbySourceConfigSchema.parse({})).toThrow();
    expect(() => ashbySourceConfigSchema.parse({ boardName: 'bad/slug' })).toThrow();
    expect(() => ashbySourceConfigSchema.parse({ boardName: 'bad?slug=1' })).toThrow();
    expect(() =>
      ashbySourceConfigSchema.parse({ boardName: 'acme', apiKey: 'secret-value' }),
    ).toThrow();
    expect(() =>
      ashbySourceConfigSchema.parse({ boardName: 'acme', token: 'secret-token' }),
    ).toThrow();
    expect(() =>
      ashbySourceConfigSchema.parse({ boardName: 'acme', unexpectedField: true }),
    ).toThrow();

    const { client } = createInMemoryPrismaMock();
    const persistedSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-acme',
        name: 'Acme AI',
        provider: 'ASHBY',
        boardUrl: 'https://jobs.ashbyhq.com/acme-ai',
        config: {
          boardName: 'acme-ai',
          includeOtherRoles: false,
          includeCompensation: false,
        },
      },
      client,
    );

    expect(persistedSource.provider).toBe('ASHBY');
    expect(
      resolveAshbySourceConfig({
        id: persistedSource.id,
        sourceKey: persistedSource.sourceKey,
        name: persistedSource.name,
        provider: persistedSource.provider,
        baseUrl: persistedSource.baseUrl,
        boardUrl: persistedSource.boardUrl,
        pollIntervalMinutes: persistedSource.pollIntervalMinutes,
        config: persistedSource.config as Record<string, unknown>,
      }).boardName,
    ).toBe('acme-ai');
  });

  it('builds official Ashby public URLs and rejects untrusted hosts or protocols', () => {
    const defaultConfig = ashbySourceConfigSchema.parse({ boardName: 'acme-ai' });
    expect(buildAshbyJobsUrl(defaultConfig)).toBe(
      'https://api.ashbyhq.com/posting-api/job-board/acme-ai',
    );
    expect(buildAshbyJobsUrl(defaultConfig, 'https://api.ashbyhq.com/posting-api/job-board/')).toBe(
      'https://api.ashbyhq.com/posting-api/job-board/acme-ai',
    );

    const compConfig = ashbySourceConfigSchema.parse({
      boardName: 'acme-ai',
      includeCompensation: true,
    });
    expect(buildAshbyJobsUrl(compConfig)).toBe(
      'https://api.ashbyhq.com/posting-api/job-board/acme-ai?includeCompensation=true',
    );

    expect(() => buildAshbyJobsUrl(defaultConfig, 'http://api.ashbyhq.com')).toThrow(
      /HTTPS protocol/i,
    );
    expect(() => buildAshbyJobsUrl(defaultConfig, 'https://evil.example.com')).toThrow(
      /api\.ashbyhq\.com/i,
    );
    expect(() => buildAshbyJobsUrl(defaultConfig, 'https://api.ashbyhq.com:8443')).toThrow(
      /custom ports/i,
    );
    expect(() => buildAshbyJobsUrl(defaultConfig, 'https://api.ashbyhq.com/jobPosting.list')).toThrow(
      /\/posting-api\/job-board/i,
    );
  });
});

describe('extractAshbyPlainText', () => {
  it('sanitizes HTML tags, script/style elements, and entities into readable plain text', () => {
    const raw =
      '<style>.hidden{display:none}</style><script>alert(1)</script>' +
      '<h2>Role Overview</h2><p>Work on &lt;strong&gt;AI&lt;/strong&gt; &amp; ML systems.</p>' +
      '<ul><li>Build pipelines</li><li>Ship production code</li></ul>' +
      '&lt;script&gt;steal()&lt;/script&gt;';

    const plain = extractAshbyPlainText(raw);
    expect(plain).toContain('Role Overview');
    expect(plain).toContain('Work on AI & ML systems.');
    expect(plain).toContain('- Build pipelines');
    expect(plain).toContain('- Ship production code');
    expect(plain).not.toContain('alert(1)');
    expect(plain).not.toContain('display:none');
    expect(plain).not.toContain('steal()');
    expect(plain).not.toContain('<h2>');
  });
});

describe('AshbyAdapter fetch, normalization, classification, and persistence', () => {
  it('fetches, normalizes, deduplicates, and persists listed internship and fellowship postings', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords, getIngestionRuns } =
      createInMemoryPrismaMock();

    const fetchMock = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({
        apiVersion: '1',
        jobs: [
          {
            id: 'job-intern-1',
            title: 'Software Engineering Intern',
            location: 'Bengaluru, India',
            secondaryLocations: [
              {
                location: 'Remote - India',
                address: { addressLocality: 'Mumbai', addressCountry: 'IN' },
              },
            ],
            department: 'Engineering',
            team: 'Platform',
            isListed: true,
            isRemote: false,
            workplaceType: 'Hybrid',
            descriptionPlain: 'Join our Bengaluru platform engineering team as an intern.',
            descriptionHtml: '<p>Ignored because plain text is present</p>',
            publishedAt: '2026-09-01T10:00:00.000+00:00',
            employmentType: 'Intern',
            address: {
              postalAddress: {
                addressLocality: 'Bengaluru',
                addressRegion: 'Karnataka',
                addressCountry: 'India',
              },
            },
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-intern-1?utm_source=linkedin',
            applyUrl: 'https://jobs.ashbyhq.com/acme-ai/job-intern-1/application?utm_medium=social',
          },
          {
            id: 'job-fellow-2',
            title: 'AI Safety Research Fellow',
            location: 'Houston, TX',
            department: 'Research',
            team: 'Alignment',
            isListed: true,
            isRemote: true,
            workplaceType: 'Remote',
            descriptionHtml: '<p>Six-month fellowship researching alignment evaluation.</p>',
            publishedAt: '2026-09-02T12:30:00Z',
            employmentType: 'FullTime',
            address: {
              postalAddress: {
                addressLocality: 'Houston',
                addressRegion: 'Texas',
                addressCountry: 'USA',
              },
            },
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-fellow-2',
            applyUrl: 'https://jobs.ashbyhq.com/acme-ai/job-fellow-2/apply',
          },
          {
            id: 'job-unlisted-3',
            title: 'Unlisted ML Intern',
            isListed: false,
            workplaceType: 'Remote',
            descriptionPlain: 'Should stay private/filtered.',
            employmentType: 'Intern',
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-unlisted-3',
            applyUrl: 'https://jobs.ashbyhq.com/acme-ai/job-unlisted-3/apply',
          },
          {
            id: 'job-regular-4',
            title: 'Associate Product Manager',
            isListed: true,
            workplaceType: 'OnSite',
            descriptionPlain: 'Full-time associate role, not an internship.',
            employmentType: 'FullTime',
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-regular-4',
          },
          {
            id: 'job-grad-5',
            title: 'Graduate Software Engineer',
            isListed: true,
            workplaceType: 'OnSite',
            descriptionPlain: 'Entry level full-time graduate role.',
            employmentType: 'FullTime',
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-grad-5',
          },
          {
            id: 'job-internal-6',
            title: 'Internal Developer Tools Engineer',
            isListed: true,
            workplaceType: 'Remote',
            descriptionPlain: 'Must not trigger intern substring match.',
            employmentType: 'FullTime',
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-internal-6',
          },
          {
            id: 'job-resident-7',
            title: 'ML Research Resident',
            isListed: true,
            isRemote: true,
            descriptionPlain: 'Early-career research residency without explicit intern label.',
            publishedAt: '2026-09-03T00:00:00Z',
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/job-resident-7',
          },
        ],
      }),
    );

    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-acme',
        name: 'Acme AI',
        provider: 'ASHBY',
        boardUrl: 'https://jobs.ashbyhq.com/acme-ai',
        config: {
          boardName: 'acme-ai',
          organizationName: 'Acme AI',
          includeOtherRoles: false,
          includeCompensation: false,
        },
      },
      client,
    );

    const sourceMeta = createAshbySource({ id: sourceRow.id });
    const httpClient = createFastHttpClient(fetchMock);
    const summary = await executeSourceAdapter(ashbyAdapter, sourceMeta, { httpClient }, { db: client });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://api.ashbyhq.com/posting-api/job-board/acme-ai',
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(7);
    expect(summary.createdCount).toBe(3);
    expect(summary.skippedCount).toBe(4);
    expect(summary.failedCount).toBe(0);

    const persisted = getOpportunities();
    expect(persisted).toHaveLength(3);

    const listed = await listOpportunities({ status: 'OPEN' }, client);
    expect(listed.total).toBe(3);

    const intern = persisted.find((o) => o.title === 'Software Engineering Intern');
    expect(intern).toBeDefined();
    expect(intern?.category).toBe('INTERNSHIP');
    expect(intern?.countryCode).toBe('IN');
    expect(intern?.workMode).toBe('HYBRID');
    expect(intern?.employmentType).toBe('Intern');
    expect(intern?.applicationUrl).toBe('https://jobs.ashbyhq.com/acme-ai/job-intern-1/application');
    expect(intern?.eligibilityCriteria).toBeNull();
    expect(intern?.degreeRequirements).toEqual([]);
    expect(intern?.graduationYears).toEqual([]);
    expect(intern?.applicationDeadline).toBeNull();

    const fellow = persisted.find((o) => o.title === 'AI Safety Research Fellow');
    expect(fellow?.category).toBe('FELLOWSHIP');
    expect(fellow?.countryCode).toBe('US');
    expect(fellow?.workMode).toBe('REMOTE');
    expect(fellow?.description).toBe('Six-month fellowship researching alignment evaluation.');

    const resident = persisted.find((o) => o.title === 'ML Research Resident');
    expect(resident?.category).toBe('UNKNOWN');
    expect(resident?.workMode).toBe('REMOTE');
    expect(resident?.countryCode).toBe('UNKNOWN');

    const detailedIntern = await getOpportunityById(intern!.id, client);
    expect(detailedIntern.sourceRecords).toHaveLength(1);
    expect(detailedIntern.sourceRecords[0]?.externalId).toBe('job-intern-1');
    expect(detailedIntern.sourceRecords[0]?.sourceUrl).toBe(
      'https://jobs.ashbyhq.com/acme-ai/job-intern-1',
    );

    expect(getOpportunitySourceRecords()).toHaveLength(3);
    expect(getIngestionRuns()[0]?.completedCompletely).toBe(true);
  });

  it('handles empty boards cleanly as complete runs without inventing records', async () => {
    const { client, getOpportunities, getIngestionRuns } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-empty',
        name: 'Empty Org',
        provider: 'ASHBY',
        config: { boardName: 'empty-org' },
      },
      client,
    );

    const fetchMock = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({ apiVersion: '1', jobs: [] }),
    );
    const summary = await executeSourceAdapter(
      ashbyAdapter,
      createAshbySource({ id: sourceRow.id, sourceKey: 'ashby-empty', name: 'Empty Org', config: { boardName: 'empty-org' } }),
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(0);
    expect(getOpportunities()).toHaveLength(0);
    expect(getIngestionRuns()[0]?.status).toBe('SUCCESS');
  });

  it('rejects malformed response envelopes (arbitrary arrays or missing jobs array) safely', async () => {
    const { client, getIngestionRuns } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-bad-envelope',
        name: 'Bad Envelope',
        provider: 'ASHBY',
        config: { boardName: 'bad-env' },
      },
      client,
    );
    const sourceMeta = createAshbySource({
      id: sourceRow.id,
      sourceKey: 'ashby-bad-envelope',
      name: 'Bad Envelope',
      config: { boardName: 'bad-env' },
    });

    const topLevelArrayFetch = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(jsonResponse([]));
    const arrayRun = await executeSourceAdapter(
      ashbyAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(topLevelArrayFetch) },
      { db: client },
    );
    expect(arrayRun.status).toBe('FAILED');
    expect(arrayRun.completedCompletely).toBe(false);

    const missingJobsFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(jsonResponse({ apiVersion: '1', postings: [] }));
    const missingJobsRun = await executeSourceAdapter(
      ashbyAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(missingJobsFetch) },
      { db: client },
    );
    expect(missingJobsRun.status).toBe('FAILED');
    expect(missingJobsRun.completedCompletely).toBe(false);
    expect(getIngestionRuns().every((run) => run.completedCompletely === false)).toBe(true);
  });

  it('supports optional includeCompensation, preserves huge-HTML payload caps, and supports url fallback id', async () => {
    const adapter = new AshbyAdapter();
    const source = createAshbySource({
      config: {
        boardName: 'acme-ai',
        includeOtherRoles: true,
        includeCompensation: true,
        maxDescriptionLength: 500,
      },
    });

    const hugeHtml = `<p>${'Kubernetes TypeScript Rust '.repeat(1200)}</p>`;
    const fetchMock = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({
        apiVersion: '1',
        jobs: [
          {
            // No top-level `id`, matching abbreviated doc snippets where `jobUrl` identifies the posting.
            title: 'Engineering Co-Op',
            descriptionHtml: hugeHtml,
            workplaceType: 'OnSite',
            employmentType: 'FullTime',
            secondaryLocations: [
              { location: 'San Francisco, USA' },
              { location: 'London, UK' },
            ],
            publishedAt: 'invalid-date-value',
            address: {
              postalAddress: {
                addressCountry: 'Atlantis',
              },
            },
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/coop-123?utm_campaign=fall',
            compensation: {
              compensationTierSummary: '$45/hr',
              scrapeableCompensationSalarySummary: '$45 - $50/hr',
            },
          },
          {
            id: 'other-role-2',
            title: 'Senior Systems Engineer (Fellow Builders Team)',
            descriptionPlain: 'Full-time staff role collaborating with fellow builders.',
            workplaceType: 'UnknownType',
            isRemote: false,
            jobUrl: 'https://jobs.ashbyhq.com/acme-ai/other-role-2',
          },
        ],
      }),
    );

    const fetched = await adapter.fetchPublishedRecords(source, {
      httpClient: createFastHttpClient(fetchMock),
    });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://api.ashbyhq.com/posting-api/job-board/acme-ai?includeCompensation=true',
    );
    expect(fetched.completedCompletely).toBe(true);
    expect(fetched.items).toHaveLength(2);

    const firstOutcome = adapter.normalizeRecord(fetched.items[0], source);
    expect(firstOutcome.kind).toBe('opportunity');
    if (firstOutcome.kind === 'opportunity') {
      expect(firstOutcome.externalId).toBe('https://jobs.ashbyhq.com/acme-ai/coop-123');
      expect(firstOutcome.input.category).toBe('INTERNSHIP');
      expect(firstOutcome.input.workMode).toBe('ONSITE');
      // Mixed secondaryLocations countries and bogus "Atlantis" do not fabricate country.
      expect(firstOutcome.input.countryCode).toBe('UNKNOWN');
      expect(firstOutcome.input.publishedAt).toBeNull();
      expect(firstOutcome.input.description.length).toBeLessThanOrEqual(500);
      expect(
        Buffer.byteLength(JSON.stringify(firstOutcome.input.rawPayload), 'utf8'),
      ).toBeLessThanOrEqual(MAX_RAW_PAYLOAD_BYTES);
      expect((firstOutcome.input.rawPayload as Record<string, unknown>).compensation).toEqual({
        compensationTierSummary: '$45/hr',
        scrapeableCompensationSalarySummary: '$45 - $50/hr',
      });
    }

    const secondOutcome = adapter.normalizeRecord(fetched.items[1], source);
    expect(secondOutcome.kind).toBe('opportunity');
    if (secondOutcome.kind === 'opportunity') {
      // Must NOT falsely classify "fellow builders" as FELLOWSHIP, and must map OTHER when enabled.
      expect(secondOutcome.input.category).toBe('OTHER');
      expect(secondOutcome.input.workMode).toBe('UNKNOWN');
    }
  });

  it('isolates malformed individual records as PARTIAL and deduplicates tracking URLs', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-partial',
        name: 'Partial Co',
        provider: 'ASHBY',
        config: { boardName: 'partial-co' },
      },
      client,
    );
    const sourceMeta = createAshbySource({
      id: sourceRow.id,
      sourceKey: 'ashby-partial',
      name: 'Partial Co',
      config: { boardName: 'partial-co' },
    });

    const firstFetch = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({
        apiVersion: '1',
        jobs: [
          {
            id: 'valid-intern-1',
            title: 'Backend Intern',
            descriptionPlain: 'Build APIs.',
            employmentType: 'Intern',
            workplaceType: 'Remote',
            jobUrl: 'https://jobs.ashbyhq.com/partial-co/valid-intern-1?utm_source=x',
            applyUrl: 'https://jobs.ashbyhq.com/partial-co/valid-intern-1/apply?fbclid=123',
          },
          {
            // Duplicate external ID with different tracking params should update/dedupe cleanly
            id: 'valid-intern-1',
            title: 'Backend Intern',
            descriptionPlain: 'Build APIs and services.',
            employmentType: 'Intern',
            workplaceType: 'Remote',
            jobUrl: 'https://jobs.ashbyhq.com/partial-co/valid-intern-1',
            applyUrl: 'https://jobs.ashbyhq.com/partial-co/valid-intern-1/apply?utm_medium=email',
          },
          {
            // Malformed: invalid URL protocol & missing description
            id: 'bad-record-1',
            title: 'Broken Intern',
            jobUrl: 'javascript:alert(1)',
          },
          'not-an-object',
        ],
      }),
    );

    const partialRun = await executeSourceAdapter(
      ashbyAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(firstFetch) },
      { db: client },
    );

    expect(partialRun.status).toBe('PARTIAL');
    expect(partialRun.completedCompletely).toBe(false);
    expect(partialRun.createdCount).toBe(1);
    expect(partialRun.updatedCount).toBe(1);
    expect(partialRun.failedCount).toBe(2);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunitySourceRecords()).toHaveLength(1);
    expect(getOpportunities()[0]?.status).toBe('OPEN');
  });

  it('retries 429 and 5xx through IngestionHttpClient and preserves OPEN records on non-retryable 404', async () => {
    const { client, getOpportunities } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-retry',
        name: 'Retry Labs',
        provider: 'ASHBY',
        config: { boardName: 'retry-labs' },
      },
      client,
    );
    const sourceMeta = createAshbySource({
      id: sourceRow.id,
      sourceKey: 'ashby-retry',
      name: 'Retry Labs',
      config: { boardName: 'retry-labs' },
    });

    const retryFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(jsonResponse({ message: 'rate limited' }, 429, { 'retry-after': '0' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'upstream error' }, 502))
      .mockResolvedValueOnce(
        jsonResponse({
          apiVersion: '1',
          jobs: [
            {
              id: 'retry-intern-1',
              title: 'Data Science Intern',
              descriptionPlain: 'Analyze datasets and train models.',
              employmentType: 'Intern',
              workplaceType: 'Remote',
              jobUrl: 'https://jobs.ashbyhq.com/retry-labs/retry-intern-1',
            },
          ],
        }),
      );

    const retrySummary = await executeSourceAdapter(
      ashbyAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(retryFetch) },
      { db: client },
    );

    expect(retryFetch).toHaveBeenCalledTimes(3);
    expect(retrySummary.status).toBe('SUCCESS');
    expect(retrySummary.completedCompletely).toBe(true);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunities()[0]?.status).toBe('OPEN');

    const notFoundFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(jsonResponse({ message: 'Board not found' }, 404));

    const notFoundSummary = await executeSourceAdapter(
      ashbyAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(notFoundFetch) },
      { db: client },
    );

    expect(notFoundFetch).toHaveBeenCalledTimes(1);
    expect(notFoundSummary.status).toBe('FAILED');
    expect(notFoundSummary.completedCompletely).toBe(false);
    // Existing OPEN opportunity must NEVER be closed on failed ingestion.
    expect(getOpportunities()[0]?.status).toBe('OPEN');
  });
});
