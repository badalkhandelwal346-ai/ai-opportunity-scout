import { describe, expect, it, vi } from 'vitest';
import { smartRecruitersAdapter } from '../src/ingestion/adapters/smartrecruiters.adapter.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  buildCernSourceDefinitionInput,
  CERN_SOURCE_KEY,
  registerCernSource,
} from '../src/ingestion/registry/cern.source.js';
import type { SourceMetadata } from '../src/ingestion/types.js';
import {
  createOrUpdateSourceDefinition,
  getOpportunityById,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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

describe('M3.4.2 CERN source configuration & idempotent registration', () => {
  it('1 & 3. builds valid CERN SmartRecruiters source configuration without forcing defaultCountryCode or enabling polling', () => {
    const validated = buildCernSourceDefinitionInput();

    expect(validated.definition.sourceKey).toBe(CERN_SOURCE_KEY);
    expect(validated.definition.sourceKey).toBe('sr-cern');
    expect(validated.definition.provider).toBe('SMARTRECRUITERS');
    expect(validated.definition.name).toBe('CERN');
    expect(validated.definition.enabled).toBe(false);
    expect(validated.definition.baseUrl).toBe('https://api.smartrecruiters.com/v1/companies');
    expect(validated.definition.boardUrl).toBe('https://careers.smartrecruiters.com/CERN');

    expect(validated.adapterConfig).toEqual({
      companyIdentifier: 'CERN',
      organizationName: 'CERN',
      includeOtherRoles: false,
      pageSize: 100,
      maxPages: 5,
      maxDescriptionLength: 16000,
    });
    expect(validated.adapterConfig.defaultCountryCode).toBeUndefined();
    expect(validated.postingsUrl).toBe(
      'https://api.smartrecruiters.com/v1/companies/CERN/postings?destination=PUBLIC&limit=100&offset=0',
    );
  });

  it('2, 4, 5 & 12. supports dry-run and idempotent registration without triggering ingestion or deleting unrelated data', async () => {
    const {
      client,
      getSources,
      getIngestionRuns,
      getOpportunities,
      getOpportunitySourceRecords,
    } = createInMemoryPrismaMock();

    // Seed an unrelated source & opportunity to ensure registration never touches them.
    const existingOtherSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-unrelated',
        name: 'Unrelated Org',
        provider: 'GREENHOUSE',
        config: { boardSlug: 'unrelated' },
      },
      client,
    );
    await upsertOpportunityFromSource(
      {
        sourceId: existingOtherSource.id,
        externalId: 'ext-unrelated-1',
        title: 'Existing Summer Intern',
        organization: 'Unrelated Org',
        category: 'INTERNSHIP',
        description: 'Unrelated opportunity that must stay intact.',
        applicationUrl: 'https://boards.greenhouse.io/unrelated/jobs/1',
        countryCode: 'IN',
        workMode: 'REMOTE',
        status: 'OPEN',
        skills: [],
      },
      client,
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Dry-run before creation makes zero writes.
    const dryRunCreate = await registerCernSource({ db: client, dryRun: true });
    expect(dryRunCreate.dryRun).toBe(true);
    expect(dryRunCreate.action).toBe('would_create');
    expect(dryRunCreate.existingSourceId).toBeNull();
    expect(dryRunCreate.source).toBeNull();
    expect(getSources()).toHaveLength(1);

    // First real registration creates sr-cern cleanly.
    const createdResult = await registerCernSource({ db: client, dryRun: false });
    expect(createdResult.dryRun).toBe(false);
    expect(createdResult.action).toBe('created');
    expect(createdResult.source?.sourceKey).toBe('sr-cern');
    expect(createdResult.source?.provider).toBe('SMARTRECRUITERS');
    expect(createdResult.source?.enabled).toBe(false);
    expect(getSources()).toHaveLength(2);

    // Dry-run after creation detects existing source without writing.
    const dryRunUpdate = await registerCernSource({ db: client, dryRun: true });
    expect(dryRunUpdate.action).toBe('would_update');
    expect(dryRunUpdate.existingSourceId).toBe(createdResult.source?.id);

    // Second real registration updates in-place (no duplicate sr-cern rows).
    const updatedResult = await registerCernSource({ db: client, dryRun: false });
    expect(updatedResult.action).toBe('updated');
    expect(updatedResult.source?.id).toBe(createdResult.source?.id);
    expect(getSources()).toHaveLength(2);

    // Verify no ingestion runs, no external HTTP requests, and unrelated opportunity preserved.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getIngestionRuns()).toHaveLength(0);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunitySourceRecords()).toHaveLength(1);
    expect(getOpportunities()[0]?.title).toBe('Existing Summer Intern');

    fetchSpy.mockRestore();
  });
});

describe('M3.4.2 CERN compatibility, customField classification, and unpublishOn semantics', () => {
  it('6, 7, 8, 9 & 10. classifies CERN student programmes vs graduates/staff accurately and preserves unpublishOn safely', async () => {
    const {
      client,
      getOpportunities,
      getOpportunitySourceRecords,
    } = createInMemoryPrismaMock();

    const reg = await registerCernSource({ db: client, dryRun: false });
    const sourceMeta: SourceMetadata = {
      id: reg.source!.id,
      sourceKey: reg.source!.sourceKey,
      name: reg.source!.name,
      provider: 'SMARTRECRUITERS',
      baseUrl: reg.source!.baseUrl,
      boardUrl: reg.source!.boardUrl,
      pollIntervalMinutes: reg.source!.pollIntervalMinutes,
      config: reg.adapterConfig,
    };

    const fetchMock = vi.fn<IngestionFetchLike>(async (input) => {
      const url = String(input);

      if (url.includes('/companies/CERN/postings?destination=PUBLIC&limit=100&offset=0')) {
        return jsonResponse({
          offset: 0,
          limit: 100,
          totalFound: 8,
          content: [
            {
              id: '744000166254249',
              name: 'Technical Studentship - IT, Mathematics & Robotics 2027-2',
              company: { identifier: 'CERN', name: 'CERN' },
              releasedDate: '2026-12-09T15:19:27.971Z',
              unpublishOn: '2027-03-03T23:00:00.000Z',
              location: { city: 'Geneva', region: 'GENEVA', country: 'ch', remote: false, hybrid: false },
              typeOfEmployment: { label: 'Full-time' },
              experienceLevel: { label: 'Entry Level' },
              customField: [
                { fieldId: '581b3d7ae4b07094e608f782', fieldLabel: 'Programme', valueLabel: 'Technical Students' },
              ],
            },
            {
              id: '744000166231714',
              name: 'Administrative Student Programme 2027-2',
              company: { identifier: 'CERN', name: 'CERN' },
              releasedDate: '2026-12-09T13:54:12.266Z',
              unpublishOn: '2027-03-03T23:00:00.000Z',
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Full-time' },
              experienceLevel: { label: 'Entry Level' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Administrative Students' }],
            },
            {
              id: '744000159603499',
              name: 'CERN Summer Student Programme 2027 (Member and Non-Member State)',
              company: { identifier: 'CERN', name: 'CERN' },
              releasedDate: '2026-12-01T10:00:00.000Z',
              unpublishOn: '2027-01-21T23:00:00.000Z',
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Intern' },
              experienceLevel: { label: 'Entry Level' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Summer Students' }],
            },
            {
              id: '744000161308760',
              name: 'Short Term Internship 2027 - LEGAL',
              company: { identifier: 'CERN', name: 'CERN' },
              // No unpublishOn and minimal optional fields (no location.country)
              typeOfEmployment: { label: 'Intern' },
              experienceLevel: { label: 'Internship' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Trainees' }],
            },
            {
              id: '744000166237984',
              name: 'Doctoral Student Programme 2027-2',
              company: { identifier: 'CERN', name: 'CERN' },
              unpublishOn: '2027-03-03T23:00:00.000Z',
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Full-time' },
              experienceLevel: { label: 'Entry Level' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Doctoral Students' }],
            },
            {
              id: '744000999000001',
              name: 'CERN Research Fellowship 2027',
              company: { identifier: 'CERN', name: 'CERN' },
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Contract' },
            },
            {
              id: '744000167208679',
              name: 'State Relations Junior Officer (SR-SE-NMS-2026-277-GRAE)',
              company: { identifier: 'CERN', name: 'CERN' },
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Full-time' },
              experienceLevel: { label: 'Entry Level' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Early Career Professionals' }],
            },
            {
              id: '744000166999574',
              name: 'CMMS Technical Engineer (SCE-SAM-2026-233-LD)',
              company: { identifier: 'CERN', name: 'CERN' },
              location: { city: 'Geneva', country: 'ch', remote: false },
              typeOfEmployment: { label: 'Contract' },
              experienceLevel: { label: 'Not Applicable' },
              customField: [{ fieldLabel: 'Programme', valueLabel: 'Limited duration Staff' }],
            },
          ],
        });
      }

      const idMatch = url.match(/\/postings\/([^/?]+)$/);
      if (idMatch) {
        const postingId = idMatch[1]!;
        return jsonResponse({
          id: postingId,
          applyUrl: `https://jobs.smartrecruiters.com/CERN/${postingId}?oga=true`,
          jobAd: {
            sections: {
              jobDescription: {
                title: 'Job Description',
                text: `<p>Official CERN posting details for ${postingId}.</p>`,
              },
            },
          },
        });
      }

      throw new Error(`Unexpected URL: ${url}`);
    });

    const summary = await executeSourceAdapter(
      smartRecruitersAdapter,
      sourceMeta,
      { httpClient: createFastHttpClient(fetchMock) },
      { db: client },
    );

    // 1 list page + 6 eligible detail fetches (2 regular/GRAE/LD roles filtered BEFORE detail fetch!)
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(summary.status).toBe('SUCCESS');
    expect(summary.completedCompletely).toBe(true);
    expect(summary.fetchedCount).toBe(8);
    expect(summary.createdCount).toBe(6);
    expect(summary.skippedCount).toBe(2);
    expect(summary.failedCount).toBe(0);

    const opps = getOpportunities();
    expect(opps).toHaveLength(6);

    const techStudent = opps.find((o) => o.title.startsWith('Technical Studentship'));
    expect(techStudent?.category).toBe('INTERNSHIP');
    expect(techStudent?.countryCode).toBe('CH');
    expect(techStudent?.workMode).toBe('ONSITE');
    // unpublishOn must NOT be blindly mapped to applicationDeadline.
    expect(techStudent?.applicationDeadline).toBeNull();
    expect(techStudent?.status).toBe('OPEN');

    const adminStudent = opps.find((o) => o.title.startsWith('Administrative Student Programme'));
    expect(adminStudent?.category).toBe('INTERNSHIP');

    const summerStudent = opps.find((o) => o.title.startsWith('CERN Summer Student Programme'));
    expect(summerStudent?.category).toBe('INTERNSHIP');

    const shortTerm = opps.find((o) => o.title.startsWith('Short Term Internship'));
    expect(shortTerm?.category).toBe('INTERNSHIP');
    // No forced defaultCountryCode on globally distributed/unspecified location, and absent unpublishOn stays OPEN.
    expect(shortTerm?.countryCode).toBe('UNKNOWN');
    expect(shortTerm?.status).toBe('OPEN');
    expect(shortTerm?.applicationDeadline).toBeNull();

    const doctoral = opps.find((o) => o.title.startsWith('Doctoral Student Programme'));
    expect(doctoral?.category).toBe('UNKNOWN');

    const fellow = opps.find((o) => o.title.startsWith('CERN Research Fellowship'));
    expect(fellow?.category).toBe('FELLOWSHIP');

    // Filtered out regular roles: GRAE and Limited duration Staff
    expect(opps.some((o) => o.title.includes('GRAE'))).toBe(false);
    expect(opps.some((o) => o.title.includes('CMMS Technical Engineer'))).toBe(false);

    // Verify custom Programme & unpublishOn provenance safely preserved in rawPayload
    const techSourceRec = getOpportunitySourceRecords().find(
      (sr) => sr.externalId === '744000166254249',
    );
    expect((techSourceRec?.rawPayload as Record<string, unknown>)?.programme).toBe(
      'Technical Students',
    );
    expect((techSourceRec?.rawPayload as Record<string, unknown>)?.unpublishOn).toBe(
      '2027-03-03T23:00:00.000Z',
    );

    const shortTermRec = getOpportunitySourceRecords().find(
      (sr) => sr.externalId === '744000161308760',
    );
    expect((shortTermRec?.rawPayload as Record<string, unknown>)?.programme).toBe('Trainees');
    expect((shortTermRec?.rawPayload as Record<string, unknown>)?.unpublishOn).toBeNull();

    const fetchedDetail = await getOpportunityById(techStudent!.id, client);
    expect(fetchedDetail.sourceRecords[0]?.source.sourceKey).toBe('sr-cern');
  });
});
