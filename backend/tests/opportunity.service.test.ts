import { describe, expect, it, vi } from 'vitest';
import {
  acquireTransactionAdvisoryLocks,
  buildOpportunityUpsertLockPairs,
  createOrUpdateSourceDefinition,
  deriveAdvisoryLockPair,
  expirePassedDeadlines,
  getOpportunityById,
  listOpportunities,
  reconcileSourceRunCompletion,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import { NotFoundError } from '../src/utils/appError.js';
import {
  areOpportunitiesCompatible,
  computeOpportunityDedupeKey,
} from '../src/utils/opportunityDedupe.js';
import {
  evaluateOpportunityStatusTransition,
  evaluateSourceRecordObservation,
} from '../src/utils/opportunityStatus.js';
import {
  hasSpecificUrlPath,
  normalizeApplicationUrl,
  tryNormalizeApplicationUrl,
} from '../src/utils/urlNormalize.js';
import {
  MAX_RAW_PAYLOAD_BYTES,
  createSourceDefinitionSchema,
  listOpportunitiesQuerySchema,
  normalizedOpportunityInputSchema,
  rawSourceSnapshotSchema,
} from '../src/validators/opportunity.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

describe('URL Normalization (M3.2)', () => {
  it('normalizes equivalent tracking URLs, host casing, default ports, fragments, and query param ordering', () => {
    const a = normalizeApplicationUrl(
      'HTTPS://Boards.Greenhouse.IO:443/acme/jobs/12345/?utm_source=linkedin&gh_jid=999&gh_src=abc#apply',
    );
    const b = normalizeApplicationUrl(
      'https://boards.greenhouse.io/acme/jobs/12345?gh_jid=999&fbclid=xyz123',
    );
    expect(a).toBe('https://boards.greenhouse.io/acme/jobs/12345?gh_jid=999');
    expect(a).toBe(b);
  });

  it('preserves case-sensitive path segments and meaningful query params while stripping tracking params', () => {
    const normalized = normalizeApplicationUrl(
      'https://careers.Example.com/Jobs/AbCdEf/?ashby_jid=job-42&lang=en&lever-source=x&mkt_tok=99',
    );
    expect(normalized).toBe(
      'https://careers.example.com/Jobs/AbCdEf?ashby_jid=job-42&lang=en',
    );
    expect(hasSpecificUrlPath(normalized)).toBe(true);
    expect(hasSpecificUrlPath('https://example.com/')).toBe(false);
  });

  it('rejects malformed URLs, embedded credentials, and non-HTTP(S) protocols', () => {
    expect(() => normalizeApplicationUrl('')).toThrow();
    expect(() => normalizeApplicationUrl('not a url')).toThrow();
    expect(() => normalizeApplicationUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeApplicationUrl('ftp://files.example.com/jobs.pdf')).toThrow();
    expect(() => normalizeApplicationUrl('data:text/html,<h1>hi</h1>')).toThrow();
    expect(() => normalizeApplicationUrl('https://user:pass@example.com/apply')).toThrow();
    expect(tryNormalizeApplicationUrl('mailto:jobs@example.com')).toBeNull();
  });
});

describe('Opportunity Deduplication (M3.2)', () => {
  it('generates identical dedupe keys for equivalent tracking URLs across sources', () => {
    const fromGreenhouse = computeOpportunityDedupeKey({
      sourceKey: 'greenhouse:acme',
      externalId: 'gh_101',
      title: 'Backend Engineering Intern',
      organization: 'Acme Corp',
      applicationUrl: 'https://boards.greenhouse.io/acme/jobs/101?gh_src=web',
    });
    const fromCurated = computeOpportunityDedupeKey({
      sourceKey: 'curated:india',
      externalId: 'cur_55',
      title: 'Backend Engineering Intern',
      organization: 'Acme Corp',
      applicationUrl: 'https://boards.greenhouse.io/acme/jobs/101/?utm_source=scout#form',
    });

    expect(fromGreenhouse.strategy).toBe('CANONICAL_URL');
    expect(fromGreenhouse.dedupeKey).toBe(fromCurated.dedupeKey);
  });

  it('never merges different employers with identical titles or same employer different opportunities', () => {
    const acmeIntern = computeOpportunityDedupeKey({
      sourceKey: 'greenhouse:acme',
      externalId: '1',
      title: 'Software Engineering Intern',
      organization: 'Acme Corp',
      applicationUrl: 'https://boards.greenhouse.io/acme/jobs/1',
    });
    const betaIntern = computeOpportunityDedupeKey({
      sourceKey: 'greenhouse:beta',
      externalId: '1',
      title: 'Software Engineering Intern',
      organization: 'Beta Labs',
      applicationUrl: 'https://boards.greenhouse.io/beta/jobs/1',
    });
    const acmeFellowship = computeOpportunityDedupeKey({
      sourceKey: 'greenhouse:acme',
      externalId: '2',
      title: 'Research Fellowship',
      organization: 'Acme Corp',
      applicationUrl: 'https://boards.greenhouse.io/acme/jobs/2',
    });

    expect(acmeIntern.dedupeKey).not.toBe(betaIntern.dedupeKey);
    expect(acmeIntern.dedupeKey).not.toBe(acmeFellowship.dedupeKey);
  });

  it('keeps ambiguous records with missing organization or generic root URL separate', () => {
    const missingOrgA = computeOpportunityDedupeKey({
      sourceKey: 'rss:portal-a',
      externalId: 'item-1',
      title: 'Summer Research Intern',
      organization: null,
      applicationUrl: 'https://portal-a.example.org/',
    });
    const missingOrgB = computeOpportunityDedupeKey({
      sourceKey: 'rss:portal-b',
      externalId: 'item-2',
      title: 'Summer Research Intern',
      organization: null,
      applicationUrl: 'https://portal-a.example.org/',
    });

    expect(missingOrgA.strategy).toBe('SOURCE_SCOPED_FALLBACK');
    expect(missingOrgB.strategy).toBe('SOURCE_SCOPED_FALLBACK');
    expect(missingOrgA.dedupeKey).not.toBe(missingOrgB.dedupeKey);
  });

  it('detects incompatible records on forced hash/URL collision instead of silently merging', () => {
    expect(
      areOpportunitiesCompatible(
        {
          title: 'ML Engineering Intern',
          organization: 'Alpha Labs',
          canonicalApplicationUrl: 'https://shared.example.com/apply',
        },
        {
          title: 'Policy Research Fellowship',
          organization: 'Gamma Institute',
          canonicalApplicationUrl: 'https://shared.example.com/apply',
        },
      ),
    ).toBe(false);
  });
});

describe('Opportunity Status Transition & Ingestion Completeness Rules (M3.2)', () => {
  it('transitions OPEN -> EXPIRED when deadline passes and OPEN -> CLOSED on explicit closure evidence', () => {
    const now = new Date('2026-06-15T12:00:00Z');
    const expired = evaluateOpportunityStatusTransition({
      currentStatus: 'OPEN',
      applicationDeadline: new Date('2026-06-01T23:59:59Z'),
      now,
    });
    expect(expired).toEqual({
      nextStatus: 'EXPIRED',
      reason: 'DEADLINE_PASSED',
      changed: true,
    });

    const closed = evaluateOpportunityStatusTransition({
      currentStatus: 'OPEN',
      applicationDeadline: new Date('2026-07-01T23:59:59Z'),
      now,
      explicitClosureEvidence: true,
    });
    expect(closed).toEqual({
      nextStatus: 'CLOSED',
      reason: 'EXPLICIT_CLOSURE',
      changed: true,
    });
  });

  it('never automatically reopens CLOSED or EXPIRED records merely from feed reappearance', () => {
    const now = new Date('2026-06-15T12:00:00Z');

    const closedWithoutEvidence = evaluateOpportunityStatusTransition({
      currentStatus: 'CLOSED',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitReopenEvidence: false,
    });
    expect(closedWithoutEvidence.nextStatus).toBe('CLOSED');
    expect(closedWithoutEvidence.changed).toBe(false);

    const expiredWithoutEvidence = evaluateOpportunityStatusTransition({
      currentStatus: 'EXPIRED',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitReopenEvidence: false,
    });
    expect(expiredWithoutEvidence.nextStatus).toBe('EXPIRED');
    expect(expiredWithoutEvidence.changed).toBe(false);

    const closedWithExplicitReopen = evaluateOpportunityStatusTransition({
      currentStatus: 'CLOSED',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitReopenEvidence: true,
    });
    expect(closedWithExplicitReopen.nextStatus).toBe('OPEN');
    expect(closedWithExplicitReopen.changed).toBe(true);
  });

  it('promotes UNKNOWN -> OPEN only with explicitReopenEvidence and enforces deadline/closure guards', () => {
    const now = new Date('2026-06-15T12:00:00Z');

    // Without explicit reopen evidence, UNKNOWN stays UNKNOWN
    const unchangedUnknown = evaluateOpportunityStatusTransition({
      currentStatus: 'UNKNOWN',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitReopenEvidence: false,
    });
    expect(unchangedUnknown).toEqual({
      nextStatus: 'UNKNOWN',
      reason: 'UNCHANGED',
      changed: false,
    });

    // Expired deadline cannot be bypassed even with explicitReopenEvidence: true
    const expiredBlocked = evaluateOpportunityStatusTransition({
      currentStatus: 'UNKNOWN',
      applicationDeadline: new Date('2026-06-01T00:00:00Z'),
      now,
      explicitReopenEvidence: true,
    });
    expect(expiredBlocked).toEqual({
      nextStatus: 'EXPIRED',
      reason: 'DEADLINE_PASSED',
      changed: true,
    });

    const expiredStayBlocked = evaluateOpportunityStatusTransition({
      currentStatus: 'EXPIRED',
      applicationDeadline: new Date('2026-06-01T00:00:00Z'),
      now,
      explicitReopenEvidence: true,
    });
    expect(expiredStayBlocked.nextStatus).toBe('EXPIRED');
    expect(expiredStayBlocked.changed).toBe(false);

    // Explicit closure overrides explicitReopenEvidence
    const closedTakesPrecedence = evaluateOpportunityStatusTransition({
      currentStatus: 'UNKNOWN',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitClosureEvidence: true,
      explicitReopenEvidence: true,
    });
    expect(closedTakesPrecedence).toEqual({
      nextStatus: 'CLOSED',
      reason: 'EXPLICIT_CLOSURE',
      changed: true,
    });

    // Valid promotion when explicitReopenEvidence: true and deadline is future/null
    const promoted = evaluateOpportunityStatusTransition({
      currentStatus: 'UNKNOWN',
      applicationDeadline: new Date('2026-07-15T00:00:00Z'),
      now,
      explicitReopenEvidence: true,
    });
    expect(promoted).toEqual({
      nextStatus: 'OPEN',
      reason: 'EXPLICIT_REOPEN',
      changed: true,
    });
  });

  it('ignores missing records during failed/partial runs and requires repeated complete runs to mark MISSING', () => {
    const failedRun = evaluateSourceRecordObservation({
      currentAvailability: 'ACTIVE',
      currentConsecutiveMissingRuns: 0,
      runStatus: 'FAILED',
      completedCompletely: false,
      seenInRun: false,
    });
    expect(failedRun).toEqual({
      nextAvailability: 'ACTIVE',
      nextConsecutiveMissingRuns: 0,
      ignoredIncompleteRun: true,
    });

    const partialRun = evaluateSourceRecordObservation({
      currentAvailability: 'ACTIVE',
      currentConsecutiveMissingRuns: 1,
      runStatus: 'PARTIAL',
      completedCompletely: false,
      seenInRun: false,
    });
    expect(partialRun.ignoredIncompleteRun).toBe(true);
    expect(partialRun.nextConsecutiveMissingRuns).toBe(1);
    expect(partialRun.nextAvailability).toBe('ACTIVE');

    const firstCompleteMiss = evaluateSourceRecordObservation({
      currentAvailability: 'ACTIVE',
      currentConsecutiveMissingRuns: 0,
      runStatus: 'SUCCESS',
      completedCompletely: true,
      seenInRun: false,
    });
    expect(firstCompleteMiss.nextAvailability).toBe('ACTIVE');
    expect(firstCompleteMiss.nextConsecutiveMissingRuns).toBe(1);

    const secondCompleteMiss = evaluateSourceRecordObservation({
      currentAvailability: firstCompleteMiss.nextAvailability,
      currentConsecutiveMissingRuns: firstCompleteMiss.nextConsecutiveMissingRuns,
      runStatus: 'SUCCESS',
      completedCompletely: true,
      seenInRun: false,
    });
    expect(secondCompleteMiss.nextAvailability).toBe('MISSING');
    expect(secondCompleteMiss.nextConsecutiveMissingRuns).toBe(2);
  });
});

describe('Opportunity Validators (M3.2)', () => {
  it('rejects secret keys in SourceDefinition config and enforces rawPayload byte cap', () => {
    const secretConfig = createSourceDefinitionSchema.safeParse({
      sourceKey: 'usajobs:gov',
      name: 'USAJOBS',
      provider: 'USAJOBS',
      config: { nested: { apiKey: 'must-not-store-here' } },
    });
    expect(secretConfig.success).toBe(false);

    const safeConfig = createSourceDefinitionSchema.safeParse({
      sourceKey: 'greenhouse:razorpay',
      name: 'Razorpay Careers',
      provider: 'GREENHOUSE',
      baseUrl: 'https://boards-api.greenhouse.io/v1/boards/razorpay/jobs',
      config: { boardSlug: 'razorpay', includeContent: true },
    });
    expect(safeConfig.success).toBe(true);

    const oversizedPayload = { html: 'x'.repeat(MAX_RAW_PAYLOAD_BYTES + 100) };
    const payloadCheck = rawSourceSnapshotSchema.safeParse(oversizedPayload);
    expect(payloadCheck.success).toBe(false);
  });

  it('validates canonical inputs, normalizes country codes, and rejects unknown/forbidden keys', () => {
    const valid = normalizedOpportunityInputSchema.safeParse({
      sourceId: 'src_1',
      externalId: 'job_42',
      title: 'AI Research Intern',
      organization: 'Acme AI',
      category: 'INTERNSHIP',
      description: 'Work on distributed inference systems.',
      applicationUrl: 'https://boards.greenhouse.io/acme/jobs/42?utm_source=test',
      countryCode: 'in',
      location: 'Bengaluru, India',
      workMode: 'HYBRID',
      skills: ['TypeScript', 'PostgreSQL'],
      rawPayload: { id: 42 },
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(valid.data.countryCode).toBe('IN');
      expect(valid.data.applicationUrl).toBe('https://boards.greenhouse.io/acme/jobs/42');
    }

    const extraKey = normalizedOpportunityInputSchema.safeParse({
      sourceId: 'src_1',
      externalId: 'job_42',
      title: 'AI Research Intern',
      description: 'Desc',
      applicationUrl: 'https://example.com/jobs/42',
      id: 'tampered-id',
    });
    expect(extraKey.success).toBe(false);

    const badCountry = listOpportunitiesQuerySchema.safeParse({
      countryCode: 'INDIA',
    });
    expect(badCountry.success).toBe(false);
  });
});

describe('OpportunityService Persistence, Upsert, Isolation & Queries (M3.2)', () => {
  it('creates SourceDefinition, upserts Opportunity atomically, deduplicates skills, and merges secondary sources cleanly', async () => {
    const { client: db, getOpportunities, getOpportunitySourceRecords, getOpportunitySkills } =
      createInMemoryPrismaMock();

    const ghSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'greenhouse:acme',
        name: 'Acme Greenhouse',
        provider: 'GREENHOUSE',
        baseUrl: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs',
      },
      db,
    );
    const curatedSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'curated:fellowships',
        name: 'Curated Registry',
        provider: 'CURATED_PROGRAM',
      },
      db,
    );

    const first = await upsertOpportunityFromSource(
      {
        sourceId: ghSource.id,
        externalId: 'gh_100',
        title: 'Systems Engineering Intern',
        organization: 'Acme Corp',
        category: 'INTERNSHIP',
        description: 'Build distributed ingestion pipelines in TypeScript and PostgreSQL.',
        applicationUrl: 'https://boards.greenhouse.io/acme/jobs/100?utm_source=gh',
        countryCode: 'in',
        location: 'Bengaluru',
        workMode: 'ONSITE',
        skills: ['TypeScript', 'typescript', 'PostgreSQL'],
        rawPayload: { id: 'gh_100' },
      },
      db,
    );

    expect(first.action).toBe('created');
    expect(first.opportunity.countryCode).toBe('IN');
    expect(first.opportunity.skills).toHaveLength(2);
    expect(first.opportunity.sourceRecords).toHaveLength(1);

    // Secondary source discovers the SAME opportunity via equivalent tracking URL -> merges into 1 Opportunity
    const second = await upsertOpportunityFromSource(
      {
        sourceId: curatedSource.id,
        externalId: 'cur_77',
        title: 'Systems Engineering Intern',
        organization: 'Acme Corp',
        category: 'INTERNSHIP',
        description: 'Build distributed ingestion pipelines in TypeScript and PostgreSQL.',
        applicationUrl: 'https://boards.greenhouse.io/acme/jobs/100/?gh_src=scout#apply',
        countryCode: 'IN',
        workMode: 'ONSITE',
        skills: ['PostgreSQL', 'Node.js'],
        rawPayload: { id: 'cur_77' },
      },
      db,
    );

    expect(second.action).toBe('merged_source');
    expect(second.opportunity.id).toBe(first.opportunity.id);
    expect(getOpportunities()).toHaveLength(1);
    expect(getOpportunitySourceRecords()).toHaveLength(2);
    expect(getOpportunitySkills().map((s) => s.normalizedName).sort()).toEqual([
      'node.js',
      'postgresql',
      'typescript',
    ]);
  });

  it('prevents silent merging when forced hash collision occurs between incompatible opportunities', async () => {
    const { client: db, getOpportunities } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever:multi',
        name: 'Lever Multi',
        provider: 'LEVER',
      },
      db,
    );

    const forcedCollisionHash = () => 'constant_colliding_digest_value';

    const first = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'ext_1',
        title: 'AI Research Intern',
        organization: 'Alpha AI',
        category: 'INTERNSHIP',
        description: 'Research internship.',
        applicationUrl: 'https://jobs.lever.co/alpha/ext_1',
      },
      db,
      { hashFn: forcedCollisionHash },
    );
    const second = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'ext_2',
        title: 'Policy Fellowship',
        organization: 'Civic Foundation',
        category: 'FELLOWSHIP',
        description: 'Policy fellowship.',
        applicationUrl: 'https://jobs.lever.co/civic/ext_2',
      },
      db,
      { hashFn: forcedCollisionHash },
    );

    expect(first.action).toBe('created');
    expect(second.action).toBe('created');
    expect(second.collisionDisambiguated).toBe(true);
    expect(second.opportunity.id).not.toBe(first.opportunity.id);
    expect(getOpportunities()).toHaveLength(2);
  });

  it('does not reopen a CLOSED opportunity when the same source re-ingests it without explicit reopen evidence', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby:lab',
        name: 'Lab Ashby',
        provider: 'ASHBY',
      },
      db,
    );

    await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'a1',
        title: 'Summer Fellowship',
        organization: 'Lab Corp',
        category: 'FELLOWSHIP',
        description: 'Closed fellowship.',
        applicationUrl: 'https://jobs.ashbyhq.com/lab/a1',
        explicitClosureEvidence: true,
      },
      db,
    );

    const reingested = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'a1',
        title: 'Summer Fellowship',
        organization: 'Lab Corp',
        category: 'FELLOWSHIP',
        description: 'Reappeared in feed without explicit reopen.',
        applicationUrl: 'https://jobs.ashbyhq.com/lab/a1',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
      },
      db,
    );

    expect(reingested.opportunity.status).toBe('CLOSED');
  });

  it('reconciles IngestionRun cleanly: failed/partial runs do not mark source records missing or close opportunities', async () => {
    const { client: db, getOpportunities, getOpportunitySourceRecords } =
      createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'smartrecruiters:cern',
        name: 'CERN Careers',
        provider: 'SMARTRECRUITERS',
      },
      db,
    );

    await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'cern_1',
        title: 'Technical Student Programme',
        organization: 'CERN',
        category: 'INTERNSHIP',
        description: 'Technical student internship at CERN.',
        applicationUrl: 'https://careers.smartrecruiters.com/CERN/cern_1',
        countryCode: 'CH',
      },
      db,
    );

    const run1 = await db.ingestionRun.create({
      data: { sourceId: src.id, status: 'RUNNING', completedCompletely: false },
    });

    // Failed run omitting cern_1 MUST NOT mark missing or close canonical opportunity
    await reconcileSourceRunCompletion(
      {
        runId: run1.id,
        sourceId: src.id,
        status: 'FAILED',
        completedCompletely: false,
        fetchedCount: 0,
        createdCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        failedCount: 1,
        seenExternalIds: [],
        errorSummary: 'Upstream 503 timeout',
      },
      db,
    );

    expect(getOpportunitySourceRecords()[0]?.consecutiveMissingRuns).toBe(0);
    expect(getOpportunitySourceRecords()[0]?.availability).toBe('ACTIVE');
    expect(getOpportunities()[0]?.status).toBe('OPEN');

    // First complete successful run omitting cern_1 -> consecutiveMissingRuns = 1, still ACTIVE & OPEN
    const run2 = await db.ingestionRun.create({
      data: { sourceId: src.id, status: 'RUNNING', completedCompletely: false },
    });
    const res2 = await reconcileSourceRunCompletion(
      {
        runId: run2.id,
        sourceId: src.id,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 10,
        createdCount: 0,
        updatedCount: 10,
        skippedCount: 0,
        failedCount: 0,
        seenExternalIds: [],
      },
      db,
    );
    expect(res2.markedMissingCount).toBe(0);
    expect(getOpportunitySourceRecords()[0]?.consecutiveMissingRuns).toBe(1);
    expect(getOpportunitySourceRecords()[0]?.availability).toBe('ACTIVE');
    expect(getOpportunities()[0]?.status).toBe('OPEN');

    // Second complete successful run omitting cern_1 -> source record becomes MISSING, canonical stays OPEN
    const run3 = await db.ingestionRun.create({
      data: { sourceId: src.id, status: 'RUNNING', completedCompletely: false },
    });
    const res3 = await reconcileSourceRunCompletion(
      {
        runId: run3.id,
        sourceId: src.id,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 10,
        createdCount: 0,
        updatedCount: 10,
        skippedCount: 0,
        failedCount: 0,
        seenExternalIds: [],
      },
      db,
    );
    expect(res3.markedMissingCount).toBe(1);
    expect(getOpportunitySourceRecords()[0]?.availability).toBe('MISSING');
    expect(getOpportunities()[0]?.status).toBe('OPEN');
  });

  it('rolls back transactional upserts on DB error and supports listOpportunities, getOpportunityById, and deadline expiry', async () => {
    const { client: db, getOpportunities, getOpportunitySkills, getOpportunitySourceRecords } =
      createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'euraxess:rss',
        name: 'EURAXESS Research Feed',
        provider: 'EURAXESS',
      },
      db,
    );

    const failingDb = {
      sourceDefinition: db.sourceDefinition,
      $transaction: vi.fn(async () => {
        throw new Error('Simulated Neon failure');
      }),
    } as unknown as typeof db;

    await expect(
      upsertOpportunityFromSource(
        {
          sourceId: src.id,
          externalId: 'fail_1',
          title: 'Failed Insert',
          category: 'FELLOWSHIP',
          description: 'Should roll back.',
          applicationUrl: 'https://euraxess.ec.europa.eu/jobs/fail_1',
          skills: ['Python'],
        },
        failingDb,
      ),
    ).rejects.toThrow('Simulated Neon failure');

    expect(getOpportunities()).toHaveLength(0);
    expect(getOpportunitySkills()).toHaveLength(0);
    expect(getOpportunitySourceRecords()).toHaveLength(0);

    const openOpp = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'ok_1',
        title: 'Marie Curie Doctoral Fellowship',
        organization: 'ETH Zurich',
        category: 'FELLOWSHIP',
        description: 'Open doctoral fellowship in ML.',
        applicationUrl: 'https://euraxess.ec.europa.eu/jobs/ok_1',
        countryCode: 'CH',
        workMode: 'ONSITE',
        applicationDeadline: '2026-06-01T00:00:00Z',
        skills: ['PyTorch'],
      },
      db,
      { now: new Date('2026-05-01T00:00:00Z') },
    );

    const listed = await listOpportunities(
      { category: 'FELLOWSHIP', countryCode: 'CH', search: 'Curie' },
      db,
    );
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.id).toBe(openOpp.opportunity.id);

    const fetched = await getOpportunityById(openOpp.opportunity.id, db);
    expect(fetched.organization).toBe('ETH Zurich');
    await expect(getOpportunityById('nonexistent_id', db)).rejects.toThrowError(NotFoundError);

    const expiredCount = await expirePassedDeadlines(new Date('2026-06-15T00:00:00Z'), db);
    expect(expiredCount).toBe(1);
    const afterExpiry = await getOpportunityById(openOpp.opportunity.id, db);
    expect(afterExpiry.status).toBe('EXPIRED');
    expect(afterExpiry.statusReason).toBe('DEADLINE_PASSED');
  });

  it('preserves richer canonical fields against empty strings/nulls while allowing explicit non-empty corrections', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'sr-cern',
        name: 'CERN',
        provider: 'SMARTRECRUITERS',
        config: { companyIdentifier: 'CERN' },
      },
      db,
    );

    const created = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'cern-1',
        title: 'Technical Studentship',
        organization: 'CERN',
        category: 'INTERNSHIP',
        description: 'Initial full technical studentship posting.',
        applicationUrl: 'https://jobs.smartrecruiters.com/CERN/1',
        countryCode: 'CH',
        location: 'Geneva, Switzerland',
        workMode: 'ONSITE',
        eligibilityCriteria: 'Undergraduate student in Member State.',
        degreeRequirements: ['B.Sc.'],
        graduationYears: [2027],
        applicationDeadline: '2027-03-03T23:59:00Z',
        publishedAt: '2026-12-09T15:00:00Z',
        status: 'UNKNOWN',
        skills: ['C++', 'Python'],
      },
      db,
    );
    expect(created.opportunity.status).toBe('UNKNOWN');
    expect(created.opportunity.statusReason).toBe('DISCOVERED_UNKNOWN');

    // Update with empty strings / nulls / UNKNOWN / [] must NOT erase existing richer values
    const preserved = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'cern-1',
        title: 'Technical Studentship',
        organization: '   ',
        category: 'UNKNOWN',
        description: 'Updated description without full metadata.',
        applicationUrl: 'https://jobs.smartrecruiters.com/CERN/1',
        countryCode: 'UNKNOWN',
        location: '',
        workMode: 'UNKNOWN',
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        applicationDeadline: null,
        publishedAt: null,
        skills: [],
      },
      db,
    );
    expect(preserved.action).toBe('updated');
    expect(preserved.opportunity.description).toBe('Updated description without full metadata.');
    expect(preserved.opportunity.organization).toBe('CERN');
    expect(preserved.opportunity.category).toBe('INTERNSHIP');
    expect(preserved.opportunity.countryCode).toBe('CH');
    expect(preserved.opportunity.location).toBe('Geneva, Switzerland');
    expect(preserved.opportunity.workMode).toBe('ONSITE');
    expect(preserved.opportunity.eligibilityCriteria).toBe('Undergraduate student in Member State.');
    expect(preserved.opportunity.degreeRequirements).toEqual(['B.Sc.']);
    expect(preserved.opportunity.graduationYears).toEqual([2027]);
    expect(preserved.opportunity.applicationDeadline?.toISOString()).toBe('2027-03-03T23:59:00.000Z');
    expect(preserved.opportunity.skills.map((s) => s.name)).toEqual(['C++', 'Python']);

    // Explicit non-empty corrections MUST legitimately update canonical values
    const corrected = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'cern-1',
        title: 'Technical Studentship - Updated',
        organization: 'CERN Labs',
        category: 'FELLOWSHIP',
        description: 'Corrected description.',
        applicationUrl: 'https://jobs.smartrecruiters.com/CERN/1',
        countryCode: 'FR',
        location: 'Prevessin, France',
        workMode: 'HYBRID',
        eligibilityCriteria: 'Updated eligibility text.',
        degreeRequirements: ['M.Sc.'],
        graduationYears: [2028],
        applicationDeadline: '2027-04-01T23:59:00Z',
        skills: ['Rust'],
        explicitReopenEvidence: true,
      },
      db,
    );
    expect(corrected.opportunity.title).toBe('Technical Studentship - Updated');
    expect(corrected.opportunity.organization).toBe('CERN Labs');
    expect(corrected.opportunity.category).toBe('FELLOWSHIP');
    expect(corrected.opportunity.countryCode).toBe('FR');
    expect(corrected.opportunity.location).toBe('Prevessin, France');
    expect(corrected.opportunity.workMode).toBe('HYBRID');
    expect(corrected.opportunity.eligibilityCriteria).toBe('Updated eligibility text.');
    expect(corrected.opportunity.degreeRequirements).toEqual(['M.Sc.']);
    expect(corrected.opportunity.graduationYears).toEqual([2028]);
    expect(corrected.opportunity.applicationDeadline?.toISOString()).toBe('2027-04-01T23:59:00.000Z');
    expect(corrected.opportunity.status).toBe('OPEN');
    expect(corrected.opportunity.skills.map((s) => s.name)).toEqual(['Rust']);
  });

  it('derives deterministic globally sorted advisory lock coordinates and acquires them before reads', async () => {
    const a1 = deriveAdvisoryLockPair('opportunity:dedupe:url:abc');
    const a2 = deriveAdvisoryLockPair('opportunity:dedupe:url:abc');
    const b1 = deriveAdvisoryLockPair('opportunity:dedupe:url:def');

    expect(a1).toEqual(a2);
    expect(Number.isInteger(a1.key1) && Number.isInteger(a1.key2)).toBe(true);
    expect(a1).not.toEqual(b1);

    const pairs = buildOpportunityUpsertLockPairs('src_1', 'ext_1', 'url:hash_1');
    expect(pairs.length).toBeGreaterThanOrEqual(1);
    expect(pairs.length).toBeLessThanOrEqual(2);
    for (let i = 1; i < pairs.length; i += 1) {
      const prev = pairs[i - 1]!;
      const curr = pairs[i]!;
      expect(prev.key1 < curr.key1 || (prev.key1 === curr.key1 && prev.key2 <= curr.key2)).toBe(true);
    }

    const callOrder: string[] = [];
    const mockTx = {
      $executeRaw: vi.fn(async () => {
        callOrder.push('lock');
        return 0;
      }),
    };
    await acquireTransactionAdvisoryLocks(
      mockTx as unknown as Parameters<typeof acquireTransactionAdvisoryLocks>[0],
      pairs,
    );
    expect(mockTx.$executeRaw).toHaveBeenCalledTimes(pairs.length);

    // Verify upsertOpportunityFromSource acquires advisory locks inside $transaction BEFORE findUnique reads
    const mock = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lock-order-src',
        name: 'Lock Order Source',
        provider: 'GREENHOUSE',
        config: { boardSlug: 'lock-order' },
      },
      mock.client,
    );

    const trace: string[] = [];
    const origTx = mock.client.$transaction.bind(mock.client);
    vi.spyOn(mock.client, '$transaction').mockImplementation((async (
      fn: (tx: Record<string, unknown>) => Promise<unknown>,
    ) => {
      return origTx(async (tx) => {
        const wrappedTx = {
          ...tx,
          $executeRaw: async (strings?: TemplateStringsArray | string) => {
            const sqlText = Array.isArray(strings) ? strings.join(' ') : String(strings ?? '');
            if (sqlText.includes('pg_advisory_xact_lock')) {
              trace.push('advisory_lock');
            } else if (sqlText.includes('MatchFanoutRequest')) {
              trace.push('fanout_enqueue');
            } else {
              trace.push('execute_raw');
            }
            return 0;
          },
          opportunitySourceRecord: {
            ...tx.opportunitySourceRecord,
            findUnique: async (...args: unknown[]) => {
              trace.push('read_source_record');
              return (tx.opportunitySourceRecord.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
            },
          },
          opportunity: {
            ...tx.opportunity,
            findUnique: async (...args: unknown[]) => {
              trace.push('read_opportunity');
              return (tx.opportunity.findUnique as (...a: unknown[]) => Promise<unknown>)(...args);
            },
          },
        };
        return fn(wrappedTx);
      });
    }) as typeof mock.client.$transaction);

    await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'ext-lock-1',
        title: 'Lock Order Intern',
        organization: 'Acme',
        category: 'INTERNSHIP',
        description: 'Tests advisory lock ordering.',
        applicationUrl: 'https://jobs.example.com/lock-order/1',
        skills: ['TypeScript'],
      },
      mock.client,
    );

    expect(trace.slice(0, 2)).toEqual(['advisory_lock', 'advisory_lock']);
    expect(trace.indexOf('read_source_record')).toBeGreaterThan(trace.lastIndexOf('advisory_lock'));
  });
});
