import { BadGatewayError } from '../utils/appError.js';
import { canonicalizeSkill } from './normalization.js';
import { sanitizeOutboundText } from './outboundSanitizer.js';
import {
  ALIGNMENT_RATIONALE_MAX_CHARS,
  MAX_FABRICATED_CITATIONS_ABSOLUTE,
  MAX_FABRICATED_CITATIONS_RATIO,
  OVERALL_ASSESSMENT_MAX_CHARS,
  SKILL_SIGNAL_RATIONALE_MAX_CHARS,
  STATEMENT_MAX_CHARS,
  type GroundedEvidenceCatalog,
  type OpportunityEvidenceEntry,
  type ProfileEvidenceEntry,
  type SemanticAlignmentOutput,
  type SemanticMatchModelOutput,
  type VerifiedCitationRef,
  type VerifiedSemanticComponent,
  type VerifiedSemanticEvidenceLink,
  type VerifiedSemanticEvaluation,
  type VerifiedSemanticStatement,
  type VerifiedSkillEvidenceSignal,
} from './semanticTypes.js';

function isProjectExperienceProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return (
    entry.category === 'project' ||
    entry.category === 'experience' ||
    (entry.category === 'skill' && entry.evidenceType === 'demonstrated')
  );
}

function isProjectExperienceOppAllowed(entry: OpportunityEvidenceEntry): boolean {
  return entry.category === 'description' || entry.category === 'skill';
}

function isDomainResearchProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return (
    entry.category === 'research' ||
    entry.category === 'education' ||
    entry.category === 'project' ||
    entry.category === 'experience'
  );
}

function isDomainResearchOppAllowed(entry: OpportunityEvidenceEntry): boolean {
  return (
    entry.category === 'description' ||
    entry.category === 'skill' ||
    entry.category === 'eligibility'
  );
}

function isProseEligibilityProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return (
    entry.category === 'education' ||
    entry.category === 'preference' ||
    entry.category === 'experience' ||
    entry.category === 'project' ||
    entry.category === 'research' ||
    entry.category === 'achievement'
  );
}

function isProseEligibilityOppAllowed(entry: OpportunityEvidenceEntry): boolean {
  return entry.category === 'eligibility' || entry.category === 'description';
}

function isSkillSignalProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return (
    entry.category === 'skill' ||
    entry.category === 'project' ||
    entry.category === 'experience' ||
    entry.category === 'research'
  );
}

function isStrengthProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return entry.category !== 'metadata';
}

function isStrengthOppAllowed(entry: OpportunityEvidenceEntry): boolean {
  return (
    entry.category === 'description' ||
    entry.category === 'skill' ||
    entry.category === 'eligibility'
  );
}

function isWeaknessProfileAllowed(entry: ProfileEvidenceEntry): boolean {
  return (
    entry.category === 'project' ||
    entry.category === 'experience' ||
    entry.category === 'research' ||
    entry.category === 'education' ||
    entry.category === 'preference' ||
    entry.category === 'skill'
  );
}

function isWeaknessOppAllowed(entry: OpportunityEvidenceEntry): boolean {
  return (
    entry.category === 'description' ||
    entry.category === 'eligibility' ||
    entry.category === 'skill'
  );
}

/**
 * Inspects whether either semantic alignment component has eligible evidence on both
 * the admitted profile and opportunity sides before dispatching a gateway request.
 */
export function inspectSemanticCatalogEligibility(catalog: GroundedEvidenceCatalog): {
  projectExperienceEligible: boolean;
  domainResearchEligible: boolean;
  anyEligible: boolean;
} {
  const projectExperienceEligible =
    catalog.profileEntries.some(isProjectExperienceProfileAllowed) &&
    catalog.opportunityEntries.some(isProjectExperienceOppAllowed);
  const domainResearchEligible =
    catalog.profileEntries.some(isDomainResearchProfileAllowed) &&
    catalog.opportunityEntries.some(isDomainResearchOppAllowed);

  return {
    projectExperienceEligible,
    domainResearchEligible,
    anyEligible: projectExperienceEligible || domainResearchEligible,
  };
}

function toProfileCitationRef(entry: ProfileEvidenceEntry): VerifiedCitationRef {
  return {
    id: entry.id,
    side: 'profile',
    category: entry.category,
    section: entry.section,
    label: entry.label,
  };
}

function toOppCitationRef(entry: OpportunityEvidenceEntry): VerifiedCitationRef {
  return {
    id: entry.id,
    side: 'opportunity',
    category: entry.category,
    section: entry.section,
    label: entry.label,
  };
}

interface MutableAccounting {
  totalCitedCount: number;
  fabricatedCitationCount: number;
  eligibleComponentCount: number;
  componentGroundingFailures: number;
  droppedSkillSignals: number;
  droppedStrengths: number;
  droppedWeaknesses: number;
}

function validateSideIds<T extends ProfileEvidenceEntry | OpportunityEvidenceEntry>(
  rawIds: readonly string[],
  catalogMap: ReadonlyMap<string, T>,
  allowPredicate: (entry: T) => boolean,
  toRef: (entry: T) => VerifiedCitationRef,
  accounting: MutableAccounting,
): VerifiedCitationRef[] {
  const seenValid = new Set<string>();
  const verified: VerifiedCitationRef[] = [];

  for (const rawId of rawIds) {
    // Every supplied citation ID counts in totalCitedCount (including duplicates).
    accounting.totalCitedCount += 1;

    const entry = catalogMap.get(rawId);
    if (!entry || !allowPredicate(entry)) {
      accounting.fabricatedCitationCount += 1;
      continue;
    }

    if (!seenValid.has(entry.id)) {
      seenValid.add(entry.id);
      verified.push(toRef(entry));
    }
  }

  return verified;
}

function verifyAlignmentComponent(params: {
  raw: SemanticAlignmentOutput;
  catalog: GroundedEvidenceCatalog;
  profileAllowed: (entry: ProfileEvidenceEntry) => boolean;
  oppAllowed: (entry: OpportunityEvidenceEntry) => boolean;
  accounting: MutableAccounting;
}): VerifiedSemanticComponent {
  const { raw, catalog, profileAllowed, oppAllowed, accounting } = params;

  const catalogEligible =
    catalog.profileEntries.some(profileAllowed) &&
    catalog.opportunityEntries.some(oppAllowed);

  const profileCitations = validateSideIds(
    raw.profileEvidenceIds,
    catalog.profileMap,
    profileAllowed,
    toProfileCitationRef,
    accounting,
  );
  const opportunityCitations = validateSideIds(
    raw.opportunityEvidenceIds,
    catalog.opportunityMap,
    oppAllowed,
    toOppCitationRef,
    accounting,
  );

  // If source lacked eligible evidence or truncation dropped all eligible evidence,
  // mark UNAVAILABLE without counting as a model grounding failure.
  if (!catalogEligible) {
    return {
      status: 'UNAVAILABLE',
      score: null,
      rationale: null,
      catalogEligible: false,
      profileCitations: [],
      opportunityCitations: [],
    };
  }

  accounting.eligibleComponentCount += 1;

  if (profileCitations.length === 0 || opportunityCitations.length === 0) {
    accounting.componentGroundingFailures += 1;
    return {
      status: 'UNAVAILABLE',
      score: null,
      rationale: null,
      catalogEligible: true,
      profileCitations: [],
      opportunityCitations: [],
    };
  }

  const sanitizedRationale = sanitizeOutboundText(raw.rationale, {
    maxLength: ALIGNMENT_RATIONALE_MAX_CHARS,
  });

  return {
    status: 'EVALUATED',
    score: raw.score,
    rationale: sanitizedRationale || null,
    catalogEligible: true,
    profileCitations,
    opportunityCitations,
  };
}

/**
 * Verifies raw Nemotron semantic matching output against a closed-world `GroundedEvidenceCatalog`.
 *
 * Enforces:
 * - Context-specific profile & opportunity allowlists per output section.
 * - Duplicate-aware citation accounting (`totalCitedCount` and `fabricatedCitationCount`)
 *   across all six output sections.
 * - Canonical opportunity skill verification on `skillEvidenceSignals`.
 * - Two-sided provenance checks for `strengths`, `weaknesses`, and `proseEligibilityAssessment`.
 * - Absence/truncation distinction (missing or truncated evidence yields `UNAVAILABLE`, not `AI_UNGROUNDED_OUTPUT`).
 * - Global rejection thresholds (`fabricatedCitationCount > 2`, ratio `> 0.5`, empty assessment,
 *   or failure of all catalog-eligible semantic components) throwing `BadGatewayError(..., 'AI_UNGROUNDED_OUTPUT')`.
 */
export function verifySemanticOutput(
  modelOutput: SemanticMatchModelOutput,
  catalog: GroundedEvidenceCatalog,
): VerifiedSemanticEvaluation {
  const accounting: MutableAccounting = {
    totalCitedCount: 0,
    fabricatedCitationCount: 0,
    eligibleComponentCount: 0,
    componentGroundingFailures: 0,
    droppedSkillSignals: 0,
    droppedStrengths: 0,
    droppedWeaknesses: 0,
  };

  const overallAssessmentDiagnostic = sanitizeOutboundText(modelOutput.overallAssessment, {
    maxLength: OVERALL_ASSESSMENT_MAX_CHARS,
  });

  // 1. Project & Experience alignment
  const projectExperienceAlignment = verifyAlignmentComponent({
    raw: modelOutput.projectExperienceAlignment,
    catalog,
    profileAllowed: isProjectExperienceProfileAllowed,
    oppAllowed: isProjectExperienceOppAllowed,
    accounting,
  });

  // 2. Domain & Research alignment
  const domainResearchAlignment = verifyAlignmentComponent({
    raw: modelOutput.domainResearchAlignment,
    catalog,
    profileAllowed: isDomainResearchProfileAllowed,
    oppAllowed: isDomainResearchOppAllowed,
    accounting,
  });

  // 3. Prose eligibility (diagnostic only; forced UNVERIFIED if truncated, absent, or single-sided)
  const rawElig = modelOutput.proseEligibilityAssessment;
  const eligProfileCitations = validateSideIds(
    rawElig.profileEvidenceIds,
    catalog.profileMap,
    isProseEligibilityProfileAllowed,
    toProfileCitationRef,
    accounting,
  );
  const eligOppCitations = validateSideIds(
    rawElig.opportunityEvidenceIds,
    catalog.opportunityMap,
    isProseEligibilityOppAllowed,
    toOppCitationRef,
    accounting,
  );

  const canSupportNonUnverifiedEligibility =
    catalog.hasSubstantiveEligibilityEvidence &&
    !catalog.truncation.opportunityEligibilityTruncated &&
    eligProfileCitations.length > 0 &&
    eligOppCitations.length > 0;

  const finalEligStatus = canSupportNonUnverifiedEligibility ? rawElig.status : 'UNVERIFIED';
  const proseEligibilityAssessment = {
    status: finalEligStatus,
    rationale: sanitizeOutboundText(rawElig.rationale, {
      maxLength: ALIGNMENT_RATIONALE_MAX_CHARS,
    }),
    downgradedToUnverified:
      rawElig.status !== 'UNVERIFIED' && finalEligStatus === 'UNVERIFIED',
    profileCitations: canSupportNonUnverifiedEligibility ? eligProfileCitations : [],
    opportunityCitations: canSupportNonUnverifiedEligibility ? eligOppCitations : [],
  };

  // 4. Skill evidence signals
  const skillEvidenceSignals: VerifiedSkillEvidenceSignal[] = [];
  for (const signal of modelOutput.skillEvidenceSignals) {
    const canonicalSkill = canonicalizeSkill(signal.skillName);
    const allowedOppSkill = canonicalSkill
      ? catalog.allowedOpportunitySkillMap.get(canonicalSkill)
      : undefined;

    const signalProfileCitations = validateSideIds(
      signal.profileEvidenceIds,
      catalog.profileMap,
      isSkillSignalProfileAllowed,
      toProfileCitationRef,
      accounting,
    );
    const signalOppCitations = validateSideIds(
      signal.opportunityEvidenceIds,
      catalog.opportunityMap,
      (entry) =>
        entry.category === 'skill' &&
        Boolean(allowedOppSkill) &&
        entry.canonicalSkill === canonicalSkill,
      toOppCitationRef,
      accounting,
    );

    if (
      !allowedOppSkill ||
      signalProfileCitations.length === 0 ||
      signalOppCitations.length === 0
    ) {
      accounting.droppedSkillSignals += 1;
      continue;
    }

    skillEvidenceSignals.push({
      skillName: allowedOppSkill.displayName,
      canonicalSkill: allowedOppSkill.canonicalSkill,
      assessment: signal.assessment,
      rationale: sanitizeOutboundText(signal.rationale, {
        maxLength: SKILL_SIGNAL_RATIONALE_MAX_CHARS,
      }),
      profileCitations: signalProfileCitations,
      opportunityCitations: signalOppCitations,
    });
  }

  // 5. Strengths
  const strengths: VerifiedSemanticStatement[] = [];
  for (const item of modelOutput.strengths) {
    const profileCitations = validateSideIds(
      item.profileEvidenceIds,
      catalog.profileMap,
      isStrengthProfileAllowed,
      toProfileCitationRef,
      accounting,
    );
    const opportunityCitations = validateSideIds(
      item.opportunityEvidenceIds,
      catalog.opportunityMap,
      isStrengthOppAllowed,
      toOppCitationRef,
      accounting,
    );
    const statement = sanitizeOutboundText(item.statement, { maxLength: STATEMENT_MAX_CHARS });
    if (!statement || profileCitations.length === 0 || opportunityCitations.length === 0) {
      accounting.droppedStrengths += 1;
      continue;
    }
    strengths.push({
      statement,
      profileCitations,
      opportunityCitations,
    });
  }

  // 6. Weaknesses
  const weaknesses: VerifiedSemanticStatement[] = [];
  for (const item of modelOutput.weaknesses) {
    const profileCitations = validateSideIds(
      item.profileEvidenceIds,
      catalog.profileMap,
      isWeaknessProfileAllowed,
      toProfileCitationRef,
      accounting,
    );
    const opportunityCitations = validateSideIds(
      item.opportunityEvidenceIds,
      catalog.opportunityMap,
      isWeaknessOppAllowed,
      toOppCitationRef,
      accounting,
    );
    const statement = sanitizeOutboundText(item.statement, { maxLength: STATEMENT_MAX_CHARS });
    if (!statement || profileCitations.length === 0 || opportunityCitations.length === 0) {
      accounting.droppedWeaknesses += 1;
      continue;
    }
    weaknesses.push({
      statement,
      profileCitations,
      opportunityCitations,
    });
  }

  const fabricatedRatio =
    accounting.totalCitedCount > 0
      ? accounting.fabricatedCitationCount / accounting.totalCitedCount
      : 0;

  // Global whole-response rejection checks
  if (accounting.fabricatedCitationCount > MAX_FABRICATED_CITATIONS_ABSOLUTE) {
    throw new BadGatewayError(
      `Semantic output exceeded fabricated citation limit (${accounting.fabricatedCitationCount} > ${MAX_FABRICATED_CITATIONS_ABSOLUTE}).`,
      'AI_UNGROUNDED_OUTPUT',
    );
  }

  if (accounting.totalCitedCount > 0 && fabricatedRatio > MAX_FABRICATED_CITATIONS_RATIO) {
    throw new BadGatewayError(
      `Semantic output exceeded fabricated citation ratio threshold (${accounting.fabricatedCitationCount}/${accounting.totalCitedCount}).`,
      'AI_UNGROUNDED_OUTPUT',
    );
  }

  if (overallAssessmentDiagnostic.trim().length === 0) {
    throw new BadGatewayError(
      'Semantic output overallAssessment was empty after sanitization.',
      'AI_UNGROUNDED_OUTPUT',
    );
  }

  if (
    accounting.eligibleComponentCount >= 1 &&
    accounting.componentGroundingFailures === accounting.eligibleComponentCount
  ) {
    throw new BadGatewayError(
      'All catalog-eligible semantic components failed two-sided evidence grounding.',
      'AI_UNGROUNDED_OUTPUT',
    );
  }

  const verifiedEvidenceLinks: VerifiedSemanticEvidenceLink[] = [];

  if (projectExperienceAlignment.status === 'EVALUATED') {
    verifiedEvidenceLinks.push({
      kind: 'semantic_alignment',
      component: 'projectExperienceAlignment',
      claimSummary:
        projectExperienceAlignment.rationale ??
        `Project/experience alignment scored ${projectExperienceAlignment.score}.`,
      profileCitations: projectExperienceAlignment.profileCitations,
      opportunityCitations: projectExperienceAlignment.opportunityCitations,
    });
  }

  if (domainResearchAlignment.status === 'EVALUATED') {
    verifiedEvidenceLinks.push({
      kind: 'semantic_alignment',
      component: 'domainResearchAlignment',
      claimSummary:
        domainResearchAlignment.rationale ??
        `Domain/research alignment scored ${domainResearchAlignment.score}.`,
      profileCitations: domainResearchAlignment.profileCitations,
      opportunityCitations: domainResearchAlignment.opportunityCitations,
    });
  }

  if (proseEligibilityAssessment.status !== 'UNVERIFIED') {
    verifiedEvidenceLinks.push({
      kind: 'semantic_eligibility',
      component: 'proseEligibilityAssessment',
      claimSummary:
        proseEligibilityAssessment.rationale || proseEligibilityAssessment.status,
      profileCitations: proseEligibilityAssessment.profileCitations,
      opportunityCitations: proseEligibilityAssessment.opportunityCitations,
    });
  }

  for (const sig of skillEvidenceSignals) {
    verifiedEvidenceLinks.push({
      kind: 'semantic_skill_signal',
      component: 'skillEvidenceSignals',
      claimSummary: `${sig.skillName}: ${sig.assessment}`,
      profileCitations: sig.profileCitations,
      opportunityCitations: sig.opportunityCitations,
    });
  }

  for (const str of strengths) {
    verifiedEvidenceLinks.push({
      kind: 'semantic_strength',
      component: 'strengths',
      claimSummary: str.statement,
      profileCitations: str.profileCitations,
      opportunityCitations: str.opportunityCitations,
    });
  }

  for (const weak of weaknesses) {
    verifiedEvidenceLinks.push({
      kind: 'semantic_weakness',
      component: 'weaknesses',
      claimSummary: weak.statement,
      profileCitations: weak.profileCitations,
      opportunityCitations: weak.opportunityCitations,
    });
  }

  return {
    overallAssessmentDiagnostic,
    projectExperienceAlignment,
    domainResearchAlignment,
    proseEligibilityAssessment,
    skillEvidenceSignals,
    strengths,
    weaknesses,
    verifiedEvidenceLinks,
    accounting: {
      ...accounting,
      fabricatedCitationRatio: fabricatedRatio,
    },
  };
}
