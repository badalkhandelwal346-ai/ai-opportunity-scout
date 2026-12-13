import { describe, expect, it, vi } from 'vitest';
import {
  GreenhouseAdapter,
  extractGreenhousePlainText,
  greenhouseAdapter,
  greenhouseSourceConfigSchema,
} from '../src/ingestion/adapters/greenhouse.adapter.js';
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

function createGreenhouseTestEnv(options: {
  sourceKey?: string;
  name?: string;
  baseUrl?: string | null;
  config?: Record<string, unknown> | null;
} = {}) {
  const { client: db, getOpportunities, getOpportunitySourceRecords, getIngestionRuns } =
    createInMemoryPrismaMock();

  const sourceKey = options.sourceKey ?? 'greenhouse:acme-india';
  const name = options.name ?? 'Acme Tech';
  const baseUrl =
    options.baseUrl === undefined
      ? 'https://boards-api.greenhouse.io/v1/boards/acme-india/jobs'
      : options.baseUrl;
  const config =
    options.config === undefined
      ? { boardSlug: 'acme-india', organizationName: 'Acme Technologies' }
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
          provider: 'GREENHOUSE',
          baseUrl,
          config,
        },
        db,
      );
      return {
        id: created.id,
        sourceKey: created.sourceKey,
        name: created.name,
        provider: 'GREENHOUSE',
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

describe('GreenhouseAdapter config, normalization, and classification (M3.3.2)', () => {
  it('validates minimal Greenhouse config with Zod and rejects secret/invalid slugs', () => {
    const valid = greenhouseSourceConfigSchema.safeParse({
      boardSlug: 'acme_board-1',
    });
    expect(valid.success).toBe(true);

    const missingSlug = greenhouseSourceConfigSchema.safeParse({});
    expect(missingSlug.success).toBe(false);

    const invalidSlug = greenhouseSourceConfigSchema.safeParse({
      boardSlug: 'bad/slug?x=1',
    });
    expect(invalidSlug.success).toBe(false);

    const extraSecretKey = greenhouseSourceConfigSchema.safeParse({
      boardSlug: 'acme',
      apiKey: 'secret-123',
    });
    expect(extraSecretKey.success).toBe(false);
  });

  it('fetches published jobs with content=true, normalizes internships & fellowships, filters senior roles, and persists provenance', async () => {
    const env = createGreenhouseTestEnv();
    const source = await env.setupSource();
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 1001,
              internal_job_id: 9001,
              title: 'Software Engineering Intern',
              first_published: '2026-12-01T09:00:00Z',
              updated_at: '2026-12-10T11:30:00Z',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/1001?gh_src=board',
              location: { name: 'Bengaluru, India' },
              content:
                '&lt;p&gt;Build scalable backend services using TypeScript, Node.js, and PostgreSQL.&lt;/p&gt;',
              departments: [{ id: 1, name: 'Engineering' }],
              offices: [{ id: 2, name: 'Bengaluru Hub', location: 'Bengaluru, India' }],
              metadata: [
                { id: 10, name: 'Employment Type', value: 'Internship' },
                { id: 11, name: 'Work Mode', value: 'Hybrid' },
              ],
            },
            {
              id: 1002,
              internal_job_id: 9002,
              title: 'AI Safety Research Fellow',
              first_published: '2026-12-05T10:00:00Z',
              updated_at: '2026-12-11T10:00:00Z',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/1002',
              location: { name: 'Remote' },
              content: '<p>Conduct research with Python and PyTorch. Open worldwide.</p>',
              departments: [{ id: 3, name: 'Research' }],
              offices: [{ id: 4, name: 'San Francisco HQ', location: 'United States' }],
              metadata: [
                {
                  id: 12,
                  name: 'Application Deadline',
                  value: '2027-02-15T23:59:59Z',
                },
              ],
            },
            {
              id: 1003,
              title: 'Senior Staff Infrastructure Engineer',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/1003',
              location: { name: 'San Francisco, CA' },
              content: '<p>10+ years of full-time distributed systems leadership required.</p>',
            },
          ],
          meta: { total: 3 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as IngestionFetchLike;

    const httpClient = createFastHttpClient(mockFetch);
    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient },
      { db: env.db },
    );

    expect(requestedUrls[0]).toBe(
      'https://boards-api.greenhouse.io/v1/boards/acme-india/jobs?content=true',
    );
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(3);
    expect(summary.createdCount).toBe(2);
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(0);

    const listed = await listOpportunities({}, env.db);
    expect(listed.total).toBe(2);

    const intern = listed.items.find((o) => o.title === 'Software Engineering Intern');
    expect(intern).toBeDefined();
    expect(intern?.organization).toBe('Acme Technologies');
    expect(intern?.category).toBe('INTERNSHIP');
    expect(intern?.countryCode).toBe('IN');
    expect(intern?.workMode).toBe('HYBRID');
    expect(intern?.employmentType).toBe('Internship');
    expect(intern?.applicationDeadline).toBeNull();
    expect(intern?.eligibilityCriteria).toBeNull();
    expect(intern?.degreeRequirements).toEqual([]);
    expect(intern?.graduationYears).toEqual([]);
    expect(intern?.canonicalApplicationUrl).toBe(
      'https://boards.greenhouse.io/acme-india/jobs/1001',
    );
    expect(intern?.skills.map((s) => s.normalizedName)).toEqual([
      'node.js',
      'postgresql',
      'typescript',
    ]);
    expect(intern?.sourceRecords[0]?.externalId).toBe('1001');
    expect(intern?.sourceRecords[0]?.source?.sourceKey).toBe('greenhouse:acme-india');

    const fellow = listed.items.find((o) => o.title === 'AI Safety Research Fellow');
    expect(fellow).toBeDefined();
    expect(fellow?.category).toBe('FELLOWSHIP');
    expect(fellow?.workMode).toBe('REMOTE');
    // Remote listing without country in location.name must not guess US from HQ office
    expect(fellow?.countryCode).toBe('UNKNOWN');
    expect(fellow?.applicationDeadline?.toISOString()).toBe('2027-02-15T23:59:59.000Z');
  });

  it('handles empty Greenhouse boards cleanly as complete SUCCESS', async () => {
    const env = createGreenhouseTestEnv({ baseUrl: null, config: { boardSlug: 'empty-co' } });
    const source = await env.setupSource();

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(
        'https://boards-api.greenhouse.io/v1/boards/empty-co/jobs?content=true',
      );
      return new Response(JSON.stringify({ jobs: [], meta: { total: 0 } }), { status: 200 });
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(0);
    expect(summary.createdCount).toBe(0);
    expect(env.getOpportunities()).toHaveLength(0);
  });

  it('handles missing optional fields conservatively without inventing deadlines or eligibility', async () => {
    const env = createGreenhouseTestEnv({ config: { boardSlug: 'minimal-co' } });
    const source = await env.setupSource();

    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 55,
              title: 'Summer Software Intern',
              absolute_url: 'https://boards.greenhouse.io/minimal-co/jobs/55',
            },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.createdCount).toBe(1);
    const saved = env.getOpportunities()[0];
    expect(saved?.organization).toBe('Acme Tech'); // falls back to SourceDefinition.name
    expect(saved?.location).toBeNull();
    expect(saved?.countryCode).toBe('UNKNOWN');
    expect(saved?.workMode).toBe('UNKNOWN');
    expect(saved?.publishedAt).toBeNull();
    expect(saved?.applicationDeadline).toBeNull();
    expect(saved?.eligibilityCriteria).toBeNull();
    expect(saved?.degreeRequirements).toEqual([]);
    expect(saved?.graduationYears).toEqual([]);
    expect(saved?.description).toContain('Summer Software Intern');
  });

  it('isolates malformed individual records without failing valid records and marks run PARTIAL', async () => {
    const env = createGreenhouseTestEnv();
    const source = await env.setupSource();

    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 201,
              title: 'Data Science Intern',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/201',
              location: { name: 'Mumbai, India' },
              content: '<p>Work with Python and SQL.</p>',
            },
            {
              id: 202,
              // Missing title & absolute_url
              location: { name: 'Pune' },
            },
            {
              id: 203,
              title: 'Unsafe Protocol Intern',
              absolute_url: 'javascript:alert(1)',
            },
          ],
          meta: { total: 3 },
        }),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('PARTIAL');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.createdCount).toBe(1);
    expect(summary.failedCount).toBe(2);
    expect(summary.itemErrors.map((e) => e.externalId)).toEqual(['202', '203']);
    expect(env.getOpportunities()).toHaveLength(1);
  });

  it('handles duplicate records across a board or repeated ingestions without duplicating opportunities', async () => {
    const env = createGreenhouseTestEnv();
    const source = await env.setupSource();

    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 301,
              title: 'Backend Engineering Intern',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/301?utm_source=feed',
              location: { name: 'Hyderabad, India' },
              content: '<p>Backend role in Go.</p>',
            },
            {
              id: 301,
              title: 'Backend Engineering Intern',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/301',
              location: { name: 'Hyderabad, India' },
              content: '<p>Updated backend role in Go and Docker.</p>',
            },
          ],
          meta: { total: 2 },
        }),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.createdCount).toBe(1);
    expect(summary.updatedCount).toBe(1);
    expect(env.getOpportunities()).toHaveLength(1);
    expect(env.getOpportunitySourceRecords()).toHaveLength(1);
    const stored = await getOpportunityById(env.getOpportunities()[0]!.id, env.db);
    expect(stored.skills.map((s) => s.normalizedName)).toEqual(['docker', 'go']);
  });

  it('marks run PARTIAL when meta.total exceeds returned jobs array (truncated response)', async () => {
    const env = createGreenhouseTestEnv();
    const source = await env.setupSource();

    // Seed an existing opportunity first so we prove partial run does not close or mark it missing
    await upsertOpportunityFromSource(
      {
        sourceId: source.id,
        externalId: 'existing_99',
        title: 'Previously Discovered Intern',
        organization: 'Acme Technologies',
        category: 'INTERNSHIP',
        description: 'Existing role.',
        applicationUrl: 'https://boards.greenhouse.io/acme-india/jobs/existing_99',
      },
      env.db,
    );

    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 401,
              title: 'Product Intern',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/401',
              content: '<p>Product internship.</p>',
            },
          ],
          meta: { total: 10 },
        }),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const summary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(mockFetch) },
      { db: env.db, missingThreshold: 1 },
    );

    expect(summary.status).toBe('PARTIAL');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.markedMissingCount).toBe(0);

    const existing = env.getOpportunitySourceRecords().find((r) => r.externalId === 'existing_99');
    expect(existing?.availability).toBe('ACTIVE');
    expect(existing?.consecutiveMissingRuns).toBe(0);
    const existingOpp = env.getOpportunities().find((o) => o.title === 'Previously Discovered Intern');
    expect(existingOpp?.status).toBe('OPEN');
  });

  it('retries transient HTTP 503/429 errors via IngestionHttpClient and preserves existing opportunities on fatal 404', async () => {
    const env = createGreenhouseTestEnv();
    const source = await env.setupSource();

    await upsertOpportunityFromSource(
      {
        sourceId: source.id,
        externalId: 'existing_500',
        title: 'Existing Systems Intern',
        organization: 'Acme Technologies',
        category: 'INTERNSHIP',
        description: 'Already tracked.',
        applicationUrl: 'https://boards.greenhouse.io/acme-india/jobs/existing_500',
      },
      env.db,
    );

    let retryAttempt = 0;
    const retryThenOkFetch = vi.fn(async () => {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        return new Response('rate limit', { status: 429, headers: { 'Retry-After': '0' } });
      }
      if (retryAttempt === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: 'existing_500',
              title: 'Existing Systems Intern',
              absolute_url: 'https://boards.greenhouse.io/acme-india/jobs/existing_500',
              content: '<p>Still active.</p>',
            },
          ],
          meta: { total: 1 },
        }),
        { status: 200 },
      );
    }) as unknown as IngestionFetchLike;

    const okAfterRetries = await executeSourceAdapter(
      new GreenhouseAdapter(),
      source,
      { httpClient: createFastHttpClient(retryThenOkFetch, 3) },
      { db: env.db },
    );
    expect(okAfterRetries.status).toBe('SUCCESS');
    expect(retryAttempt).toBe(3);

    // Fatal 404 fails cleanly without retrying or closing existing opportunity
    const notFoundFetch = vi.fn(async () => new Response('not found', { status: 404 })) as unknown as IngestionFetchLike;
    const failedSummary = await executeSourceAdapter(
      greenhouseAdapter,
      source,
      { httpClient: createFastHttpClient(notFoundFetch, 3) },
      { db: env.db, missingThreshold: 1 },
    );

    expect(notFoundFetch).toHaveBeenCalledTimes(1);
    expect(failedSummary.status).toBe('FAILED');
    expect(failedSummary.completedCompletely).toBe(false);
    expect(failedSummary.markedMissingCount).toBe(0);
    expect(env.getOpportunities()[0]?.status).toBe('OPEN');
    expect(env.getIngestionRuns()).toHaveLength(2);
    expect(env.getIngestionRuns()[1]?.status).toBe('FAILED');
  });

  it('decodes entity-encoded HTML cleanly without leaking script tags', () => {
    const clean = extractGreenhousePlainText(
      '&lt;div&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;p&gt;Apply &amp;amp; join!&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Python&lt;/li&gt;&lt;/ul&gt;&lt;/div&gt;',
    );
    expect(clean).not.toContain('alert(1)');
    expect(clean).not.toContain('<script>');
    expect(clean).toContain('Apply & join!');
    expect(clean).toContain('Python');
  });
});
