import { describe, expect, it, vi } from 'vitest';
import {
  LEVER_MAX_PAGE_SIZE,
  LeverAdapter,
  buildLeverPostingsUrl,
  extractLeverPlainText,
  leverAdapter,
  leverSourceConfigSchema,
  resolveLeverSourceConfig,
} from '../src/ingestion/adapters/lever.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import {
  IngestionHttpClient,
  type IngestionFetchLike,
} from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import {
  createOrUpdateSourceDefinition,
  getOpportunityById,
  listOpportunities,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createLeverTestEnv(options: {
  sourceKey?: string;
  name?: string;
  baseUrl?: string | null;
  config?: Record<string, unknown> | null;
} = {}) {
  const { client: db, getOpportunities, getOpportunitySourceRecords, getIngestionRuns } =
    createInMemoryPrismaMock();

  const sourceKey = options.sourceKey ?? 'lever:acme-global';
  const name = options.name ?? 'Acme Robotics';
  const baseUrl = options.baseUrl === undefined ? null : options.baseUrl;
  const config =
    options.config === undefined
      ? { siteSlug: 'acme-robotics', region: 'global', organizationName: 'Acme Robotics Inc.' }
      : options.config;

  return {
    db,
    getOpportunities,
    getOpportunitySourceRecords,
    getIngestionRuns,
    async setupSource(): Promise<SourceMetadata> {
      const created = await createOrUpdateSourceDefinition(
        {
          sourceKey,
          name,
          provider: 'LEVER',
          baseUrl,
          config,
        },
        db,
      );
      return {
        id: created.id,
        sourceKey: created.sourceKey,
        name: created.name,
        provider: 'LEVER',
        baseUrl: created.baseUrl,
        boardUrl: created.boardUrl,
        pollIntervalMinutes: created.pollIntervalMinutes,
        config: (created.config as Record<string, unknown> | null) ?? null,
      };
    },
  };
}

function createFastHttpClient(fetchImpl: IngestionFetchLike, maxRetries = 2): IngestionHttpClient {
  return new IngestionHttpClient({
    fetchImpl,
    maxRetries,
    baseBackoffMs: 1,
    maxBackoffMs: 5,
    random: () => 0,
    sleep: async () => undefined,
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
      sleep: async () => undefined,
    }),
  });
}

describe('LeverAdapter config, URL validation, pagination, and normalization (M3.3.3)', () => {
  it('validates Lever config schema and enforces regional host / HTTPS constraints', async () => {
    const valid = leverSourceConfigSchema.safeParse({
      siteSlug: 'acme.ai-team',
      region: 'eu',
      pageSize: 50,
      maxPages: 5,
    });
    expect(valid.success).toBe(true);

    expect(leverSourceConfigSchema.safeParse({}).success).toBe(false);
    expect(leverSourceConfigSchema.safeParse({ siteSlug: 'bad/slug' }).success).toBe(false);
    expect(
      leverSourceConfigSchema.safeParse({
        siteSlug: 'acme',
        pageSize: LEVER_MAX_PAGE_SIZE + 1,
      }).success,
    ).toBe(false);
    expect(
      leverSourceConfigSchema.safeParse({
        siteSlug: 'acme',
        apiKey: 'secret-must-fail',
      }).success,
    ).toBe(false);

    const envGlobal = createLeverTestEnv({
      config: { siteSlug: 'acme-us', region: 'global', pageSize: 25 },
    });
    const srcGlobal = await envGlobal.setupSource();
    const cfgGlobal = resolveLeverSourceConfig(srcGlobal);
    expect(buildLeverPostingsUrl(srcGlobal, cfgGlobal, { skip: 25, limit: 25 })).toBe(
      'https://api.lever.co/v0/postings/acme-us?mode=json&limit=25&skip=25',
    );

    const envEu = createLeverTestEnv({
      sourceKey: 'lever:acme-eu',
      config: { siteSlug: 'acme-eu', region: 'eu' },
    });
    const srcEu = await envEu.setupSource();
    const cfgEu = resolveLeverSourceConfig(srcEu);
    expect(buildLeverPostingsUrl(srcEu, cfgEu)).toBe(
      'https://api.eu.lever.co/v0/postings/acme-eu?mode=json&limit=100&skip=0',
    );

    // Rejects untrusted baseUrl host, HTTP protocol, and EU/global region mismatch
    expect(() =>
      buildLeverPostingsUrl(
        { ...srcGlobal, baseUrl: 'https://evil.example/v0/postings/acme' },
        cfgGlobal,
      ),
    ).toThrow(/does not match configured region/);

    expect(() =>
      buildLeverPostingsUrl(
        { ...srcGlobal, baseUrl: 'http://api.lever.co/v0/postings/acme' },
        cfgGlobal,
      ),
    ).toThrow(/https:\/\//);

    expect(() =>
      buildLeverPostingsUrl(
        { ...srcGlobal, baseUrl: 'https://api.eu.lever.co/v0/postings/acme' },
        cfgGlobal,
      ),
    ).toThrow(/does not match configured region/);
  });

  it('fetches single page, normalizes fields, prefers plain-text description, and preserves provenance', async () => {
    const env = createLeverTestEnv();
    const source = await env.setupSource();
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response(
        JSON.stringify([
          {
            id: 'lev-101',
            text: 'Software Engineering Intern',
            createdAt: Date.UTC(2026, 11, 1, 9, 30, 0),
            hostedUrl: 'https://jobs.lever.co/acme-robotics/lev-101',
            applyUrl: 'https://jobs.lever.co/acme-robotics/lev-101/apply?lever-source=board',
            country: 'in',
            workplaceType: 'hybrid',
            categories: {
              department: 'Engineering',
              team: 'Platform Infrastructure',
              location: 'Bengaluru, India',
              commitment: 'Internship',
            },
            descriptionPlain: 'Build reliable backend pipelines using TypeScript and PostgreSQL.',
            lists: [
              {
                text: 'Requirements',
                content: '<li>Strong Python or TypeScript experience</li><li>SQL knowledge</li>',
              },
            ],
            additionalPlain: 'Equal opportunity employer.',
          },
          {
            id: 'lev-102',
            text: 'AI Policy Fellowship',
            createdAt: Date.UTC(2026, 11, 5, 12, 0, 0),
            hostedUrl: 'https://jobs.lever.co/acme-robotics/lev-102',
            applyUrl: 'https://jobs.lever.co/acme-robotics/lev-102/apply',
            workplaceType: 'remote',
            categories: {
              location: 'Remote',
              allLocations: ['San Francisco, CA', 'London, UK'],
              commitment: 'Fellowship',
            },
            description:
              '<div><script>alert(1)</script><p>Join our research fellows working with PyTorch.</p></div>',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      leverAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(requestedUrls).toEqual([
      'https://api.lever.co/v0/postings/acme-robotics?mode=json&limit=100&skip=0',
    ]);
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.createdCount).toBe(2);

    const listed = await listOpportunities({}, env.db);
    expect(listed.total).toBe(2);

    const intern = listed.items.find((o) => o.title === 'Software Engineering Intern');
    expect(intern).toBeDefined();
    expect(intern?.organization).toBe('Acme Robotics Inc.');
    expect(intern?.category).toBe('INTERNSHIP');
    expect(intern?.countryCode).toBe('IN');
    expect(intern?.location).toBe('Bengaluru, India');
    expect(intern?.workMode).toBe('HYBRID');
    expect(intern?.employmentType).toBe('Internship');
    expect(intern?.publishedAt?.toISOString()).toBe('2026-12-01T09:30:00.000Z');
    expect(intern?.applicationUrl).toBe(
      'https://jobs.lever.co/acme-robotics/lev-101/apply',
    );
    expect(intern?.canonicalApplicationUrl).toBe(
      'https://jobs.lever.co/acme-robotics/lev-101/apply',
    );
    expect(intern?.description).toContain('Build reliable backend pipelines');
    expect(intern?.description).toContain('Requirements');
    expect(intern?.description).toContain('Department: Engineering');
    expect(intern?.skills.map((s) => s.normalizedName)).toEqual([
      'postgresql',
      'python',
      'sql',
      'typescript',
    ]);
    expect(intern?.sourceRecords[0]?.externalId).toBe('lev-101');
    expect(intern?.sourceRecords[0]?.sourceUrl).toBe(
      'https://jobs.lever.co/acme-robotics/lev-101',
    );

    const fellow = listed.items.find((o) => o.title === 'AI Policy Fellowship');
    expect(fellow?.category).toBe('FELLOWSHIP');
    expect(fellow?.workMode).toBe('REMOTE');
    // Remote posting without explicit country or remote-country must not infer HQ US/GB from allLocations
    expect(fellow?.countryCode).toBe('UNKNOWN');
    expect(fellow?.description).not.toContain('<script>');
    expect(fellow?.description).not.toContain('alert(1)');
    expect(fellow?.description).toContain('PyTorch');
  });

  it('paginates with skip/limit across multiple pages and handles trailing empty page cleanly', async () => {
    const env = createLeverTestEnv({
      config: { siteSlug: 'acme-multi', region: 'global', pageSize: 2, maxPages: 5 },
    });
    const source = await env.setupSource();
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);
      const parsed = new URL(urlStr);
      const skip = Number(parsed.searchParams.get('skip'));

      if (skip === 0) {
        return new Response(
          JSON.stringify([
            {
              id: 'p1',
              text: 'ML Engineering Intern',
              hostedUrl: 'https://jobs.lever.co/acme-multi/p1',
              descriptionPlain: 'Page 1 item 1',
            },
            {
              id: 'p2',
              text: 'Systems Research Fellow',
              hostedUrl: 'https://jobs.lever.co/acme-multi/p2',
              descriptionPlain: 'Page 1 item 2',
            },
          ]),
          { status: 200 },
        );
      }

      if (skip === 2) {
        return new Response(
          JSON.stringify([
            {
              id: 'p3',
              text: 'Data Engineering Co-op',
              hostedUrl: 'https://jobs.lever.co/acme-multi/p3',
              descriptionPlain: 'Page 2 item 1',
            },
            {
              id: 'p4',
              text: 'Security Apprentice',
              hostedUrl: 'https://jobs.lever.co/acme-multi/p4',
              descriptionPlain: 'Page 2 item 2',
            },
          ]),
          { status: 200 },
        );
      }

      // Exact page boundary: skip=4 returns empty array []
      return new Response(JSON.stringify([]), { status: 200 });
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      leverAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(requestedUrls).toEqual([
      'https://api.lever.co/v0/postings/acme-multi?mode=json&limit=2&skip=0',
      'https://api.lever.co/v0/postings/acme-multi?mode=json&limit=2&skip=2',
      'https://api.lever.co/v0/postings/acme-multi?mode=json&limit=2&skip=4',
    ]);
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(4);
    expect(summary.createdCount).toBe(4);
  });

  it('handles empty Lever board and missing optional fields without fabricating deadlines or eligibility', async () => {
    const emptyEnv = createLeverTestEnv({ config: { siteSlug: 'empty-site' } });
    const emptySrc = await emptyEnv.setupSource();
    const emptyFetch = vi.fn(async () => new Response('[]', { status: 200 })) as unknown as IngestionFetchLike;

    const emptySummary = await executeSourceAdapter(
      leverAdapter,
      emptySrc,
      { httpClient: createFastHttpClient(emptyFetch) },
      { db: emptyEnv.db },
    );
    expect(emptySummary.status).toBe('SUCCESS');
    expect(emptySummary.completedCompletely).toBe(true);
    expect(emptySummary.fetchedCount).toBe(0);

    const minEnv = createLeverTestEnv({ config: { siteSlug: 'minimal-site' } });
    const minSrc = await minEnv.setupSource();
    const minFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 'min-1',
            text: 'Summer Research Intern',
            hostedUrl: 'https://jobs.lever.co/minimal-site/min-1',
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as IngestionFetchLike;

    const minSummary = await executeSourceAdapter(
      leverAdapter,
      minSrc,
      { httpClient: createFastHttpClient(minFetch) },
      { db: minEnv.db },
    );
    expect(minSummary.status).toBe('SUCCESS');
    expect(minSummary.createdCount).toBe(1);

    const saved = minEnv.getOpportunities()[0]!;
    expect(saved.applicationUrl).toBe('https://jobs.lever.co/minimal-site/min-1');
    expect(saved.countryCode).toBe('UNKNOWN');
    expect(saved.workMode).toBe('UNKNOWN');
    expect(saved.publishedAt).toBeNull();
    expect(saved.applicationDeadline).toBeNull();
    expect(saved.eligibilityCriteria).toBeNull();
    expect(saved.degreeRequirements).toEqual([]);
    expect(saved.graduationYears).toEqual([]);
  });

  it('classifies conservatively and excludes associate/graduate/junior/entry-level unless configured', async () => {
    const env = createLeverTestEnv({ config: { siteSlug: 'roles-site', includeOtherRoles: false } });
    const src = await env.setupSource();

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 'r1',
            text: 'Associate Product Manager',
            hostedUrl: 'https://jobs.lever.co/roles-site/r1',
          },
          {
            id: 'r2',
            text: 'Graduate Software Engineer',
            hostedUrl: 'https://jobs.lever.co/roles-site/r2',
          },
          {
            id: 'r3',
            text: 'Junior Backend Developer',
            hostedUrl: 'https://jobs.lever.co/roles-site/r3',
          },
          {
            id: 'r4',
            text: 'Entry Level Security Analyst',
            hostedUrl: 'https://jobs.lever.co/roles-site/r4',
          },
          {
            id: 'r5',
            text: 'Visiting Researcher',
            hostedUrl: 'https://jobs.lever.co/roles-site/r5',
          },
          {
            id: 'r6',
            text: 'Summer Research Intern',
            hostedUrl: 'https://jobs.lever.co/roles-site/r6',
          },
          {
            id: 'r7',
            text: 'Public Interest Technology Fellow',
            hostedUrl: 'https://jobs.lever.co/roles-site/r7',
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      leverAdapter,
      src,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.skippedCount).toBe(4);
    expect(summary.createdCount).toBe(3);

    const categories = env.getOpportunities().map((o) => [o.title, o.category]);
    expect(categories).toEqual(
      expect.arrayContaining([
        ['Visiting Researcher', 'UNKNOWN'],
        ['Summer Research Intern', 'INTERNSHIP'],
        ['Public Interest Technology Fellow', 'FELLOWSHIP'],
      ]),
    );

    // When includeOtherRoles is true, Associate Software Engineer maps cleanly to OTHER
    const otherEnv = createLeverTestEnv({
      sourceKey: 'lever:other-roles',
      config: { siteSlug: 'roles-site', includeOtherRoles: true },
    });
    const otherSrc = await otherEnv.setupSource();
    const otherFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 'other-1',
            text: 'Associate Software Engineer',
            hostedUrl: 'https://jobs.lever.co/roles-site/other-1',
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as IngestionFetchLike;

    const otherSummary = await executeSourceAdapter(
      leverAdapter,
      otherSrc,
      { httpClient: createFastHttpClient(otherFetch) },
      { db: otherEnv.db },
    );
    expect(otherSummary.createdCount).toBe(1);
    expect(otherEnv.getOpportunities()[0]?.category).toBe('OTHER');
  });

  it('handles invalid country/workplace values, malformed individual records, and duplicate external IDs', async () => {
    const env = createLeverTestEnv();
    const source = await env.setupSource();

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 'valid-bad-meta',
            text: 'Cloud Infrastructure Intern',
            hostedUrl: 'https://jobs.lever.co/acme-robotics/valid-bad-meta?utm_source=x',
            country: 'INVALID_COUNTRY',
            workplaceType: 'unspecified_mode',
            descriptionPlain: 'Uses Docker.',
          },
          {
            id: 'valid-bad-meta',
            text: 'Cloud Infrastructure Intern',
            hostedUrl: 'https://jobs.lever.co/acme-robotics/valid-bad-meta',
            country: 'INVALID_COUNTRY',
            workplaceType: 'galactic',
            descriptionPlain: 'Uses Docker and Kubernetes.',
          },
          {
            id: 'bad-record-1',
            // Missing required text
            hostedUrl: 'https://jobs.lever.co/acme-robotics/bad-record-1',
          },
          {
            id: 'bad-url-1',
            text: 'Malicious Link Intern',
            applyUrl: 'javascript:alert(1)',
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      leverAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('PARTIAL');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.createdCount).toBe(1);
    expect(summary.updatedCount).toBe(1);
    expect(summary.failedCount).toBe(2);
    expect(summary.itemErrors.map((e) => e.externalId)).toEqual(['bad-record-1', 'bad-url-1']);

    const opportunities = env.getOpportunities();
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0]?.countryCode).toBe('UNKNOWN');
    expect(opportunities[0]?.workMode).toBe('UNKNOWN');
    const full = await getOpportunityById(opportunities[0]!.id, env.db);
    expect(full.skills.map((s) => s.normalizedName)).toEqual(['docker', 'kubernetes']);
  });

  it('retries transient 429/5xx errors and preserves existing opportunities on fatal 404 or later-page failures', async () => {
    const env = createLeverTestEnv({
      config: { siteSlug: 'retry-board', pageSize: 1, maxPages: 5 },
    });
    const source = await env.setupSource();

    await upsertOpportunityFromSource(
      {
        sourceId: source.id,
        externalId: 'existing-keep-open',
        title: 'Existing Backend Intern',
        organization: 'Acme Robotics Inc.',
        category: 'INTERNSHIP',
        description: 'Already persisted.',
        applicationUrl: 'https://jobs.lever.co/retry-board/existing-keep-open',
      },
      env.db,
    );

    // 1. Transient 429 + 503 on page 0 -> retries -> later page 1 fails -> PARTIAL preserving page 0 and existing record!
    let calls = 0;
    const partialPageFetch = vi.fn(async (url: string | URL | Request) => {
      calls += 1;
      const skip = Number(new URL(String(url)).searchParams.get('skip'));
      if (skip === 0) {
        if (calls === 1) {
          return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
        }
        if (calls === 2) {
          return new Response('server error', { status: 503 });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'page0-new',
              text: 'Page Zero Robotics Intern',
              hostedUrl: 'https://jobs.lever.co/retry-board/page0-new',
              descriptionPlain: 'Saved before page 1 failed.',
            },
          ]),
          { status: 200 },
        );
      }
      // Page 1 returns persistent 500 across retries
      return new Response('upstream error', { status: 500 });
    }) as unknown as IngestionFetchLike;

    const partialSummary = await executeSourceAdapter(
      new LeverAdapter(),
      source,
      { httpClient: createFastHttpClient(partialPageFetch, 2) },
      { db: env.db, missingThreshold: 1 },
    );

    expect(partialSummary.status).toBe('PARTIAL');
    expect(partialSummary.completedCompletely).toBe(false);
    expect(partialSummary.createdCount).toBe(1);
    expect(partialSummary.markedMissingCount).toBe(0);
    expect(env.getOpportunities()).toHaveLength(2);
    expect(
      env.getOpportunities().find((o) => o.title === 'Existing Backend Intern')?.status,
    ).toBe('OPEN');
    expect(
      env.getOpportunitySourceRecords().find((r) => r.externalId === 'existing-keep-open')
        ?.availability,
    ).toBe('ACTIVE');

    // 2. Non-retryable 404 on page 0 -> FAILED immediately after 1 HTTP call
    const notFoundFetch = vi.fn(
      async () => new Response('not found', { status: 404 }),
    ) as unknown as IngestionFetchLike;

    const failedSummary = await executeSourceAdapter(
      leverAdapter,
      source,
      { httpClient: createFastHttpClient(notFoundFetch, 3) },
      { db: env.db, missingThreshold: 1 },
    );

    expect(notFoundFetch).toHaveBeenCalledTimes(1);
    expect(failedSummary.status).toBe('FAILED');
    expect(failedSummary.completedCompletely).toBe(false);
    expect(failedSummary.markedMissingCount).toBe(0);
    expect(env.getIngestionRuns()).toHaveLength(2);
    expect(env.getIngestionRuns()[1]?.status).toBe('FAILED');
  });

  it('halts infinite pagination on repeated pages and marks run PARTIAL if maxPages safety cap is reached', async () => {
    const loopEnv = createLeverTestEnv({
      sourceKey: 'lever:loop-board',
      config: { siteSlug: 'loop-board', pageSize: 1, maxPages: 5 },
    });
    const loopSrc = await loopEnv.setupSource();

    // Upstream ignores skip and returns the same posting id on page 0 and page 1
    const repeatedPageFetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          {
            id: 'same-id-every-page',
            text: 'Looping Intern',
            hostedUrl: 'https://jobs.lever.co/loop-board/same-id-every-page',
          },
        ]),
        { status: 200 },
      ),
    ) as unknown as IngestionFetchLike;

    const loopSummary = await executeSourceAdapter(
      leverAdapter,
      loopSrc,
      { httpClient: createFastHttpClient(repeatedPageFetch) },
      { db: loopEnv.db },
    );

    expect(repeatedPageFetch).toHaveBeenCalledTimes(2);
    expect(loopSummary.status).toBe('PARTIAL');
    expect(loopSummary.completedCompletely).toBe(false);
    expect(loopSummary.createdCount).toBe(1);

    // Safety cap test: maxPages=2 and every page returns full pageSize=1
    const capEnv = createLeverTestEnv({
      sourceKey: 'lever:cap-board',
      config: { siteSlug: 'cap-board', pageSize: 1, maxPages: 2 },
    });
    const capSrc = await capEnv.setupSource();
    let pageNo = 0;
    const cappedFetch = vi.fn(async () => {
      pageNo += 1;
      return new Response(
        JSON.stringify([
          {
            id: `cap-${pageNo}`,
            text: `Cap Intern ${pageNo}`,
            hostedUrl: `https://jobs.lever.co/cap-board/cap-${pageNo}`,
          },
        ]),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const capSummary = await executeSourceAdapter(
      leverAdapter,
      capSrc,
      { httpClient: createFastHttpClient(cappedFetch) },
      { db: capEnv.db },
    );

    expect(cappedFetch).toHaveBeenCalledTimes(2);
    expect(capSummary.status).toBe('PARTIAL');
    expect(capSummary.completedCompletely).toBe(false);
    expect(capSummary.createdCount).toBe(2);
  });

  it('sanitizes HTML fallback descriptions cleanly without retaining scripts', () => {
    const clean = extractLeverPlainText(
      '<div><style>.x{color:red}</style><script>evil()</script><p>Apply &amp; build with Python.</p></div>',
    );
    expect(clean).not.toContain('evil()');
    expect(clean).not.toContain('color:red');
    expect(clean).toBe('Apply & build with Python.');
  });
});
