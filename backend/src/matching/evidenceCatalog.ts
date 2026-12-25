import { canonicalStringify } from '../utils/matchingDigests.js';
import type { OpportunityContentDigestInput } from '../utils/matchingDigests.js';
import {
  canonicalizeDegreeToken,
  canonicalizeSkill,
  collapseText,
  normalizeKeywordTerm,
  parseOptionalDate,
} from './normalization.js';
import { sanitizeOutboundText } from './outboundSanitizer.js';
import {
  HARD_MAX_OPP_PACKET_BYTES,
  HARD_MAX_PROFILE_PACKET_BYTES,
  MAX_CATALOG_ENTRIES_TOTAL,
  MAX_OPPORTUNITY_CATALOG_ENTRIES,
  MAX_OPPORTUNITY_DESC_ENTRIES,
  MAX_OPPORTUNITY_SKILLS_ENTRIES,
  MAX_PROFILE_SKILLS_ENTRIES,
  type AllowedOpportunitySkillInfo,
  type GroundedEvidenceCatalog,
  type OpportunityEvidenceEntry,
  type ProfileEvidenceEntry,
  type SemanticCatalogBuildInput,
} from './semanticTypes.js';

const MAX_O_META_CHARS = 400;
const MAX_O_ELIG_CHARS = 4_000;
const MAX_O_SKL_CHARS = 100;
const MAX_O_DESC_CHUNK_CHARS = 700;
const MAX_O_DESC_TOTAL_CHARS = 6_000;

const MAX_P_SKL_CHARS = 100;
const MAX_P_PRJ_EXP_CHARS = 600;
const MAX_P_EDU_CHARS = 400;
const MAX_P_RES_CHARS = 600;
const MAX_P_PREF_CHARS = 400;
const MAX_P_SUPPLEMENTAL_CHARS = 300;
const MAX_P_META_CHARS = 800;

const MAX_P_PRJ_ITEMS = 6;
const MAX_P_EXP_ITEMS = 6;
const MAX_P_EDU_ITEMS = 4;
const MAX_P_RES_ITEMS = 4;
const MAX_P_LED_ITEMS = 2;
const MAX_P_ACH_ITEMS = 2;
const MAX_P_CP_ITEMS = 2;
const MAX_P_EXT_ITEMS = 2;
const MAX_P_INT_ITEMS = 2;

export interface PromptCatalogItem {
  id: string;
  category: string;
  text: string;
}

export function toPromptCatalogItem(
  entry: OpportunityEvidenceEntry | ProfileEvidenceEntry,
): PromptCatalogItem {
  return {
    id: entry.id,
    category: entry.category,
    text: entry.text,
  };
}

export function measurePacketBytes(
  entries: readonly (OpportunityEvidenceEntry | ProfileEvidenceEntry)[],
): number {
  return Buffer.byteLength(JSON.stringify(entries.map(toPromptCatalogItem)), 'utf8');
}

export interface BuildEvidenceCatalogOptions {
  maxTotalEntries?: number;
  maxOppEntries?: number;
  maxOppPacketBytes?: number;
  maxProfilePacketBytes?: number;
  canAdmitOpportunity?: (nextOppEntries: readonly OpportunityEvidenceEntry[]) => boolean;
  canAdmitProfile?: (
    oppEntries: readonly OpportunityEvidenceEntry[],
    nextProfileEntries: readonly ProfileEvidenceEntry[],
  ) => boolean;
}

function compareStringsAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clampTextToBudget(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  if (maxBytes <= 16) {
    return '';
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const slice = `${text.slice(0, mid).trimEnd()}...`;
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low <= 0) {
    return '';
  }
  return `${text.slice(0, low).trimEnd()}...`;
}

function splitDescriptionChunks(
  rawDescription: string,
  maxChunkChars: number,
  maxTotalChars: number,
  maxChunks: number,
): { chunks: string[]; droppedCount: number } {
  const sanitizedFull = sanitizeOutboundText(rawDescription, {
    maxLength: Math.max(maxTotalChars * 2, 16_000),
  });
  if (!sanitizedFull) {
    return { chunks: [], droppedCount: 0 };
  }

  // Split greedily along sentence / word boundaries into bounded deterministic chunks.
  const sentences = sanitizedFull
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const rawChunks: string[] = [];
  let current = '';

  const pushWordSplit = (segment: string) => {
    let remaining = segment.trim();
    while (remaining.length > maxChunkChars) {
      let cut = remaining.lastIndexOf(' ', maxChunkChars);
      if (cut < Math.floor(maxChunkChars * 0.5)) {
        cut = maxChunkChars;
      }
      rawChunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining.length > 0) {
      current = remaining;
    }
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChunkChars) {
      if (current) {
        rawChunks.push(current);
        current = '';
      }
      pushWordSplit(sentence);
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length <= maxChunkChars) {
      current = candidate;
    } else {
      if (current) {
        rawChunks.push(current);
      }
      current = sentence;
    }
  }
  if (current) {
    rawChunks.push(current);
  }

  const admitted: string[] = [];
  let totalChars = 0;
  for (const chunk of rawChunks) {
    if (admitted.length >= maxChunks) {
      break;
    }
    if (totalChars + chunk.length > maxTotalChars) {
      break;
    }
    admitted.push(chunk);
    totalChars += chunk.length;
  }

  return {
    chunks: admitted,
    droppedCount: Math.max(0, rawChunks.length - admitted.length),
  };
}

function buildOpportunityCueSet(opportunity: OpportunityContentDigestInput): {
  cueTokens: Set<string>;
  degreeLevels: Set<string>;
} {
  const cueTokens = new Set<string>();
  const degreeLevels = new Set<string>();

  const addTokens = (text: string | null | undefined) => {
    const cleaned = sanitizeOutboundText(text, { maxLength: 8_000 }).toLowerCase();
    if (!cleaned) return;
    for (const token of cleaned.split(/[^a-z0-9+#.]+/)) {
      const normalized = normalizeKeywordTerm(token, false);
      if (normalized && normalized.length >= 2) {
        cueTokens.add(normalized);
      }
    }
  };

  addTokens(opportunity.title);
  addTokens(opportunity.category);
  addTokens(opportunity.eligibilityCriteria);
  addTokens(opportunity.description);

  for (const rawSkill of opportunity.skills ?? []) {
    const name = typeof rawSkill === 'string' ? rawSkill : (rawSkill.normalizedName ?? rawSkill.name);
    const canonical = canonicalizeSkill(name);
    if (canonical) {
      cueTokens.add(canonical);
    }
  }

  for (const req of opportunity.degreeRequirements ?? []) {
    const degree = canonicalizeDegreeToken(req);
    if (degree !== 'UNKNOWN' && degree !== 'OTHER') {
      degreeLevels.add(degree);
    }
    addTokens(req);
  }

  return { cueTokens, degreeLevels };
}

function countTokenOverlap(
  texts: readonly (string | null | undefined)[],
  cueTokens: ReadonlySet<string>,
): number {
  const seen = new Set<string>();
  for (const text of texts) {
    const cleaned = sanitizeOutboundText(text, { maxLength: 2_000 }).toLowerCase();
    if (!cleaned) continue;
    for (const rawToken of cleaned.split(/[^a-z0-9+#.]+/)) {
      const skill = canonicalizeSkill(rawToken);
      if (skill && cueTokens.has(skill)) {
        seen.add(skill);
      }
      const term = normalizeKeywordTerm(rawToken, false);
      if (term && cueTokens.has(term)) {
        seen.add(term);
      }
    }
  }
  return seen.size;
}

function interleaveByRelevance<T, U>(
  first: readonly T[],
  second: readonly U[],
): Array<{ group: 'first'; item: T } | { group: 'second'; item: U }> {
  const out: Array<{ group: 'first'; item: T } | { group: 'second'; item: U }> = [];
  const maxLen = Math.max(first.length, second.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i < first.length) {
      out.push({ group: 'first', item: first[i]! });
    }
    if (i < second.length) {
      out.push({ group: 'second', item: second[i]! });
    }
  }
  return out;
}

/**
 * Builds deterministic, PII-scrubbed, budget-bounded Opportunity and Profile evidence
 * catalogs with synthetic closed-world IDs (`O-*` and `P-*`).
 *
 * Allocation guarantees:
 * 1. Opportunity catalog is allocated first (up to 44 entries / 12,288 bytes).
 * 2. Profile catalog receives remaining entry slots (total <= 80) and up to 16,384 bytes.
 * 3. Identical content regardless of property or child-array ordering yields identical catalogs.
 */
export function buildEvidenceCatalog(
  input: SemanticCatalogBuildInput,
  options: BuildEvidenceCatalogOptions = {},
): GroundedEvidenceCatalog {
  const maxTotalEntries = Math.max(2, options.maxTotalEntries ?? MAX_CATALOG_ENTRIES_TOTAL);
  const maxOppEntries = Math.min(
    maxTotalEntries,
    Math.max(2, options.maxOppEntries ?? MAX_OPPORTUNITY_CATALOG_ENTRIES),
  );
  const maxOppPacketBytes = Math.max(512, options.maxOppPacketBytes ?? HARD_MAX_OPP_PACKET_BYTES);
  const maxProfilePacketBytes = Math.max(
    512,
    options.maxProfilePacketBytes ?? HARD_MAX_PROFILE_PACKET_BYTES,
  );

  const { profile, opportunity } = input;
  const oppEntries: OpportunityEvidenceEntry[] = [];
  const truncatedOpportunitySections: string[] = [];
  let opportunitySkillsDropped = 0;
  let opportunityDescriptionChunksDropped = 0;
  let opportunityEligibilityTruncated = false;

  const canPushOpp = (entry: OpportunityEvidenceEntry): boolean => {
    if (oppEntries.length >= maxOppEntries) return false;
    const candidate = [...oppEntries, entry];
    if (measurePacketBytes(candidate) > maxOppPacketBytes) return false;
    if (options.canAdmitOpportunity && !options.canAdmitOpportunity(candidate)) return false;
    return true;
  };

  // --- 1. O-META (mandatory) ---
  const parsedDeadline = parseOptionalDate(opportunity.applicationDeadline);
  const metaParts: string[] = [];
  const titleText = sanitizeOutboundText(opportunity.title, { maxLength: 160 });
  if (titleText) metaParts.push(`Title: ${titleText}`);
  const orgText = sanitizeOutboundText(opportunity.organization, { maxLength: 100 });
  if (orgText) metaParts.push(`Organization: ${orgText}`);
  const categoryText = sanitizeOutboundText(opportunity.category, { maxLength: 60 });
  if (categoryText) metaParts.push(`Category: ${categoryText}`);
  const countryText = sanitizeOutboundText(opportunity.countryCode, { maxLength: 20 });
  if (countryText) metaParts.push(`Country: ${countryText}`);
  const locationText = sanitizeOutboundText(opportunity.location, { maxLength: 80 });
  if (locationText) metaParts.push(`Location: ${locationText}`);
  const workModeText = sanitizeOutboundText(opportunity.workMode, { maxLength: 40 });
  if (workModeText) metaParts.push(`WorkMode: ${workModeText}`);
  const empTypeText = sanitizeOutboundText(opportunity.employmentType, { maxLength: 40 });
  if (empTypeText) metaParts.push(`EmploymentType: ${empTypeText}`);
  const statusText = sanitizeOutboundText(opportunity.status, { maxLength: 30 });
  if (statusText) metaParts.push(`Status: ${statusText}`);
  if (parsedDeadline.valid && parsedDeadline.date) {
    metaParts.push(`Deadline: ${parsedDeadline.date.toISOString().slice(0, 10)}`);
  }

  const oMetaEntry: OpportunityEvidenceEntry = {
    id: 'O-META',
    category: 'metadata',
    section: 'metadata',
    label: titleText || 'Opportunity metadata',
    text: sanitizeOutboundText(metaParts.join('; ') || 'Opportunity metadata', {
      maxLength: MAX_O_META_CHARS,
    }),
  };
  oppEntries.push(oMetaEntry);

  // --- 2. O-ELIG (mandatory) ---
  const rawCriteriaFull = sanitizeOutboundText(opportunity.eligibilityCriteria, {
    maxLength: 12_000,
  });
  const sortedDegreeReqs = Array.from(
    new Set(
      (opportunity.degreeRequirements ?? [])
        .map((d) => sanitizeOutboundText(d, { maxLength: 120 }))
        .filter(Boolean),
    ),
  ).sort(compareStringsAsc);
  const sortedGradYears = Array.from(
    new Set(
      (opportunity.graduationYears ?? []).filter(
        (y): y is number => typeof y === 'number' && Number.isInteger(y),
      ),
    ),
  ).sort((a, b) => a - b);
  const sourceDeadlineText = sanitizeOutboundText(opportunity.sourceDeadlineText, {
    maxLength: 200,
  });

  const eligParts: string[] = [];
  if (sortedDegreeReqs.length > 0) {
    eligParts.push(`Degree requirements: ${sortedDegreeReqs.join(', ')}`);
  }
  if (sortedGradYears.length > 0) {
    eligParts.push(`Graduation years: ${sortedGradYears.join(', ')}`);
  }
  if (sourceDeadlineText) {
    eligParts.push(`Source deadline note: ${sourceDeadlineText}`);
  }
  if (rawCriteriaFull) {
    eligParts.push(`Criteria: ${rawCriteriaFull}`);
  }

  const hasSubstantiveEligibilityEvidence = eligParts.length > 0;
  const fullEligJoined = eligParts.join('; ') || 'No explicit eligibility criteria stored.';
  if (fullEligJoined.length > MAX_O_ELIG_CHARS) {
    opportunityEligibilityTruncated = true;
  }

  let eligText = sanitizeOutboundText(fullEligJoined, { maxLength: MAX_O_ELIG_CHARS });
  let oEligEntry: OpportunityEvidenceEntry = {
    id: 'O-ELIG',
    category: 'eligibility',
    section: 'eligibility',
    label: 'Opportunity eligibility criteria',
    text: eligText,
  };

  if (!canPushOpp(oEligEntry)) {
    opportunityEligibilityTruncated = true;
    const remainingForElig = Math.max(
      128,
      maxOppPacketBytes - measurePacketBytes(oppEntries) - 128,
    );
    const clamped = clampTextToBudget(eligText, remainingForElig);
    oEligEntry = {
      ...oEligEntry,
      text: clamped || 'Eligibility criteria truncated due to packet limit.',
    };
  }
  oppEntries.push(oEligEntry);
  if (opportunityEligibilityTruncated) {
    truncatedOpportunitySections.push('opportunityEligibility');
  }

  // --- 3. O-SKL-1..30 ---
  const oppSkillMap = new Map<string, { canonical: string; display: string }>();
  for (const rawSkill of opportunity.skills ?? []) {
    const rawDisplay =
      typeof rawSkill === 'string'
        ? collapseText(rawSkill)
        : collapseText(rawSkill.name) || collapseText(rawSkill.normalizedName);
    const rawNorm =
      typeof rawSkill === 'string'
        ? collapseText(rawSkill)
        : collapseText(rawSkill.normalizedName) || collapseText(rawSkill.name);
    const canonical = canonicalizeSkill(rawNorm);
    const sanitizedDisplay = sanitizeOutboundText(rawDisplay || canonical, {
      maxLength: MAX_O_SKL_CHARS,
    });
    if (!canonical || !sanitizedDisplay) continue;
    const existing = oppSkillMap.get(canonical);
    if (!existing || sanitizedDisplay < existing.display) {
      oppSkillMap.set(canonical, { canonical, display: sanitizedDisplay });
    }
  }

  const sortedOppSkills = Array.from(oppSkillMap.values()).sort((a, b) =>
    compareStringsAsc(a.canonical, b.canonical) || compareStringsAsc(a.display, b.display),
  );

  const allowedOpportunitySkillMap = new Map<string, AllowedOpportunitySkillInfo>();
  let admittedOppSkillIndex = 0;

  for (const skill of sortedOppSkills) {
    if (admittedOppSkillIndex >= MAX_OPPORTUNITY_SKILLS_ENTRIES) {
      opportunitySkillsDropped += 1;
      continue;
    }
    const nextId = `O-SKL-${admittedOppSkillIndex + 1}`;
    const candidateEntry: OpportunityEvidenceEntry = {
      id: nextId,
      category: 'skill',
      section: 'opportunitySkills',
      label: skill.display,
      text: skill.display,
      canonicalSkill: skill.canonical,
      displaySkillName: skill.display,
    };
    if (!canPushOpp(candidateEntry)) {
      opportunitySkillsDropped += 1;
      continue;
    }
    admittedOppSkillIndex += 1;
    oppEntries.push(candidateEntry);
    allowedOpportunitySkillMap.set(skill.canonical, {
      displayName: skill.display,
      canonicalSkill: skill.canonical,
      evidenceIds: [nextId],
    });
  }
  if (opportunitySkillsDropped > 0) {
    truncatedOpportunitySections.push('opportunitySkills');
  }

  // --- 4. O-DESC-1..12 ---
  const descSplit = splitDescriptionChunks(
    opportunity.description,
    MAX_O_DESC_CHUNK_CHARS,
    MAX_O_DESC_TOTAL_CHARS,
    MAX_OPPORTUNITY_DESC_ENTRIES,
  );
  opportunityDescriptionChunksDropped = descSplit.droppedCount;
  let admittedDescIndex = 0;
  for (const chunk of descSplit.chunks) {
    const nextId = `O-DESC-${admittedDescIndex + 1}`;
    const candidateEntry: OpportunityEvidenceEntry = {
      id: nextId,
      category: 'description',
      section: 'opportunityDescription',
      label: `Description excerpt ${admittedDescIndex + 1}`,
      text: chunk,
    };
    if (!canPushOpp(candidateEntry)) {
      opportunityDescriptionChunksDropped += 1;
      continue;
    }
    admittedDescIndex += 1;
    oppEntries.push(candidateEntry);
  }
  if (opportunityDescriptionChunksDropped > 0) {
    truncatedOpportunitySections.push('opportunityDescription');
  }

  // =========================================================================
  // Profile Catalog Allocation (Receives Remaining Capacity After Opportunity)
  // =========================================================================
  const profileEntries: ProfileEvidenceEntry[] = [];
  const truncatedProfileSectionSet = new Set<string>();
  let profileEntriesDropped = 0;

  const canPushProfile = (entry: ProfileEvidenceEntry): boolean => {
    if (oppEntries.length + profileEntries.length >= maxTotalEntries) return false;
    const candidate = [...profileEntries, entry];
    if (measurePacketBytes(candidate) > maxProfilePacketBytes) return false;
    if (options.canAdmitProfile && !options.canAdmitProfile(oppEntries, candidate)) return false;
    return true;
  };

  const tryAdmitProfile = (
    sectionKey: string,
    entry: ProfileEvidenceEntry,
  ): boolean => {
    if (!canPushProfile(entry)) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add(sectionKey);
      return false;
    }
    profileEntries.push(entry);
    return true;
  };

  // Deduplicate profile skills canonically (demonstrated outranks claimed for duplicate canonical names).
  const dedupedSkillsMap = new Map<
    string,
    {
      canonical: string;
      display: string;
      category: string | null;
      evidenceType: 'demonstrated' | 'claimed';
    }
  >();
  for (const skill of profile.skills ?? []) {
    const canonical = canonicalizeSkill(skill.name);
    const display = sanitizeOutboundText(skill.name, { maxLength: 60 });
    if (!canonical || !display) continue;
    const evidenceType =
      collapseText(skill.evidenceType).toLowerCase() === 'demonstrated'
        ? 'demonstrated'
        : 'claimed';
    const category = sanitizeOutboundText(skill.category, { maxLength: 40 }) || null;
    const existing = dedupedSkillsMap.get(canonical);
    if (
      !existing ||
      (existing.evidenceType === 'claimed' && evidenceType === 'demonstrated') ||
      (existing.evidenceType === evidenceType && display < existing.display)
    ) {
      dedupedSkillsMap.set(canonical, { canonical, display, category, evidenceType });
    }
  }

  const allSkillsSorted = Array.from(dedupedSkillsMap.values()).sort(
    (a, b) => compareStringsAsc(a.canonical, b.canonical) || compareStringsAsc(a.display, b.display),
  );
  const demonstratedSkills = allSkillsSorted.filter((s) => s.evidenceType === 'demonstrated');
  const claimedSkills = allSkillsSorted.filter((s) => s.evidenceType !== 'demonstrated');

  let nextProfileSkillNumber = 0;

  // --- Profile Priority 1: Demonstrated Skills ---
  for (const skill of demonstratedSkills) {
    if (nextProfileSkillNumber >= MAX_PROFILE_SKILLS_ENTRIES) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('profileSkills');
      continue;
    }
    const label = skill.category ? `${skill.display} (${skill.category})` : skill.display;
    const nextId = `P-SKL-${nextProfileSkillNumber + 1}`;
    const admitted = tryAdmitProfile('profileSkills', {
      id: nextId,
      category: 'skill',
      section: 'skills',
      label: skill.display,
      text: sanitizeOutboundText(`[demonstrated] ${label}`, { maxLength: MAX_P_SKL_CHARS }),
      evidenceType: 'demonstrated',
      canonicalSkill: skill.canonical,
    });
    if (admitted) {
      nextProfileSkillNumber += 1;
    }
  }

  // Build deterministic opportunity relevance cues for Projects, Experience, Education, Research
  const { cueTokens, degreeLevels } = buildOpportunityCueSet(opportunity);

  // --- Profile Priority 2: Projects & Experience (interleaved, ranked by overlap + canonical tie-breaker) ---
  const normalizedProjects = (profile.projects ?? [])
    .map((proj) => {
      const normalized = {
        title: sanitizeOutboundText(proj.title, { maxLength: 120 }),
        description: sanitizeOutboundText(proj.description, { maxLength: 400 }),
        technologies: Array.from(
          new Set(
            (proj.technologies ?? [])
              .map((t) => sanitizeOutboundText(t, { maxLength: 50 }))
              .filter(Boolean),
          ),
        ).sort(compareStringsAsc),
        startDate: sanitizeOutboundText(proj.startDate, { maxLength: 40 }),
        endDate: sanitizeOutboundText(proj.endDate, { maxLength: 40 }),
        status: sanitizeOutboundText(proj.status, { maxLength: 30 }),
      };
      const overlap = countTokenOverlap(
        [normalized.title, normalized.description, ...normalized.technologies],
        cueTokens,
      );
      return { normalized, overlap, sortKey: canonicalStringify(normalized) };
    })
    .filter((p) => p.normalized.title.length > 0 || p.normalized.description.length > 0)
    .sort((a, b) => b.overlap - a.overlap || compareStringsAsc(a.sortKey, b.sortKey));

  const normalizedExperiences = (profile.experiences ?? [])
    .map((exp) => {
      const normalized = {
        organization: sanitizeOutboundText(exp.organization, { maxLength: 120 }),
        role: sanitizeOutboundText(exp.role, { maxLength: 120 }),
        description: sanitizeOutboundText(exp.description, { maxLength: 400 }),
        startDate: sanitizeOutboundText(exp.startDate, { maxLength: 40 }),
        endDate: sanitizeOutboundText(exp.endDate, { maxLength: 40 }),
      };
      const overlap = countTokenOverlap(
        [normalized.role, normalized.organization, normalized.description],
        cueTokens,
      );
      return { normalized, overlap, sortKey: canonicalStringify(normalized) };
    })
    .filter((e) => e.normalized.role.length > 0 || e.normalized.organization.length > 0)
    .sort((a, b) => b.overlap - a.overlap || compareStringsAsc(a.sortKey, b.sortKey));

  const cappedProjects = normalizedProjects.slice(0, MAX_P_PRJ_ITEMS);
  if (normalizedProjects.length > MAX_P_PRJ_ITEMS) {
    profileEntriesDropped += normalizedProjects.length - MAX_P_PRJ_ITEMS;
    truncatedProfileSectionSet.add('projects');
  }
  const cappedExperiences = normalizedExperiences.slice(0, MAX_P_EXP_ITEMS);
  if (normalizedExperiences.length > MAX_P_EXP_ITEMS) {
    profileEntriesDropped += normalizedExperiences.length - MAX_P_EXP_ITEMS;
    truncatedProfileSectionSet.add('experiences');
  }

  let nextPrjIdx = 0;
  let nextExpIdx = 0;
  for (const slot of interleaveByRelevance(cappedProjects, cappedExperiences)) {
    if (slot.group === 'first') {
      const p = slot.item.normalized;
      const parts = [p.title];
      if (p.technologies.length > 0) parts.push(`Tech: ${p.technologies.join(', ')}`);
      if (p.startDate || p.endDate) parts.push(`Period: ${p.startDate || '?'} - ${p.endDate || '?'}`);
      if (p.status) parts.push(`Status: ${p.status}`);
      if (p.description) parts.push(p.description);
      const text = sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_PRJ_EXP_CHARS });
      if (
        tryAdmitProfile('projects', {
          id: `P-PRJ-${nextPrjIdx + 1}`,
          category: 'project',
          section: 'projects',
          label: p.title || `Project ${nextPrjIdx + 1}`,
          text,
        })
      ) {
        nextPrjIdx += 1;
      }
    } else {
      const e = slot.item.normalized;
      const header = [e.role, e.organization].filter(Boolean).join(' at ');
      const parts = [header];
      if (e.startDate || e.endDate) parts.push(`Period: ${e.startDate || '?'} - ${e.endDate || '?'}`);
      if (e.description) parts.push(e.description);
      const text = sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_PRJ_EXP_CHARS });
      if (
        tryAdmitProfile('experiences', {
          id: `P-EXP-${nextExpIdx + 1}`,
          category: 'experience',
          section: 'experiences',
          label: header || `Experience ${nextExpIdx + 1}`,
          text,
        })
      ) {
        nextExpIdx += 1;
      }
    }
  }

  // --- Profile Priority 3: Relevant Education & Research ---
  const normalizedEducations = (profile.educations ?? [])
    .map((edu) => {
      const normalized = {
        institution: sanitizeOutboundText(edu.institution, { maxLength: 120 }),
        degree: sanitizeOutboundText(edu.degree, { maxLength: 100 }),
        fieldOfStudy: sanitizeOutboundText(edu.fieldOfStudy, { maxLength: 100 }),
        startDate: sanitizeOutboundText(edu.startDate, { maxLength: 40 }),
        endDate: sanitizeOutboundText(edu.endDate, { maxLength: 40 }),
        description: sanitizeOutboundText(edu.description, { maxLength: 200 }),
      };
      const canonicalDegree = canonicalizeDegreeToken(normalized.degree);
      const degreeBoost =
        canonicalDegree !== 'UNKNOWN' && degreeLevels.has(canonicalDegree) ? 3 : 0;
      const overlap =
        degreeBoost +
        countTokenOverlap([normalized.fieldOfStudy, normalized.degree, normalized.description], cueTokens);
      return { normalized, overlap, sortKey: canonicalStringify(normalized) };
    })
    .filter((e) => e.normalized.degree.length > 0 || e.normalized.institution.length > 0)
    .sort((a, b) => b.overlap - a.overlap || compareStringsAsc(a.sortKey, b.sortKey));

  const normalizedResearch = (profile.researchWorks ?? [])
    .map((work) => {
      const normalized = {
        title: sanitizeOutboundText(work.title, { maxLength: 140 }),
        type: sanitizeOutboundText(work.type, { maxLength: 60 }),
        domain: sanitizeOutboundText(work.domain, { maxLength: 80 }),
        status: sanitizeOutboundText(work.status, { maxLength: 40 }),
        startDate: sanitizeOutboundText(work.startDate, { maxLength: 40 }),
        endDate: sanitizeOutboundText(work.endDate, { maxLength: 40 }),
        description: sanitizeOutboundText(work.description, { maxLength: 350 }),
      };
      const overlap = countTokenOverlap(
        [normalized.title, normalized.domain, normalized.type, normalized.description],
        cueTokens,
      );
      return { normalized, overlap, sortKey: canonicalStringify(normalized) };
    })
    .filter((r) => r.normalized.title.length > 0)
    .sort((a, b) => b.overlap - a.overlap || compareStringsAsc(a.sortKey, b.sortKey));

  const cappedEducations = normalizedEducations.slice(0, MAX_P_EDU_ITEMS);
  if (normalizedEducations.length > MAX_P_EDU_ITEMS) {
    profileEntriesDropped += normalizedEducations.length - MAX_P_EDU_ITEMS;
    truncatedProfileSectionSet.add('educations');
  }
  const cappedResearch = normalizedResearch.slice(0, MAX_P_RES_ITEMS);
  if (normalizedResearch.length > MAX_P_RES_ITEMS) {
    profileEntriesDropped += normalizedResearch.length - MAX_P_RES_ITEMS;
    truncatedProfileSectionSet.add('researchWorks');
  }

  let nextEduIdx = 0;
  let nextResIdx = 0;
  for (const slot of interleaveByRelevance(cappedEducations, cappedResearch)) {
    if (slot.group === 'first') {
      const edu = slot.item.normalized;
      const degreeLabel = [edu.degree, edu.fieldOfStudy].filter(Boolean).join(' in ');
      const parts = [degreeLabel || edu.institution];
      if (edu.institution && degreeLabel) parts.push(`Institution: ${edu.institution}`);
      if (edu.startDate || edu.endDate) parts.push(`Period: ${edu.startDate || '?'} - ${edu.endDate || '?'}`);
      if (edu.description) parts.push(edu.description);
      const text = sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_EDU_CHARS });
      if (
        tryAdmitProfile('educations', {
          id: `P-EDU-${nextEduIdx + 1}`,
          category: 'education',
          section: 'educations',
          label: degreeLabel || edu.institution || `Education ${nextEduIdx + 1}`,
          text,
        })
      ) {
        nextEduIdx += 1;
      }
    } else {
      const r = slot.item.normalized;
      const parts = [r.title];
      if (r.type) parts.push(`Type: ${r.type}`);
      if (r.domain) parts.push(`Domain: ${r.domain}`);
      if (r.status) parts.push(`Status: ${r.status}`);
      if (r.startDate || r.endDate) parts.push(`Period: ${r.startDate || '?'} - ${r.endDate || '?'}`);
      if (r.description) parts.push(r.description);
      const text = sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_RES_CHARS });
      if (
        tryAdmitProfile('researchWorks', {
          id: `P-RES-${nextResIdx + 1}`,
          category: 'research',
          section: 'researchWorks',
          label: r.title,
          text,
        })
      ) {
        nextResIdx += 1;
      }
    }
  }

  // --- Profile Priority 4: Preferences (`P-PREF`) ---
  if (profile.preference) {
    const pref = profile.preference;
    const prefParts: string[] = [];
    const sortedTokens = (vals: readonly string[] | null | undefined) =>
      Array.from(
        new Set((vals ?? []).map((v) => sanitizeOutboundText(v, { maxLength: 60 })).filter(Boolean)),
      ).sort(compareStringsAsc);

    const cats = sortedTokens(pref.preferredCategories);
    if (cats.length > 0) prefParts.push(`Categories: ${cats.join(', ')}`);
    const modes = sortedTokens(pref.preferredWorkModes);
    if (modes.length > 0) prefParts.push(`WorkModes: ${modes.join(', ')}`);
    const countries = sortedTokens(pref.preferredCountryCodes);
    if (countries.length > 0) prefParts.push(`Countries: ${countries.join(', ')}`);
    const locs = sortedTokens(pref.preferredLocations);
    if (locs.length > 0) prefParts.push(`Locations: ${locs.join(', ')}`);
    if (typeof pref.willingToRelocate === 'boolean') {
      prefParts.push(`WillingToRelocate: ${String(pref.willingToRelocate)}`);
    }
    const citizenship = sanitizeOutboundText(pref.citizenshipCountryCode, { maxLength: 20 });
    if (citizenship) prefParts.push(`CitizenshipCountry: ${citizenship}`);
    const workAuth = sortedTokens(pref.workAuthorizationCountries);
    if (workAuth.length > 0) prefParts.push(`WorkAuthCountries: ${workAuth.join(', ')}`);
    if (typeof pref.targetGraduationYear === 'number' && Number.isInteger(pref.targetGraduationYear)) {
      prefParts.push(`TargetGraduationYear: ${pref.targetGraduationYear}`);
    }
    const curDegree = sanitizeOutboundText(pref.currentDegreeLevel, { maxLength: 40 });
    if (curDegree) prefParts.push(`CurrentDegreeLevel: ${curDegree}`);

    if (prefParts.length > 0) {
      tryAdmitProfile('preferences', {
        id: 'P-PREF',
        category: 'preference',
        section: 'preference',
        label: 'Candidate matching preferences',
        text: sanitizeOutboundText(prefParts.join('; '), { maxLength: MAX_P_PREF_CHARS }),
      });
    }
  }

  // --- Profile Priority 5: Claimed Skills + Supplemental Sections ---
  for (const skill of claimedSkills) {
    if (nextProfileSkillNumber >= MAX_PROFILE_SKILLS_ENTRIES) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('profileSkills');
      continue;
    }
    const label = skill.category ? `${skill.display} (${skill.category})` : skill.display;
    const nextId = `P-SKL-${nextProfileSkillNumber + 1}`;
    const admitted = tryAdmitProfile('profileSkills', {
      id: nextId,
      category: 'skill',
      section: 'skills',
      label: skill.display,
      text: sanitizeOutboundText(`[claimed] ${label}`, { maxLength: MAX_P_SKL_CHARS }),
      evidenceType: 'claimed',
      canonicalSkill: skill.canonical,
    });
    if (admitted) {
      nextProfileSkillNumber += 1;
    }
  }

  const sortedLeadership = (profile.leadershipRoles ?? [])
    .map((role) => ({
      organization: sanitizeOutboundText(role.organization, { maxLength: 80 }),
      role: sanitizeOutboundText(role.role, { maxLength: 80 }),
      kind: sanitizeOutboundText(role.kind, { maxLength: 30 }),
      location: sanitizeOutboundText(role.location, { maxLength: 60 }),
      startDate: sanitizeOutboundText(role.startDate, { maxLength: 30 }),
      endDate: sanitizeOutboundText(role.endDate, { maxLength: 30 }),
      description: sanitizeOutboundText(role.description, { maxLength: 180 }),
    }))
    .filter((r) => r.role.length > 0 || r.organization.length > 0)
    .sort((a, b) => compareStringsAsc(canonicalStringify(a), canonicalStringify(b)));

  let ledIdx = 0;
  for (let i = 0; i < sortedLeadership.length; i += 1) {
    if (i >= MAX_P_LED_ITEMS) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('leadershipRoles');
      continue;
    }
    const l = sortedLeadership[i]!;
    const header = [l.role, l.organization].filter(Boolean).join(' at ');
    const parts = [header];
    if (l.kind) parts.push(`Kind: ${l.kind}`);
    if (l.description) parts.push(l.description);
    if (
      tryAdmitProfile('leadershipRoles', {
        id: `P-LED-${ledIdx + 1}`,
        category: 'leadership',
        section: 'leadershipRoles',
        label: header || `Leadership ${ledIdx + 1}`,
        text: sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_SUPPLEMENTAL_CHARS }),
      })
    ) {
      ledIdx += 1;
    }
  }

  const sortedAchievements = (profile.achievements ?? [])
    .map((ach) => ({
      title: sanitizeOutboundText(ach.title, { maxLength: 120 }),
      description: sanitizeOutboundText(ach.description, { maxLength: 180 }),
    }))
    .filter((a) => a.title.length > 0)
    .sort((a, b) => compareStringsAsc(canonicalStringify(a), canonicalStringify(b)));

  let achIdx = 0;
  for (let i = 0; i < sortedAchievements.length; i += 1) {
    if (i >= MAX_P_ACH_ITEMS) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('achievements');
      continue;
    }
    const a = sortedAchievements[i]!;
    const text = sanitizeOutboundText(
      [a.title, a.description].filter(Boolean).join(': '),
      { maxLength: MAX_P_SUPPLEMENTAL_CHARS },
    );
    if (
      tryAdmitProfile('achievements', {
        id: `P-ACH-${achIdx + 1}`,
        category: 'achievement',
        section: 'achievements',
        label: a.title,
        text,
      })
    ) {
      achIdx += 1;
    }
  }

  const sortedCp = (profile.competitiveProfiles ?? [])
    .map((cp) => ({
      platform: sanitizeOutboundText(cp.platform, { maxLength: 50 }),
      problemsSolved:
        typeof cp.problemsSolved === 'number' && Number.isFinite(cp.problemsSolved)
          ? Math.trunc(cp.problemsSolved)
          : null,
      rating:
        typeof cp.rating === 'number' && Number.isFinite(cp.rating)
          ? Math.trunc(cp.rating)
          : null,
      details: sanitizeOutboundText(cp.details, { maxLength: 160 }),
    }))
    .filter((c) => c.platform.length > 0)
    .sort((a, b) => compareStringsAsc(canonicalStringify(a), canonicalStringify(b)));

  let cpIdx = 0;
  for (let i = 0; i < sortedCp.length; i += 1) {
    if (i >= MAX_P_CP_ITEMS) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('competitiveProfiles');
      continue;
    }
    const cp = sortedCp[i]!;
    const parts = [cp.platform];
    if (cp.rating !== null) parts.push(`Rating: ${cp.rating}`);
    if (cp.problemsSolved !== null) parts.push(`Solved: ${cp.problemsSolved}`);
    if (cp.details) parts.push(cp.details);
    if (
      tryAdmitProfile('competitiveProfiles', {
        id: `P-CP-${cpIdx + 1}`,
        category: 'competitive_programming',
        section: 'competitiveProfiles',
        label: cp.platform,
        text: sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_SUPPLEMENTAL_CHARS }),
      })
    ) {
      cpIdx += 1;
    }
  }

  const sortedExtra = (profile.extracurriculars ?? [])
    .map((act) => ({
      title: sanitizeOutboundText(act.title, { maxLength: 100 }),
      category: sanitizeOutboundText(act.category, { maxLength: 50 }),
      description: sanitizeOutboundText(act.description, { maxLength: 180 }),
    }))
    .filter((e) => e.title.length > 0)
    .sort((a, b) => compareStringsAsc(canonicalStringify(a), canonicalStringify(b)));

  let extIdx = 0;
  for (let i = 0; i < sortedExtra.length; i += 1) {
    if (i >= MAX_P_EXT_ITEMS) {
      profileEntriesDropped += 1;
      truncatedProfileSectionSet.add('extracurriculars');
      continue;
    }
    const act = sortedExtra[i]!;
    const parts = [act.title];
    if (act.category) parts.push(`Category: ${act.category}`);
    if (act.description) parts.push(act.description);
    if (
      tryAdmitProfile('extracurriculars', {
        id: `P-EXT-${extIdx + 1}`,
        category: 'extracurricular',
        section: 'extracurriculars',
        label: act.title,
        text: sanitizeOutboundText(parts.join('; '), { maxLength: MAX_P_SUPPLEMENTAL_CHARS }),
      })
    ) {
      extIdx += 1;
    }
  }

  const sortedInterests = Array.from(
    new Set(
      (profile.interests ?? [])
        .map((item) => sanitizeOutboundText(typeof item === 'string' ? item : item.name, { maxLength: 80 }))
        .filter(Boolean),
    ),
  ).sort(compareStringsAsc);

  if (sortedInterests.length > 0) {
    // Group sorted interests into up to MAX_P_INT_ITEMS chunks (max 300 chars each).
    const interestChunks: string[] = [];
    let current = '';
    for (const item of sortedInterests) {
      const candidate = current ? `${current}, ${item}` : item;
      if (candidate.length <= MAX_P_SUPPLEMENTAL_CHARS) {
        current = candidate;
      } else {
        if (current) {
          interestChunks.push(current);
          if (interestChunks.length >= MAX_P_INT_ITEMS) {
            current = '';
            profileEntriesDropped += 1;
            truncatedProfileSectionSet.add('interests');
            break;
          }
        }
        current = item.slice(0, MAX_P_SUPPLEMENTAL_CHARS);
      }
    }
    if (current && interestChunks.length < MAX_P_INT_ITEMS) {
      interestChunks.push(current);
    }

    let intIdx = 0;
    for (const chunk of interestChunks) {
      if (
        tryAdmitProfile('interests', {
          id: `P-INT-${intIdx + 1}`,
          category: 'interest',
          section: 'interests',
          label: `Interests ${intIdx + 1}`,
          text: chunk,
        })
      ) {
        intIdx += 1;
      }
    }
  }

  // --- Profile Priority 6: General Metadata (`P-META` last) ---
  const pMetaParts: string[] = [];
  const headline = sanitizeOutboundText(profile.headline, { maxLength: 160 });
  if (headline) pMetaParts.push(`Headline: ${headline}`);
  const location = sanitizeOutboundText(profile.location, { maxLength: 100 });
  if (location) pMetaParts.push(`Location: ${location}`);
  const summary = sanitizeOutboundText(profile.summary, { maxLength: 550 });
  if (summary) pMetaParts.push(`Summary: ${summary}`);

  if (pMetaParts.length > 0) {
    tryAdmitProfile('profileMetadata', {
      id: 'P-META',
      category: 'metadata',
      section: 'metadata',
      label: 'Profile metadata',
      text: sanitizeOutboundText(pMetaParts.join('; '), { maxLength: MAX_P_META_CHARS }),
    });
  }

  const opportunityMap = new Map(oppEntries.map((entry) => [entry.id, entry] as const));
  const profileMap = new Map(profileEntries.map((entry) => [entry.id, entry] as const));

  return {
    opportunityEntries: oppEntries,
    profileEntries,
    opportunityMap,
    profileMap,
    allowedOpportunitySkillMap,
    opportunityPacketBytes: measurePacketBytes(oppEntries),
    profilePacketBytes: measurePacketBytes(profileEntries),
    totalAdmittedEntries: oppEntries.length + profileEntries.length,
    hasSubstantiveEligibilityEvidence,
    truncation: {
      opportunitySkillsDropped,
      opportunityDescriptionChunksDropped,
      opportunityEligibilityTruncated,
      profileEntriesDropped,
      truncatedOpportunitySections,
      truncatedProfileSections: Array.from(truncatedProfileSectionSet).sort(compareStringsAsc),
    },
  };
}
