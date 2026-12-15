import { describe, expect, it, vi } from 'vitest';
import {
  buildEuraxessFeedUrl,
  EURAXESS_DEFAULT_FEED_URL,
  EuraxessRssAdapter,
  euraxessRssAdapter,
  euraxessSourceConfigSchema,
  extractEuraxessPlainText,
  parseEuraxessDate,
  parseEuraxessRssFeedXml,
  resolveEuraxessSourceConfig,
} from '../src/ingestion/adapters/euraxess-rss.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  buildEuraxessSourceDefinitionInput,
  EURAXESS_SOURCE_KEY,
  registerEuraxessSource,
} from '../src/ingestion/registry/euraxess.source.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import {
  createOrUpdateSourceDefinition,
  getOpportunityById,
  listOpportunities,
} from '../src/services/opportunity.service.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createEuraxessSource(overrides: Partial<SourceMetadata> = {}): SourceMetadata {
  return {
    id: 'src_euraxess_1',
    sourceKey: EURAXESS_SOURCE_KEY,
    name: 'EURAXESS Jobs & Fellowships RSS',
    provider: 'EURAXESS',
    baseUrl: 'https://euraxess.ec.europa.eu',
    boardUrl: 'https://euraxess.ec.europa.eu/jobs',
    pollIntervalMinutes: 360,
    config: {
      feedUrl: EURAXESS_DEFAULT_FEED_URL,
      includeOtherRoles: false,
    },
    ...overrides,
  };
}

function xmlResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'application/rss+xml; charset=utf-8',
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

describe('EURAXESS config validation, prohibited endpoint blocking & idempotent registration', () => {
  it('validates strict feed config and blocks prohibited /jobs/*, /api/*, and external hosts', () => {
    const defaults = euraxessSourceConfigSchema.parse({});
    expect(defaults.feedUrl).toBe(EURAXESS_DEFAULT_FEED_URL);
    expect(defaults.includeOtherRoles).toBe(false);

    expect(buildEuraxessFeedUrl(defaults)).toBe('https://euraxess.ec.europa.eu/job-feed');

    for (const badFeedUrl of [
      'https://euraxess.ec.europa.eu/jobs/483941',
      'https://euraxess.ec.europa.eu/api/jobs',
      'https://euraxess.ec.europa.eu/rest/jobs',
      'https://euraxess.ec.europa.eu/job-feed?_format=json',
      'http://euraxess.ec.europa.eu/job-feed',
      'https://evil.example.com/job-feed',
    ]) {
      expect(() => euraxessSourceConfigSchema.parse({ feedUrl: badFeedUrl })).toThrow();
    }

    expect(() =>
      euraxessSourceConfigSchema.parse({ feedUrl: EURAXESS_DEFAULT_FEED_URL, apiKey: 'secret' }),
    ).toThrow();
    expect(() =>
      euraxessSourceConfigSchema.parse({ feedUrl: EURAXESS_DEFAULT_FEED_URL, unknownKey: true }),
    ).toThrow();
    expect(() =>
      resolveEuraxessSourceConfig(
        createEuraxessSource({ baseUrl: 'https://euraxess.ec.europa.eu/jobs/483941' }),
      ),
    ).toThrow(/disallowed paths/i);
  });

  it('supports dry-run and idempotent source registration disabled by default without triggering ingestion', async () => {
    const validated = buildEuraxessSourceDefinitionInput();
    expect(validated.definition.sourceKey).toBe('euraxess-rss-job-feed');
    expect(validated.definition.provider).toBe('EURAXESS');
    expect(validated.definition.enabled).toBe(false);
    expect(validated.feedUrl).toBe('https://euraxess.ec.europa.eu/job-feed');

    const { client, getSources, getIngestionRuns, getOpportunities } = createInMemoryPrismaMock();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const dry1 = await registerEuraxessSource({ db: client, dryRun: true });
    expect(dry1.action).toBe('would_create');
    expect(dry1.source).toBeNull();
    expect(getSources()).toHaveLength(0);

    const apply1 = await registerEuraxessSource({ db: client, dryRun: false });
    expect(apply1.action).toBe('created');
    expect(apply1.source?.sourceKey).toBe('euraxess-rss-job-feed');
    expect(apply1.source?.enabled).toBe(false);
    expect(getSources()).toHaveLength(1);

    const dry2 = await registerEuraxessSource({ db: client, dryRun: true });
    expect(dry2.action).toBe('would_update');

    const apply2 = await registerEuraxessSource({ db: client, dryRun: false });
    expect(apply2.action).toBe('updated');
    expect(apply2.source?.id).toBe(apply1.source?.id);
    expect(getSources()).toHaveLength(1);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getIngestionRuns()).toHaveLength(0);
    expect(getOpportunities()).toHaveLength(0);

    fetchSpy.mockRestore();
  });
});

describe('XML security, DTD rejection, date parsing & HTML sanitization', () => {
  it('rejects DTD/ENTITY XXE declarations, malformed XML, non-RSS HTML, and oversized feeds', () => {
    const xxePayload = `<?xml version="1.0"?>
<!DOCTYPE rss [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<rss version="2.0"><channel><title>X</title><item><title>&xxe;</title></item></channel></rss>`;

    expect(() => parseEuraxessRssFeedXml(xxePayload)).toThrow(/DOCTYPE or ENTITY/i);

    const billionLaughs = `<?xml version="1.0"?>
<!DOCTYPE lolz [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;">
]>
<rss version="2.0"><channel><item><title>&lol2;</title></item></channel></rss>`;

    expect(() => parseEuraxessRssFeedXml(billionLaughs)).toThrow(/DOCTYPE or ENTITY/i);

    expect(() =>
      parseEuraxessRssFeedXml('<rss version="2.0"><channel><item><title>Unclosed</channel></rss>'),
    ).toThrow(/Malformed XML/i);

    expect(() =>
      parseEuraxessRssFeedXml('<html><body>Maintenance page</body></html>'),
    ).toThrow(/<rss>/i);

    expect(() => parseEuraxessRssFeedXml('   ')).toThrow(/empty/i);

    const oversized = `<rss version="2.0"><channel><item><title>A</title><description>${'x'.repeat(2048)}</description></item></channel></rss>`;
    expect(() => parseEuraxessRssFeedXml(oversized, 1024)).toThrow(/byte limit/i);
  });

  it('parses RFC-822 (2-digit and 4-digit year), timezone offsets, ISO dates, and sanitizes double-escaped HTML', () => {
    expect(parseEuraxessDate('Mon, 30 Nov 26 15:45:52 +0100')?.toISOString()).toBe(
      '2026-11-30T14:45:52.000Z',
    );
    expect(parseEuraxessDate('Tue, 15 Dec 2026 10:00:00 GMT')?.toISOString()).toBe(
      '2026-12-15T10:00:00.000Z',
    );
    expect(parseEuraxessDate('2027-02-01T23:59:00Z')?.toISOString()).toBe(
      '2027-02-01T23:59:00.000Z',
    );
    expect(parseEuraxessDate('not-a-valid-date')).toBeNull();

    const sanitized = extractEuraxessPlainText(
      'CALL FOR R&amp;amp;D FELLOWSHIP&amp;nbsp;&lt;script&gt;steal()&lt;/script&gt;<style>.x{}</style><p>Apply now.</p>',
    );
    expect(sanitized).toBe('CALL FOR R&D FELLOWSHIP Apply now.');
    expect(sanitized).not.toContain('steal()');
  });
});

describe('EuraxessRssAdapter ingestion, classification, deduplication & reconciliation safety', () => {
  it('ingests namespaced RSS items, handles missing optional fields, deduplicates duplicates, and preserves provenance', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords, getOpportunitySkills } =
      createInMemoryPrismaMock();
    const reg = await registerEuraxessSource({ db: client, dryRun: false });
    const sourceMeta = createEuraxessSource({ id: reg.source!.id });

    const rssXml = `<?xml version="1.0" encoding="utf-8"?>
<rss xmlns:dc="http://purl.org/dc/elements/1.1/"
     xmlns:content="http://purl.org/dc/elements/1.1/"
     xmlns:euraxess="https://euraxess.ec.europa.eu/ns"
     version="2.0">
  <channel>
    <title>EURAXESS Jobs</title>
    <link>https://euraxess.ec.europa.eu/</link>
    <item>
      <title>Research Fellowship &amp; MSCA Grant</title>
      <link>https://euraxess.ec.europa.eu/jobs/483930?utm_source=rss</link>
      <description><![CDATA[CALL FOR APPLICATIONS FOR A RESEARCH FELLOWSHIP&amp;nbsp;<script>alert(1)</script><p>Work on biotechnology.</p>]]></description>
      <pubDate>Mon, 30 Nov 26 15:54:31 +0100</pubDate>
      <dc:creator>Universidade Católica Portuguesa</dc:creator>
      <dc:subject>Biotechnology</dc:subject>
      <category>Clean Tech</category>
      <euraxess:deadline>2027-01-31T23:59:00Z</euraxess:deadline>
      <euraxess:country>Portugal</euraxess:country>
      <euraxess:location>Porto, Portugal</euraxess:location>
      <euraxess:workMode>Hybrid</euraxess:workMode>
      <guid isPermaLink="false">483930</guid>
    </item>
    <item>
      <title>Research Fellowship &amp; MSCA Grant</title>
      <link>https://euraxess.ec.europa.eu/jobs/483930?fbclid=duplicate</link>
      <description>Duplicate entry with tracking query parameter updated safely.</description>
      <pubDate>Mon, 30 Nov 26 16:00:00 +0100</pubDate>
      <dc:creator>Universidade Católica Portuguesa</dc:creator>
      <dc:subject>Biotechnology</dc:subject>
      <category>Clean Tech</category>
      <euraxess:deadline>2027-01-31T23:59:00Z</euraxess:deadline>
      <euraxess:country>Portugal</euraxess:country>
      <euraxess:location>Porto, Portugal</euraxess:location>
      <euraxess:workMode>Hybrid</euraxess:workMode>
      <guid isPermaLink="false">483930</guid>
    </item>
    <item>
      <title>PhD Position in Formal Verification</title>
      <link>https://euraxess.ec.europa.eu/jobs/483929</link>
      <description>Doctoral researcher vacancy in computer science without optional country or deadline.</description>
    </item>
    <item>
      <title>Summer Traineeship in AI Safety</title>
      <link>https://euraxess.ec.europa.eu/jobs/483955</link>
      <description>Six-month paid student traineeship.</description>
      <dc:creator>recruiter@personal-only.example</dc:creator>
      <guid isPermaLink="false">483955</guid>
    </item>
    <item>
      <title>Assistant Professor of Mathematical Analysis</title>
      <link>https://euraxess.ec.europa.eu/jobs/483926</link>
      <description>Permanent faculty competition excluded by default.</description>
      <dc:creator>University of Warsaw</dc:creator>
      <guid isPermaLink="false">483926</guid>
    </item>
  </channel>
</rss>`;

    const fetchMock = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(xmlResponse(rssXml));
    const summary = await executeSourceAdapter(
      euraxessRssAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://euraxess.ec.europa.eu/job-feed',
    );
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(5);
    expect(summary.createdCount).toBe(3);
    expect(summary.updatedCount).toBe(1);
    expect(summary.skippedCount).toBe(1);
    expect(summary.failedCount).toBe(0);

    const opps = getOpportunities();
    expect(opps).toHaveLength(3);

    const fellow = opps.find((o) => o.applicationUrl === 'https://euraxess.ec.europa.eu/jobs/483930');
    expect(fellow?.category).toBe('FELLOWSHIP');
    expect(fellow?.organization).toBe('Universidade Católica Portuguesa');
    expect(fellow?.countryCode).toBe('PT');
    expect(fellow?.location).toBe('Porto, Portugal');
    expect(fellow?.workMode).toBe('HYBRID');
    expect(fellow?.applicationDeadline?.toISOString()).toBe('2027-01-31T23:59:00.000Z');
    expect(fellow?.publishedAt?.toISOString()).toBe('2026-11-30T15:00:00.000Z');
    expect(getOpportunitySkills().map((s) => s.name)).toEqual(
      expect.arrayContaining(['Biotechnology', 'Clean Tech']),
    );

    // Item without GUID uses deterministic sha256 fallback and leaves optional fields null/UNKNOWN.
    const phd = opps.find((o) => o.title === 'PhD Position in Formal Verification');
    expect(phd?.category).toBe('UNKNOWN');
    expect(phd?.organization).toBeNull();
    expect(phd?.countryCode).toBe('UNKNOWN');
    expect(phd?.applicationDeadline).toBeNull();
    expect(phd?.publishedAt).toBeNull();

    const phdDetail = await getOpportunityById(phd!.id, client);
    expect(phdDetail.sourceRecords[0]?.externalId).toMatch(/^euraxess_[0-9a-f]{32}$/);

    // Traineeship mapped to INTERNSHIP, personal email creator stripped from organization.
    const trainee = opps.find((o) => o.title === 'Summer Traineeship in AI Safety');
    expect(trainee?.category).toBe('INTERNSHIP');
    expect(trainee?.organization).toBeNull();

    // Faculty competition excluded
    expect(opps.some((o) => o.title.includes('Assistant Professor'))).toBe(false);

    for (const sr of getOpportunitySourceRecords()) {
      expect(Buffer.byteLength(JSON.stringify(sr.rawPayload), 'utf8')).toBeLessThanOrEqual(
        MAX_RAW_PAYLOAD_BYTES,
      );
    }
  });

  it('distinguishes empty valid feeds from failed HTTP/XML runs and isolates invalid items as PARTIAL', async () => {
    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: EURAXESS_SOURCE_KEY,
        name: 'EURAXESS Jobs & Fellowships RSS',
        provider: 'EURAXESS',
        config: { feedUrl: EURAXESS_DEFAULT_FEED_URL },
      },
      client,
    );
    const sourceMeta = createEuraxessSource({ id: sourceRow.id });

    // Empty valid RSS feed succeeds with 0 items
    const emptyFeed = `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>EURAXESS Jobs</title></channel></rss>`;
    const emptySummary = await executeSourceAdapter(
      euraxessRssAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(vi.fn<IngestionFetchLike>().mockResolvedValueOnce(xmlResponse(emptyFeed))) },
      { db: client },
    );
    expect(emptySummary.status).toBe('SUCCESS');
    expect(emptySummary.completedCompletely).toBe(true);
    expect(emptySummary.fetchedCount).toBe(0);

    // Rate limit 429 Retry-After + 502 recover cleanly and ingest 1 valid item + 1 invalid item -> PARTIAL
    const partialRss = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>EURAXESS Jobs</title>
  <item>
    <title>Valid Fellowship Item</title>
    <link>https://euraxess.ec.europa.eu/jobs/500001</link>
    <description>Research fellowship description.</description>
    <guid isPermaLink="false">500001</guid>
  </item>
  <item>
    <title>Broken Unsafe Item</title>
    <link>javascript:alert(1)</link>
    <description>Invalid link protocol.</description>
    <guid isPermaLink="false">500002</guid>
  </item>
</channel></rss>`;

    const retryThenPartialFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(xmlResponse('rate limited', 429, { 'retry-after': '0' }))
      .mockResolvedValueOnce(xmlResponse('upstream error', 502))
      .mockResolvedValueOnce(xmlResponse(partialRss));

    const partialSummary = await executeSourceAdapter(
      euraxessRssAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(retryThenPartialFetch) },
      { db: client },
    );
    expect(retryThenPartialFetch).toHaveBeenCalledTimes(3);
    expect(partialSummary.status).toBe('PARTIAL');
    expect(partialSummary.completedCompletely).toBe(false);
    expect(partialSummary.createdCount).toBe(1);
    expect(partialSummary.failedCount).toBe(1);
    expect(partialSummary.markedMissingCount).toBe(0);

    // HTTP 404 or oversized HTTP response FAILS without closing existing OPEN opportunities
    const notFoundSummary = await executeSourceAdapter(
      euraxessRssAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(vi.fn<IngestionFetchLike>().mockResolvedValueOnce(xmlResponse('Not Found', 404))) },
      { db: client },
    );
    expect(notFoundSummary.status).toBe('FAILED');
    expect(notFoundSummary.completedCompletely).toBe(false);

    const oversizedSourceMeta = createEuraxessSource({
      id: sourceRow.id,
      config: { feedUrl: EURAXESS_DEFAULT_FEED_URL, maxFeedBytes: 1024 },
    });
    const hugeHttpBody = `<rss version="2.0"><channel><item><title>A</title><description>${'x'.repeat(5000)}</description></item></channel></rss>`;
    const hugeRun = await executeSourceAdapter(
      euraxessRssAdapter,
      oversizedSourceMeta,
      { httpClient: createFastHttpClient(vi.fn<IngestionFetchLike>().mockResolvedValueOnce(xmlResponse(hugeHttpBody))) },
      { db: client },
    );
    expect(hugeRun.status).toBe('FAILED');
    expect(hugeRun.completedCompletely).toBe(false);

    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunities()[0]?.status).toBe('OPEN');
    expect(getOpportunitySourceRecords()[0]?.availability).toBe('ACTIVE');
    expect((await listOpportunities({ status: 'OPEN' }, client)).total).toBe(1);

    const adapterDirect = new EuraxessRssAdapter();
    expect(adapterDirect.extractExternalId(null)).toBeNull();
  });
});
