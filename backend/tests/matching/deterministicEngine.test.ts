import { describe, expect, it } from 'vitest';
import {
  DETERMINISTIC_SCORING_VERSION,
  evaluateDeterministicMatch,
} from '../../src/matching/index.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
  type OpportunityContentDigestInput,
  type ProfileContentDigestInput,
} from '../../src/utils/matchingDigests.js';

const NOW = new Date('2026-12-23T00:00:00.000Z');
const FUTURE_DEADLINE = new Date('2027-01-15T23:59:59.000Z');
const PAST_DEADLINE = new Date('2026-12-10T23:59:59.000Z');

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('M4.2.2 deterministic matching and scoring engine', () => {
  const exampleAProfile: ProfileContentDigestInput = {
    skills: [
      { name: 'TypeScript', evidenceType: 'demonstrated' },
      { name: 'Docker', evidenceType: 'claimed' },
    ],
    educations: [{ institution: 'IIT', degree: 'B.Tech', fieldOfStudy: 'Computer Science' }],
    projects: [
      {
        title: 'API Service',
        description: 'Built scalable services.',
        technologies: ['PostgreSQL'],
      },
    ],
    preference: {
      preferredCategories: ['INTERNSHIP'],
      preferredWorkModes: ['HYBRID', 'REMOTE'],
      preferredCountryCodes: ['IN'],
      currentDegreeLevel: 'BACHELORS',
      targetGraduationYear: 2029,
    },
  };

  const exampleAOpportunity: OpportunityContentDigestInput = {
    title: 'TypeScript Backend Intern',
    description: 'Build backend APIs with PostgreSQL and Docker in a collaborative team.',
    category: 'INTERNSHIP',
    countryCode: 'IN',
    workMode: 'HYBRID',
    status: 'OPEN',
    applicationDeadline: FUTURE_DEADLINE,
    eligibilityCriteria: null,
    degreeRequirements: [],
    graduationYears: [],
    skills: ['TypeScript', 'PostgreSQL', 'Docker', 'GraphQL'],
  };

  it('computes exact Example A metrics (score 77, coverage 0.95, MEDIUM, ELIGIBILITY_UNKNOWN)', () => {
    const result = evaluateDeterministicMatch({
      profile: deepFreeze(structuredClone(exampleAProfile)),
      opportunity: deepFreeze(structuredClone(exampleAOpportunity)),
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.overallScore).toBe(77);
    expect(result.evidenceCoverage).toBe(0.95);
    expect(result.confidence).toBe('MEDIUM');
    expect(result.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);
    expect(result.promptVersion).toBeNull();
    expect(result.modelId).toBeNull();

    expect(result.componentScores).toEqual({
      mode: 'deterministic-v1',
      structuredSkillAlignment: {
        score: 68,
        weight: 45,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      keywordOverlap: {
        score: 65,
        weight: 20,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      preferenceAlignment: {
        score: 100,
        weight: 25,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      lifecycleSignal: {
        score: 80,
        weight: 10,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      semanticAlignment: null,
      activeWeightTotal: 100,
    });

    expect(result.matchingSkills).toEqual(['Docker', 'PostgreSQL', 'TypeScript']);
    expect(result.missingSkills).toEqual(['GraphQL']);
    expect(result.profileDigest).toBe(computeProfileContentDigest(exampleAProfile));
    expect(result.opportunityDigest).toBe(computeOpportunityContentDigest(exampleAOpportunity));
  });

  it('computes exact Example A2 metrics (score 79, coverage 1.00, MEDIUM) with exact graduation-year diagnostic match', () => {
    const result = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: {
        ...exampleAOpportunity,
        graduationYears: [2029],
      },
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.overallScore).toBe(79);
    expect(result.evidenceCoverage).toBe(1.0);
    expect(result.confidence).toBe('MEDIUM');
    expect(result.componentScores?.lifecycleSignal.score).toBe(100);
    expect(result.verifiedEvidence.some((e) => e.kind === 'graduation_year_diagnostic')).toBe(true);
  });

  it('computes exact Example B metrics (score 27, coverage 0.40, LOW) for sparse Outreachy-like entry', () => {
    const result = evaluateDeterministicMatch({
      profile: {
        skills: [
          { name: 'Python', evidenceType: 'demonstrated' },
          { name: 'Linux', evidenceType: 'demonstrated' },
          { name: 'Docker', evidenceType: 'claimed' },
        ],
        educations: [{ institution: 'IIT', degree: 'B.Tech', fieldOfStudy: 'Computer Science' }],
        projects: [{ title: 'CLI', description: 'Open source tooling', technologies: ['Python'] }],
        preference: null,
      },
      opportunity: {
        title: 'Outreachy Paid Remote Open-Source & Open-Science Internship',
        description:
          'Biannual three-month paid remote internship using Python and Linux in open source.',
        category: 'INTERNSHIP',
        countryCode: 'GLOBAL',
        workMode: 'REMOTE',
        status: 'UNKNOWN',
        applicationDeadline: null,
        eligibilityCriteria: 'Open globally to applicants facing systemic bias.',
        degreeRequirements: [],
        graduationYears: [],
        skills: [],
      },
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.overallScore).toBe(27);
    expect(result.evidenceCoverage).toBe(0.4);
    expect(result.confidence).toBe('LOW');
    expect(result.componentScores).toEqual({
      mode: 'deterministic-v1',
      structuredSkillAlignment: {
        score: null,
        weight: 45,
        status: 'UNAVAILABLE',
        rationale: expect.any(String),
      },
      keywordOverlap: {
        score: 40,
        weight: 20,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      preferenceAlignment: {
        score: null,
        weight: 25,
        status: 'UNAVAILABLE',
        rationale: expect.any(String),
      },
      lifecycleSignal: {
        score: 0,
        weight: 10,
        status: 'EVALUATED',
        rationale: expect.any(String),
      },
      semanticAlignment: null,
      activeWeightTotal: 30,
    });
  });

  it('computes exact Example C1 metrics (score 0, coverage 1.00, HIGH, INELIGIBLE)', () => {
    const result = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: {
        ...exampleAOpportunity,
        applicationDeadline: PAST_DEADLINE,
      },
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('INELIGIBLE');
    expect(result.overallScore).toBe(0);
    expect(result.componentScores).toBeNull();
    expect(result.evidenceCoverage).toBe(1.0);
    expect(result.confidence).toBe('HIGH');
    expect(result.matchingSkills).toEqual([]);
    expect(result.missingSkills).toEqual([]);
  });

  it('preserves ELIGIBILITY_UNKNOWN in Examples C2a, C2b, and C3 with diagnostic weaknesses', () => {
    const oppPhd = {
      ...exampleAOpportunity,
      skills: ['Python'],
      degreeRequirements: ['PHD'],
    };

    // C2a: Education-only mismatch (no preference)
    const c2a = evaluateDeterministicMatch({
      profile: {
        skills: [{ name: 'Python', evidenceType: 'demonstrated' }],
        educations: [{ institution: 'NIT', degree: 'B.Tech', fieldOfStudy: 'CS' }],
        projects: [{ title: 'ML', description: 'Built trainer', technologies: ['Python'] }],
        preference: null,
      },
      opportunity: oppPhd,
      now: NOW,
    });
    expect(c2a.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(c2a.evidenceCoverage).toBe(0.85);
    expect(c2a.confidence).toBe('MEDIUM');
    expect(c2a.weaknesses.some((w) => w.includes('Diagnostic degree token discrepancy'))).toBe(true);

    // C2b: Explicit currentDegreeLevel mismatch (BACHELORS vs PHD)
    const c2b = evaluateDeterministicMatch({
      profile: {
        skills: [{ name: 'Python', evidenceType: 'demonstrated' }],
        educations: [{ institution: 'NIT', degree: 'B.Tech', fieldOfStudy: 'CS' }],
        projects: [{ title: 'ML', description: 'Built trainer', technologies: ['Python'] }],
        preference: { currentDegreeLevel: 'BACHELORS' },
      },
      opportunity: oppPhd,
      now: NOW,
    });
    expect(c2b.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(c2b.evidenceCoverage).toBe(0.95);
    expect(c2b.confidence).toBe('MEDIUM');
    expect(c2b.weaknesses.some((w) => w.includes('Diagnostic degree token discrepancy'))).toBe(true);

    // C3: Graduation-year mismatch
    const c3 = evaluateDeterministicMatch({
      profile: {
        skills: [{ name: 'Python', evidenceType: 'demonstrated' }],
        educations: [{ institution: 'NIT', degree: 'B.Tech', fieldOfStudy: 'CS' }],
        projects: [{ title: 'ML', description: 'Built trainer', technologies: ['Python'] }],
        preference: { targetGraduationYear: 2029 },
      },
      opportunity: {
        ...exampleAOpportunity,
        skills: ['Python'],
        graduationYears: [2026, 2027],
      },
      now: NOW,
    });
    expect(c3.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(c3.evidenceCoverage).toBe(0.95);
    expect(c3.confidence).toBe('MEDIUM');
    expect(c3.weaknesses.some((w) => w.includes('Diagnostic graduation-year discrepancy'))).toBe(true);
  });

  it('excludes unavailable keywordOverlap when title and description are empty without treating as zero', () => {
    const result = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: {
        ...exampleAOpportunity,
        title: '   ',
        description: '',
      },
      now: NOW,
    });

    expect(result.componentScores?.keywordOverlap.status).toBe('UNAVAILABLE');
    expect(result.componentScores?.keywordOverlap.score).toBeNull();
    expect(result.componentScores?.activeWeightTotal).toBe(80); // 45 + 25 + 10
    // (68*45 + 100*25 + 80*10) / 80 = (3060 + 2500 + 800) / 80 = 6360 / 80 = 79.5 -> 80
    expect(result.overallScore).toBe(80);
  });

  it('applies exact keywordOverlap caps for single title+desc match, repeated desc match, generic terms, and 5 distinct matches', () => {
    const profileWithSpecifics: ProfileContentDigestInput = {
      skills: [
        { name: 'TypeScript', evidenceType: 'demonstrated' },
        { name: 'PostgreSQL', evidenceType: 'demonstrated' },
        { name: 'Docker', evidenceType: 'demonstrated' },
        { name: 'Node.js', evidenceType: 'demonstrated' },
        { name: 'Redis', evidenceType: 'demonstrated' },
      ],
      preference: null,
    };

    // 1. One specific skill appearing in both title and description -> 1.25 / 5.0 = 25
    const oneSkillBoth = evaluateDeterministicMatch({
      profile: profileWithSpecifics,
      opportunity: {
        ...exampleAOpportunity,
        skills: [],
        title: 'TypeScript Intern',
        description: 'Work daily on TypeScript codebases and TypeScript tests.',
      },
      now: NOW,
    });
    expect(oneSkillBoth.componentScores?.keywordOverlap.score).toBe(25);

    // 2. Repeated term in description only (12x) -> 1.0 / 5.0 = 20
    const repeatedDesc = evaluateDeterministicMatch({
      profile: {
        skills: [{ name: 'Python', evidenceType: 'demonstrated' }],
        preference: null,
      },
      opportunity: {
        ...exampleAOpportunity,
        skills: [],
        title: 'Platform Engineering Intern',
        description: Array.from({ length: 12 }, () => 'Python').join(' '),
      },
      now: NOW,
    });
    expect(repeatedDesc.componentScores?.keywordOverlap.score).toBe(20);

    // 3. Generic terms only (AI, data, research, engineering) -> UNAVAILABLE when no specific profile terms remain
    const genericOnly = evaluateDeterministicMatch({
      profile: {
        skills: [
          { name: 'AI', evidenceType: 'demonstrated' },
          { name: 'Data', evidenceType: 'claimed' },
          { name: 'Research', evidenceType: 'claimed' },
          { name: 'Engineering', evidenceType: 'claimed' },
        ],
        preference: null,
      },
      opportunity: {
        ...exampleAOpportunity,
        skills: [],
        title: 'AI Data Research Engineering Intern',
        description: 'Apply AI, data, research, and engineering skills.',
      },
      now: NOW,
    });
    expect(genericOnly.componentScores?.keywordOverlap.status).toBe('UNAVAILABLE');
    expect(genericOnly.componentScores?.keywordOverlap.score).toBeNull();

    // 4. Five genuinely distinct matches -> 100
    const fiveDistinct = evaluateDeterministicMatch({
      profile: profileWithSpecifics,
      opportunity: {
        ...exampleAOpportunity,
        skills: [],
        title: 'TypeScript Backend Intern',
        description: 'Requires PostgreSQL, Docker, Node.js, and Redis in production.',
      },
      now: NOW,
    });
    expect(fiveDistinct.componentScores?.keywordOverlap.score).toBe(100);
  });

  it('deduplicates opportunity skill aliases before computing denominator and awards zero points for null/empty metadata', () => {
    const result = evaluateDeterministicMatch({
      profile: {
        skills: [{ name: 'TypeScript', evidenceType: 'demonstrated' }],
        preference: null,
      },
      opportunity: {
        title: 'Software Intern',
        description: 'General backend role.',
        category: 'UNKNOWN',
        countryCode: 'UNKNOWN',
        workMode: 'UNKNOWN',
        status: 'UNKNOWN',
        applicationDeadline: null,
        eligibilityCriteria: null,
        degreeRequirements: [],
        graduationYears: [],
        skills: ['TypeScript', 'TS', 'GraphQL'], // Deduplicates to 2 unique skills: TypeScript & GraphQL
      },
      now: NOW,
    });

    // Only TypeScript matches out of 2 unique opp skills -> 50
    expect(result.componentScores?.structuredSkillAlignment.score).toBe(50);
    expect(result.componentScores?.lifecycleSignal.score).toBe(0);
    // Coverage: Pillar 1 (0.10 skills + 0.10 demonstrated) + Pillar 2 (0.25 oppSkills) + Pillar 3 (0.00) = 0.45
    expect(result.evidenceCoverage).toBe(0.45);
  });

  it('throws TypeError when injected now Date is invalid', () => {
    expect(() =>
      evaluateDeterministicMatch({
        profile: exampleAProfile,
        opportunity: exampleAOpportunity,
        now: new Date(Number.NaN),
      }),
    ).toThrow(TypeError);
  });

  it('produces identical results without leaking PII or IDs when extra non-matching fields are ignored', () => {
    const profileWithExtraFields = {
      ...exampleAProfile,
      id: 'prof_123',
      fullName: 'Secret Student Name',
      email: 'student.secret@example.com',
      phone: '+91-9999999999',
    };
    const opportunityWithExtraFields = {
      ...exampleAOpportunity,
      id: 'opp_456',
      dedupeKey: 'dedupe_789',
      applicationUrl: 'https://example.com/secret-token-url',
    };

    const baseline = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: exampleAOpportunity,
      now: NOW,
    });
    const withPii = evaluateDeterministicMatch({
      profile: profileWithExtraFields,
      opportunity: opportunityWithExtraFields,
      now: NOW,
    });

    expect(withPii).toEqual(baseline);
    const serialized = JSON.stringify(withPii);
    expect(serialized).not.toContain('Secret Student Name');
    expect(serialized).not.toContain('student.secret@example.com');
    expect(serialized).not.toContain('+91-9999999999');
    expect(serialized).not.toContain('prof_123');
    expect(serialized).not.toContain('opp_456');
  });

  it('never assigns HIGH confidence to ELIGIBILITY_UNKNOWN even at score 100 and coverage 1.00', () => {
    const perfectOverlapProfile: ProfileContentDigestInput = {
      skills: [
        { name: 'TypeScript', evidenceType: 'demonstrated' },
        { name: 'PostgreSQL', evidenceType: 'demonstrated' },
        { name: 'Docker', evidenceType: 'demonstrated' },
        { name: 'Node.js', evidenceType: 'demonstrated' },
        { name: 'GraphQL', evidenceType: 'demonstrated' },
      ],
      educations: [{ institution: 'IIT', degree: 'B.Tech', fieldOfStudy: 'Computer Science' }],
      projects: [
        {
          title: 'Distributed Backend',
          description: 'Built resilient APIs.',
          technologies: ['TypeScript', 'PostgreSQL', 'Docker', 'Node.js', 'GraphQL'],
        },
      ],
      preference: {
        preferredCategories: ['INTERNSHIP'],
        preferredWorkModes: ['HYBRID'],
        preferredCountryCodes: ['IN'],
        currentDegreeLevel: 'BACHELORS',
        targetGraduationYear: 2029,
      },
    };

    const perfectOpp: OpportunityContentDigestInput = {
      title: 'TypeScript Backend Intern',
      description: 'Use PostgreSQL, Docker, Node.js, and GraphQL in production systems.',
      category: 'INTERNSHIP',
      countryCode: 'IN',
      workMode: 'HYBRID',
      status: 'OPEN',
      applicationDeadline: FUTURE_DEADLINE,
      eligibilityCriteria: null,
      degreeRequirements: ['BACHELORS'],
      graduationYears: [2029],
      skills: ['TypeScript', 'PostgreSQL', 'Docker', 'Node.js', 'GraphQL'],
    };

    const result = evaluateDeterministicMatch({
      profile: perfectOverlapProfile,
      opportunity: perfectOpp,
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.overallScore).toBe(100);
    expect(result.evidenceCoverage).toBe(1.0);
    expect(result.confidence).toBe('MEDIUM');
  });

  it('recognizes Golang in prose while avoiding Go false positives on ordinary English prose', () => {
    const goProfile: ProfileContentDigestInput = {
      skills: [{ name: 'Go', evidenceType: 'demonstrated' }],
      preference: null,
    };

    const golangProseMatch = evaluateDeterministicMatch({
      profile: goProfile,
      opportunity: {
        ...exampleAOpportunity,
        skills: [],
        title: 'Backend Engineer Intern',
        description: 'Build reliable services with Golang.',
      },
      now: NOW,
    });
    expect(golangProseMatch.componentScores?.keywordOverlap.score).toBe(20);

    const englishGoProseMismatch = evaluateDeterministicMatch({
      profile: goProfile,
      opportunity: {
        ...exampleAOpportunity,
        skills: ['Go'],
        title: 'Software Intern',
        description: 'You will go through onboarding and go beyond team goals.',
      },
      now: NOW,
    });
    expect(englishGoProseMismatch.componentScores?.keywordOverlap.score).toBe(0);
    // Structured skill alignment still matches explicit Go skill canonically
    expect(englishGoProseMismatch.componentScores?.structuredSkillAlignment.score).toBe(100);
    expect(englishGoProseMismatch.matchingSkills).toEqual(['Go']);
  });

  it('falls back to opportunity skill name when normalizedName is null, undefined, empty, or whitespace', () => {
    const profile: ProfileContentDigestInput = {
      skills: [
        { name: 'TypeScript', evidenceType: 'demonstrated' },
        { name: 'PostgreSQL', evidenceType: 'demonstrated' },
      ],
      preference: null,
    };

    const result = evaluateDeterministicMatch({
      profile,
      opportunity: {
        ...exampleAOpportunity,
        skills: [
          { name: 'TS', normalizedName: '' },
          { name: 'PostgreSQL', normalizedName: '   ' },
          { name: 'Docker', normalizedName: null },
          { name: 'GraphQL' },
        ],
      },
      now: NOW,
    });

    expect(result.matchingSkills).toEqual(['PostgreSQL', 'TS']);
    expect(result.missingSkills).toEqual(['Docker', 'GraphQL']);
    // 2 of 4 skills matched at 1.0 -> 50
    expect(result.componentScores?.structuredSkillAlignment.score).toBe(50);
  });

  it('uses token-aware location comparison so India does not match Indiana and LA does not match Atlanta', () => {
    const makeLocMatch = (preferredLocations: string[], oppLocation: string) =>
      evaluateDeterministicMatch({
        profile: {
          skills: [{ name: 'TypeScript', evidenceType: 'demonstrated' }],
          preference: { preferredLocations },
        },
        opportunity: {
          ...exampleAOpportunity,
          workMode: 'ONSITE',
          location: oppLocation,
        },
        now: NOW,
      });

    // Legitimate case-insensitive / multi-segment matches score 100
    expect(makeLocMatch(['bengaluru'], 'BENGALURU, Karnataka, India').componentScores?.preferenceAlignment.score).toBe(100);
    expect(makeLocMatch(['San Francisco'], 'San Francisco, CA').componentScores?.preferenceAlignment.score).toBe(100);
    expect(makeLocMatch(['Bengaluru, India'], 'Bengaluru, Karnataka, India').componentScores?.preferenceAlignment.score).toBe(100);
    expect(makeLocMatch(['remote'], 'Remote (Global)').componentScores?.preferenceAlignment.score).toBe(100);

    // Unsafe substrings no longer match (onsite mismatch -> 25)
    expect(makeLocMatch(['India'], 'Indiana, US').componentScores?.preferenceAlignment.score).toBe(25);
    expect(makeLocMatch(['LA'], 'Atlanta, GA').componentScores?.preferenceAlignment.score).toBe(25);
  });

  it('treats invalid Date instances and invalid date strings identically at evaluateDeterministicMatch while keeping now strict', () => {
    const fromInvalidDateObj = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: {
        ...exampleAOpportunity,
        applicationDeadline: new Date('invalid-deadline'),
        sourceDeadlineText: 'End of month',
      },
      now: NOW,
    });
    const fromInvalidDateStr = evaluateDeterministicMatch({
      profile: exampleAProfile,
      opportunity: {
        ...exampleAOpportunity,
        applicationDeadline: 'not-a-valid-date',
        sourceDeadlineText: 'End of month',
      },
      now: NOW,
    });

    expect(fromInvalidDateObj.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(fromInvalidDateStr.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(fromInvalidDateObj.overallScore).toBe(fromInvalidDateStr.overallScore);
    expect(fromInvalidDateObj.componentScores).toEqual(fromInvalidDateStr.componentScores);
    expect(fromInvalidDateObj.confidence).toBe(fromInvalidDateStr.confidence);
    expect(fromInvalidDateObj.evidenceCoverage).toBe(fromInvalidDateStr.evidenceCoverage);
    expect(fromInvalidDateObj.eligibilityChecks).toEqual(fromInvalidDateStr.eligibilityChecks);
    expect(
      fromInvalidDateObj.eligibilityChecks.find((c) => c.rule === 'application_deadline')?.reasonCode,
    ).toBe('DEADLINE_INVALID');

    // Injected clock validation stays strict
    expect(() =>
      evaluateDeterministicMatch({
        profile: exampleAProfile,
        opportunity: exampleAOpportunity,
        now: new Date('invalid-clock'),
      }),
    ).toThrow(TypeError);
  });

  it('credits researchWorks toward evidenceCoverage without granting MEDIUM confidence on keyword overlap alone', () => {
    const noOppSkillsOpp: OpportunityContentDigestInput = {
      ...exampleAOpportunity,
      skills: [],
      title: 'Systems Research Intern',
      description: 'Work on distributed systems and consensus protocols.',
    };

    // Research-only profile (no demonstrated skill, project, or experience)
    const researchOnlyProfile: ProfileContentDigestInput = {
      skills: [],
      educations: [{ institution: 'IIT', degree: 'B.Tech', fieldOfStudy: 'Computer Science' }],
      projects: [],
      experiences: [],
      researchWorks: [{ title: 'Raft Paper', domain: 'Distributed Systems' }],
      preference: { preferredCategories: ['INTERNSHIP'] },
    };

    const researchOnlyResult = evaluateDeterministicMatch({
      profile: researchOnlyProfile,
      opportunity: noOppSkillsOpp,
      now: NOW,
    });
    // Coverage: profile (0.10 research + 0.05 edu + 0.10 pref = 0.25) + opp (0.15) + lifecycle (0.20) = 0.60
    expect(researchOnlyResult.evidenceCoverage).toBe(0.6);
    expect(researchOnlyResult.componentScores?.keywordOverlap.status).toBe('EVALUATED');
    expect(researchOnlyResult.confidence).toBe('LOW');

    // Without researchWorks, coverage drops by 0.10
    const withoutResearch = evaluateDeterministicMatch({
      profile: { ...researchOnlyProfile, researchWorks: [] },
      opportunity: noOppSkillsOpp,
      now: NOW,
    });
    expect(withoutResearch.evidenceCoverage).toBe(0.5);
    expect(withoutResearch.confidence).toBe('LOW');

    // Adding a demonstrated skill, project, or experience satisfies MEDIUM confidence
    const withDemonstratedSkill = evaluateDeterministicMatch({
      profile: {
        ...researchOnlyProfile,
        skills: [{ name: 'Distributed Systems', evidenceType: 'demonstrated' }],
      },
      opportunity: noOppSkillsOpp,
      now: NOW,
    });
    expect(withDemonstratedSkill.confidence).toBe('MEDIUM');

    const withProject = evaluateDeterministicMatch({
      profile: {
        ...researchOnlyProfile,
        projects: [{ title: 'Raft Sim', description: 'Built Raft simulator' }],
      },
      opportunity: noOppSkillsOpp,
      now: NOW,
    });
    expect(withProject.confidence).toBe('MEDIUM');

    const withExperience = evaluateDeterministicMatch({
      profile: {
        ...researchOnlyProfile,
        experiences: [{ organization: 'Lab', role: 'Research Intern', description: 'Built cluster' }],
      },
      opportunity: noOppSkillsOpp,
      now: NOW,
    });
    expect(withExperience.confidence).toBe('MEDIUM');
  });
});
