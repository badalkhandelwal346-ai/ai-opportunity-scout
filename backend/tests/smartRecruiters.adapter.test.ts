import { describe, expect, it, vi } from 'vitest';
import {
  buildSmartRecruitersPostingDetailUrl,
  buildSmartRecruitersPostingsUrl,
  extractSmartRecruitersPlainText,
  resolveSmartRecruitersSourceConfig,
  SmartRecruitersAdapter,
  smartRecruitersAdapter,
  smartRecruitersSourceConfigSchema,
} from '../src/ingestion/adapters/smartrecruiters.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import {
  createOrUpdateSourceDefinition,
  getOpportunityById,
  listOpportunities,
} from '../src/services/opportunity.service.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createSmartRecruitersSource(overrides: Partial<SourceMetadata> = {}): SourceMetadata {
  return {
    id: 'src_sr_1',
    sourceKey: 'sr-acme',
    name: 'Acme Global',
    provider: 'SMARTRECRUITERS',
    baseUrl: null,
    boardUrl: 'https://careers.smartrecruiters.com/AcmeGlobal',
    pollIntervalMinutes: 360,
    config: {
      companyIdentifier: 'AcmeGlobal',
      organizationName: 'Acme Global',
      includeOtherRoles: false,
      pageSize: 100,
      maxPages: 20,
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

describe('SmartRecruiters configuration and URL validation', () => {
  it('1. validates minimal and full configurations strictly and rejects invalid or secret-like inputs', async () => {
    const minimal = smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'AcmeGlobal' });
    expect(minimal).toEqual({
      companyIdentifier: 'AcmeGlobal',
      includeOtherRoles: false,
      pageSize: 100,
      maxPages: 20,
      maxDescriptionLength: 16000,
    });

    const full = smartRecruitersSourceConfigSchema.parse({
      companyIdentifier: 'acme_corp.eu-1',
      organizationName: 'Acme Corp',
      defaultCountryCode: 'in',
      includeOtherRoles: true,
      pageSize: 50,
      maxPages: 10,
      maxDescriptionLength: 5000,
    });
    expect(full.defaultCountryCode).toBe('IN');
    expect(full.pageSize).toBe(50);

    expect(() => smartRecruitersSourceConfigSchema.parse({})).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'bad/slug' }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'bad..slug' }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'acme', pageSize: 101 }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'acme', maxPages: 0 }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'acme', apiKey: 'secret' }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'acme', xSmartToken: 'tok' }),
    ).toThrow();
    expect(() =>
      smartRecruitersSourceConfigSchema.parse({ companyIdentifier: 'acme', extraKey: true }),
    ).toThrow();

    const { client } = createInMemoryPrismaMock();
    const persistedSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-acme',
        name: 'Acme Global',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'AcmeGlobal', pageSize: 25, maxPages: 5 },
      },
      client,
    );

    const resolved = resolveSmartRecruitersSourceConfig({
      id: persistedSource.id,
      sourceKey: persistedSource.sourceKey,
      name: persistedSource.name,
      provider: persistedSource.provider,
      baseUrl: persistedSource.baseUrl,
      boardUrl: persistedSource.boardUrl,
      pollIntervalMinutes: persistedSource.pollIntervalMinutes,
      config: persistedSource.config as Record<string, unknown>,
    });
    expect(resolved.companyIdentifier).toBe('AcmeGlobal');
    expect(resolved.pageSize).toBe(25);
  });

  it('2. constructs official public list/detail URLs and rejects untrusted hosts, HTTP, ports, and credentials', () => {
    const config = smartRecruitersSourceConfigSchema.parse({
      companyIdentifier: 'AcmeGlobal',
      pageSize: 50,
    });

    expect(buildSmartRecruitersPostingsUrl(config)).toBe(
      'https://api.smartrecruiters.com/v1/companies/AcmeGlobal/postings?destination=PUBLIC&limit=50&offset=0',
    );
    expect(
      buildSmartRecruitersPostingsUrl(config, 'https://api.smartrecruiters.com/v1/companies', {
        limit: 20,
        offset: 40,
      }),
    ).toBe(
      'https://api.smartrecruiters.com/v1/companies/AcmeGlobal/postings?destination=PUBLIC&limit=20&offset=40',
    );
    expect(buildSmartRecruitersPostingDetailUrl('AcmeGlobal', '743999123')).toBe(
      'https://api.smartrecruiters.com/v1/companies/AcmeGlobal/postings/743999123',
    );

    expect(() =>
      buildSmartRecruitersPostingsUrl(config, 'http://api.smartrecruiters.com'),
    ).toThrow(/HTTPS/i);
    expect(() => buildSmartRecruitersPostingsUrl(config, 'https://evil.example.com')).toThrow(
      /api\.smartrecruiters\.com/i,
    );
    expect(() =>
      buildSmartRecruitersPostingsUrl(config, 'https://api.smartrecruiters.com:8443'),
    ).toThrow(/custom ports/i);
    expect(() =>
      buildSmartRecruitersPostingsUrl(config, 'https://user:pass@api.smartrecruiters.com'),
    ).toThrow(/credentials/i);
    expect(() =>
      buildSmartRecruitersPostingsUrl(config, 'https://api.smartrecruiters.com/feed/publications'),
    ).toThrow(/\/v1\/companies/i);
    expect(() => buildSmartRecruitersPostingDetailUrl('AcmeGlobal', '../secret')).toThrow();
  });
});

describe('SmartRecruiters pagination, detail enrichment, normalization, and safety', () => {
  it('3 & 4 & 23. retrieves multiple pages with offset/limit, enriches details only for eligible roles, and preserves provenance', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-acme',
        name: 'Acme Global',
        provider: 'SMARTRECRUITERS',
        config: {
          companyIdentifier: 'AcmeGlobal',
          pageSize: 2,
          maxPages: 5,
          includeOtherRoles: false,
        },
      },
      client,
    );
    const source = createSmartRecruitersSource({
      id: sourceRow.id,
      config: {
        companyIdentifier: 'AcmeGlobal',
        pageSize: 2,
        maxPages: 5,
        includeOtherRoles: false,
      },
    });

    const fetchMock = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);
      if (url.includes('/postings?destination=PUBLIC&limit=2&offset=0')) {
        return jsonResponse({
          offset: 0,
          limit: 2,
          totalFound: 3,
          content: [
            {
              id: '743999001',
              uuid: 'uuid-001',
              name: 'Software Engineering Intern',
              company: { identifier: 'AcmeGlobal', name: 'Acme Global' },
              releasedDate: '2026-10-01T09:00:00.000Z',
              location: {
                city: 'Bengaluru',
                region: 'Karnataka',
                country: 'India',
                countryCode: 'in',
                remote: false,
                hybrid: true,
              },
              department: { label: 'Engineering' },
              typeOfEmployment: { label: 'Intern' },
              creator: { email: 'private-recruiter@acme.example', name: 'Private Recruiter' },
            },
            {
              id: '743999002',
              name: 'Senior Principal Accountant',
              company: { identifier: 'AcmeGlobal', name: 'Acme Global' },
              location: { city: 'London', country: 'United Kingdom', countryCode: 'gb', remote: false },
              typeOfEmployment: { label: 'Full-time' },
            },
          ],
        });
      }

      if (url.includes('/postings?destination=PUBLIC&limit=2&offset=2')) {
        return jsonResponse({
          offset: 2,
          limit: 2,
          totalFound: 3,
          content: [
            {
              id: '743999003',
              name: 'AI Policy Research Fellow',
              company: { identifier: 'AcmeGlobal', name: 'Acme Global' },
              releasedDate: '2026-10-02T12:00:00.000Z',
              location: { countryCode: 'us', remote: true },
              typeOfEmployment: { label: 'Contract' },
              jobAdUrl: 'https://careers.smartrecruiters.com/AcmeGlobal/743999003?utm_source=feed',
              applyUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/743999003/apply?fbclid=abc',
              jobAd: {
                sections: {
                  jobDescription: {
                    title: 'Job Description',
                    text: '<p>Research global AI governance.</p>',
                  },
                  qualifications: {
                    title: 'Qualifications',
                    text: '<ul><li>Strong policy writing</li></ul>',
                  },
                },
              },
            },
          ],
        });
      }

      if (url.endsWith('/postings/743999001')) {
        return jsonResponse({
          id: '743999001',
          name: 'Software Engineering Intern',
          jobAdUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/743999001',
          applyUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/743999001/apply?utm_campaign=fall',
          jobAd: {
            sections: {
              jobDescription: {
                title: 'Job Description',
                text: '<script>alert(1)</script><p>Build distributed systems &amp; APIs.</p>',
              },
              qualifications: {
                title: 'Qualifications',
                text: '<ul><li>TypeScript or Go experience</li></ul>',
              },
              additionalInformation: {
                title: 'Additional Information',
                text: '<p>Hybrid schedule in Bengaluru.</p>',
              },
            },
          },
        });
      }

      throw new Error(`Unexpected URL requested: ${url}`);
    });

    const summary = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    // 2 list pages + 1 detail call (role 002 filtered pre-detail, role 003 already had complete jobAd + urls!)
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(3);
    expect(summary.createdCount).toBe(2);
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(0);

    const opportunities = getOpportunities();
    expect(opportunities).toHaveLength(2);

    const intern = opportunities.find((o) => o.title === 'Software Engineering Intern');
    expect(intern).toBeDefined();
    expect(intern?.category).toBe('INTERNSHIP');
    expect(intern?.countryCode).toBe('IN');
    expect(intern?.workMode).toBe('HYBRID');
    expect(intern?.location).toBe('Bengaluru, Karnataka, India');
    expect(intern?.applicationUrl).toBe(
      'https://jobs.smartrecruiters.com/AcmeGlobal/743999001/apply',
    );
    expect(intern?.description).toContain('Build distributed systems & APIs.');
    expect(intern?.description).toContain('Qualifications\n- TypeScript or Go experience');
    expect(intern?.description).toContain('Additional Information\nHybrid schedule in Bengaluru.');
    expect(intern?.description).not.toContain('alert(1)');
    expect(intern?.eligibilityCriteria).toBeNull();
    expect(intern?.degreeRequirements).toEqual([]);
    expect(intern?.graduationYears).toEqual([]);
    expect(intern?.applicationDeadline).toBeNull();

    const detail = await getOpportunityById(intern!.id, client);
    expect(detail.sourceRecords).toHaveLength(1);
    expect(detail.sourceRecords[0]?.externalId).toBe('743999001');
    const storedInternRecord = getOpportunitySourceRecords().find(
      (sr) => sr.externalId === '743999001',
    );
    expect(JSON.stringify(storedInternRecord?.rawPayload)).not.toContain(
      'private-recruiter@acme.example',
    );

    const fellow = opportunities.find((o) => o.title === 'AI Policy Research Fellow');
    expect(fellow?.category).toBe('FELLOWSHIP');
    expect(fellow?.countryCode).toBe('US');
    expect(fellow?.workMode).toBe('REMOTE');
    expect(fellow?.applicationUrl).toBe(
      'https://jobs.smartrecruiters.com/AcmeGlobal/743999003/apply',
    );
    expect(getOpportunitySourceRecords()).toHaveLength(2);
  });

  it('5 & 6. handles empty boards cleanly and stops exactly on page boundaries without extra fetches', async () => {
    const { client, getOpportunities } = createInMemoryPrismaMock();
    const emptySourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-empty',
        name: 'Empty Co',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'EmptyCo' },
      },
      client,
    );

    const emptyFetch = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({ offset: 0, limit: 100, totalFound: 0, content: [] }),
    );
    const emptySummary = await executeSourceAdapter(
      smartRecruitersAdapter,
      createSmartRecruitersSource({
        id: emptySourceRow.id,
        sourceKey: 'sr-empty',
        name: 'Empty Co',
        config: { companyIdentifier: 'EmptyCo' },
      }),
      { httpClient: createFastHttpClient(emptyFetch) },
      { db: client },
    );

    expect(emptyFetch).toHaveBeenCalledTimes(1);
    expect(emptySummary.status).toBe('SUCCESS');
    expect(emptySummary.completedCompletely).toBe(true);
    expect(emptySummary.fetchedCount).toBe(0);
    expect(getOpportunities()).toHaveLength(0);

    // Exact page boundary: pageSize=2, totalFound=4 across 2 pages -> maxPages=2 completes cleanly
    const boundaryFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 0,
          limit: 2,
          totalFound: 4,
          content: [
            {
              id: 'b-1',
              name: 'Co-op Engineer 1',
              applyUrl: 'https://jobs.smartrecruiters.com/Boundary/b-1',
              jobAd: { sections: { jobDescription: { text: 'Desc 1' } } },
            },
            {
              id: 'b-2',
              name: 'Co-op Engineer 2',
              applyUrl: 'https://jobs.smartrecruiters.com/Boundary/b-2',
              jobAd: { sections: { jobDescription: { text: 'Desc 2' } } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 2,
          limit: 2,
          totalFound: 4,
          content: [
            {
              id: 'b-3',
              name: 'Co-op Engineer 3',
              applyUrl: 'https://jobs.smartrecruiters.com/Boundary/b-3',
              jobAd: { sections: { jobDescription: { text: 'Desc 3' } } },
            },
            {
              id: 'b-4',
              name: 'Co-op Engineer 4',
              applyUrl: 'https://jobs.smartrecruiters.com/Boundary/b-4',
              jobAd: { sections: { jobDescription: { text: 'Desc 4' } } },
            },
          ],
        }),
      );

    const boundarySourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-boundary',
        name: 'Boundary Co',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'BoundaryCo', pageSize: 2, maxPages: 2 },
      },
      client,
    );
    const boundarySummary = await executeSourceAdapter(
      smartRecruitersAdapter,
      createSmartRecruitersSource({
        id: boundarySourceRow.id,
        sourceKey: 'sr-boundary',
        name: 'Boundary Co',
        config: { companyIdentifier: 'BoundaryCo', pageSize: 2, maxPages: 2 },
      }),
      { httpClient: createFastHttpClient(boundaryFetch) },
      { db: client },
    );

    expect(boundaryFetch).toHaveBeenCalledTimes(2);
    expect(boundarySummary.status).toBe('SUCCESS');
    expect(boundarySummary.completedCompletely).toBe(true);
    expect(boundarySummary.createdCount).toBe(4);
  });

  it('7, 8 & 9. rejects invalid envelopes, handles malformed/missing IDs safely, and prefers id over uuid', async () => {
    const { client, getIngestionRuns } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-bad-env',
        name: 'Bad Env',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'BadEnv' },
      },
      client,
    );
    const source = createSmartRecruitersSource({
      id: sourceRow.id,
      sourceKey: 'sr-bad-env',
      name: 'Bad Env',
      config: { companyIdentifier: 'BadEnv' },
    });

    const badArrayRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(vi.fn<IngestionFetchLike>().mockResolvedValueOnce(jsonResponse([]))) },
      { db: client },
    );
    expect(badArrayRun.status).toBe('FAILED');
    expect(badArrayRun.completedCompletely).toBe(false);

    const badOffsetRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      {
        httpClient: createFastHttpClient(
          vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
            jsonResponse({ offset: 5, limit: 100, totalFound: 10, content: [] }),
          ),
        ),
      },
      { db: client },
    );
    expect(badOffsetRun.status).toBe('FAILED');
    expect(badOffsetRun.completedCompletely).toBe(false);
    expect(getIngestionRuns().every((r) => !r.completedCompletely)).toBe(true);

    const adapter = new SmartRecruitersAdapter();
    expect(adapter.extractExternalId({ id: 'stable-1', uuid: 'uuid-1' })).toBe('stable-1');
    expect(adapter.extractExternalId({ uuid: 'uuid-only-2' })).toBe('uuid-only-2');
    expect(adapter.extractExternalId({ id: '   ', uuid: 'uuid-should-not-mask-blank-id' })).toBeNull();
    expect(adapter.extractExternalId({ name: 'Title Without Id' })).toBeNull();

    const invalidOutcome = adapter.normalizeRecord({ id: '', name: 'Intern' }, source);
    expect(invalidOutcome.kind).toBe('invalid');
  });

  it('10, 11, 12, 13 & 14. classifies accurately, prevents false positives, sanitizes HTML, and handles missing fields', () => {
    const adapter = new SmartRecruitersAdapter();
    const source = createSmartRecruitersSource({
      config: { companyIdentifier: 'AcmeGlobal', includeOtherRoles: false },
    });

    const internOutcome = adapter.normalizeRecord(
      {
        id: 'c-1',
        name: 'Apprenticeship Program - Cloud',
        typeOfEmployment: { label: 'Intern' },
        location: { countryCode: 'DE', remote: false },
        jobAdUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/c-1',
        jobAd: {
          sections: {
            jobDescription: {
              text: '<style>.x{color:red}</style><p>Learn &amp; build infrastructure.</p>',
            },
          },
        },
      },
      source,
    );
    expect(internOutcome.kind).toBe('opportunity');
    if (internOutcome.kind === 'opportunity') {
      expect(internOutcome.input.category).toBe('INTERNSHIP');
      expect(internOutcome.input.countryCode).toBe('DE');
      expect(internOutcome.input.workMode).toBe('ONSITE');
      expect(internOutcome.input.location).toBe('DE');
      expect(internOutcome.input.description).toBe('Learn & build infrastructure.');
    }

    // False-positive checks
    for (const falseTitle of [
      'Internal Communications Specialist',
      'International Trade Analyst',
      'Graduate Sales Representative',
      'Entry Level Operations Associate',
      'Senior Platform Engineer (Fellow Builders Group)',
    ]) {
      const outcome = adapter.normalizeRecord(
        {
          id: `fp-${falseTitle}`,
          name: falseTitle,
          typeOfEmployment: { label: 'Full-time' },
          location: { remote: false },
          jobAdUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/fp',
          jobAd: { sections: { jobDescription: { text: 'Regular role.' } } },
        },
        source,
      );
      expect(outcome.kind).toBe('filtered');
    }

    // Ambiguous early-career / residency role stays UNKNOWN
    const residentOutcome = adapter.normalizeRecord(
      {
        id: 'res-1',
        name: 'AI Research Resident',
        location: { countryCode: 'ZZ', country: 'UnknownLand', remote: true },
        releasedDate: 'not-a-valid-date',
        jobAdUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/res-1',
        jobAd: { sections: { jobDescription: { text: 'Residency track.' } } },
      },
      source,
    );
    expect(residentOutcome.kind).toBe('opportunity');
    if (residentOutcome.kind === 'opportunity') {
      expect(residentOutcome.input.category).toBe('UNKNOWN');
      // Never infer HYBRID from generic remote=true!
      expect(residentOutcome.input.workMode).toBe('REMOTE');
      expect(residentOutcome.input.countryCode).toBe('UNKNOWN');
      expect(residentOutcome.input.publishedAt).toBeNull();
    }

    // includeOtherRoles: true accepts regular role as OTHER and applies defaultCountryCode fallback
    const otherSource = createSmartRecruitersSource({
      config: {
        companyIdentifier: 'AcmeGlobal',
        includeOtherRoles: true,
        defaultCountryCode: 'CA',
      },
    });
    const otherOutcome = adapter.normalizeRecord(
      {
        id: 'oth-1',
        name: 'Product Designer',
        jobAdUrl: 'https://jobs.smartrecruiters.com/AcmeGlobal/oth-1',
        jobAd: { sections: { jobDescription: { text: 'Design UI.' } } },
      },
      otherSource,
    );
    expect(otherOutcome.kind).toBe('opportunity');
    if (otherOutcome.kind === 'opportunity') {
      expect(otherOutcome.input.category).toBe('OTHER');
      expect(otherOutcome.input.countryCode).toBe('CA');
      expect(otherOutcome.input.workMode).toBe('UNKNOWN');
    }

    // Pure sanitize unit check
    expect(
      extractSmartRecruitersPlainText('<script>bad()</script><div>Line 1<br>Line 2</div>'),
    ).toBe('Line 1\nLine 2');
  });

  it('15 & 24. deduplicates tracking URLs and respects 16 KB rawPayload cap without creator emails', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-dedupe',
        name: 'Dedupe Co',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'DedupeCo', maxDescriptionLength: 4000 },
      },
      client,
    );

    const hugeDescription = `<p>${'Distributed cloud engineering internship '.repeat(700)}</p>`;
    const fetchMock = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(
      jsonResponse({
        offset: 0,
        limit: 100,
        totalFound: 2,
        content: [
          {
            id: 'dup-1',
            name: 'Cloud Engineering Intern',
            applyUrl: 'https://jobs.smartrecruiters.com/DedupeCo/dup-1/apply?utm_source=x',
            jobAdUrl: 'https://jobs.smartrecruiters.com/DedupeCo/dup-1?fbclid=1',
            creator: { email: 'sensitive@dedupe.example' },
            jobAd: { sections: { jobDescription: { text: hugeDescription } } },
          },
          {
            id: 'dup-1',
            name: 'Cloud Engineering Intern',
            applyUrl: 'https://jobs.smartrecruiters.com/DedupeCo/dup-1/apply?utm_medium=email',
            jobAdUrl: 'https://jobs.smartrecruiters.com/DedupeCo/dup-1',
            jobAd: { sections: { jobDescription: { text: hugeDescription } } },
          },
        ],
      }),
    );

    const summary = await executeSourceAdapter(
      smartRecruitersAdapter,
      createSmartRecruitersSource({
        id: sourceRow.id,
        sourceKey: 'sr-dedupe',
        name: 'Dedupe Co',
        config: { companyIdentifier: 'DedupeCo', maxDescriptionLength: 4000 },
      }),
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.createdCount).toBe(1);
    expect(summary.updatedCount).toBe(1);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunitySourceRecords()).toHaveLength(1);

    const rawBytes = Buffer.byteLength(
      JSON.stringify(getOpportunitySourceRecords()[0]?.rawPayload),
      'utf8',
    );
    expect(rawBytes).toBeLessThanOrEqual(MAX_RAW_PAYLOAD_BYTES);
    expect(JSON.stringify(getOpportunitySourceRecords()[0]?.rawPayload)).not.toContain(
      'sensitive@dedupe.example',
    );
  });

  it('16, 17, 18, 19, 20, 21 & 22. enforces repeated-page guard, maxPages limit, retries/errors, and reconciliation safety', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-safety',
        name: 'Safety Labs',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'SafetyLabs', pageSize: 1, maxPages: 2 },
      },
      client,
    );
    const source = createSmartRecruitersSource({
      id: sourceRow.id,
      sourceKey: 'sr-safety',
      name: 'Safety Labs',
      config: { companyIdentifier: 'SafetyLabs', pageSize: 1, maxPages: 2 },
    });

    // Run 1: retryable 429 & 502 recover and ingest 2 items cleanly across 2 pages
    const initialFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(jsonResponse({ message: 'rate limit' }, 429, { 'retry-after': '0' }))
      .mockResolvedValueOnce(jsonResponse({ message: 'bad gateway' }, 502))
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 0,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 1,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 's-2',
              name: 'Research Fellow',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-2',
              jobAd: { sections: { jobDescription: { text: 'Research fellowship.' } } },
            },
          ],
        }),
      );

    const run1 = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(initialFetch) },
      { db: client },
    );
    expect(initialFetch).toHaveBeenCalledTimes(4);
    expect(run1.status).toBe('SUCCESS');
    expect(run1.completedCompletely).toBe(true);
    expect(getOpportunities()).toHaveLength(2);

    // Run 2: maxPages safety limit reached while totalFound=3 -> PARTIAL, no missing-record closure
    const maxPagesFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 0,
          limit: 1,
          totalFound: 3,
          content: [
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 1,
          limit: 1,
          totalFound: 3,
          content: [
            {
              id: 's-3',
              name: 'ML Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-3',
              jobAd: { sections: { jobDescription: { text: 'ML internship.' } } },
            },
          ],
        }),
      );

    const maxPagesRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(maxPagesFetch) },
      { db: client },
    );
    expect(maxPagesRun.status).toBe('PARTIAL');
    expect(maxPagesRun.completedCompletely).toBe(false);
    expect(maxPagesRun.markedMissingCount).toBe(0);
    expect(getOpportunitySourceRecords().every((sr) => sr.availability === 'ACTIVE')).toBe(true);

    // Run 3: repeated-page detection (offset=1 returns s-1 again!) -> PARTIAL
    const repeatedFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 0,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 1,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        }),
      );

    const repeatedRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(repeatedFetch) },
      { db: client },
    );
    expect(repeatedRun.status).toBe('PARTIAL');
    expect(repeatedRun.completedCompletely).toBe(false);
    expect(repeatedRun.markedMissingCount).toBe(0);

    // Run 4: later-page HTTP 404 failure preserves page 0 record and marks PARTIAL
    const laterFailureFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(
        jsonResponse({
          offset: 0,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ message: 'Not found' }, 404));

    const laterFailureRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(laterFailureFetch) },
      { db: client },
    );
    expect(laterFailureRun.status).toBe('PARTIAL');
    expect(laterFailureRun.completedCompletely).toBe(false);
    expect(laterFailureRun.updatedCount).toBe(1);
    expect(laterFailureRun.markedMissingCount).toBe(0);

    // Run 5: first-page non-retryable 404 fails cleanly and never closes existing OPEN opportunities
    const firstPage404Fetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(jsonResponse({ message: 'Company not found' }, 404));

    const failedRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      source,
      { httpClient: createFastHttpClient(firstPage404Fetch) },
      { db: client },
    );
    expect(firstPage404Fetch).toHaveBeenCalledTimes(1);
    expect(failedRun.status).toBe('FAILED');
    expect(failedRun.completedCompletely).toBe(false);
    expect(getOpportunities().every((opp) => opp.status === 'OPEN')).toBe(true);
    expect((await listOpportunities({ status: 'OPEN' }, client)).total).toBe(3);

    // Also verify individual detail-fetch failure isolates as PARTIAL while preserving sibling items
    const detailFailureFetch = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);
      if (url.includes('/postings?destination=PUBLIC')) {
        return jsonResponse({
          offset: 0,
          limit: 1,
          totalFound: 2,
          content: [
            {
              id: 'detail-bad',
              name: 'Broken Detail Intern',
            },
            {
              id: 's-1',
              name: 'Security Intern',
              applyUrl: 'https://jobs.smartrecruiters.com/SafetyLabs/s-1',
              jobAd: { sections: { jobDescription: { text: 'Security internship.' } } },
            },
          ],
        });
      }
      if (url.endsWith('/postings/detail-bad')) {
        return jsonResponse({ message: 'Not found' }, 404);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const singlePageSource = createSmartRecruitersSource({
      id: sourceRow.id,
      sourceKey: 'sr-safety',
      name: 'Safety Labs',
      config: { companyIdentifier: 'SafetyLabs', pageSize: 10, maxPages: 2 },
    });
    const detailFailureRun = await executeSourceAdapter(
      smartRecruitersAdapter,
      singlePageSource,
      { httpClient: createFastHttpClient(detailFailureFetch) },
      { db: client },
    );
    expect(detailFailureRun.status).toBe('PARTIAL');
    expect(detailFailureRun.completedCompletely).toBe(false);
    expect(detailFailureRun.failedCount).toBe(1);
    expect(detailFailureRun.updatedCount).toBe(1);
    expect(detailFailureRun.markedMissingCount).toBe(0);
  });

  it('10. accepts numeric department and customField identifiers in detail responses (e.g. CERN)', async () => {
    const { client, getOpportunities } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-cern-numeric',
        name: 'CERN Numeric IDs',
        provider: 'SMARTRECRUITERS',
        baseUrl: 'https://api.smartrecruiters.com/v1/companies',
        config: { companyIdentifier: 'CERN', pageSize: 10, maxPages: 1 },
      },
      client,
    );

    const numericIdFetch = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);
      if (url.includes('/postings?destination=PUBLIC')) {
        return jsonResponse({
          offset: 0,
          limit: 10,
          totalFound: 1,
          content: [
            {
              id: '744000168463119',
              name: 'Research Fellowship (Experimental Physics)',
              company: { identifier: 'CERN', name: 'CERN' },
              department: { id: 934293, label: 'EP' },
              typeOfEmployment: { id: 'permanent', label: 'Full-time' },
              customField: [
                {
                  fieldId: '581b3d7ae4b07094e608f782',
                  fieldLabel: 'Programme',
                  valueId: '7a2e6e62-0ba9-4c0c-9933-ced35aa46180',
                  valueLabel: 'Research Fellows',
                },
              ],
            },
          ],
        });
      }
      if (url.endsWith('/postings/744000168463119')) {
        return jsonResponse({
          id: '744000168463119',
          name: 'Research Fellowship (Experimental Physics)',
          company: { identifier: 'CERN', name: 'CERN' },
          location: { city: 'Meyrin', region: 'Geneve', country: 'ch', remote: false, hybrid: false },
          department: { id: 934293, label: 'EP' },
          function: { id: 'research', label: 'Research' },
          typeOfEmployment: { id: 'permanent', label: 'Full-time' },
          experienceLevel: { id: 'mid_senior_level', label: 'Mid-Senior Level' },
          customField: [
            { fieldId: 589309, fieldLabel: 'Department', valueId: 934293, valueLabel: 'EP' },
            {
              fieldId: '581b3d7ae4b07094e608f782',
              fieldLabel: 'Programme',
              valueId: '7a2e6e62-0ba9-4c0c-9933-ced35aa46180',
              valueLabel: 'Research Fellows',
            },
          ],
          applyUrl: 'https://jobs.smartrecruiters.com/CERN/744000168463119',
          postingUrl: 'https://jobs.smartrecruiters.com/CERN/744000168463119',
          jobAd: {
            sections: {
              jobDescription: { title: 'Job Description', text: '<p>Research fellowship at CERN.</p>' },
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const sourceMeta = {
      id: sourceRow.id,
      sourceKey: sourceRow.sourceKey,
      name: sourceRow.name,
      provider: sourceRow.provider,
      baseUrl: sourceRow.baseUrl,
      boardUrl: sourceRow.boardUrl,
      pollIntervalMinutes: sourceRow.pollIntervalMinutes,
      config: sourceRow.config as Record<string, unknown>,
    };

    const run = await executeSourceAdapter(
      smartRecruitersAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(numericIdFetch) },
      { db: client },
    );

    expect(run.status).toBe('SUCCESS');
    expect(run.createdCount).toBe(1);
    expect(run.failedCount).toBe(0);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunities()[0]?.category).toBe('FELLOWSHIP');
    expect(getOpportunities()[0]?.countryCode).toBe('CH');
  });
});
