import { describe, expect, it } from 'vitest';
import { evaluateEligibility } from '../../src/matching/eligibility.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../../src/utils/matchingDigests.js';

const NOW = new Date('2026-12-23T00:00:00.000Z');
const FUTURE_DEADLINE = new Date('2027-01-15T23:59:59.000Z');
const PAST_DEADLINE = new Date('2026-12-20T23:59:59.000Z');

function createBaseProfile(overrides: Partial<ProfileContentDigestInput> = {}): ProfileContentDigestInput {
  return {
    skills: [{ name: 'TypeScript', evidenceType: 'demonstrated' }],
    educations: [{ institution: 'Test University', degree: 'B.Tech', fieldOfStudy: 'Computer Science' }],
    projects: [{ title: 'Platform', description: 'Built API', technologies: ['PostgreSQL'] }],
    preference: null,
    ...overrides,
  };
}

function createBaseOpportunity(
  overrides: Partial<OpportunityContentDigestInput> = {},
): OpportunityContentDigestInput {
  return {
    title: 'Software Engineering Intern',
    description: 'Backend internship working with distributed services.',
    category: 'INTERNSHIP',
    countryCode: 'IN',
    workMode: 'HYBRID',
    status: 'OPEN',
    applicationDeadline: FUTURE_DEADLINE,
    sourceDeadlineText: null,
    eligibilityCriteria: null,
    degreeRequirements: [],
    graduationYears: [],
    skills: ['TypeScript'],
    ...overrides,
  };
}

describe('M4.2.2 Stage A eligibility safety invariants', () => {
  it('returns ELIGIBILITY_UNKNOWN for OPEN opportunity with future deadline when eligibility metadata is missing', () => {
    const result = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity(),
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.hasAuthoritativeStatusPass).toBe(true);
    expect(result.hasAuthoritativeDeadlinePass).toBe(true);

    const byRule = new Map(result.checks.map((c) => [c.rule, c]));
    expect(byRule.get('opportunity_status')?.outcome).toBe('PASS');
    expect(byRule.get('application_deadline')?.outcome).toBe('PASS');
    expect(byRule.get('degree_requirement')?.outcome).toBe('UNKNOWN');
    expect(byRule.get('graduation_year')?.outcome).toBe('UNKNOWN');
    expect(byRule.get('free_text_eligibility')?.outcome).toBe('UNKNOWN');
    expect(byRule.get('work_authorization')?.outcome).toBe('UNKNOWN');
  });

  it('rejects CLOSED and EXPIRED opportunities as INELIGIBLE', () => {
    const closed = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ status: 'CLOSED' }),
      now: NOW,
    });
    expect(closed.eligibilityStatus).toBe('INELIGIBLE');
    expect(closed.hasAuthoritativeStatusFail).toBe(true);

    const expired = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ status: 'EXPIRED' }),
      now: NOW,
    });
    expect(expired.eligibilityStatus).toBe('INELIGIBLE');
    expect(expired.hasAuthoritativeStatusFail).toBe(true);
  });

  it('rejects deadlines at or before injected now and passes deadlines strictly after now', () => {
    const equalNow = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ applicationDeadline: new Date(NOW.getTime()) }),
      now: NOW,
    });
    expect(equalNow.eligibilityStatus).toBe('INELIGIBLE');
    expect(equalNow.hasAuthoritativeDeadlineFail).toBe(true);

    const beforeNow = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ applicationDeadline: PAST_DEADLINE }),
      now: NOW,
    });
    expect(beforeNow.eligibilityStatus).toBe('INELIGIBLE');

    const oneMsFuture = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        applicationDeadline: new Date(NOW.getTime() + 1),
      }),
      now: NOW,
    });
    expect(oneMsFuture.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(oneMsFuture.hasAuthoritativeDeadlinePass).toBe(true);
  });

  it('treats null applicationDeadline as UNKNOWN regardless of sourceDeadlineText', () => {
    const withNullText = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ applicationDeadline: null, sourceDeadlineText: null }),
      now: NOW,
    });
    const nullDeadlineCheck = withNullText.checks.find((c) => c.rule === 'application_deadline');
    expect(nullDeadlineCheck?.outcome).toBe('UNKNOWN');
    expect(nullDeadlineCheck?.reasonCode).toBe('DEADLINE_MISSING');
    expect(withNullText.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');

    const withUnparsedText = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        applicationDeadline: null,
        sourceDeadlineText: 'Rolling applications',
      }),
      now: NOW,
    });
    const unparsedCheck = withUnparsedText.checks.find((c) => c.rule === 'application_deadline');
    expect(unparsedCheck?.outcome).toBe('UNKNOWN');
    expect(unparsedCheck?.reasonCode).toBe('DEADLINE_UNPARSED');
  });

  it('handles invalid Date instances and invalid date strings uniformly as DEADLINE_INVALID -> UNKNOWN', () => {
    const withInvalidDateObj = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        applicationDeadline: new Date('not-a-date'),
        sourceDeadlineText: 'TBD',
      }),
      now: NOW,
    });
    const withInvalidDateStr = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({
        applicationDeadline: 'not-a-valid-date',
        sourceDeadlineText: 'TBD',
      }),
      now: NOW,
    });

    const objCheck = withInvalidDateObj.checks.find((c) => c.rule === 'application_deadline');
    const strCheck = withInvalidDateStr.checks.find((c) => c.rule === 'application_deadline');

    expect(objCheck).toEqual(strCheck);
    expect(objCheck?.outcome).toBe('UNKNOWN');
    expect(objCheck?.reasonCode).toBe('DEADLINE_INVALID');
    expect(objCheck?.opportunityEvidence).toBe('TBD');
    expect(withInvalidDateObj.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(withInvalidDateStr.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
  });

  it('never hard-rejects on Education[], currentDegreeLevel, or degreeRequirements ambiguity', () => {
    // Empty degreeRequirements -> UNKNOWN (not NOT_APPLICABLE)
    const emptyDeg = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ degreeRequirements: [] }),
      now: NOW,
    });
    expect(emptyDeg.checks.find((c) => c.rule === 'degree_requirement')?.outcome).toBe('UNKNOWN');

    // Non-empty matching degreeRequirements -> still UNKNOWN because qualification state/combinator unverified
    const matchingDeg = evaluateEligibility({
      profile: createBaseProfile(),
      opportunity: createBaseOpportunity({ degreeRequirements: ['B.Tech', 'M.Sc.'] }),
      now: NOW,
    });
    const matchDegCheck = matchingDeg.checks.find((c) => c.rule === 'degree_requirement');
    expect(matchDegCheck?.outcome).toBe('UNKNOWN');
    expect(matchingDeg.degreeDiagnostics.hasDegreeTokenOverlap).toBe(true);
    expect(matchingDeg.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');

    // Education-only mismatch (B.Tech vs PHD) -> UNKNOWN, never INELIGIBLE
    const eduOnlyMismatch = evaluateEligibility({
      profile: createBaseProfile({ preference: null }),
      opportunity: createBaseOpportunity({ degreeRequirements: ['PHD'] }),
      now: NOW,
    });
    expect(eduOnlyMismatch.checks.find((c) => c.rule === 'degree_requirement')?.outcome).toBe('UNKNOWN');
    expect(eduOnlyMismatch.degreeDiagnostics.hasDegreeMismatchDiagnostic).toBe(true);
    expect(eduOnlyMismatch.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');

    // Explicit currentDegreeLevel mismatch (BACHELORS vs PHD) -> UNKNOWN, never INELIGIBLE
    const prefDegreeMismatch = evaluateEligibility({
      profile: createBaseProfile({
        preference: { currentDegreeLevel: 'BACHELORS' },
      }),
      opportunity: createBaseOpportunity({ degreeRequirements: ['PHD'] }),
      now: NOW,
    });
    expect(prefDegreeMismatch.checks.find((c) => c.rule === 'degree_requirement')?.outcome).toBe('UNKNOWN');
    expect(prefDegreeMismatch.degreeDiagnostics.hasDegreeMismatchDiagnostic).toBe(true);
    expect(prefDegreeMismatch.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
  });

  it('never hard-rejects on graduationYears mismatch or missing targetGraduationYear', () => {
    const missingTargetYear = evaluateEligibility({
      profile: createBaseProfile({ preference: null }),
      opportunity: createBaseOpportunity({ graduationYears: [2027] }),
      now: NOW,
    });
    const missingCheck = missingTargetYear.checks.find((c) => c.rule === 'graduation_year');
    expect(missingCheck?.outcome).toBe('UNKNOWN');
    expect(missingCheck?.reasonCode).toBe('TARGET_GRADUATION_YEAR_MISSING');

    const mismatchYear = evaluateEligibility({
      profile: createBaseProfile({ preference: { targetGraduationYear: 2029 } }),
      opportunity: createBaseOpportunity({ graduationYears: [2026, 2027] }),
      now: NOW,
    });
    const mismatchCheck = mismatchYear.checks.find((c) => c.rule === 'graduation_year');
    expect(mismatchCheck?.outcome).toBe('UNKNOWN');
    expect(mismatchCheck?.reasonCode).toBe('GRADUATION_YEAR_MISMATCH_UNVERIFIED');
    expect(mismatchYear.graduationYearDiagnostics.hasYearMismatchDiagnostic).toBe(true);
    expect(mismatchYear.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
  });

  it('keeps free-text eligibilityCriteria (null or non-null) and work_authorization as UNKNOWN', () => {
    const result = evaluateEligibility({
      profile: createBaseProfile({
        preference: { citizenshipCountryCode: 'IN' },
      }),
      opportunity: createBaseOpportunity({
        countryCode: 'US',
        eligibilityCriteria: 'Must be a US Citizen graduating in 2025 only.',
      }),
      now: NOW,
    });

    const freeText = result.checks.find((c) => c.rule === 'free_text_eligibility');
    const workAuth = result.checks.find((c) => c.rule === 'work_authorization');

    expect(freeText?.outcome).toBe('UNKNOWN');
    expect(freeText?.reasonCode).toBe('ELIGIBILITY_CRITERIA_UNPARSED');
    expect(workAuth?.outcome).toBe('UNKNOWN');
    expect(workAuth?.reasonCode).toBe('WORK_AUTHORIZATION_NOT_EVALUATED');
    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
  });

  it('enforces INELIGIBLE precedence over UNKNOWN and PASS checks', () => {
    const combined = evaluateEligibility({
      profile: createBaseProfile({
        preference: {
          currentDegreeLevel: 'BACHELORS',
          targetGraduationYear: 2029,
        },
      }),
      opportunity: createBaseOpportunity({
        status: 'EXPIRED',
        applicationDeadline: FUTURE_DEADLINE,
        degreeRequirements: ['BACHELORS'],
        graduationYears: [2029],
      }),
      now: NOW,
    });

    expect(combined.eligibilityStatus).toBe('INELIGIBLE');
  });

  it('throws TypeError when injected now Date is invalid', () => {
    expect(() =>
      evaluateEligibility({
        profile: createBaseProfile(),
        opportunity: createBaseOpportunity(),
        now: new Date('not-a-date'),
      }),
    ).toThrow(TypeError);
  });

  it('never returns INELIGIBLE for OPEN+future opportunities even under combined degree, graduation-year, work-auth, and prose mismatches', () => {
    const result = evaluateEligibility({
      profile: createBaseProfile({
        educations: [{ institution: 'Test University', degree: 'B.Tech', fieldOfStudy: 'CS' }],
        preference: {
          currentDegreeLevel: 'HIGH_SCHOOL',
          targetGraduationYear: 2029,
          citizenshipCountryCode: 'IN',
          willingToRelocate: false,
        },
      }),
      opportunity: createBaseOpportunity({
        status: 'OPEN',
        applicationDeadline: FUTURE_DEADLINE,
        countryCode: 'US',
        workMode: 'ONSITE',
        degreeRequirements: ['PHD'],
        graduationYears: [2020, 2021],
        eligibilityCriteria: 'PhD required, US Citizens only, 2020-2021 graduates only.',
      }),
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.checks.some((check) => check.outcome === 'FAIL')).toBe(false);
  });

  it('keeps currentDegreeLevel-only and Education-only mismatches (including BACHELORS vs PHD) as ELIGIBILITY_UNKNOWN', () => {
    const currentDegreeOnly = evaluateEligibility({
      profile: createBaseProfile({
        educations: [],
        preference: { currentDegreeLevel: 'BACHELORS' },
      }),
      opportunity: createBaseOpportunity({ degreeRequirements: ['PHD'] }),
      now: NOW,
    });
    expect(currentDegreeOnly.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(currentDegreeOnly.checks.find((c) => c.rule === 'degree_requirement')?.outcome).toBe('UNKNOWN');

    const educationOnly = evaluateEligibility({
      profile: createBaseProfile({
        educations: [{ institution: 'IIT', degree: 'B.Tech', fieldOfStudy: 'CS' }],
        preference: null,
      }),
      opportunity: createBaseOpportunity({ degreeRequirements: ['PHD'] }),
      now: NOW,
    });
    expect(educationOnly.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(educationOnly.checks.find((c) => c.rule === 'degree_requirement')?.outcome).toBe('UNKNOWN');
  });

  it('keeps matching degreeRequirements + matching graduationYears + null eligibilityCriteria as ELIGIBILITY_UNKNOWN', () => {
    const result = evaluateEligibility({
      profile: createBaseProfile({
        preference: {
          currentDegreeLevel: 'BACHELORS',
          targetGraduationYear: 2029,
        },
      }),
      opportunity: createBaseOpportunity({
        status: 'OPEN',
        applicationDeadline: FUTURE_DEADLINE,
        degreeRequirements: ['BACHELORS'],
        graduationYears: [2029],
        eligibilityCriteria: null,
      }),
      now: NOW,
    });

    expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');
    expect(result.degreeDiagnostics.hasDegreeTokenOverlap).toBe(true);
    expect(result.graduationYearDiagnostics.hasExactYearMatch).toBe(true);
  });
});
