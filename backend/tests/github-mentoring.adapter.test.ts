import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildGitHubContentsUrl,
  buildGitHubRawUrl,
  GitHubMentoringAdapter,
  githubMentoringAdapter,
  githubMentoringSourceConfigSchema,
  parseMentorshipDateOrRange,
  parseMentorshipTermMarkdown,
  resolveGitHubMentoringSourceConfig,
  sanitizeMentorshipText,
} from '../src/ingestion/adapters/github-mentoring.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import { createOrUpdateSourceDefinition, getOpportunityById } from '../src/services/opportunity.service.js';
import { MAX_RAW_PAYLOAD_BYTES } from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createGitHubSource(overrides: Partial<SourceMetadata> = {}): SourceMetadata {
  return {
    id: 'src_gh_lfx_1',
    sourceKey: 'github-cncf-lfx',
    name: 'CNCF LFX Mentorship',
    provider: 'GITHUB_REPO',
    baseUrl: null,
    boardUrl: 'https://github.com/cncf/mentoring/tree/main/programs/lfx-mentorship',
    pollIntervalMinutes: 720,
    config: {
      owner: 'cncf',
      repo: 'mentoring',
      branch: 'main',
      programPath: 'programs/lfx-mentorship',
      maxTerms: 3,
      maxProjects: 200,
      includeCompletedTerms: false,
      includeUpcomingTerms: true,
    },
    ...overrides,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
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
    maxRetryAfterMs: 60000,
    random: () => 0.5,
  });
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.GITHUB_TOKEN;
});

describe('1. GitHubMentoring source configuration & URL validation', () => {
  it('validates defaults and strict options while rejecting credentials, invalid repos, and untrusted hosts', async () => {
    const defaults = githubMentoringSourceConfigSchema.parse({});
    expect(defaults).toEqual({
      owner: 'cncf',
      repo: 'mentoring',
      branch: 'main',
      programPath: 'programs/lfx-mentorship',
      maxTerms: 3,
      maxProjects: 200,
      maxDescriptionLength: 16000,
      includeCompletedTerms: false,
      includeUpcomingTerms: true,
    });

    const source = createGitHubSource();
    const resolved = resolveGitHubMentoringSourceConfig(source);
    expect(buildGitHubContentsUrl(resolved)).toBe(
      'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship?ref=main&per_page=100',
    );
    expect(
      buildGitHubRawUrl(resolved, 'programs/lfx-mentorship/2026/03-Sep-Nov/README.md'),
    ).toBe(
      'https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/2026/03-Sep-Nov/README.md',
    );

    expect(() => githubMentoringSourceConfigSchema.parse({ owner: '-bad-' })).toThrow();
    expect(() => githubMentoringSourceConfigSchema.parse({ repo: '../escape' })).toThrow();
    expect(() => githubMentoringSourceConfigSchema.parse({ programPath: '/leading' })).toThrow();
    expect(() =>
      githubMentoringSourceConfigSchema.parse({ githubToken: 'ghp_secret' }),
    ).toThrow();
    expect(() => githubMentoringSourceConfigSchema.parse({ token: 'ghp_secret' })).toThrow();
    expect(() =>
      githubMentoringSourceConfigSchema.parse({ unknownFlag: true }),
    ).toThrow();

    expect(() =>
      resolveGitHubMentoringSourceConfig(createGitHubSource({ baseUrl: 'https://evil.example.com' })),
    ).toThrow(/api\.github\.com|raw\.githubusercontent\.com/i);
    expect(() =>
      resolveGitHubMentoringSourceConfig(createGitHubSource({ baseUrl: 'http://api.github.com' })),
    ).toThrow(/HTTPS/i);

    const { client } = createInMemoryPrismaMock();
    const saved = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'github-cncf-lfx',
        name: 'CNCF LFX Mentorship',
        provider: 'GITHUB_REPO',
        config: { owner: 'cncf', repo: 'mentoring', maxTerms: 2 },
      },
      client,
    );
    expect(saved.provider).toBe('GITHUB_REPO');
  });
});

describe('5, 6, 9, 10, 11, 12 & 13. Markdown parsing, date/timezone normalization, skills, and privacy sanitization', () => {
  it('parses CNCF term Markdown, normalizes timezones, strips mentor emails, and handles missing optional fields', () => {
    const sampleTermMd = `# Term 03 - 2026 September - November

Status: In progress

### Timeline

| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | Mon, Aug 3, 00:00 UTC – Tue, Aug 18, 23:59 UTC |
| Mentorship Program Begins | Mon, Sep 7 |
| Last Day of Term | Fri, Nov 27 |

## Accepted Projects

### WasmEdge Runtime

#### Support for the Wide Arithmetic Proposal

- Description:
  > ## Description
  > <script>alert(1)</script><p>Add WebAssembly Wide Arithmetic instructions and contact foo@mentor.example only on GitHub.</p>
  > ## Expected Outcome
  > 1. Implement all four instructions.
- Recommended Skills: C++, WebAssembly, \`LLVM\`
- Technologies: WebAssembly, Rust
- Mentor(s):
  - Alice Mentor (@alice, alice@secret-mentor.example)
  - Bob CoMentor (@bob, bob@secret-mentor.example)
- Upstream Issue: https://github.com/WasmEdge/WasmEdge/issues/5153
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/14d8a870-ed14-4a49-8b8c-8ac50c4605cc

### Minimal Org

#### Minimal Project Without Optional Metadata

- Description: Short minimal mentorship project without explicit skills or LFX URL.
`;

    const projects = parseMentorshipTermMarkdown(sampleTermMd, {
      repoFilePath: 'programs/lfx-mentorship/2026/03-Sep-Nov/README.md',
      termId: '2026-03-Sep-Nov',
      termLabel: '2026 Term 3: Sep-Nov',
      termStatus: 'IN_PROGRESS',
    });

    expect(projects).toHaveLength(2);

    const wasm = projects[0]!;
    expect(wasm.title).toBe('Support for the Wide Arithmetic Proposal');
    expect(wasm.cncfProject).toBe('WasmEdge Runtime');
    expect(wasm.projectUuid).toBe('14d8a870-ed14-4a49-8b8c-8ac50c4605cc');
    expect(wasm.lfxUrl).toBe(
      'https://mentorship.lfx.linuxfoundation.org/project/14d8a870-ed14-4a49-8b8c-8ac50c4605cc',
    );
    expect(wasm.skills).toEqual(['C++', 'WebAssembly', 'LLVM', 'Rust']);
    expect(wasm.description).toContain('Add WebAssembly Wide Arithmetic instructions');
    expect(wasm.description).toContain('Expected Outcome');
    expect(wasm.description).not.toContain('<script>');
    expect(wasm.description).not.toContain('alice@secret-mentor.example');
    expect(wasm.description).not.toContain('bob@secret-mentor.example');
    expect(wasm.description).not.toContain('foo@mentor.example');
    expect(wasm.timeline.applicationOpenAt?.toISOString()).toBe('2026-08-03T00:00:00.000Z');
    expect(wasm.timeline.applicationDeadline?.toISOString()).toBe('2026-08-18T23:59:00.000Z');
    expect(wasm.timeline.mentorshipStartAt?.toISOString()).toBe('2026-09-07T00:00:00.000Z');
    expect(wasm.timeline.mentorshipEndAt?.toISOString()).toBe('2026-11-27T23:59:59.000Z');

    const minimal = projects[1]!;
    expect(minimal.projectUuid).toBeNull();
    expect(minimal.skills).toEqual([]);
    expect(minimal.eligibilityCriteria).toBeNull();

    // Timezone conversion checks (explicit parenthetical UTC & IST offset)
    const pstRange = parseMentorshipDateOrRange(
      'Wednesday, February 5 - Tuesday February 18, 2025 11AM PST (19:00 UTC)',
    );
    expect(pstRange.start?.toISOString()).toBe('2025-02-05T00:00:00.000Z');
    expect(pstRange.end?.toISOString()).toBe('2025-02-18T19:00:00.000Z');

    const istSingle = parseMentorshipDateOrRange('Nov 24, 2026 5:30 PM IST');
    expect(istSingle.end?.toISOString()).toBe('2026-11-24T12:00:00.000Z');

    expect(sanitizeMentorshipText('<b>Hello</b> mail@person.org [Docs](https://docs.example.com)')).toBe(
      'Hello [redacted-email] Docs (https://docs.example.com)',
    );
  });
});

describe('2, 3, 4, 7, 8, 14, 15, 16, 17, 18, 19, 20, 21, 22 & 23. Discovery, cycles, rate limits, errors, and persistence', () => {
  it('dynamically discovers paginated GitHub terms, handles multiple terms, enforces cycle identity, and strips PII safely', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T12:00:00.000Z'));

    process.env.GITHUB_TOKEN = 'ghp_secret_unit_test_token_value';

    const { client, getOpportunities, getOpportunitySourceRecords, getOpportunitySkills } =
      createInMemoryPrismaMock();

    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'github-cncf-lfx',
        name: 'CNCF LFX Mentorship',
        provider: 'GITHUB_REPO',
        config: {
          owner: 'cncf',
          repo: 'mentoring',
          maxTerms: 2,
          includeCompletedTerms: true,
          includeUpcomingTerms: true,
        },
      },
      client,
    );
    const sourceMeta = createGitHubSource({
      id: sourceRow.id,
      config: sourceRow.config as Record<string, unknown>,
    });

    const authHeadersSentToHosts: Array<{ url: string; hasAuth: boolean }> = [];

    const fetchMock = vi.fn<IngestionFetchLike>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      authHeadersSentToHosts.push({ url, hasAuth: headers.has('authorization') });

      // Paginated root contents directory via GitHub Link rel="next" header
      if (url === 'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship?ref=main&per_page=100') {
        return jsonResponse(
          [
            {
              name: 'README.md',
              path: 'programs/lfx-mentorship/README.md',
              type: 'file',
            },
          ],
          200,
          {
            link: '<https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship?ref=main&per_page=100&page=2>; rel="next"',
          },
        );
      }

      if (url === 'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship?ref=main&per_page=100&page=2') {
        return jsonResponse([
          { name: '2026', path: 'programs/lfx-mentorship/2026', type: 'dir' },
          // Unrelated 2020 directory must NOT be fetched because 2026 satisfies maxTerms
          { name: '2020', path: 'programs/lfx-mentorship/2020', type: 'dir' },
        ]);
      }

      if (url === 'https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/README.md') {
        return textResponse(`# LFX Mentorship
| Year | Term | Status | Details |
|---|---|---|---|
| 2026 | Term 3: Sep-Nov | In progress | [2026 Term 3](2026/03-Sep-Nov/README.md) |
| 2026 | Term 1: Mar-May | Completed | [2026 Term 1](2026/01-Mar-May/README.md) |

### Eligibility
Must be eligible to participate globally.
`);
      }

      if (url === 'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship/2026?ref=main&per_page=100') {
        return jsonResponse([
          { name: '03-Sep-Nov', path: 'programs/lfx-mentorship/2026/03-Sep-Nov', type: 'dir' },
          { name: '01-Mar-May', path: 'programs/lfx-mentorship/2026/01-Mar-May', type: 'dir' },
        ]);
      }

      if (url === 'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship/2026/03-Sep-Nov?ref=main&per_page=100') {
        return jsonResponse([
          { name: 'README.md', path: 'programs/lfx-mentorship/2026/03-Sep-Nov/README.md', type: 'file' },
          { name: 'project_ideas.md', path: 'programs/lfx-mentorship/2026/03-Sep-Nov/project_ideas.md', type: 'file' },
        ]);
      }

      if (url === 'https://api.github.com/repos/cncf/mentoring/contents/programs/lfx-mentorship/2026/01-Mar-May?ref=main&per_page=100') {
        return jsonResponse([
          { name: 'README.md', path: 'programs/lfx-mentorship/2026/01-Mar-May/README.md', type: 'file' },
        ]);
      }

      if (url === 'https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/2026/03-Sep-Nov/project_ideas.md') {
        return textResponse('# Project proposals have moved\nSee README.');
      }

      if (url === 'https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/2026/03-Sep-Nov/README.md') {
        return textResponse(`# Term 03 - 2026 September - November
Status: In progress

| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | Mon, Aug 3, 00:00 UTC – Tue, Aug 18, 23:59 UTC |
| Mentorship Program Begins | Mon, Sep 7 |
| Last Day of Term | Fri, Nov 27 |

## Accepted Projects

### Volcano
#### Scheduler Optimization
- Description: Improve gang scheduling algorithms.
- Recommended Skills: Go, Kubernetes
- Mentor(s):
  - Mentor Name (@mentor, private-mentor@example.com)
- Upstream Issue: https://github.com/volcano-sh/volcano/issues/5751
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/087b7172-482e-4ae8-af7a-a27f56fbe09f?utm_source=github
`);
      }

      if (url === 'https://raw.githubusercontent.com/cncf/mentoring/main/programs/lfx-mentorship/2026/01-Mar-May/README.md') {
        return textResponse(`# Term 01 - 2026 March - May
Status: Completed

| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | Mon, Feb 2, 00:00 UTC – Tue, Feb 17, 23:59 UTC |
| Mentorship Program Begins | Mon, Mar 2 |
| Last Day of Term | Fri, May 29 |

## Accepted Projects

### Volcano
#### Scheduler Optimization
- Description: Cycle 1 scheduling optimization project.
- Recommended Skills: Go
- Mentor(s):
  - Past Mentor (@past, old-mentor@example.com)
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/11111111-2222-3333-4444-555555555555
`);
      }

      throw new Error(`Unexpected URL fetched: ${url}`);
    });

    const summary = await executeSourceAdapter(
      githubMentoringAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(2);
    expect(summary.createdCount).toBe(2);

    // Ensure 2020 unrelated directory was NOT fetched.
    expect(
      authHeadersSentToHosts.some((r) => r.url.includes('/2020')),
    ).toBe(false);

    // Token sent ONLY to api.github.com, NEVER to raw.githubusercontent.com.
    for (const req of authHeadersSentToHosts) {
      if (req.url.startsWith('https://api.github.com/')) {
        expect(req.hasAuth).toBe(true);
      } else {
        expect(req.hasAuth).toBe(false);
      }
    }

    const opportunities = getOpportunities();
    expect(opportunities).toHaveLength(2);

    // Active term project: category OTHER (mentorship), normalized LFX URL, skills, GLOBAL/REMOTE, OPEN
    const activeTermProj = opportunities.find((o) =>
      o.applicationUrl.includes('087b7172-482e-4ae8-af7a-a27f56fbe09f'),
    );
    expect(activeTermProj).toBeDefined();
    expect(activeTermProj?.category).toBe('OTHER');
    expect(activeTermProj?.status).toBe('OPEN');
    expect(activeTermProj?.countryCode).toBe('GLOBAL');
    expect(activeTermProj?.workMode).toBe('REMOTE');
    expect(activeTermProj?.applicationUrl).toBe(
      'https://mentorship.lfx.linuxfoundation.org/project/087b7172-482e-4ae8-af7a-a27f56fbe09f',
    );
    expect(activeTermProj?.applicationDeadline?.toISOString()).toBe('2026-08-18T23:59:00.000Z');
    expect(activeTermProj?.eligibilityCriteria).toContain('globally');
    expect(getOpportunitySkills().map((s) => s.name)).toEqual(
      expect.arrayContaining(['Go', 'Kubernetes']),
    );

    // Completed term project preserves separate cycle record and CLOSED status
    const completedTermProj = opportunities.find((o) =>
      o.applicationUrl.includes('11111111-2222-3333-4444-555555555555'),
    );
    expect(completedTermProj).toBeDefined();
    expect(completedTermProj?.status).toBe('CLOSED');

    const detailedActive = await getOpportunityById(activeTermProj!.id, client);
    expect(detailedActive.sourceRecords[0]?.externalId).toBe(
      '2026-03-Sep-Nov:087b7172-482e-4ae8-af7a-a27f56fbe09f',
    );

    // Verify mentor emails & GITHUB_TOKEN NEVER appear anywhere in persisted records or logs
    const serializedDb = JSON.stringify({
      opportunities,
      sourceRecords: getOpportunitySourceRecords(),
      summary,
    });
    for (const sr of getOpportunitySourceRecords()) {
      expect(Buffer.byteLength(JSON.stringify(sr.rawPayload), 'utf8')).toBeLessThanOrEqual(
        MAX_RAW_PAYLOAD_BYTES,
      );
    }
    expect(serializedDb).not.toContain('private-mentor@example.com');
    expect(serializedDb).not.toContain('old-mentor@example.com');
    expect(serializedDb).not.toContain('ghp_secret_unit_test_token_value');
  });

  it('handles empty repo cleanly and treats GitHub 403 rate limits with Retry-After as retryable failure, not empty repo', async () => {
    const { client, getOpportunities } = createInMemoryPrismaMock();
    const emptySourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'github-empty',
        name: 'Empty Mentoring',
        provider: 'GITHUB_REPO',
        config: { owner: 'cncf', repo: 'mentoring' },
      },
      client,
    );
    const emptySourceMeta = createGitHubSource({
      id: emptySourceRow.id,
      sourceKey: 'github-empty',
    });

    const emptyFetch = vi.fn<IngestionFetchLike>().mockResolvedValueOnce(jsonResponse([]));
    const emptySummary = await executeSourceAdapter(
      githubMentoringAdapter,
      emptySourceMeta,
      { httpClient: createFastHttpClient(emptyFetch) },
      { db: client },
    );
    expect(emptySummary.status).toBe('SUCCESS');
    expect(emptySummary.completedCompletely).toBe(true);
    expect(getOpportunities()).toHaveLength(0);

    // GitHub 403 rate limit WITH Retry-After=0 retries cleanly and recovers!
    const rateLimitRecoverFetch = vi
      .fn<IngestionFetchLike>()
      .mockResolvedValueOnce(
        jsonResponse(
          { message: 'API rate limit exceeded' },
          403,
          { 'retry-after': '0', 'x-ratelimit-remaining': '0' },
        ),
      )
      .mockResolvedValueOnce(jsonResponse([]));

    const recoveredSummary = await executeSourceAdapter(
      githubMentoringAdapter,
      emptySourceMeta,
      { httpClient: createFastHttpClient(rateLimitRecoverFetch) },
      { db: client },
    );
    expect(rateLimitRecoverFetch).toHaveBeenCalledTimes(2);
    expect(recoveredSummary.status).toBe('SUCCESS');

    // Persistent 403 rate limit exhausts retries and FAILS the run cleanly (never returns empty repo!)
    process.env.GITHUB_TOKEN = 'ghp_secret_never_leak';
    const persistent403Fetch = vi.fn<IngestionFetchLike>().mockImplementation(async () =>
      jsonResponse(
        { message: 'secondary rate limit' },
        403,
        { 'x-ratelimit-remaining': '0', 'retry-after': '0' },
      ),
    );

    const failedRateLimitSummary = await executeSourceAdapter(
      githubMentoringAdapter,
      emptySourceMeta,
      { httpClient: createFastHttpClient(persistent403Fetch) },
      { db: client },
    );
    expect(failedRateLimitSummary.status).toBe('FAILED');
    expect(failedRateLimitSummary.completedCompletely).toBe(false);
    expect(JSON.stringify(failedRateLimitSummary)).not.toContain('ghp_secret_never_leak');
  });

  it('isolates raw-file fetch failures and malformed Markdown projects as PARTIAL without closing prior OPEN projects', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T12:00:00.000Z'));

    const { client, getOpportunities, getOpportunitySourceRecords } = createInMemoryPrismaMock();
    const sourceRow = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'github-partial',
        name: 'Partial Mentoring',
        provider: 'GITHUB_REPO',
        config: { owner: 'cncf', repo: 'mentoring', maxTerms: 2 },
      },
      client,
    );
    const sourceMeta = createGitHubSource({
      id: sourceRow.id,
      sourceKey: 'github-partial',
      config: sourceRow.config as Record<string, unknown>,
    });

    // Run 1: cleanly ingest 1 project
    const run1Fetch = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);
      if (url.includes('/contents/programs/lfx-mentorship?')) {
        return jsonResponse([{ name: '2026', path: 'programs/lfx-mentorship/2026', type: 'dir' }]);
      }
      if (url.includes('/contents/programs/lfx-mentorship/2026?')) {
        return jsonResponse([{ name: '03-Sep-Nov', path: 'programs/lfx-mentorship/2026/03-Sep-Nov', type: 'dir' }]);
      }
      if (url.includes('/contents/programs/lfx-mentorship/2026/03-Sep-Nov?')) {
        return jsonResponse([
          { name: 'README.md', path: 'programs/lfx-mentorship/2026/03-Sep-Nov/README.md', type: 'file' },
        ]);
      }
      return textResponse(`# Term 03 - 2026
Status: In progress
| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | Aug 3 – Aug 18, 23:59 UTC |
## Accepted Projects
### Kept Org
#### Preserved Opportunity
- Description: Valid project persisted on run 1.
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
`);
    });

    const run1 = await executeSourceAdapter(
      githubMentoringAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(run1Fetch) },
      { db: client },
    );
    expect(run1.status).toBe('SUCCESS');
    expect(getOpportunities()).toHaveLength(1);

    // Run 2: one term file returns 500 AND another term file has a malformed project missing description!
    const run2Fetch = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);
      if (url.includes('/contents/programs/lfx-mentorship?')) {
        return jsonResponse([{ name: '2026', path: 'programs/lfx-mentorship/2026', type: 'dir' }]);
      }
      if (url.includes('/contents/programs/lfx-mentorship/2026?')) {
        return jsonResponse([
          { name: '03-Sep-Nov', path: 'programs/lfx-mentorship/2026/03-Sep-Nov', type: 'dir' },
          { name: '02-Jun-Aug', path: 'programs/lfx-mentorship/2026/02-Jun-Aug', type: 'dir' },
        ]);
      }
      if (url.includes('/contents/programs/lfx-mentorship/2026/03-Sep-Nov?')) {
        return jsonResponse([
          { name: 'README.md', path: 'programs/lfx-mentorship/2026/03-Sep-Nov/README.md', type: 'file' },
          { name: 'extra-broken.md', path: 'programs/lfx-mentorship/2026/03-Sep-Nov/extra-broken.md', type: 'file' },
        ]);
      }
      if (url.includes('/contents/programs/lfx-mentorship/2026/02-Jun-Aug?')) {
        return jsonResponse([
          { name: 'README.md', path: 'programs/lfx-mentorship/2026/02-Jun-Aug/README.md', type: 'file' },
        ]);
      }
      if (url.endsWith('/2026/03-Sep-Nov/README.md')) {
        return textResponse(`# Term 03 - 2026
Status: In progress
| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | Aug 3 – Aug 18, 23:59 UTC |
## Accepted Projects
### Kept Org
#### Malformed Project Missing Description
- Recommended Skills: Rust
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/bbbbbbbb-cccc-dddd-eeee-ffffffffffff
`);
      }
      if (url.endsWith('/2026/03-Sep-Nov/extra-broken.md')) {
        return textResponse('server error', 500);
      }
      if (url.endsWith('/2026/02-Jun-Aug/README.md')) {
        return textResponse(`# Term 02 - 2026
Status: In progress
| Activity | Dates (2026) |
|---|---|
| Mentee Applications Open | May 1 – May 15, 23:59 UTC |
## Accepted Projects
### Second Term Org
#### Active Window Closed Project
- Description: Applications closed in May while term runs Jun-Aug.
- LFX URL: https://mentorship.lfx.linuxfoundation.org/project/cccccccc-dddd-eeee-ffff-111111111111
`);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const run2 = await executeSourceAdapter(
      githubMentoringAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(run2Fetch) },
      { db: client },
    );

    expect(run2.status).toBe('PARTIAL');
    expect(run2.completedCompletely).toBe(false);
    expect(run2.failedCount).toBe(1);
    expect(run2.createdCount).toBe(1);
    expect(run2.markedMissingCount).toBe(0);

    // Existing OPEN project from Run 1 MUST NOT be closed by Run 2's PARTIAL scan!
    const kept = getOpportunities().find((o) => o.title === 'Preserved Opportunity');
    expect(kept?.status).toBe('OPEN');

    // Second-term project whose application deadline (May 15) passed by Aug 10 is EXPIRED (not CLOSED).
    const closedAppWindow = getOpportunities().find(
      (o) => o.title === 'Active Window Closed Project',
    );
    expect(closedAppWindow?.status).toBe('EXPIRED');

    const adapterDirect = new GitHubMentoringAdapter();
    expect(adapterDirect.extractExternalId(null)).toBeNull();
    expect(getOpportunitySourceRecords().every((sr) => sr.availability === 'ACTIVE')).toBe(true);
  });
});
