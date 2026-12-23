import type { MatchConfidence } from '../generated/prisma/enums.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../utils/matchingDigests.js';
import {
  canonicalizeDegreeToken,
  canonicalizeSkill,
  collapseText,
  containsCanonicalTermInText,
  normalizeKeywordTerm,
} from './normalization.js';
import {
  DETERMINISTIC_COMPONENT_WEIGHTS,
  KEYWORD_OVERLAP_DESCRIPTION_WEIGHT,
  KEYWORD_OVERLAP_SATURATION_TARGET,
  KEYWORD_OVERLAP_TITLE_WEIGHT,
  type DeterministicComponentScore,
  type DeterministicComponentScoresPayload,
  type EligibilityEvaluationResult,
  type VerifiedMatchEvidenceItem,
} from './types.js';

interface DedupedOppSkill {
  canonical: string;
  displayName: string;
}

interface StructuredSkillScoreOutput {
  component: DeterministicComponentScore;
  matchingSkills: string[];
  missingSkills: string[];
  uniqueOppSkillCount: number;
  evidence: VerifiedMatchEvidenceItem[];
}

interface KeywordOverlapOutput {
  component: DeterministicComponentScore;
  matchedTerms: string[];
  evidence: VerifiedMatchEvidenceItem[];
}

interface PreferenceScoreOutput {
  component: DeterministicComponentScore;
  evidence: VerifiedMatchEvidenceItem[];
  weaknesses: string[];
  strengths: string[];
}

export interface DeterministicScoringOutput {
  overallScore: number;
  componentScores: DeterministicComponentScoresPayload | null;
  confidence: MatchConfidence;
  evidenceCoverage: number;
  matchingSkills: string[];
  missingSkills: string[];
  strengths: string[];
  weaknesses: string[];
  explanation: string;
  verifiedEvidence: VerifiedMatchEvidenceItem[];
}

function roundCoverage(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

function compareDisplayStrings(a: string, b: string): number {
  return a.toLowerCase().localeCompare(b.toLowerCase());
}

function hasMediumConfidenceAppliedEvidence(profile: ProfileContentDigestInput): boolean {
  const hasDemonstratedSkill = (profile.skills ?? []).some(
    (skill) => skill.evidenceType?.trim().toLowerCase() === 'demonstrated',
  );
  if (hasDemonstratedSkill) return true;
  if ((profile.projects ?? []).length > 0) return true;
  if ((profile.experiences ?? []).length > 0) return true;
  return false;
}

function hasAppliedProfileEvidence(profile: ProfileContentDigestInput): boolean {
  return hasMediumConfidenceAppliedEvidence(profile) || (profile.researchWorks ?? []).length > 0;
}

function hasDeterminableEducation(profile: ProfileContentDigestInput): boolean {
  return (profile.educations ?? []).some((edu) => {
    const mapped = canonicalizeDegreeToken(edu.degree);
    return mapped !== 'UNKNOWN' && mapped !== 'OTHER';
  });
}

function hasPopulatedPreference(profile: ProfileContentDigestInput): boolean {
  const pref = profile.preference;
  if (!pref) return false;

  if ((pref.preferredCategories ?? []).some((item) => collapseText(item).length > 0)) return true;
  if ((pref.preferredWorkModes ?? []).some((item) => collapseText(item).length > 0)) return true;
  if ((pref.preferredCountryCodes ?? []).some((item) => collapseText(item).length > 0)) return true;
  if ((pref.preferredLocations ?? []).some((item) => collapseText(item).length > 0)) return true;
  if (typeof pref.willingToRelocate === 'boolean') return true;
  if (collapseText(pref.citizenshipCountryCode).length > 0) return true;
  if ((pref.workAuthorizationCountries ?? []).some((item) => collapseText(item).length > 0)) {
    return true;
  }
  if (typeof pref.targetGraduationYear === 'number' && Number.isInteger(pref.targetGraduationYear)) {
    return true;
  }
  if (collapseText(pref.currentDegreeLevel).length > 0) return true;

  return false;
}

function scoreStructuredSkills(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
): StructuredSkillScoreOutput {
  const oppMap = new Map<string, DedupedOppSkill>();
  for (const item of opportunity.skills ?? []) {
    const displayRaw = typeof item === 'string' ? item : item.name;
    const trimmedNormalized = typeof item === 'string' ? '' : collapseText(item.normalizedName);
    const normalizedSource = trimmedNormalized || displayRaw;
    const canonical = canonicalizeSkill(normalizedSource);
    const displayName = collapseText(displayRaw) || canonical;
    if (canonical && !oppMap.has(canonical)) {
      oppMap.set(canonical, { canonical, displayName });
    }
  }

  const dedupedOppSkills = Array.from(oppMap.values()).sort((a, b) =>
    compareDisplayStrings(a.displayName, b.displayName),
  );

  if (dedupedOppSkills.length === 0) {
    return {
      component: {
        score: null,
        weight: DETERMINISTIC_COMPONENT_WEIGHTS.structuredSkillAlignment,
        status: 'UNAVAILABLE',
        rationale: 'Opportunity lists no structured skills.',
      },
      matchingSkills: [],
      missingSkills: [],
      uniqueOppSkillCount: 0,
      evidence: [],
    };
  }

  const demonstratedSkillMap = new Map<string, string>();
  const projectTechMap = new Map<string, string>();
  const claimedSkillMap = new Map<string, string>();

  for (const skill of profile.skills ?? []) {
    const canonical = canonicalizeSkill(skill.name);
    if (!canonical) continue;
    const display = collapseText(skill.name);
    const evidenceType = skill.evidenceType?.trim().toLowerCase() ?? null;
    if (evidenceType === 'demonstrated') {
      if (!demonstratedSkillMap.has(canonical)) {
        demonstratedSkillMap.set(canonical, display);
      }
    } else if (!claimedSkillMap.has(canonical)) {
      claimedSkillMap.set(canonical, display);
    }
  }

  for (const project of profile.projects ?? []) {
    for (const tech of project.technologies ?? []) {
      const canonical = canonicalizeSkill(tech);
      if (canonical && !projectTechMap.has(canonical)) {
        projectTechMap.set(canonical, collapseText(tech));
      }
    }
  }

  let totalCredit = 0;
  const matchingSkills: string[] = [];
  const missingSkills: string[] = [];
  const evidence: VerifiedMatchEvidenceItem[] = [];

  for (const oppSkill of dedupedOppSkills) {
    const inDemonstrated = demonstratedSkillMap.get(oppSkill.canonical);
    const inProjectTech = projectTechMap.get(oppSkill.canonical);
    const inClaimed = claimedSkillMap.get(oppSkill.canonical);

    if (inDemonstrated || inProjectTech) {
      totalCredit += 1.0;
      matchingSkills.push(oppSkill.displayName);
      if (inDemonstrated) {
        evidence.push({
          kind: 'demonstrated_skill',
          label: `Demonstrated skill matched ${oppSkill.displayName}`,
          sourceSection: 'skills',
          matchedValue: inDemonstrated,
        });
      }
      if (inProjectTech) {
        evidence.push({
          kind: 'project_tech',
          label: `Project technology matched ${oppSkill.displayName}`,
          sourceSection: 'projects',
          matchedValue: inProjectTech,
        });
      }
    } else if (inClaimed) {
      totalCredit += 0.7;
      matchingSkills.push(oppSkill.displayName);
      evidence.push({
        kind: 'claimed_skill',
        label: `Claimed skill matched ${oppSkill.displayName}`,
        sourceSection: 'skills',
        matchedValue: inClaimed,
      });
    } else {
      missingSkills.push(oppSkill.displayName);
    }
  }

  const score = Math.round((totalCredit / dedupedOppSkills.length) * 100);

  return {
    component: {
      score,
      weight: DETERMINISTIC_COMPONENT_WEIGHTS.structuredSkillAlignment,
      status: 'EVALUATED',
      rationale: `Matched ${matchingSkills.length} of ${dedupedOppSkills.length} deduplicated opportunity skills (demonstrated/project tech weight 1.0, claimed weight 0.7).`,
    },
    matchingSkills,
    missingSkills,
    uniqueOppSkillCount: dedupedOppSkills.length,
    evidence,
  };
}

function scoreKeywordOverlap(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
): KeywordOverlapOutput {
  const termSources = new Map<string, string>();

  const registerTerm = (
    raw: string | null | undefined,
    sourceSection: string,
    allowSingleLetterLanguage: boolean,
  ): void => {
    const normalized = normalizeKeywordTerm(raw, allowSingleLetterLanguage);
    if (normalized && !termSources.has(normalized)) {
      termSources.set(normalized, sourceSection);
    }
  };

  for (const skill of profile.skills ?? []) {
    registerTerm(skill.name, 'skills', true);
  }
  for (const project of profile.projects ?? []) {
    for (const tech of project.technologies ?? []) {
      registerTerm(tech, 'projects', true);
    }
  }
  for (const interest of profile.interests ?? []) {
    registerTerm(typeof interest === 'string' ? interest : interest.name, 'interests', false);
  }
  for (const research of profile.researchWorks ?? []) {
    registerTerm(research.domain, 'researchWorks', false);
  }
  for (const edu of profile.educations ?? []) {
    registerTerm(edu.fieldOfStudy, 'educations', false);
  }

  const specificTerms = Array.from(termSources.keys()).sort();
  const oppTitle = collapseText(opportunity.title);
  const oppDescription = collapseText(opportunity.description);

  if (specificTerms.length === 0 || (oppTitle.length === 0 && oppDescription.length === 0)) {
    return {
      component: {
        score: null,
        weight: DETERMINISTIC_COMPONENT_WEIGHTS.keywordOverlap,
        status: 'UNAVAILABLE',
        rationale:
          specificTerms.length === 0
            ? 'No specific non-generic profile terms available for lexical overlap.'
            : 'Both opportunity title and description are empty.',
      },
      matchedTerms: [],
      evidence: [],
    };
  }

  let totalContribution = 0;
  const matchedTerms: string[] = [];
  const evidence: VerifiedMatchEvidenceItem[] = [];

  for (const term of specificTerms) {
    const inTitle = oppTitle.length > 0 && containsCanonicalTermInText(oppTitle, term) ? 1 : 0;
    const inDescription =
      oppDescription.length > 0 && containsCanonicalTermInText(oppDescription, term) ? 1 : 0;

    if (inTitle > 0 || inDescription > 0) {
      const contribution = Math.max(
        KEYWORD_OVERLAP_TITLE_WEIGHT * inTitle,
        KEYWORD_OVERLAP_DESCRIPTION_WEIGHT * inDescription,
      );
      totalContribution += contribution;
      matchedTerms.push(term);

      const whereMatched =
        inTitle > 0 && inDescription > 0
          ? 'title+description'
          : inTitle > 0
            ? 'title'
            : 'description';

      evidence.push({
        kind: 'keyword_cue',
        label: `Lexical term "${term}" appeared in opportunity ${whereMatched}`,
        sourceSection: termSources.get(term) ?? 'profile',
        matchedValue: term,
      });
    }
  }

  const rawRatio = Math.min(1, totalContribution / KEYWORD_OVERLAP_SATURATION_TARGET);
  const score = Math.round(100 * rawRatio);

  return {
    component: {
      score,
      weight: DETERMINISTIC_COMPONENT_WEIGHTS.keywordOverlap,
      status: 'EVALUATED',
      rationale: `Lexical token-boundary overlap (non-semantic): ${matchedTerms.length} distinct non-generic terms matched (contribution ${Math.round(totalContribution * 100) / 100} / ${KEYWORD_OVERLAP_SATURATION_TARGET}).`,
    },
    matchedTerms,
    evidence,
  };
}

function splitLocationSegments(rawLocation: string): string[] {
  const collapsed = collapseText(rawLocation).toLowerCase();
  if (!collapsed) return [];

  return collapsed
    .split(/(?:[,;|/()]+|\s+-\s+)/)
    .map((segment) => collapseText(segment))
    .filter((segment) => segment.length > 0);
}

function matchesPreferredLocation(
  oppLocationRaw: string | null | undefined,
  preferredLocations: readonly string[],
): boolean {
  const oppNormalized = collapseText(oppLocationRaw).toLowerCase();
  if (!oppNormalized) return false;

  const oppSegments = new Set(splitLocationSegments(oppNormalized));
  if (oppSegments.size === 0) return false;

  for (const prefLocation of preferredLocations) {
    const prefNormalized = collapseText(prefLocation).toLowerCase();
    if (!prefNormalized) continue;

    if (oppNormalized === prefNormalized) {
      return true;
    }

    const prefSegments = splitLocationSegments(prefNormalized);
    if (prefSegments.length > 0 && prefSegments.every((segment) => oppSegments.has(segment))) {
      return true;
    }
  }

  return false;
}

function scorePreferenceAlignment(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
): PreferenceScoreOutput {
  const pref = profile.preference;
  if (!pref) {
    return {
      component: {
        score: null,
        weight: DETERMINISTIC_COMPONENT_WEIGHTS.preferenceAlignment,
        status: 'UNAVAILABLE',
        rationale: 'ProfilePreference is not configured.',
      },
      evidence: [],
      weaknesses: [],
      strengths: [],
    };
  }

  const filterScores: number[] = [];
  const evidence: VerifiedMatchEvidenceItem[] = [];
  const strengths: string[] = [];
  const weaknesses: string[] = [];

  const prefCategories = (pref.preferredCategories ?? [])
    .map((c) => collapseText(c).toUpperCase())
    .filter(Boolean);
  if (prefCategories.length > 0) {
    const oppCategory = collapseText(opportunity.category).toUpperCase() || 'UNKNOWN';
    if (prefCategories.includes(oppCategory)) {
      filterScores.push(100);
      strengths.push(`Matches preferred category (${oppCategory}).`);
      evidence.push({
        kind: 'preference',
        label: 'Category preference matched',
        sourceSection: 'preference',
        matchedValue: oppCategory,
      });
    } else if (oppCategory === 'UNKNOWN') {
      filterScores.push(50);
    } else {
      filterScores.push(20);
      weaknesses.push(
        `Opportunity category (${oppCategory}) differs from preferred categories (${prefCategories.join(', ')}).`,
      );
    }
  }

  const prefWorkModes = (pref.preferredWorkModes ?? [])
    .map((m) => collapseText(m).toUpperCase())
    .filter(Boolean);
  if (prefWorkModes.length > 0) {
    const oppWorkMode = collapseText(opportunity.workMode).toUpperCase() || 'UNKNOWN';
    if (prefWorkModes.includes(oppWorkMode)) {
      filterScores.push(100);
      strengths.push(`Matches preferred work mode (${oppWorkMode}).`);
      evidence.push({
        kind: 'preference',
        label: 'Work mode preference matched',
        sourceSection: 'preference',
        matchedValue: oppWorkMode,
      });
    } else if (oppWorkMode === 'UNKNOWN') {
      filterScores.push(50);
    } else {
      filterScores.push(20);
      weaknesses.push(
        `Opportunity work mode (${oppWorkMode}) differs from preferred work modes (${prefWorkModes.join(', ')}).`,
      );
    }
  }

  const prefCountries = (pref.preferredCountryCodes ?? [])
    .map((c) => collapseText(c).toUpperCase())
    .filter(Boolean);
  if (prefCountries.length > 0) {
    const oppCountry = collapseText(opportunity.countryCode).toUpperCase() || 'UNKNOWN';
    if (oppCountry === 'GLOBAL' || prefCountries.includes(oppCountry)) {
      filterScores.push(100);
      strengths.push(`Matches preferred geography (${oppCountry}).`);
      evidence.push({
        kind: 'preference',
        label: 'Country preference matched',
        sourceSection: 'preference',
        matchedValue: oppCountry,
      });
    } else if (oppCountry === 'UNKNOWN') {
      filterScores.push(50);
    } else {
      filterScores.push(pref.willingToRelocate === true ? 40 : 20);
      weaknesses.push(
        `Opportunity country (${oppCountry}) is outside preferred countries (${prefCountries.join(', ')}).`,
      );
    }
  }

  const prefLocations = (pref.preferredLocations ?? [])
    .map((loc) => collapseText(loc).toLowerCase())
    .filter(Boolean);
  if (prefLocations.length > 0) {
    const oppLocation = collapseText(opportunity.location).toLowerCase();
    const oppWorkMode = collapseText(opportunity.workMode).toUpperCase() || 'UNKNOWN';
    if (matchesPreferredLocation(oppLocation, prefLocations)) {
      filterScores.push(100);
      evidence.push({
        kind: 'preference',
        label: 'Location preference matched',
        sourceSection: 'preference',
        matchedValue: collapseText(opportunity.location),
      });
    } else if (oppWorkMode === 'REMOTE') {
      filterScores.push(85);
    } else if (oppLocation.length === 0) {
      filterScores.push(50);
    } else {
      filterScores.push(25);
    }
  }

  if (filterScores.length === 0) {
    return {
      component: {
        score: null,
        weight: DETERMINISTIC_COMPONENT_WEIGHTS.preferenceAlignment,
        status: 'UNAVAILABLE',
        rationale: 'No category, work mode, country, or location preferences populated.',
      },
      evidence: [],
      weaknesses: [],
      strengths: [],
    };
  }

  const avgScore = Math.round(
    filterScores.reduce((acc, value) => acc + value, 0) / filterScores.length,
  );

  return {
    component: {
      score: avgScore,
      weight: DETERMINISTIC_COMPONENT_WEIGHTS.preferenceAlignment,
      status: 'EVALUATED',
      rationale: `Evaluated soft alignment across ${filterScores.length} populated preference filters.`,
    },
    evidence,
    weaknesses,
    strengths,
  };
}

function scoreLifecycleSignal(eligibility: EligibilityEvaluationResult): DeterministicComponentScore {
  const statusPoints = eligibility.hasAuthoritativeStatusPass ? 40 : 0;
  const deadlinePoints = eligibility.hasAuthoritativeDeadlinePass ? 40 : 0;
  const academicDiagnosticPoints =
    eligibility.degreeDiagnostics.hasDegreeTokenOverlap ||
    eligibility.graduationYearDiagnostics.hasExactYearMatch
      ? 20
      : 0;

  return {
    score: statusPoints + deadlinePoints + academicDiagnosticPoints,
    weight: DETERMINISTIC_COMPONENT_WEIGHTS.lifecycleSignal,
    status: 'EVALUATED',
    rationale:
      'Measures observed lifecycle signals (OPEN status, valid future deadline) and diagnostic academic/year token overlap; does not imply all eligibility restrictions are satisfied.',
  };
}

function computeObservedEvidenceCoverage(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
  eligibility: EligibilityEvaluationResult,
  uniqueOppSkillCount: number,
): number {
  if (eligibility.eligibilityStatus === 'INELIGIBLE') {
    if (eligibility.hasAuthoritativeStatusFail || eligibility.hasAuthoritativeDeadlineFail) {
      return 1.0;
    }
    return 0.0;
  }

  // Pillar 1: Observed profile evidence (max 0.35)
  let profileCoverage = 0;
  if ((profile.skills ?? []).length >= 1) profileCoverage += 0.1;
  if (hasAppliedProfileEvidence(profile)) profileCoverage += 0.1;
  if (hasDeterminableEducation(profile)) profileCoverage += 0.05;
  if (hasPopulatedPreference(profile)) profileCoverage += 0.1;

  // Pillar 2: Observed opportunity metadata (max 0.40)
  let opportunityCoverage = 0;
  if (uniqueOppSkillCount >= 1) opportunityCoverage += 0.25;
  if ((collapseText(opportunity.category).toUpperCase() || 'UNKNOWN') !== 'UNKNOWN') {
    opportunityCoverage += 0.05;
  }
  if ((collapseText(opportunity.workMode).toUpperCase() || 'UNKNOWN') !== 'UNKNOWN') {
    opportunityCoverage += 0.05;
  }
  if ((collapseText(opportunity.countryCode).toUpperCase() || 'UNKNOWN') !== 'UNKNOWN') {
    opportunityCoverage += 0.05;
  }

  // Pillar 3: Observed eligibility-related signals (max 0.25)
  let eligibilityCoverage = 0;
  if (eligibility.hasAuthoritativeStatusPass) eligibilityCoverage += 0.1;
  if (eligibility.hasAuthoritativeDeadlinePass) eligibilityCoverage += 0.1;
  if (
    eligibility.degreeDiagnostics.hasDegreeTokenOverlap ||
    eligibility.graduationYearDiagnostics.hasExactYearMatch
  ) {
    eligibilityCoverage += 0.05;
  }

  return roundCoverage(profileCoverage + opportunityCoverage + eligibilityCoverage);
}

function computeConfidence(
  eligibility: EligibilityEvaluationResult,
  evidenceCoverage: number,
  uniqueOppSkillCount: number,
  keywordOverlapStatus: 'EVALUATED' | 'UNAVAILABLE',
  profile: ProfileContentDigestInput,
): MatchConfidence {
  if (eligibility.eligibilityStatus === 'INELIGIBLE') {
    if (evidenceCoverage >= 0.9) return 'HIGH';
    if (evidenceCoverage >= 0.7) return 'MEDIUM';
    return 'LOW';
  }

  if (
    eligibility.eligibilityStatus === 'ELIGIBLE' &&
    evidenceCoverage >= 0.75 &&
    uniqueOppSkillCount > 0
  ) {
    return 'HIGH';
  }

  if (
    evidenceCoverage >= 0.45 &&
    (uniqueOppSkillCount > 0 ||
      (keywordOverlapStatus === 'EVALUATED' && hasMediumConfidenceAppliedEvidence(profile)))
  ) {
    return 'MEDIUM';
  }

  return 'LOW';
}

export function evaluateDeterministicScore(
  profile: ProfileContentDigestInput,
  opportunity: OpportunityContentDigestInput,
  eligibility: EligibilityEvaluationResult,
): DeterministicScoringOutput {
  if (eligibility.eligibilityStatus === 'INELIGIBLE') {
    const evidenceCoverage = computeObservedEvidenceCoverage(profile, opportunity, eligibility, 0);
    const confidence = computeConfidence(
      eligibility,
      evidenceCoverage,
      0,
      'UNAVAILABLE',
      profile,
    );

    const failingChecks = eligibility.checks.filter((check) => check.outcome === 'FAIL');
    const verifiedEvidence: VerifiedMatchEvidenceItem[] = failingChecks.map((check) => ({
      kind: 'lifecycle',
      label: check.message,
      sourceSection: 'opportunity',
      matchedValue: check.opportunityEvidence ?? check.reasonCode,
    }));
    const weaknesses = failingChecks.map((check) => check.message);

    return {
      overallScore: 0,
      componentScores: null,
      confidence,
      evidenceCoverage,
      matchingSkills: [],
      missingSkills: [],
      strengths: [],
      weaknesses,
      explanation: `Ineligible: ${weaknesses.join(' ')} Deterministic Stage B scoring skipped.`,
      verifiedEvidence,
    };
  }

  const skillResult = scoreStructuredSkills(profile, opportunity);
  const keywordResult = scoreKeywordOverlap(profile, opportunity);
  const preferenceResult = scorePreferenceAlignment(profile, opportunity);
  const lifecycleComponent = scoreLifecycleSignal(eligibility);

  const components: DeterministicComponentScore[] = [
    skillResult.component,
    keywordResult.component,
    preferenceResult.component,
    lifecycleComponent,
  ];

  let activeWeightTotal = 0;
  let weightedSum = 0;

  for (const component of components) {
    if (component.status === 'EVALUATED' && component.score !== null) {
      activeWeightTotal += component.weight;
      weightedSum += component.score * component.weight;
    }
  }

  const overallScore =
    activeWeightTotal > 0
      ? Math.max(0, Math.min(100, Math.round(weightedSum / activeWeightTotal)))
      : 0;

  const evidenceCoverage = computeObservedEvidenceCoverage(
    profile,
    opportunity,
    eligibility,
    skillResult.uniqueOppSkillCount,
  );
  const confidence = computeConfidence(
    eligibility,
    evidenceCoverage,
    skillResult.uniqueOppSkillCount,
    keywordResult.component.status,
    profile,
  );

  const componentScores: DeterministicComponentScoresPayload = {
    mode: 'deterministic-v1',
    structuredSkillAlignment: skillResult.component,
    keywordOverlap: keywordResult.component,
    preferenceAlignment: preferenceResult.component,
    lifecycleSignal: lifecycleComponent,
    semanticAlignment: null,
    activeWeightTotal,
  };

  const verifiedEvidence: VerifiedMatchEvidenceItem[] = [
    ...skillResult.evidence,
    ...keywordResult.evidence,
    ...preferenceResult.evidence,
  ];

  if (eligibility.hasAuthoritativeStatusPass) {
    verifiedEvidence.push({
      kind: 'lifecycle',
      label: 'Opportunity status is verified OPEN',
      sourceSection: 'opportunity',
      matchedValue: 'OPEN',
    });
  }
  if (eligibility.hasAuthoritativeDeadlinePass) {
    const deadlineEvidence = eligibility.checks.find((c) => c.rule === 'application_deadline');
    if (deadlineEvidence?.opportunityEvidence) {
      verifiedEvidence.push({
        kind: 'lifecycle',
        label: 'Parsed application deadline is in the future',
        sourceSection: 'opportunity',
        matchedValue: deadlineEvidence.opportunityEvidence,
      });
    }
  }

  const strengths: string[] = [];
  if (skillResult.matchingSkills.length > 0) {
    strengths.push(
      `Matched ${skillResult.matchingSkills.length} of ${skillResult.uniqueOppSkillCount} required skills (${skillResult.matchingSkills.join(', ')}).`,
    );
  }
  if (keywordResult.matchedTerms.length > 0) {
    strengths.push(
      `Lexical term overlap on ${keywordResult.matchedTerms.length} distinct profile terms (${keywordResult.matchedTerms.join(', ')}).`,
    );
  }
  strengths.push(...preferenceResult.strengths);

  if (eligibility.degreeDiagnostics.hasDegreeTokenOverlap) {
    const matchedDegrees = eligibility.degreeDiagnostics.matchingDegrees.join(', ');
    strengths.push(
      `Degree token overlap observed (${matchedDegrees}); qualification state (completed vs enrolled) remains unverified.`,
    );
    verifiedEvidence.push({
      kind: 'degree_diagnostic',
      label: 'Diagnostic degree token overlap (not verification of eligibility)',
      sourceSection: eligibility.degreeDiagnostics.profilePreferenceDegreeLevel
        ? 'preference'
        : 'educations',
      matchedValue: matchedDegrees,
    });
  }

  if (eligibility.graduationYearDiagnostics.hasExactYearMatch) {
    const targetYear = String(eligibility.graduationYearDiagnostics.profileTargetGraduationYear);
    strengths.push(
      `Target graduation year (${targetYear}) matches an entry in opportunity graduationYears (cohort semantics remain unverified).`,
    );
    verifiedEvidence.push({
      kind: 'graduation_year_diagnostic',
      label: 'Diagnostic graduation year match (not verification of eligibility)',
      sourceSection: 'preference',
      matchedValue: targetYear,
    });
  }

  const weaknesses: string[] = [];
  if (skillResult.missingSkills.length > 0) {
    weaknesses.push(`Missing listed opportunity skills: ${skillResult.missingSkills.join(', ')}.`);
  }
  weaknesses.push(...preferenceResult.weaknesses);

  if (eligibility.degreeDiagnostics.hasDegreeMismatchDiagnostic) {
    weaknesses.push(
      `Diagnostic degree token discrepancy: profile has [${
        eligibility.degreeDiagnostics.profilePreferenceDegreeLevel ??
        eligibility.degreeDiagnostics.profileEducationMappedDegrees.join(', ')
      }] while opportunity lists [${eligibility.degreeDiagnostics.opportunityMappedDegrees.join(', ')}]; qualification state and requirement semantics require review.`,
    );
  }
  if (eligibility.graduationYearDiagnostics.hasYearMismatchDiagnostic) {
    weaknesses.push(
      `Diagnostic graduation-year discrepancy: targetGraduationYear (${eligibility.graduationYearDiagnostics.profileTargetGraduationYear}) is not in opportunity graduationYears [${eligibility.graduationYearDiagnostics.opportunityGraduationYears.join(', ')}].`,
    );
  }
  if (collapseText(opportunity.eligibilityCriteria).length > 0) {
    weaknesses.push(
      'Opportunity includes free-text eligibilityCriteria that requires manual or semantic verification.',
    );
  }
  if (skillResult.uniqueOppSkillCount === 0) {
    weaknesses.push('Opportunity provides no structured skills; skill alignment could not be scored.');
  }

  const unknownCount = eligibility.checks.filter((check) => check.outcome === 'UNKNOWN').length;
  const explanation = `Deterministic score ${overallScore}/100 (${confidence} confidence, ${Math.round(evidenceCoverage * 100)}% observed evidence coverage). Eligibility is ${eligibility.eligibilityStatus} with ${unknownCount} unresolved checks.`;

  return {
    overallScore,
    componentScores,
    confidence,
    evidenceCoverage,
    matchingSkills: skillResult.matchingSkills,
    missingSkills: skillResult.missingSkills,
    strengths,
    weaknesses,
    explanation,
    verifiedEvidence,
  };
}
