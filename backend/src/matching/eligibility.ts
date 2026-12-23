import type { DegreeLevel, MatchEligibilityStatus } from '../generated/prisma/enums.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../utils/matchingDigests.js';
import {
  assertValidClock,
  canonicalizeDegreeToken,
  collapseText,
  normalizeEnumDegreeLevel,
  parseOptionalDate,
} from './normalization.js';
import type {
  DegreeDiagnostics,
  EligibilityCheckResult,
  EligibilityEvaluationResult,
  GraduationYearDiagnostics,
} from './types.js';

function normalizeStatusUpper(value: string | null | undefined): string {
  return collapseText(value).toUpperCase() || 'UNKNOWN';
}

function buildDegreeDiagnostics(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
): DegreeDiagnostics {
  const rawRequirements = (opportunity.degreeRequirements ?? [])
    .map((entry) => collapseText(entry))
    .filter((entry) => entry.length > 0);

  const mappedOppSet = new Set<DegreeLevel>();
  const unmappedOppSet = new Set<string>();

  for (const req of rawRequirements) {
    const mapped = canonicalizeDegreeToken(req);
    if (mapped === 'UNKNOWN' || mapped === 'OTHER') {
      unmappedOppSet.add(req);
    } else {
      mappedOppSet.add(mapped);
    }
  }

  const rawPrefDegree = normalizeEnumDegreeLevel(profile.preference?.currentDegreeLevel);
  const prefDegreeLevel = rawPrefDegree && rawPrefDegree !== 'OTHER' ? rawPrefDegree : null;

  const eduMappedSet = new Set<DegreeLevel>();
  for (const edu of profile.educations ?? []) {
    const mapped = canonicalizeDegreeToken(edu.degree);
    if (mapped !== 'UNKNOWN' && mapped !== 'OTHER') {
      eduMappedSet.add(mapped);
    }
  }

  const profileDegreeTokens = new Set<DegreeLevel>();
  if (prefDegreeLevel) {
    profileDegreeTokens.add(prefDegreeLevel);
  }
  for (const lvl of eduMappedSet) {
    profileDegreeTokens.add(lvl);
  }

  const oppMapped = Array.from(mappedOppSet).sort();
  const matchingDegrees = oppMapped.filter((lvl) => profileDegreeTokens.has(lvl));

  const hasDegreeTokenOverlap = matchingDegrees.length > 0;
  const hasDegreeMismatchDiagnostic =
    oppMapped.length > 0 && profileDegreeTokens.size > 0 && !hasDegreeTokenOverlap;

  return {
    hasOpportunityDegreeRequirements: rawRequirements.length > 0,
    opportunityMappedDegrees: oppMapped,
    opportunityUnmappedDegrees: Array.from(unmappedOppSet).sort(),
    profilePreferenceDegreeLevel: prefDegreeLevel,
    profileEducationMappedDegrees: Array.from(eduMappedSet).sort(),
    matchingDegrees,
    hasDegreeTokenOverlap,
    hasDegreeMismatchDiagnostic,
  };
}

function buildGraduationYearDiagnostics(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
): GraduationYearDiagnostics {
  const oppYears = Array.from(
    new Set(
      (opportunity.graduationYears ?? []).filter(
        (year): year is number => typeof year === 'number' && Number.isInteger(year),
      ),
    ),
  ).sort((a, b) => a - b);

  const rawTarget = profile.preference?.targetGraduationYear;
  const targetYear =
    typeof rawTarget === 'number' && Number.isInteger(rawTarget) ? rawTarget : null;

  const hasExactYearMatch = oppYears.length > 0 && targetYear !== null && oppYears.includes(targetYear);
  const hasYearMismatchDiagnostic =
    oppYears.length > 0 && targetYear !== null && !oppYears.includes(targetYear);

  return {
    hasOpportunityGraduationYears: oppYears.length > 0,
    opportunityGraduationYears: oppYears,
    profileTargetGraduationYear: targetYear,
    hasExactYearMatch,
    hasYearMismatchDiagnostic,
  };
}

/**
 * Pure Stage A eligibility evaluator.
 * Implements strict precedence (INELIGIBLE > ELIGIBILITY_UNKNOWN > ELIGIBLE) and preserves
 * UNKNOWN whenever schema/source contracts do not prove restriction absence or verification.
 */
export function evaluateEligibility(input: {
  profile: ProfileContentDigestInput;
  opportunity: OpportunityContentDigestInput;
  now: Date;
}): EligibilityEvaluationResult {
  const evaluationTime = assertValidClock(input.now);
  const { profile, opportunity } = input;

  const checks: EligibilityCheckResult[] = [];

  // 1. opportunity_status
  const status = normalizeStatusUpper(opportunity.status);
  let hasAuthoritativeStatusPass = false;
  let hasAuthoritativeStatusFail = false;

  if (status === 'CLOSED' || status === 'EXPIRED') {
    hasAuthoritativeStatusFail = true;
    checks.push({
      rule: 'opportunity_status',
      outcome: 'FAIL',
      reasonCode: `STATUS_${status}`,
      message: `Opportunity canonical status is ${status}.`,
      profileEvidence: null,
      opportunityEvidence: status,
    });
  } else if (status === 'OPEN') {
    hasAuthoritativeStatusPass = true;
    checks.push({
      rule: 'opportunity_status',
      outcome: 'PASS',
      reasonCode: 'STATUS_OPEN',
      message: 'Opportunity canonical status is OPEN.',
      profileEvidence: null,
      opportunityEvidence: 'OPEN',
    });
  } else {
    checks.push({
      rule: 'opportunity_status',
      outcome: 'UNKNOWN',
      reasonCode: 'STATUS_UNKNOWN',
      message: 'Opportunity canonical status is UNKNOWN and cannot verify open intake.',
      profileEvidence: null,
      opportunityEvidence: status,
    });
  }

  // 2. application_deadline
  // Both invalid Date instances and invalid date strings resolve uniformly to DEADLINE_INVALID -> UNKNOWN.
  const parsedDeadline = parseOptionalDate(opportunity.applicationDeadline);
  const sourceDeadlineText = collapseText(opportunity.sourceDeadlineText);
  let hasAuthoritativeDeadlinePass = false;
  let hasAuthoritativeDeadlineFail = false;

  if (!parsedDeadline.valid) {
    checks.push({
      rule: 'application_deadline',
      outcome: 'UNKNOWN',
      reasonCode: 'DEADLINE_INVALID',
      message: 'Opportunity applicationDeadline could not be parsed as a valid date.',
      profileEvidence: null,
      opportunityEvidence: sourceDeadlineText || null,
    });
  } else if (parsedDeadline.date === null) {
    checks.push({
      rule: 'application_deadline',
      outcome: 'UNKNOWN',
      reasonCode: sourceDeadlineText ? 'DEADLINE_UNPARSED' : 'DEADLINE_MISSING',
      message: sourceDeadlineText
        ? 'Opportunity has unparsed source deadline text and no structured timestamp.'
        : 'Opportunity has no parsed application deadline or verified rolling-deadline contract.',
      profileEvidence: null,
      opportunityEvidence: sourceDeadlineText || null,
    });
  } else if (parsedDeadline.date.getTime() <= evaluationTime.getTime()) {
    hasAuthoritativeDeadlineFail = true;
    checks.push({
      rule: 'application_deadline',
      outcome: 'FAIL',
      reasonCode: 'DEADLINE_PASSED',
      message: 'Opportunity application deadline has passed relative to the evaluation timestamp.',
      profileEvidence: null,
      opportunityEvidence: parsedDeadline.date.toISOString(),
    });
  } else {
    hasAuthoritativeDeadlinePass = true;
    checks.push({
      rule: 'application_deadline',
      outcome: 'PASS',
      reasonCode: 'DEADLINE_FUTURE',
      message: 'Opportunity application deadline is in the future relative to the evaluation timestamp.',
      profileEvidence: null,
      opportunityEvidence: parsedDeadline.date.toISOString(),
    });
  }

  // 3. degree_requirement (always UNKNOWN in M4.2.2; diagnostic only)
  const degreeDiagnostics = buildDegreeDiagnostics(profile, opportunity);
  const profileDegreeSummaryParts: string[] = [];
  if (degreeDiagnostics.profilePreferenceDegreeLevel) {
    profileDegreeSummaryParts.push(`preference=${degreeDiagnostics.profilePreferenceDegreeLevel}`);
  }
  if (degreeDiagnostics.profileEducationMappedDegrees.length > 0) {
    profileDegreeSummaryParts.push(
      `education=[${degreeDiagnostics.profileEducationMappedDegrees.join(', ')}]`,
    );
  }
  const profileDegreeEvidence =
    profileDegreeSummaryParts.length > 0 ? profileDegreeSummaryParts.join('; ') : null;
  const oppDegreeEvidence = degreeDiagnostics.hasOpportunityDegreeRequirements
    ? (opportunity.degreeRequirements ?? []).map((d) => collapseText(d)).filter(Boolean).join(', ')
    : null;

  if (!degreeDiagnostics.hasOpportunityDegreeRequirements) {
    checks.push({
      rule: 'degree_requirement',
      outcome: 'UNKNOWN',
      reasonCode: 'DEGREE_REQUIREMENTS_UNSPECIFIED',
      message:
        'Opportunity provides empty degreeRequirements; source contract does not establish absence of degree restrictions.',
      profileEvidence: profileDegreeEvidence,
      opportunityEvidence: null,
    });
  } else if (degreeDiagnostics.hasDegreeTokenOverlap) {
    checks.push({
      rule: 'degree_requirement',
      outcome: 'UNKNOWN',
      reasonCode: 'DEGREE_TOKEN_OVERLAP_UNVERIFIED_SEMANTICS',
      message:
        'Degree token overlap observed, but qualification state (completed vs enrolled) and array OR/AND semantics remain unverified.',
      profileEvidence: profileDegreeEvidence,
      opportunityEvidence: oppDegreeEvidence,
    });
  } else if (degreeDiagnostics.hasDegreeMismatchDiagnostic) {
    checks.push({
      rule: 'degree_requirement',
      outcome: 'UNKNOWN',
      reasonCode: 'DEGREE_MISMATCH_UNVERIFIED',
      message:
        'Profile degree tokens differ from listed opportunity degreeRequirements; hard rejection is disabled without verified qualification-state and requirement semantics.',
      profileEvidence: profileDegreeEvidence,
      opportunityEvidence: oppDegreeEvidence,
    });
  } else {
    checks.push({
      rule: 'degree_requirement',
      outcome: 'UNKNOWN',
      reasonCode: 'DEGREE_SEMANTICS_UNVERIFIED',
      message:
        'Degree requirements cannot be deterministically verified due to missing profile tokens, unmapped requirements, or unspecified semantics.',
      profileEvidence: profileDegreeEvidence,
      opportunityEvidence: oppDegreeEvidence,
    });
  }

  // 4. graduation_year (always UNKNOWN in M4.2.2; diagnostic only)
  const graduationYearDiagnostics = buildGraduationYearDiagnostics(profile, opportunity);
  const profileYearEvidence =
    graduationYearDiagnostics.profileTargetGraduationYear !== null
      ? String(graduationYearDiagnostics.profileTargetGraduationYear)
      : null;
  const oppYearEvidence = graduationYearDiagnostics.hasOpportunityGraduationYears
    ? graduationYearDiagnostics.opportunityGraduationYears.join(', ')
    : null;

  if (!graduationYearDiagnostics.hasOpportunityGraduationYears) {
    checks.push({
      rule: 'graduation_year',
      outcome: 'UNKNOWN',
      reasonCode: 'GRADUATION_YEARS_UNSPECIFIED',
      message:
        'Opportunity provides empty graduationYears; source contract does not establish absence of cohort-year restrictions.',
      profileEvidence: profileYearEvidence,
      opportunityEvidence: null,
    });
  } else if (graduationYearDiagnostics.profileTargetGraduationYear === null) {
    checks.push({
      rule: 'graduation_year',
      outcome: 'UNKNOWN',
      reasonCode: 'TARGET_GRADUATION_YEAR_MISSING',
      message:
        'Opportunity specifies graduationYears, but profile targetGraduationYear is not provided.',
      profileEvidence: null,
      opportunityEvidence: oppYearEvidence,
    });
  } else if (graduationYearDiagnostics.hasExactYearMatch) {
    checks.push({
      rule: 'graduation_year',
      outcome: 'UNKNOWN',
      reasonCode: 'GRADUATION_YEAR_MATCH_UNVERIFIED_SEMANTICS',
      message:
        'Target graduation year matches an entry in opportunity graduationYears, though discrete-vs-range and degree cohort semantics are unspecified.',
      profileEvidence: profileYearEvidence,
      opportunityEvidence: oppYearEvidence,
    });
  } else {
    checks.push({
      rule: 'graduation_year',
      outcome: 'UNKNOWN',
      reasonCode: 'GRADUATION_YEAR_MISMATCH_UNVERIFIED',
      message:
        'Profile targetGraduationYear differs from opportunity graduationYears; hard rejection is disabled because array and target-year semantics are unspecified.',
      profileEvidence: profileYearEvidence,
      opportunityEvidence: oppYearEvidence,
    });
  }

  // 5. free_text_eligibility (always UNKNOWN in M4.2.2)
  const eligibilityProse = collapseText(opportunity.eligibilityCriteria);
  if (eligibilityProse.length > 0) {
    checks.push({
      rule: 'free_text_eligibility',
      outcome: 'UNKNOWN',
      reasonCode: 'ELIGIBILITY_CRITERIA_UNPARSED',
      message:
        'Opportunity provides free-text eligibilityCriteria that M4.2.2 deterministic rules do not parse.',
      profileEvidence: null,
      opportunityEvidence: eligibilityProse.slice(0, 200),
    });
  } else {
    checks.push({
      rule: 'free_text_eligibility',
      outcome: 'UNKNOWN',
      reasonCode: 'ELIGIBILITY_CRITERIA_UNSPECIFIED',
      message:
        'Opportunity eligibilityCriteria is null; absence of extracted prose does not establish unrestricted eligibility.',
      profileEvidence: null,
      opportunityEvidence: null,
    });
  }

  // 6. work_authorization (always UNKNOWN in M4.2.2)
  const oppCountry = collapseText(opportunity.countryCode).toUpperCase() || 'UNKNOWN';
  const citizenship = collapseText(profile.preference?.citizenshipCountryCode).toUpperCase() || null;
  const authCount = (profile.preference?.workAuthorizationCountries ?? []).filter(
    (c) => collapseText(c).length > 0,
  ).length;
  const workAuthProfileEvidence =
    citizenship || authCount > 0
      ? [
          citizenship ? `citizenship=${citizenship}` : null,
          authCount > 0 ? `workAuthCountries=${authCount}` : null,
        ]
          .filter(Boolean)
          .join('; ')
      : null;

  checks.push({
    rule: 'work_authorization',
    outcome: 'UNKNOWN',
    reasonCode: 'WORK_AUTHORIZATION_NOT_EVALUATED',
    message:
      'Work authorization and visa sponsorship restrictions are not verified in deterministic M4.2.2.',
    profileEvidence: workAuthProfileEvidence,
    opportunityEvidence: oppCountry !== 'UNKNOWN' ? oppCountry : null,
  });

  // Strict precedence: INELIGIBLE > ELIGIBILITY_UNKNOWN > ELIGIBLE
  const hasFail = checks.some((check) => check.outcome === 'FAIL');
  const hasUnknown = checks.some((check) => check.outcome === 'UNKNOWN');

  const eligibilityStatus: MatchEligibilityStatus = hasFail
    ? 'INELIGIBLE'
    : hasUnknown
      ? 'ELIGIBILITY_UNKNOWN'
      : 'ELIGIBLE';

  return {
    eligibilityStatus,
    checks,
    degreeDiagnostics,
    graduationYearDiagnostics,
    hasAuthoritativeStatusPass,
    hasAuthoritativeDeadlinePass,
    hasAuthoritativeStatusFail,
    hasAuthoritativeDeadlineFail,
  };
}
