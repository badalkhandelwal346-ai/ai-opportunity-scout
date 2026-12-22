import { createHash } from 'node:crypto';

export const MATCHING_DIGEST_FORMAT_VERSION = 1;

export interface ProfilePreferenceDigestInput {
  preferredCategories?: readonly string[] | null;
  preferredWorkModes?: readonly string[] | null;
  preferredCountryCodes?: readonly string[] | null;
  preferredLocations?: readonly string[] | null;
  willingToRelocate?: boolean | null;
  citizenshipCountryCode?: string | null;
  workAuthorizationCountries?: readonly string[] | null;
  targetGraduationYear?: number | null;
  currentDegreeLevel?: string | null;
}

export interface ProfileContentDigestInput {
  headline?: string | null;
  summary?: string | null;
  location?: string | null;
  skills?: readonly {
    name: string;
    category?: string | null;
    evidenceType?: string | null;
  }[] | null;
  educations?: readonly {
    institution: string;
    degree: string;
    fieldOfStudy?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    description?: string | null;
  }[] | null;
  projects?: readonly {
    title: string;
    description?: string | null;
    technologies?: readonly string[] | null;
    startDate?: string | null;
    endDate?: string | null;
    status?: string | null;
  }[] | null;
  experiences?: readonly {
    organization: string;
    role: string;
    description?: string | null;
    startDate?: string | null;
    endDate?: string | null;
  }[] | null;
  researchWorks?: readonly {
    title: string;
    type?: string | null;
    domain?: string | null;
    status?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    description?: string | null;
  }[] | null;
  achievements?: readonly {
    title: string;
    description?: string | null;
  }[] | null;
  leadershipRoles?: readonly {
    organization: string;
    role: string;
    kind: string;
    location?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    description?: string | null;
  }[] | null;
  extracurriculars?: readonly {
    title: string;
    category?: string | null;
    description?: string | null;
    startDate?: string | null;
    endDate?: string | null;
  }[] | null;
  interests?: readonly ({ name: string } | string)[] | null;
  competitiveProfiles?: readonly {
    platform: string;
    problemsSolved?: number | null;
    rating?: number | null;
    details?: string | null;
  }[] | null;
  preference?: ProfilePreferenceDigestInput | null;
}

export interface OpportunityContentDigestInput {
  title: string;
  description: string;
  organization?: string | null;
  category?: string | null;
  countryCode?: string | null;
  location?: string | null;
  workMode?: string | null;
  employmentType?: string | null;
  eligibilityCriteria?: string | null;
  degreeRequirements?: readonly string[] | null;
  graduationYears?: readonly number[] | null;
  applicationDeadline?: Date | string | null;
  sourceDeadlineText?: string | null;
  status?: string | null;
  skills?: readonly ({ name: string; normalizedName?: string | null } | string)[] | null;
}

function collapseWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function normalizeRequiredText(value: string | null | undefined): string {
  return collapseWhitespace(value ?? '');
}

function normalizeNullableText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = collapseWhitespace(value);
  return normalized.length === 0 ? null : normalized;
}

function normalizeNullableLower(value: string | null | undefined): string | null {
  const normalized = normalizeNullableText(value);
  return normalized === null ? null : normalized.toLowerCase();
}

function normalizeNullableUpper(value: string | null | undefined): string | null {
  const normalized = normalizeNullableText(value);
  return normalized === null ? null : normalized.toUpperCase();
}

function normalizeNullableInt(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.trunc(value);
}

function normalizeTokenList(
  values: readonly string[] | null | undefined,
  casing: 'lower' | 'upper' | 'preserve',
): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of values) {
    const collapsed = collapseWhitespace(raw);
    if (!collapsed) continue;
    if (casing === 'lower') unique.add(collapsed.toLowerCase());
    else if (casing === 'upper') unique.add(collapsed.toUpperCase());
    else unique.add(collapsed);
  }
  return Array.from(unique).sort(compareStrings);
}

function normalizeNullableDateIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? trimmed : parsed.toISOString();
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareCanonicalRecords<T>(a: T, b: T): number {
  return compareStrings(canonicalStringify(a), canonicalStringify(b));
}

/**
 * Serializes arbitrary JSON-compatible values deterministically with lexicographically sorted
 * object keys at every nesting depth so property insertion order never changes digests.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (value instanceof Date) {
    return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort(compareStrings);
  const parts: string[] = [];
  for (const key of sortedKeys) {
    const prop = record[key];
    if (prop === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalStringify(prop)}`);
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(payload: unknown): string {
  return createHash('sha256').update(canonicalStringify(payload), 'utf8').digest('hex');
}

/**
 * Builds the canonical matching-relevant payload for a user profile.
 * Excludes PII (name, email, phone), profile links/URLs, competitive handles, DB row IDs,
 * and timestamps while preserving semantic evidence such as demonstrated vs. claimed skills.
 */
export function buildCanonicalProfileDigestPayload(profile: ProfileContentDigestInput) {
  const skills = (profile.skills ?? [])
    .map((skill) => ({
      name: normalizeRequiredText(skill.name).toLowerCase(),
      category: normalizeNullableLower(skill.category),
      evidenceType: normalizeNullableLower(skill.evidenceType),
    }))
    .filter((skill) => skill.name.length > 0)
    .sort(compareCanonicalRecords);

  const educations = (profile.educations ?? [])
    .map((edu) => ({
      institution: normalizeRequiredText(edu.institution),
      degree: normalizeRequiredText(edu.degree),
      fieldOfStudy: normalizeRequiredText(edu.fieldOfStudy),
      startDate: normalizeNullableText(edu.startDate),
      endDate: normalizeNullableText(edu.endDate),
      description: normalizeNullableText(edu.description),
    }))
    .sort(compareCanonicalRecords);

  const projects = (profile.projects ?? [])
    .map((proj) => ({
      title: normalizeRequiredText(proj.title),
      description: normalizeRequiredText(proj.description),
      technologies: normalizeTokenList(proj.technologies, 'lower'),
      startDate: normalizeNullableText(proj.startDate),
      endDate: normalizeNullableText(proj.endDate),
      status: normalizeNullableLower(proj.status),
    }))
    .sort(compareCanonicalRecords);

  const experiences = (profile.experiences ?? [])
    .map((exp) => ({
      organization: normalizeRequiredText(exp.organization),
      role: normalizeRequiredText(exp.role),
      description: normalizeRequiredText(exp.description),
      startDate: normalizeNullableText(exp.startDate),
      endDate: normalizeNullableText(exp.endDate),
    }))
    .sort(compareCanonicalRecords);

  const researchWorks = (profile.researchWorks ?? [])
    .map((work) => ({
      title: normalizeRequiredText(work.title),
      type: normalizeNullableLower(work.type),
      domain: normalizeNullableLower(work.domain),
      status: normalizeNullableLower(work.status),
      startDate: normalizeNullableText(work.startDate),
      endDate: normalizeNullableText(work.endDate),
      description: normalizeRequiredText(work.description),
    }))
    .sort(compareCanonicalRecords);

  const achievements = (profile.achievements ?? [])
    .map((ach) => ({
      title: normalizeRequiredText(ach.title),
      description: normalizeNullableText(ach.description),
    }))
    .sort(compareCanonicalRecords);

  const leadershipRoles = (profile.leadershipRoles ?? [])
    .map((role) => ({
      organization: normalizeRequiredText(role.organization),
      role: normalizeRequiredText(role.role),
      kind: normalizeRequiredText(role.kind).toLowerCase(),
      location: normalizeNullableText(role.location),
      startDate: normalizeNullableText(role.startDate),
      endDate: normalizeNullableText(role.endDate),
      description: normalizeRequiredText(role.description),
    }))
    .sort(compareCanonicalRecords);

  const extracurriculars = (profile.extracurriculars ?? [])
    .map((act) => ({
      title: normalizeRequiredText(act.title),
      category: normalizeNullableLower(act.category),
      description: normalizeRequiredText(act.description),
      startDate: normalizeNullableText(act.startDate),
      endDate: normalizeNullableText(act.endDate),
    }))
    .sort(compareCanonicalRecords);

  const interests = normalizeTokenList(
    (profile.interests ?? []).map((item) => (typeof item === 'string' ? item : item.name)),
    'lower',
  );

  const competitiveProfiles = (profile.competitiveProfiles ?? [])
    .map((cp) => ({
      platform: normalizeRequiredText(cp.platform).toLowerCase(),
      problemsSolved: normalizeNullableInt(cp.problemsSolved),
      rating: normalizeNullableInt(cp.rating),
      details: normalizeNullableText(cp.details),
    }))
    .filter((cp) => cp.platform.length > 0)
    .sort(compareCanonicalRecords);

  const pref = profile.preference ?? null;
  const normalizedPreference = {
    preferredCategories: normalizeTokenList(pref?.preferredCategories, 'upper'),
    preferredWorkModes: normalizeTokenList(pref?.preferredWorkModes, 'upper'),
    preferredCountryCodes: normalizeTokenList(pref?.preferredCountryCodes, 'upper'),
    preferredLocations: normalizeTokenList(pref?.preferredLocations, 'lower'),
    willingToRelocate:
      typeof pref?.willingToRelocate === 'boolean' ? pref.willingToRelocate : null,
    citizenshipCountryCode: normalizeNullableUpper(pref?.citizenshipCountryCode),
    workAuthorizationCountries: normalizeTokenList(pref?.workAuthorizationCountries, 'upper'),
    targetGraduationYear: normalizeNullableInt(pref?.targetGraduationYear),
    currentDegreeLevel: normalizeNullableUpper(pref?.currentDegreeLevel),
  };

  return {
    v: MATCHING_DIGEST_FORMAT_VERSION,
    headline: normalizeNullableText(profile.headline),
    summary: normalizeNullableText(profile.summary),
    location: normalizeNullableText(profile.location),
    skills,
    educations,
    projects,
    experiences,
    researchWorks,
    achievements,
    leadershipRoles,
    extracurriculars,
    interests,
    competitiveProfiles,
    preference: normalizedPreference,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest representing the matching-relevant state of a
 * user profile.
 */
export function computeProfileContentDigest(profile: ProfileContentDigestInput): string {
  return sha256Hex(buildCanonicalProfileDigestPayload(profile));
}

/**
 * Builds the canonical matching-relevant payload for a normalized Opportunity.
 * Excludes database IDs, dedupe keys, URLs, raw provider payloads, ingestion run/source IDs,
 * and timestamps.
 */
export function buildCanonicalOpportunityDigestPayload(
  opportunity: OpportunityContentDigestInput,
) {
  const skills = normalizeTokenList(
    (opportunity.skills ?? []).map((item) =>
      typeof item === 'string' ? item : (item.normalizedName ?? item.name),
    ),
    'lower',
  );

  const graduationYears = Array.from(
    new Set(
      (opportunity.graduationYears ?? [])
        .filter((yr): yr is number => typeof yr === 'number' && Number.isInteger(yr)),
    ),
  ).sort((a, b) => a - b);

  return {
    v: MATCHING_DIGEST_FORMAT_VERSION,
    title: normalizeRequiredText(opportunity.title),
    description: normalizeRequiredText(opportunity.description),
    organization: normalizeNullableText(opportunity.organization),
    category: normalizeNullableUpper(opportunity.category) ?? 'UNKNOWN',
    countryCode: normalizeNullableUpper(opportunity.countryCode) ?? 'UNKNOWN',
    location: normalizeNullableText(opportunity.location),
    workMode: normalizeNullableUpper(opportunity.workMode) ?? 'UNKNOWN',
    employmentType: normalizeNullableText(opportunity.employmentType),
    eligibilityCriteria: normalizeNullableText(opportunity.eligibilityCriteria),
    degreeRequirements: normalizeTokenList(opportunity.degreeRequirements, 'preserve'),
    graduationYears,
    applicationDeadline: normalizeNullableDateIso(opportunity.applicationDeadline),
    sourceDeadlineText: normalizeNullableText(opportunity.sourceDeadlineText),
    status: normalizeNullableUpper(opportunity.status) ?? 'OPEN',
    skills,
  };
}

/**
 * Computes a deterministic SHA-256 hex digest representing the matching-relevant state of a
 * canonical Opportunity.
 */
export function computeOpportunityContentDigest(
  opportunity: OpportunityContentDigestInput,
): string {
  return sha256Hex(buildCanonicalOpportunityDigestPayload(opportunity));
}
