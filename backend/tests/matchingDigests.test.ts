import { describe, expect, it, vi } from 'vitest';
import {
  createOrUpdateSourceDefinition,
  expirePassedDeadlines,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import {
  processUploadedCv,
  saveExtractedProfile,
  syncProfileContentDigestInTransaction,
  updateCurrentProfile,
} from '../src/services/profile.service.js';
import {
  canonicalStringify,
  computeOpportunityContentDigest,
  computeProfileContentDigest,
  type OpportunityContentDigestInput,
  type ProfileContentDigestInput,
} from '../src/utils/matchingDigests.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function makeBaseProfileInput(): ProfileContentDigestInput & {
  fullName: string | null;
  email: string | null;
  phone: string | null;
  profileLinks: Array<{ platform: string; label: string | null; url: string }>;
} {
  return {
    fullName: 'Ananya Sharma',
    email: 'ananya@example.com',
    phone: '+91-9876543210',
    location: 'Bengaluru, India',
    headline: 'CS Undergrad & Distributed Systems Builder',
    summary: 'Built telemetry collectors and ML pipelines.',
    profileLinks: [
      { platform: 'github', label: 'GitHub', url: 'https://github.com/ananya' },
    ],
    educations: [
      {
        institution: 'IIT Madras',
        degree: 'B.Tech',
        fieldOfStudy: 'Computer Science',
        startDate: 'Aug 2022',
        endDate: 'May 2026',
        description: 'CGPA 9.1',
      },
    ],
    skills: [
      { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
      { name: 'PostgreSQL', category: 'Databases', evidenceType: 'claimed' },
    ],
    projects: [
      {
        title: 'Log Collector',
        description: 'Async log collector with backpressure',
        technologies: ['TypeScript', 'PostgreSQL'],
        startDate: 'Jan 2025',
        endDate: 'Present',
        status: 'Ongoing',
      },
    ],
    experiences: [
      {
        organization: 'CloudLab',
        role: 'Backend Intern',
        description: 'Implemented ingestion workers',
        startDate: 'May 2025',
        endDate: 'Jul 2025',
      },
    ],
    researchWorks: [
      {
        title: 'Adaptive Rate Control',
        type: 'Paper',
        domain: 'Networking',
        status: 'In Progress',
        startDate: '2025',
        endDate: null,
        description: 'Queueing delay estimation',
      },
    ],
    achievements: [{ title: 'ICPC Regionalist', description: 'Top 50' }],
    leadershipRoles: [
      {
        organization: 'ACM Chapter',
        role: 'Tech Lead',
        kind: 'leadership',
        location: 'Campus',
        startDate: '2024',
        endDate: '2025',
        description: 'Organized hackathons',
      },
    ],
    extracurriculars: [
      {
        title: 'Varsity Badminton',
        category: 'Athletics',
        description: 'Inter-IIT team',
        startDate: '2023',
        endDate: '2025',
      },
    ],
    interests: [{ name: 'Distributed Systems' }, { name: 'Compilers' }],
    competitiveProfiles: [
      {
        platform: 'Codeforces',
        problemsSolved: 400,
        rating: 1650,
        details: 'Expert peak',
      },
    ],
    preference: {
      preferredCategories: ['INTERNSHIP', 'FELLOWSHIP'],
      preferredWorkModes: ['REMOTE', 'HYBRID'],
      preferredCountryCodes: ['IN', 'CH'],
      preferredLocations: ['Bengaluru', 'Zurich'],
      willingToRelocate: true,
      citizenshipCountryCode: 'IN',
      workAuthorizationCountries: ['IN'],
      targetGraduationYear: 2026,
      currentDegreeLevel: 'BACHELORS',
    },
  };
}

function makeBaseOpportunityInput(): OpportunityContentDigestInput {
  return {
    title: 'Software Engineering Intern',
    description: 'Build distributed ingestion pipelines using TypeScript and PostgreSQL.',
    organization: 'CERN',
    category: 'INTERNSHIP',
    countryCode: 'CH',
    location: 'Geneva, Switzerland',
    workMode: 'ONSITE',
    employmentType: 'Full-time Internship',
    eligibilityCriteria: 'Enrolled undergraduate or masters student in CS.',
    degreeRequirements: ['B.Sc.', 'M.Sc.'],
    graduationYears: [2026, 2027],
    applicationDeadline: new Date('2026-12-31T23:59:59.000Z'),
    sourceDeadlineText: '31 Dec 2026',
    status: 'OPEN',
    skills: [
      { name: 'TypeScript', normalizedName: 'typescript' },
      { name: 'PostgreSQL', normalizedName: 'postgresql' },
    ],
  };
}

describe('M4.2.1 — Canonical Profile & Opportunity Content Digests', () => {
  describe('Profile digest determinism & sensitivity', () => {
    it('produces identical SHA-256 hex digest for identical profile content regardless of property or child-row order', () => {
      const a = makeBaseProfileInput();
      const b = makeBaseProfileInput();

      // Reverse child collections & property construction order
      b.skills = [...b.skills!].reverse();
      b.interests = [...b.interests!].reverse();
      b.projects = [
        {
          status: 'Ongoing',
          endDate: 'Present',
          startDate: 'Jan 2025',
          technologies: ['PostgreSQL', 'TypeScript'],
          description: 'Async log collector with backpressure',
          title: 'Log Collector',
        },
      ];
      b.preference = {
        currentDegreeLevel: 'BACHELORS',
        targetGraduationYear: 2026,
        workAuthorizationCountries: ['IN'],
        citizenshipCountryCode: 'IN',
        willingToRelocate: true,
        preferredLocations: ['Zurich', 'Bengaluru'],
        preferredCountryCodes: ['CH', 'IN'],
        preferredWorkModes: ['HYBRID', 'REMOTE'],
        preferredCategories: ['FELLOWSHIP', 'INTERNSHIP'],
      };

      const digestA = computeProfileContentDigest(a);
      const digestB = computeProfileContentDigest(b);

      expect(digestA).toMatch(/^[a-f0-9]{64}$/);
      expect(digestA).toBe(digestB);
      expect(canonicalStringify({ b: 1, a: { y: 2, x: 3 } })).toBe(
        canonicalStringify({ a: { x: 3, y: 2 }, b: 1 }),
      );
    });

    it('ignores DB row IDs, timestamps, URLs, handles, and cosmetic PII fields', () => {
      const base = makeBaseProfileInput();
      const noisy = {
        ...makeBaseProfileInput(),
        id: 'prof_999',
        userId: 'user_999',
        contentDigest: 'stale-hash',
        createdAt: new Date('2025-01-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
        fullName: 'Different Cosmetic Name',
        email: 'other@personal.org',
        phone: '999-999-9999',
        profileLinks: [{ id: 'link_1', platform: 'linkedin', label: 'LI', url: 'https://linkedin.com/in/new' }],
        skills: base.skills!.map((s, idx) => ({ ...s, id: `sk_${idx}`, profileId: 'prof_999' })),
        projects: base.projects!.map((p, idx) => ({
          ...p,
          id: `pr_${idx}`,
          profileId: 'prof_999',
          url: 'https://github.com/ananya/new-url',
        })),
        competitiveProfiles: base.competitiveProfiles!.map((cp, idx) => ({
          ...cp,
          id: `cp_${idx}`,
          profileId: 'prof_999',
          handle: 'secret_handle',
          profileUrl: 'https://codeforces.com/profile/secret_handle',
        })),
      };

      expect(computeProfileContentDigest(base)).toBe(computeProfileContentDigest(noisy));
    });

    it('handles null, undefined, and empty optional fields consistently across absent vs empty preference', () => {
      const minimalNull: ProfileContentDigestInput = {
        headline: null,
        summary: '   ',
        location: '',
        skills: [],
        educations: [{ institution: 'COEP', degree: 'B.Tech', fieldOfStudy: 'CS', startDate: null, endDate: '', description: null }],
        preference: null,
      };
      const minimalEmpty: ProfileContentDigestInput = {
        headline: undefined,
        summary: null,
        location: '  ',
        educations: [{ institution: 'COEP', degree: 'B.Tech', fieldOfStudy: 'CS', startDate: '', endDate: undefined, description: '   ' }],
        preference: {
          preferredCategories: [],
          preferredWorkModes: [],
          preferredCountryCodes: [],
          preferredLocations: [],
          willingToRelocate: null,
          citizenshipCountryCode: ' ',
          workAuthorizationCountries: [],
          targetGraduationYear: null,
          currentDegreeLevel: null,
        },
      };

      expect(computeProfileContentDigest(minimalNull)).toBe(computeProfileContentDigest(minimalEmpty));
    });

    it('changes digest on meaningful skill, evidenceType, project, education, experience, or preference mutations', () => {
      const baseDigest = computeProfileContentDigest(makeBaseProfileInput());

      const skillChanged = makeBaseProfileInput();
      skillChanged.skills = [
        ...skillChanged.skills!,
        { name: 'Rust', category: 'Languages', evidenceType: 'demonstrated' },
      ];
      expect(computeProfileContentDigest(skillChanged)).not.toBe(baseDigest);

      const evidenceChanged = makeBaseProfileInput();
      evidenceChanged.skills = [
        evidenceChanged.skills![0]!,
        {
          name: 'PostgreSQL',
          category: 'Databases',
          evidenceType: 'demonstrated', // was claimed
        },
      ];
      expect(computeProfileContentDigest(evidenceChanged)).not.toBe(baseDigest);

      const projectChanged = makeBaseProfileInput();
      projectChanged.projects = [
        {
          ...projectChanged.projects![0]!,
          description: 'Distributed consensus engine in Raft',
        },
      ];
      expect(computeProfileContentDigest(projectChanged)).not.toBe(baseDigest);

      const eduChanged = makeBaseProfileInput();
      eduChanged.educations = [{ ...eduChanged.educations![0]!, endDate: 'May 2027' }];
      expect(computeProfileContentDigest(eduChanged)).not.toBe(baseDigest);

      const expChanged = makeBaseProfileInput();
      expChanged.experiences = [];
      expect(computeProfileContentDigest(expChanged)).not.toBe(baseDigest);

      const prefChanged = makeBaseProfileInput();
      prefChanged.preference = {
        ...prefChanged.preference!,
        willingToRelocate: false,
      };
      expect(computeProfileContentDigest(prefChanged)).not.toBe(baseDigest);
    });
  });

  describe('Opportunity digest determinism & sensitivity', () => {
    it('produces identical digest regardless of array order, DB IDs, URLs, rawPayload, or timestamps', () => {
      const a = makeBaseOpportunityInput();
      const b = {
        ...makeBaseOpportunityInput(),
        id: 'opp_12345',
        dedupeKey: 'url:abc',
        applicationUrl: 'https://cern.ch/jobs/different-tracking',
        canonicalApplicationUrl: 'https://cern.ch/jobs/1',
        rawPayload: { large: 'raw-snapshot-changed' },
        publishedAt: new Date('2026-02-01T00:00:00Z'),
        lastVerifiedAt: new Date('2026-03-01T00:00:00Z'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-03-01T00:00:00Z'),
        degreeRequirements: ['M.Sc.', 'B.Sc.'],
        graduationYears: [2027, 2026],
        skills: [
          { name: 'PostgreSQL', normalizedName: 'postgresql' },
          { name: 'TypeScript', normalizedName: 'typescript' },
        ],
      };

      const digestA = computeOpportunityContentDigest(a);
      const digestB = computeOpportunityContentDigest(b);

      expect(digestA).toMatch(/^[a-f0-9]{64}$/);
      expect(digestA).toBe(digestB);
    });

    it('changes digest when description, deadline, status, requirements, or skills change', () => {
      const baseDigest = computeOpportunityContentDigest(makeBaseOpportunityInput());

      const descChanged = makeBaseOpportunityInput();
      descChanged.description = 'Build Rust and Go simulation engines.';
      expect(computeOpportunityContentDigest(descChanged)).not.toBe(baseDigest);

      const deadlineChanged = makeBaseOpportunityInput();
      deadlineChanged.applicationDeadline = new Date('2027-01-15T23:59:59.000Z');
      expect(computeOpportunityContentDigest(deadlineChanged)).not.toBe(baseDigest);

      const statusChanged = makeBaseOpportunityInput();
      statusChanged.status = 'EXPIRED';
      expect(computeOpportunityContentDigest(statusChanged)).not.toBe(baseDigest);

      const reqChanged = makeBaseOpportunityInput();
      reqChanged.graduationYears = [2028];
      expect(computeOpportunityContentDigest(reqChanged)).not.toBe(baseDigest);

      const skillChanged = makeBaseOpportunityInput();
      skillChanged.skills = [{ name: 'TypeScript', normalizedName: 'typescript' }];
      expect(computeOpportunityContentDigest(skillChanged)).not.toBe(baseDigest);
    });
  });

  describe('Mutation-path integration & write avoidance', () => {
    it('computes persisted Profile.contentDigest on save, upload, and update while skipping redundant writes when unchanged', async () => {
      const { client: db } = createInMemoryPrismaMock();

      const extracted = {
        fullName: 'Riya Kapoor',
        email: 'riya@example.com',
        phone: null,
        location: 'Pune, India',
        headline: 'Backend Systems Student',
        summary: null,
        profileLinks: [{ platform: 'github', label: null, url: 'https://github.com/riya' }],
        educations: [
          {
            institution: 'COEP',
            degree: 'B.Tech',
            fieldOfStudy: 'CS',
            startDate: '2022',
            endDate: '2026',
            description: null,
          },
        ],
        skills: [{ name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' as const }],
        projects: [],
        experiences: [],
        achievements: [],
        interests: [{ name: 'Systems' }],
        researchWorks: [],
        leadershipRoles: [],
        extracurriculars: [],
        competitiveProfiles: [],
      };

      const created = await processUploadedCv('user_digest_1', Buffer.from('%PDF-test'), {
        db,
        extractText: async () => 'Riya Kapoor CV',
        extractProfile: async () => extracted,
      });

      const expectedCreatedDigest = computeProfileContentDigest(created);
      expect(created.contentDigest).toBe(expectedCreatedDigest);

      // Spy on profile.update inside transactions to verify redundant digest writes are skipped
      const updateSpy = vi.spyOn(db.profile, 'update');

      // Cosmetic PII-only PATCH (phone/fullName): 1st update mutates scalar, contentDigest unchanged -> NO 2nd update
      const cosmeticUpdated = await updateCurrentProfile(
        'user_digest_1',
        { fullName: 'Riya S. Kapoor', phone: '+91-9000011111' },
        db,
      );
      expect(cosmeticUpdated.contentDigest).toBe(expectedCreatedDigest);
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // Re-save identical extracted profile -> matching digest unchanged -> 1 update call only (no extra digest write)
      updateSpy.mockClear();
      const resaved = await saveExtractedProfile('user_digest_1', extracted, db);
      expect(resaved.contentDigest).toBe(expectedCreatedDigest);
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // Meaningful skill change -> triggers digest recalculation write (update called twice in tx)
      updateSpy.mockClear();
      const skillUpdated = await updateCurrentProfile(
        'user_digest_1',
        {
          skills: [
            { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
            { name: 'Go', category: 'Languages', evidenceType: 'claimed' },
          ],
        },
        db,
      );
      expect(skillUpdated.contentDigest).not.toBe(expectedCreatedDigest);
      expect(skillUpdated.contentDigest).toBe(computeProfileContentDigest(skillUpdated));
      expect(updateSpy).toHaveBeenCalledTimes(2);
    });

    it('computes Opportunity.contentDigest on upsert and deadline expiration while skipping unchanged re-ingestion writes', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: 'gh-digest-test',
          name: 'Digest Source',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'digest-board' },
        },
        db,
      );

      const candidate = {
        sourceId: source.id,
        externalId: 'job-1',
        title: 'AI Research Intern',
        organization: 'LabX',
        category: 'INTERNSHIP' as const,
        description: 'Research internship on transformers.',
        applicationUrl: 'https://labx.org/jobs/1',
        countryCode: 'IN',
        location: 'Bengaluru',
        workMode: 'HYBRID' as const,
        employmentType: 'Internship',
        eligibilityCriteria: null,
        degreeRequirements: ['B.Tech'],
        graduationYears: [2026],
        applicationDeadline: new Date('2027-01-15T00:00:00.000Z'),
        sourceDeadlineText: '15 Jan 2027',
        publishedAt: null,
        sourceUpdatedAt: null,
        lastVerifiedAt: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN' as const,
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills: ['Python', 'PyTorch'],
        rawPayload: { run: 1 },
      };

      const createdRes = await upsertOpportunityFromSource(candidate, db);
      const initialDigest = createdRes.opportunity.contentDigest;
      expect(createdRes.opportunity.status).toBe('OPEN');
      expect(initialDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(initialDigest).toBe(computeOpportunityContentDigest(createdRes.opportunity));

      // Unchanged re-ingestion (only volatile lastVerifiedAt & rawPayload changed): skips extra digest write
      const oppUpdateSpy = vi.spyOn(db.opportunity, 'update');
      const reseenRes = await upsertOpportunityFromSource(
        {
          ...candidate,
          lastVerifiedAt: new Date('2026-12-10T00:00:00.000Z'),
          rawPayload: { run: 2 },
        },
        db,
      );
      expect(reseenRes.opportunity.contentDigest).toBe(initialDigest);
      expect(oppUpdateSpy).toHaveBeenCalledTimes(1);

      // Deadline expiration updates status to EXPIRED and updates contentDigest atomically
      const expiredCount = await expirePassedDeadlines(new Date('2027-01-20T00:00:00.000Z'), db);
      expect(expiredCount).toBe(1);
      const afterExpire = await db.opportunity.findUnique({
        where: { id: createdRes.opportunity.id },
        include: { skills: true },
      });
      expect(afterExpire?.status).toBe('EXPIRED');
      expect(afterExpire?.contentDigest).not.toBe(initialDigest);
      expect(afterExpire?.contentDigest).toBe(computeOpportunityContentDigest(afterExpire!));
    });

    it('synchronizes Profile.contentDigest inside the caller transaction for preference changes, avoids redundant writes, and rolls back atomically', async () => {
      const { client: db } = createInMemoryPrismaMock();

      const saved = await saveExtractedProfile(
        'user_pref_sync_1',
        {
          fullName: 'Aarav Mehta',
          email: null,
          phone: null,
          location: 'Mumbai, India',
          headline: 'Distributed Systems Student',
          summary: null,
          profileLinks: [],
          educations: [],
          skills: [{ name: 'Go', category: 'Languages', evidenceType: 'demonstrated' }],
          projects: [],
          experiences: [],
          achievements: [],
          interests: [],
          researchWorks: [],
          leadershipRoles: [],
          extracurriculars: [],
          competitiveProfiles: [],
        },
        db,
      );
      const digestBeforePref = saved.contentDigest!;

      // Spy on $transaction to prove syncProfileContentDigestInTransaction never starts a nested transaction
      const txSpy = vi.spyOn(db, '$transaction');
      const profileUpdateSpy = vi.spyOn(db.profile, 'update');

      // 1. Meaningful preference write + sync inside one transaction updates Profile.contentDigest
      const synced = await db.$transaction(async (tx) => {
        await tx.profilePreference.upsert({
          where: { profileId: saved.id },
          create: {
            profileId: saved.id,
            preferredCategories: ['FELLOWSHIP'],
            willingToRelocate: true,
            targetGraduationYear: 2027,
          },
          update: {
            preferredCategories: ['FELLOWSHIP'],
            willingToRelocate: true,
            targetGraduationYear: 2027,
          },
        });
        return syncProfileContentDigestInTransaction(tx, saved.id);
      });

      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(profileUpdateSpy).toHaveBeenCalledTimes(1);
      expect(synced.contentDigest).not.toBe(digestBeforePref);
      expect(synced.contentDigest).toBe(computeProfileContentDigest(synced));

      // 2. Unchanged preference upsert + sync skips redundant Profile.update
      profileUpdateSpy.mockClear();
      const unchangedSynced = await db.$transaction(async (tx) => {
        await tx.profilePreference.upsert({
          where: { profileId: saved.id },
          create: {
            profileId: saved.id,
            preferredCategories: ['FELLOWSHIP'],
            willingToRelocate: true,
            targetGraduationYear: 2027,
          },
          update: {
            preferredCategories: ['FELLOWSHIP'],
            willingToRelocate: true,
            targetGraduationYear: 2027,
          },
        });
        return syncProfileContentDigestInTransaction(tx, saved.id);
      });
      expect(unchangedSynced.contentDigest).toBe(synced.contentDigest);
      expect(profileUpdateSpy).not.toHaveBeenCalled();

      // 3. Failure after preference write + sync rolls back BOTH preference and digest atomically
      await expect(
        db.$transaction(async (tx) => {
          await tx.profilePreference.update({
            where: { profileId: saved.id },
            data: { willingToRelocate: false, citizenshipCountryCode: 'IN' },
          });
          await syncProfileContentDigestInTransaction(tx, saved.id);
          throw new Error('Simulated downstream commit failure');
        }),
      ).rejects.toThrow('Simulated downstream commit failure');

      const afterRollback = await db.profile.findUnique({
        where: { id: saved.id },
        include: { preference: true },
      });
      expect(afterRollback?.contentDigest).toBe(synced.contentDigest);
      expect(afterRollback?.preference?.willingToRelocate).toBe(true);
      expect(afterRollback?.preference?.citizenshipCountryCode).toBeNull();
    });

    it('acquires advisory locks and re-reads fresh opportunity state inside expirePassedDeadlines transaction', async () => {
      const { client: db } = createInMemoryPrismaMock();
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: 'gh-lock-reread',
          name: 'Lock Reread Source',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'lock-reread' },
        },
        db,
      );

      const oppRes = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: 'job-reread',
          title: 'Initial Title',
          organization: 'LabY',
          category: 'INTERNSHIP',
          description: 'Initial description',
          applicationUrl: 'https://laby.org/jobs/reread',
          countryCode: 'US',
          workMode: 'REMOTE',
          degreeRequirements: [],
          graduationYears: [],
          applicationDeadline: new Date('2027-01-15T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['Python'],
          rawPayload: null,
        },
        db,
      );

      const lockCalls: unknown[] = [];
      const origTx = db.$transaction.bind(db);
      vi.spyOn(db, '$transaction').mockImplementation((fn) =>
        origTx(async (tx) => {
          const origExec = tx.$executeRaw.bind(tx);
          const wrappedTx = {
            ...tx,
            $executeRaw: ((...args: Parameters<typeof origExec>) => {
              lockCalls.push(args);
              return origExec(...args);
            }) as typeof origExec,
          };
          return fn(wrappedTx);
        }),
      );

      // Intercept inside $transaction before tx.opportunity.findUnique to simulate a concurrent
      // deadline extension committed right before the lock-protected re-read.
      const origFindUnique = db.opportunity.findUnique.bind(db.opportunity);
      let extended = false;
      vi.spyOn(db.opportunity, 'findUnique').mockImplementationOnce((async (
        args: Parameters<typeof origFindUnique>[0],
      ) => {
        if (!extended) {
          extended = true;
          await db.opportunity.update({
            where: { id: oppRes.opportunity.id },
            data: { applicationDeadline: new Date('2027-03-01T00:00:00.000Z') },
          });
        }
        return origFindUnique(args);
      }) as unknown as typeof origFindUnique);

      const expiredCount = await expirePassedDeadlines(new Date('2027-01-20T00:00:00.000Z'), db);
      expect(lockCalls.length).toBeGreaterThanOrEqual(2); // dedupe + source-record advisory locks
      expect(expiredCount).toBe(0);

      const persisted = await origFindUnique({ where: { id: oppRes.opportunity.id } });
      expect(persisted?.status).toBe('OPEN');
    });
  });
});
