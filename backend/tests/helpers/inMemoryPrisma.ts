import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import type {
  MatchAiEvaluationStatus,
  MatchEligibilityStatus,
  OpportunityStatus,
} from '../../src/generated/prisma/enums.js';
import { assessMatchFreshness } from '../../src/matching/freshness.js';
import { computeOpportunityContentDigest } from '../../src/utils/matchingDigests.js';
import type { ExtractedProfileInput } from '../../src/validators/profile.validator.js';

interface StoredUserRecord {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredProfileRecord {
  id: string;
  userId: string;
  fullName: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  headline: string | null;
  summary: string | null;
  contentDigest: string | null;
  createdAt: Date;
  updatedAt: Date;
  preference: StoredProfilePreferenceRecord | null;
  profileLinks: Array<{
    id: string;
    profileId: string;
    platform: string;
    label: string | null;
    url: string;
  }>;
  educations: Array<{
    id: string;
    profileId: string;
    institution: string;
    degree: string;
    fieldOfStudy: string;
    startDate: string | null;
    endDate: string | null;
    description: string | null;
  }>;
  skills: Array<{
    id: string;
    profileId: string;
    name: string;
    category: string | null;
    evidenceType: string | null;
  }>;
  projects: Array<{
    id: string;
    profileId: string;
    title: string;
    description: string;
    technologies: string[];
    url: string | null;
    startDate: string | null;
    endDate: string | null;
    status: string | null;
  }>;
  experiences: Array<{
    id: string;
    profileId: string;
    organization: string;
    role: string;
    description: string;
    startDate: string | null;
    endDate: string | null;
  }>;
  achievements: Array<{
    id: string;
    profileId: string;
    title: string;
    description: string | null;
  }>;
  interests: Array<{
    id: string;
    profileId: string;
    name: string;
  }>;
  researchWorks: Array<{
    id: string;
    profileId: string;
    title: string;
    type: string | null;
    domain: string | null;
    status: string | null;
    startDate: string | null;
    endDate: string | null;
    description: string;
  }>;
  leadershipRoles: Array<{
    id: string;
    profileId: string;
    organization: string;
    role: string;
    kind: string;
    location: string | null;
    startDate: string | null;
    endDate: string | null;
    description: string;
  }>;
  extracurriculars: Array<{
    id: string;
    profileId: string;
    title: string;
    category: string | null;
    description: string;
    startDate: string | null;
    endDate: string | null;
  }>;
  competitiveProfiles: Array<{
    id: string;
    profileId: string;
    platform: string;
    handle: string | null;
    profileUrl: string | null;
    problemsSolved: number | null;
    rating: number | null;
    details: string | null;
  }>;
}

interface StoredProfilePreferenceRecord {
  id: string;
  profileId: string;
  preferredCategories: string[];
  preferredWorkModes: string[];
  preferredCountryCodes: string[];
  preferredLocations: string[];
  willingToRelocate: boolean | null;
  citizenshipCountryCode: string | null;
  workAuthorizationCountries: string[];
  targetGraduationYear: number | null;
  currentDegreeLevel: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredOpportunityMatchRecord {
  id: string;
  profileId: string;
  opportunityId: string;
  eligibilityStatus: string;
  eligibilityChecks: unknown;
  overallScore: number;
  componentScores: unknown;
  confidence: string;
  evidenceCoverage: number;
  matchingSkills: string[];
  missingSkills: string[];
  strengths: string[];
  weaknesses: string[];
  explanation: string;
  verifiedEvidence: unknown;
  scoringVersion: string;
  promptVersion: string | null;
  modelId: string | null;
  aiEvaluationStatus?: string | null;
  profileDigest: string;
  opportunityDigest: string;
  computedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredSourceDefinitionRecord {
  id: string;
  sourceKey: string;
  name: string;
  provider: string;
  baseUrl: string | null;
  boardUrl: string | null;
  enabled: boolean;
  pollIntervalMinutes: number;
  config: unknown;
  lastAttemptedRunAt: Date | null;
  lastSuccessfulRunAt: Date | null;
  consecutiveFailures: number;
  lastErrorSummary: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredIngestionRunRecord {
  id: string;
  sourceId: string;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  status: string;
  completedCompletely: boolean;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  invalidCount: number;
  errorCode: string | null;
  errorSummary: string | null;
  leaseOwnerId: string | null;
  leaseToken: string | null;
  lastHeartbeatAt: Date | null;
  leaseExpiresAt: Date | null;
  recoveredAt: Date | null;
  recoveryReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredOpportunitySkillRecord {
  id: string;
  opportunityId: string;
  name: string;
  normalizedName: string;
  createdAt: Date;
}

interface StoredMatchFanoutRequestRecord {
  id: string;
  targetType: 'PROFILE' | 'OPPORTUNITY';
  profileId: string | null;
  opportunityId: string | null;
  status: string;
}

interface StoredMatchRecalculationJobRecord {
  id: string;
  profileId: string;
  opportunityId: string;
  status: string;
}

interface StoredOpportunitySourceRecord {
  id: string;
  opportunityId: string;
  sourceId: string;
  externalId: string;
  sourceTitle: string;
  sourceUrl: string;
  sourcePublishedAt: Date | null;
  sourceUpdatedAt: Date | null;
  rawPayload: unknown;
  rawChecksum: string | null;
  availability: string;
  consecutiveMissingRuns: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredOpportunityRecord {
  id: string;
  dedupeKey: string;
  title: string;
  organization: string | null;
  category: string;
  description: string;
  applicationUrl: string;
  canonicalApplicationUrl: string;
  countryCode: string;
  location: string | null;
  workMode: string;
  employmentType: string | null;
  eligibilityCriteria: string | null;
  degreeRequirements: string[];
  graduationYears: number[];
  applicationDeadline: Date | null;
  sourceDeadlineText: string | null;
  publishedAt: Date | null;
  firstDiscoveredAt: Date;
  lastVerifiedAt: Date | null;
  status: string;
  statusReason: string | null;
  contentDigest: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Controlled in-memory Prisma test double so database service tests never mutate
 * an external development or production database.
 */
export function createInMemoryPrismaMock(): {
  client: PrismaClient;
  getProfiles: () => StoredProfileRecord[];
  getUsers: () => StoredUserRecord[];
  getSources: () => StoredSourceDefinitionRecord[];
  getIngestionRuns: () => StoredIngestionRunRecord[];
  getOpportunities: () => StoredOpportunityRecord[];
  getOpportunitySkills: () => StoredOpportunitySkillRecord[];
  getOpportunitySourceRecords: () => StoredOpportunitySourceRecord[];
  getOpportunityMatches: () => StoredOpportunityMatchRecord[];
  getMatchFanoutRequests: () => StoredMatchFanoutRequestRecord[];
  getMatchRecalculationJobs: () => StoredMatchRecalculationJobRecord[];
  seedMatchFanoutRequest: (row: StoredMatchFanoutRequestRecord) => void;
  seedMatchRecalculationJob: (row: StoredMatchRecalculationJobRecord) => void;
} {
  let idSeq = 1;
  let lastRunCreatedAtMs = 0;
  const nextId = (prefix: string) => `${prefix}_${idSeq++}`;
  const users: StoredUserRecord[] = [];
  const profiles: StoredProfileRecord[] = [];
  const sources: StoredSourceDefinitionRecord[] = [];
  const ingestionRuns: StoredIngestionRunRecord[] = [];
  const opportunities: StoredOpportunityRecord[] = [];
  const opportunitySkills: StoredOpportunitySkillRecord[] = [];
  const opportunitySourceRecords: StoredOpportunitySourceRecord[] = [];
  const profilePreferences: StoredProfilePreferenceRecord[] = [];
  const opportunityMatches: StoredOpportunityMatchRecord[] = [];
  const matchFanoutRequests: StoredMatchFanoutRequestRecord[] = [];
  const matchRecalculationJobs: StoredMatchRecalculationJobRecord[] = [];

  const makeP2002 = (fields: string) => {
    const err = new Error(`Unique constraint failed on the fields: (${fields})`) as Error & {
      code: string;
    };
    err.code = 'P2002';
    return err;
  };

  const makeP2025 = (msg = 'Record to update not found.') => {
    const err = new Error(msg) as Error & { code: string };
    err.code = 'P2025';
    return err;
  };

  const normalizeDbJson = (val: unknown): unknown =>
    val === Prisma.DbNull || val === undefined ? null : structuredClone(val);

  const cloneUser = (u: StoredUserRecord): StoredUserRecord => structuredClone(u);
  const cloneProfile = (p: StoredProfileRecord): StoredProfileRecord => structuredClone(p);

  const projectUser = (
    user: StoredUserRecord,
    select?: Record<string, boolean>,
  ): Record<string, unknown> => {
    if (!select) {
      return cloneUser(user) as unknown as Record<string, unknown>;
    }
    const result: Record<string, unknown> = {};
    for (const [key, enabled] of Object.entries(select)) {
      if (enabled && key in user) {
        result[key] = structuredClone(user[key as keyof StoredUserRecord]);
      }
    }
    return result;
  };

  const userDelegate = {
    async findUnique(args: {
      where: { id?: string; email?: string };
      select?: Record<string, boolean>;
    }) {
      const target = users.find((u) => {
        if (args.where.id !== undefined) return u.id === args.where.id;
        if (args.where.email !== undefined) return u.email === args.where.email;
        return false;
      });
      if (!target) return null;
      return projectUser(target, args.select);
    },

    async create(args: {
      data: { email: string; passwordHash: string; fullName?: string | null };
      select?: Record<string, boolean>;
    }) {
      if (users.some((u) => u.email === args.data.email)) {
        const err = new Error('Unique constraint failed on the fields: (`email`)') as Error & {
          code: string;
        };
        err.code = 'P2002';
        throw err;
      }

      const now = new Date();
      const record: StoredUserRecord = {
        id: nextId('user'),
        email: args.data.email,
        passwordHash: args.data.passwordHash,
        fullName: args.data.fullName ?? null,
        createdAt: now,
        updatedAt: now,
      };
      users.push(record);
      return projectUser(record, args.select);
    },
  };

  const buildRelations = (
    profileId: string,
    data: Partial<ExtractedProfileInput>,
  ) => ({
    profileLinks: (data.profileLinks ?? []).map((l) => ({
      id: nextId('link'),
      profileId,
      platform: l.platform,
      label: l.label ?? null,
      url: l.url,
    })),
    educations: (data.educations ?? []).map((e) => ({
      id: nextId('edu'),
      profileId,
      institution: e.institution,
      degree: e.degree,
      fieldOfStudy: e.fieldOfStudy,
      startDate: e.startDate ?? null,
      endDate: e.endDate ?? null,
      description: e.description ?? null,
    })),
    skills: (data.skills ?? []).map((s) => ({
      id: nextId('skill'),
      profileId,
      name: s.name,
      category: s.category ?? null,
      evidenceType: s.evidenceType ?? null,
    })),
    projects: (data.projects ?? []).map((pr) => ({
      id: nextId('proj'),
      profileId,
      title: pr.title,
      description: pr.description,
      technologies: [...pr.technologies],
      url: pr.url ?? null,
      startDate: pr.startDate ?? null,
      endDate: pr.endDate ?? null,
      status: pr.status ?? null,
    })),
    experiences: (data.experiences ?? []).map((ex) => ({
      id: nextId('exp'),
      profileId,
      organization: ex.organization,
      role: ex.role,
      description: ex.description,
      startDate: ex.startDate ?? null,
      endDate: ex.endDate ?? null,
    })),
    achievements: (data.achievements ?? []).map((ac) => ({
      id: nextId('ach'),
      profileId,
      title: ac.title,
      description: ac.description ?? null,
    })),
    interests: (data.interests ?? []).map((i) => ({
      id: nextId('int'),
      profileId,
      name: i.name,
    })),
    researchWorks: (data.researchWorks ?? []).map((rw) => ({
      id: nextId('res'),
      profileId,
      title: rw.title,
      type: rw.type ?? null,
      domain: rw.domain ?? null,
      status: rw.status ?? null,
      startDate: rw.startDate ?? null,
      endDate: rw.endDate ?? null,
      description: rw.description,
    })),
    leadershipRoles: (data.leadershipRoles ?? []).map((lr) => ({
      id: nextId('lead'),
      profileId,
      organization: lr.organization,
      role: lr.role,
      kind: lr.kind,
      location: lr.location ?? null,
      startDate: lr.startDate ?? null,
      endDate: lr.endDate ?? null,
      description: lr.description,
    })),
    extracurriculars: (data.extracurriculars ?? []).map((ec) => ({
      id: nextId('extra'),
      profileId,
      title: ec.title,
      category: ec.category ?? null,
      description: ec.description,
      startDate: ec.startDate ?? null,
      endDate: ec.endDate ?? null,
    })),
    competitiveProfiles: (data.competitiveProfiles ?? []).map((cp) => ({
      id: nextId('cp'),
      profileId,
      platform: cp.platform,
      handle: cp.handle ?? null,
      profileUrl: cp.profileUrl ?? null,
      problemsSolved: cp.problemsSolved ?? null,
      rating: cp.rating ?? null,
      details: cp.details ?? null,
    })),
  });

  type ProfileWriteShape = {
    userId?: string;
    fullName?: string | null;
    email?: string | null;
    phone?: string | null;
    location?: string | null;
    headline?: string | null;
    summary?: string | null;
    contentDigest?: string | null;
    profileLinks?: { create?: ExtractedProfileInput['profileLinks'] };
    educations?: { create?: ExtractedProfileInput['educations'] };
    skills?: { create?: ExtractedProfileInput['skills'] };
    projects?: { create?: ExtractedProfileInput['projects'] };
    experiences?: { create?: ExtractedProfileInput['experiences'] };
    achievements?: { create?: ExtractedProfileInput['achievements'] };
    interests?: { create?: ExtractedProfileInput['interests'] };
    researchWorks?: { create?: ExtractedProfileInput['researchWorks'] };
    leadershipRoles?: { create?: ExtractedProfileInput['leadershipRoles'] };
    extracurriculars?: { create?: ExtractedProfileInput['extracurriculars'] };
    competitiveProfiles?: { create?: ExtractedProfileInput['competitiveProfiles'] };
  };

  const projectProfile = (
    profile: StoredProfileRecord,
    args?: { select?: Record<string, unknown> },
  ) => {
    if (args?.select && 'skills' in args.select) {
      return {
        id: profile.id,
        skills: [...profile.skills].sort((a, b) => a.name.localeCompare(b.name)),
      };
    }
    if (args?.select && 'id' in args.select && Object.keys(args.select).length === 1) {
      return { id: profile.id };
    }
    return cloneProfile(profile);
  };

  const profileDelegate = {
    async findUnique(args: {
      where: { id?: string; userId?: string };
      select?: Record<string, unknown>;
    }) {
      const match = profiles.find((p) => {
        if (args.where.userId !== undefined) return p.userId === args.where.userId;
        if (args.where.id !== undefined) return p.id === args.where.id;
        return false;
      });
      if (!match) return null;
      return projectProfile(match, args);
    },

    async findFirst(args?: { select?: Record<string, unknown> }) {
      const first = profiles[0];
      if (!first) return null;
      return projectProfile(first, args);
    },

    async create(args: { data: Record<string, unknown> }) {
      const now = new Date();
      const profileId = nextId('prof');
      const data = args.data as ProfileWriteShape;

      if (!data.userId) {
        throw new Error('Profile.userId is required');
      }
      if (profiles.some((p) => p.userId === data.userId)) {
        const err = new Error('Unique constraint failed on the fields: (`userId`)') as Error & {
          code: string;
        };
        err.code = 'P2002';
        throw err;
      }

      const rels = buildRelations(profileId, {
        profileLinks: data.profileLinks?.create,
        educations: data.educations?.create,
        skills: data.skills?.create,
        projects: data.projects?.create,
        experiences: data.experiences?.create,
        achievements: data.achievements?.create,
        interests: data.interests?.create,
        researchWorks: data.researchWorks?.create,
        leadershipRoles: data.leadershipRoles?.create,
        extracurriculars: data.extracurriculars?.create,
        competitiveProfiles: data.competitiveProfiles?.create,
      });

      const record: StoredProfileRecord = {
        id: profileId,
        userId: data.userId,
        fullName: data.fullName ?? null,
        email: data.email ?? null,
        phone: data.phone ?? null,
        location: data.location ?? null,
        headline: data.headline ?? null,
        summary: data.summary ?? null,
        contentDigest: data.contentDigest ?? null,
        createdAt: now,
        updatedAt: now,
        preference: null,
        ...rels,
      };

      profiles.push(record);
      return cloneProfile(record);
    },

    async update(args: { where: { id: string }; data: Record<string, unknown> }) {
      const target = profiles.find((p) => p.id === args.where.id);
      if (!target) {
        throw new Error(`Profile ${args.where.id} not found`);
      }

      const data = args.data as ProfileWriteShape;

      if ('fullName' in data) target.fullName = data.fullName ?? null;
      if ('email' in data) target.email = data.email ?? null;
      if ('phone' in data) target.phone = data.phone ?? null;
      if ('location' in data) target.location = data.location ?? null;
      if ('headline' in data) target.headline = data.headline ?? null;
      if ('summary' in data) target.summary = data.summary ?? null;
      if ('contentDigest' in data) target.contentDigest = data.contentDigest ?? null;

      const rels = buildRelations(target.id, {
        profileLinks: data.profileLinks?.create,
        educations: data.educations?.create,
        skills: data.skills?.create,
        projects: data.projects?.create,
        experiences: data.experiences?.create,
        achievements: data.achievements?.create,
        interests: data.interests?.create,
        researchWorks: data.researchWorks?.create,
        leadershipRoles: data.leadershipRoles?.create,
        extracurriculars: data.extracurriculars?.create,
        competitiveProfiles: data.competitiveProfiles?.create,
      });

      if (data.profileLinks) target.profileLinks = rels.profileLinks;
      if (data.educations) target.educations = rels.educations;
      if (data.skills) target.skills = rels.skills;
      if (data.projects) target.projects = rels.projects;
      if (data.experiences) target.experiences = rels.experiences;
      if (data.achievements) target.achievements = rels.achievements;
      if (data.interests) target.interests = rels.interests;
      if (data.researchWorks) target.researchWorks = rels.researchWorks;
      if (data.leadershipRoles) target.leadershipRoles = rels.leadershipRoles;
      if (data.extracurriculars) target.extracurriculars = rels.extracurriculars;
      if (data.competitiveProfiles) target.competitiveProfiles = rels.competitiveProfiles;

      target.updatedAt = new Date();
      return cloneProfile(target);
    },
  };

  const sourceDefinitionDelegate = {
    async upsert(args: {
      where: { sourceKey: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) {
      const existing = sources.find((s) => s.sourceKey === args.where.sourceKey);
      const now = new Date();
      if (existing) {
        Object.assign(existing, {
          name: (args.update.name as string) ?? existing.name,
          provider: (args.update.provider as string) ?? existing.provider,
          baseUrl: 'baseUrl' in args.update ? (args.update.baseUrl as string | null) : existing.baseUrl,
          boardUrl:
            'boardUrl' in args.update ? (args.update.boardUrl as string | null) : existing.boardUrl,
          enabled: 'enabled' in args.update ? Boolean(args.update.enabled) : existing.enabled,
          pollIntervalMinutes:
            'pollIntervalMinutes' in args.update
              ? Number(args.update.pollIntervalMinutes)
              : existing.pollIntervalMinutes,
          config: 'config' in args.update ? normalizeDbJson(args.update.config) : existing.config,
          updatedAt: now,
        });
        return structuredClone(existing);
      }

      const record: StoredSourceDefinitionRecord = {
        id: nextId('src'),
        sourceKey: String(args.create.sourceKey),
        name: String(args.create.name),
        provider: String(args.create.provider),
        baseUrl: (args.create.baseUrl as string | null) ?? null,
        boardUrl: (args.create.boardUrl as string | null) ?? null,
        enabled: args.create.enabled !== undefined ? Boolean(args.create.enabled) : true,
        pollIntervalMinutes: Number(args.create.pollIntervalMinutes ?? 360),
        config: normalizeDbJson(args.create.config),
        lastAttemptedRunAt: null,
        lastSuccessfulRunAt: null,
        consecutiveFailures: 0,
        lastErrorSummary: null,
        createdAt: now,
        updatedAt: now,
      };
      sources.push(record);
      return structuredClone(record);
    },

    async findUnique(args: { where: { id?: string; sourceKey?: string }; select?: Record<string, boolean> }) {
      const match = sources.find((s) =>
        args.where.id !== undefined ? s.id === args.where.id : s.sourceKey === args.where.sourceKey,
      );
      if (!match) return null;
      if (!args.select) return structuredClone(match);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (v) out[k] = structuredClone(match[k as keyof StoredSourceDefinitionRecord]);
      }
      return out;
    },

    async findMany(args?: {
      where?: {
        enabled?: boolean;
        provider?: string;
        id?: string | { in?: string[] };
      };
      select?: Record<string, boolean>;
      orderBy?:
        | { sourceKey?: 'asc' | 'desc'; id?: 'asc' | 'desc' }
        | Array<{ sourceKey?: 'asc' | 'desc'; id?: 'asc' | 'desc' }>;
      skip?: number;
      take?: number;
    }) {
      const filtered = sources.filter((s) => {
        const where = args?.where;
        if (!where) return true;
        if (where.enabled !== undefined && s.enabled !== where.enabled) return false;
        if (where.provider !== undefined && s.provider !== where.provider) return false;
        if (where.id !== undefined) {
          if (typeof where.id === 'string') {
            if (s.id !== where.id) return false;
          } else if (Array.isArray(where.id.in)) {
            if (!where.id.in.includes(s.id)) return false;
          }
        }
        return true;
      });

      const orderList = Array.isArray(args?.orderBy)
        ? args.orderBy
        : args?.orderBy
          ? [args.orderBy]
          : [];
      filtered.sort((a, b) => {
        for (const clause of orderList) {
          if (clause.sourceKey) {
            const cmp = a.sourceKey.localeCompare(b.sourceKey);
            if (cmp !== 0) return clause.sourceKey === 'desc' ? -cmp : cmp;
          }
          if (clause.id) {
            const cmp = a.id.localeCompare(b.id);
            if (cmp !== 0) return clause.id === 'desc' ? -cmp : cmp;
          }
        }
        return 0;
      });

      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      const sliced = filtered.slice(skip, skip + take);

      return sliced.map((s) => {
        if (!args?.select) return structuredClone(s);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args.select)) {
          if (v) out[k] = structuredClone(s[k as keyof StoredSourceDefinitionRecord]);
        }
        return out;
      });
    },

    async count(args?: {
      where?: {
        enabled?: boolean;
        provider?: string;
        id?: string | { in?: string[] };
      };
    }) {
      return sources.filter((s) => {
        const where = args?.where;
        if (!where) return true;
        if (where.enabled !== undefined && s.enabled !== where.enabled) return false;
        if (where.provider !== undefined && s.provider !== where.provider) return false;
        if (where.id !== undefined) {
          if (typeof where.id === 'string') {
            if (s.id !== where.id) return false;
          } else if (Array.isArray(where.id.in)) {
            if (!where.id.in.includes(s.id)) return false;
          }
        }
        return true;
      }).length;
    },

    async update(args: { where: { id: string }; data: Record<string, unknown> }) {
      const target = sources.find((s) => s.id === args.where.id);
      if (!target) throw new Error(`SourceDefinition ${args.where.id} not found`);
      Object.assign(target, args.data, { updatedAt: new Date() });
      return structuredClone(target);
    },
  };

  const matchesDateFilter = (
    val: Date | null,
    filter: null | { not?: null | Date; gte?: Date; lte?: Date; gt?: Date; lt?: Date },
  ): boolean => {
    if (filter === null) {
      return val === null;
    }
    if (filter.not === null && val === null) {
      return false;
    }
    if (!val) {
      return false;
    }
    if (filter.gte && val.getTime() < filter.gte.getTime()) return false;
    if (filter.lte && val.getTime() > filter.lte.getTime()) return false;
    if (filter.gt && val.getTime() <= filter.gt.getTime()) return false;
    if (filter.lt && val.getTime() >= filter.lt.getTime()) return false;
    return true;
  };

  type IngestionRunWhereInput = {
    id?: string | { in?: string[] };
    sourceId?: string | { in?: string[] };
    status?: string;
    leaseToken?: string | null;
    startedAt?: null | { not?: null | Date; gte?: Date; lte?: Date; gt?: Date; lt?: Date };
    leaseExpiresAt?: null | { not?: null | Date; gte?: Date; lte?: Date; gt?: Date; lt?: Date };
    OR?: IngestionRunWhereInput[];
    AND?: IngestionRunWhereInput[];
  };

  const matchesIngestionRunWhere = (
    r: StoredIngestionRunRecord,
    where?: IngestionRunWhereInput,
  ): boolean => {
    if (!where) return true;
    if (where.id !== undefined) {
      if (typeof where.id === 'string') {
        if (r.id !== where.id) return false;
      } else if (Array.isArray(where.id.in)) {
        if (!where.id.in.includes(r.id)) return false;
      }
    }
    if (where.sourceId !== undefined) {
      if (typeof where.sourceId === 'string') {
        if (r.sourceId !== where.sourceId) return false;
      } else if (Array.isArray(where.sourceId.in)) {
        if (!where.sourceId.in.includes(r.sourceId)) return false;
      }
    }
    if (where.status !== undefined && r.status !== where.status) return false;
    if (where.leaseToken !== undefined && r.leaseToken !== where.leaseToken) return false;
    if (where.startedAt !== undefined && !matchesDateFilter(r.startedAt, where.startedAt)) {
      return false;
    }
    if (
      where.leaseExpiresAt !== undefined &&
      !matchesDateFilter(r.leaseExpiresAt, where.leaseExpiresAt)
    ) {
      return false;
    }
    if (Array.isArray(where.AND) && !where.AND.every((sub) => matchesIngestionRunWhere(r, sub))) {
      return false;
    }
    if (Array.isArray(where.OR) && !where.OR.some((sub) => matchesIngestionRunWhere(r, sub))) {
      return false;
    }
    return true;
  };

  const ingestionRunDelegate = {
    async create(args: { data: Record<string, unknown> }) {
      const wallMs = Date.now();
      const createdAtMs = Math.max(wallMs, lastRunCreatedAtMs + 1);
      lastRunCreatedAtMs = createdAtMs;
      const now = new Date(createdAtMs);
      const record: StoredIngestionRunRecord = {
        id: nextId('run'),
        sourceId: String(args.data.sourceId),
        startedAt: (args.data.startedAt as Date) ?? now,
        finishedAt: (args.data.finishedAt as Date | null) ?? null,
        durationMs: (args.data.durationMs as number | null) ?? null,
        status: String(args.data.status ?? 'RUNNING'),
        completedCompletely: Boolean(args.data.completedCompletely ?? false),
        fetchedCount: Number(args.data.fetchedCount ?? 0),
        createdCount: Number(args.data.createdCount ?? 0),
        updatedCount: Number(args.data.updatedCount ?? 0),
        skippedCount: Number(args.data.skippedCount ?? 0),
        failedCount: Number(args.data.failedCount ?? 0),
        invalidCount: Number(args.data.invalidCount ?? 0),
        errorCode: (args.data.errorCode as string | null) ?? null,
        errorSummary: (args.data.errorSummary as string | null) ?? null,
        leaseOwnerId: (args.data.leaseOwnerId as string | null) ?? null,
        leaseToken: (args.data.leaseToken as string | null) ?? null,
        lastHeartbeatAt: (args.data.lastHeartbeatAt as Date | null) ?? null,
        leaseExpiresAt: (args.data.leaseExpiresAt as Date | null) ?? null,
        recoveredAt: (args.data.recoveredAt as Date | null) ?? null,
        recoveryReason: (args.data.recoveryReason as string | null) ?? null,
        createdAt: now,
        updatedAt: now,
      };
      ingestionRuns.push(record);
      return structuredClone(record);
    },

    async findUnique(args: { where: { id: string }; select?: Record<string, boolean> }) {
      const match = ingestionRuns.find((r) => r.id === args.where.id);
      if (!match) return null;
      if (!args.select) return structuredClone(match);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (v) out[k] = structuredClone(match[k as keyof StoredIngestionRunRecord]);
      }
      return out;
    },

    async findFirst(args?: {
      where?: IngestionRunWhereInput;
      orderBy?:
        | Record<string, 'asc' | 'desc'>
        | Array<Record<string, 'asc' | 'desc'>>;
    }) {
      const list = await ingestionRunDelegate.findMany({
        where: args?.where,
        orderBy: args?.orderBy,
        take: 1,
      });
      return list[0] ?? null;
    },

    async findMany(args?: {
      where?: IngestionRunWhereInput;
      include?: { source?: { select?: Record<string, boolean> } | boolean };
      orderBy?:
        | Record<string, 'asc' | 'desc'>
        | Array<Record<string, 'asc' | 'desc'>>;
      skip?: number;
      take?: number;
    }) {
      const filtered = ingestionRuns.filter((r) => matchesIngestionRunWhere(r, args?.where));

      const orderClauses = Array.isArray(args?.orderBy)
        ? args.orderBy
        : args?.orderBy
          ? [args.orderBy]
          : [{ startedAt: 'desc' as const }];

      filtered.sort((a, b) => {
        for (const clause of orderClauses) {
          for (const [field, dir] of Object.entries(clause)) {
            const av = a[field as keyof StoredIngestionRunRecord];
            const bv = b[field as keyof StoredIngestionRunRecord];
            let cmp = 0;
            if (av instanceof Date && bv instanceof Date) {
              cmp = av.getTime() - bv.getTime();
            } else if (typeof av === 'string' && typeof bv === 'string') {
              cmp = av.localeCompare(bv);
            }
            if (cmp !== 0) {
              return dir === 'desc' ? -cmp : cmp;
            }
          }
        }
        return 0;
      });

      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      return filtered.slice(skip, skip + take).map((r) => {
        const base = structuredClone(r);
        if (!args?.include?.source) {
          return base;
        }
        const src = sources.find((s) => s.id === r.sourceId);
        if (!src) {
          return { ...base, source: null };
        }
        if (typeof args.include.source === 'object' && args.include.source.select) {
          const selected: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(args.include.source.select)) {
            if (v) selected[k] = structuredClone(src[k as keyof StoredSourceDefinitionRecord]);
          }
          return { ...base, source: selected };
        }
        return { ...base, source: structuredClone(src) };
      });
    },

    async count(args?: {
      where?: IngestionRunWhereInput;
    }) {
      return ingestionRuns.filter((r) => matchesIngestionRunWhere(r, args?.where)).length;
    },

    async update(args: { where: IngestionRunWhereInput & { id: string }; data: Record<string, unknown> }) {
      const target = ingestionRuns.find((r) => matchesIngestionRunWhere(r, args.where));
      if (!target) {
        const err = new Error(`IngestionRun ${args.where.id} not found or fence mismatched`) as Error & {
          code: string;
        };
        err.code = 'P2025';
        throw err;
      }
      Object.assign(target, args.data, { updatedAt: new Date() });
      return structuredClone(target);
    },

    async updateMany(args?: {
      where?: IngestionRunWhereInput;
      data?: Record<string, unknown>;
    }) {
      let count = 0;
      const now = new Date();
      for (const r of ingestionRuns) {
        if (!matchesIngestionRunWhere(r, args?.where)) continue;
        if (args?.data) {
          Object.assign(r, args.data, { updatedAt: now });
        }
        count += 1;
      }
      return { count };
    },

    async deleteMany(args?: {
      where?: IngestionRunWhereInput;
    }) {
      const before = ingestionRuns.length;
      for (let i = ingestionRuns.length - 1; i >= 0; i -= 1) {
        const r = ingestionRuns[i]!;
        if (matchesIngestionRunWhere(r, args?.where)) {
          ingestionRuns.splice(i, 1);
        }
      }
      return { count: before - ingestionRuns.length };
    },
  };

  const hydrateOpportunity = (opp: StoredOpportunityRecord) => {
    const skills = opportunitySkills
      .filter((s) => s.opportunityId === opp.id)
      .sort((a, b) => a.normalizedName.localeCompare(b.normalizedName))
      .map((s) => structuredClone(s));

    const sourceRecords = opportunitySourceRecords
      .filter((sr) => sr.opportunityId === opp.id)
      .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
      .map((sr) => {
        const src = sources.find((s) => s.id === sr.sourceId);
        return {
          ...structuredClone(sr),
          source: src
            ? {
                id: src.id,
                sourceKey: src.sourceKey,
                name: src.name,
                provider: src.provider,
              }
            : null,
        };
      });

    return {
      ...structuredClone(opp),
      skills,
      sourceRecords,
    };
  };

  const addSkillsForOpportunity = (
    opportunityId: string,
    items: Array<{ name: string; normalizedName: string }>,
  ) => {
    const now = new Date();
    for (const item of items) {
      if (
        opportunitySkills.some(
          (s) => s.opportunityId === opportunityId && s.normalizedName === item.normalizedName,
        )
      ) {
        throw makeP2002('opportunityId, normalizedName');
      }
      opportunitySkills.push({
        id: nextId('oskill'),
        opportunityId,
        name: item.name,
        normalizedName: item.normalizedName,
        createdAt: now,
      });
    }
  };

  const addSourceRecordForOpportunity = (
    opportunityId: string,
    srData: Record<string, unknown>,
  ) => {
    const sourceId = String(srData.sourceId);
    const externalId = String(srData.externalId);
    if (
      opportunitySourceRecords.some(
        (sr) => sr.sourceId === sourceId && sr.externalId === externalId,
      )
    ) {
      throw makeP2002('sourceId, externalId');
    }
    const now = new Date();
    opportunitySourceRecords.push({
      id: nextId('osr'),
      opportunityId,
      sourceId,
      externalId,
      sourceTitle: String(srData.sourceTitle),
      sourceUrl: String(srData.sourceUrl),
      sourcePublishedAt: (srData.sourcePublishedAt as Date | null) ?? null,
      sourceUpdatedAt: (srData.sourceUpdatedAt as Date | null) ?? null,
      rawPayload: normalizeDbJson(srData.rawPayload),
      rawChecksum: (srData.rawChecksum as string | null) ?? null,
      availability: String(srData.availability ?? 'ACTIVE'),
      consecutiveMissingRuns: Number(srData.consecutiveMissingRuns ?? 0),
      firstSeenAt: (srData.firstSeenAt as Date) ?? now,
      lastSeenAt: (srData.lastSeenAt as Date) ?? now,
      createdAt: now,
      updatedAt: now,
    });
  };

  const matchesScalarFilter = (value: unknown, filter: unknown): boolean => {
    if (filter === undefined) return true;
    if (filter === null || typeof filter !== 'object' || filter instanceof Date) {
      return value === filter;
    }
    const obj = filter as {
      in?: unknown[];
      not?: unknown;
      gte?: number | Date;
      lte?: number | Date;
      contains?: string;
    };
    if ('in' in obj && Array.isArray(obj.in)) {
      if (!obj.in.includes(value)) return false;
    }
    if ('not' in obj) {
      if (value === obj.not) return false;
    }
    if ('gte' in obj && obj.gte !== undefined) {
      if (value === null || value === undefined || (value as number) < (obj.gte as number)) {
        return false;
      }
    }
    if ('lte' in obj && obj.lte !== undefined) {
      if (value === null || value === undefined || (value as number) > (obj.lte as number)) {
        return false;
      }
    }
    if ('contains' in obj && typeof obj.contains === 'string') {
      if (
        typeof value !== 'string' ||
        !value.toLowerCase().includes(obj.contains.toLowerCase())
      ) {
        return false;
      }
    }
    return true;
  };

  const matchesOpportunityMatchWhere = (
    match: StoredOpportunityMatchRecord,
    where?: Record<string, unknown>,
  ): boolean => {
    if (!where) return true;
    if (where.id !== undefined && !matchesScalarFilter(match.id, where.id)) return false;
    if (where.profileId !== undefined && !matchesScalarFilter(match.profileId, where.profileId)) {
      return false;
    }
    if (
      where.opportunityId !== undefined &&
      !matchesScalarFilter(match.opportunityId, where.opportunityId)
    ) {
      return false;
    }
    if (
      where.eligibilityStatus !== undefined &&
      !matchesScalarFilter(match.eligibilityStatus, where.eligibilityStatus)
    ) {
      return false;
    }
    if (
      where.confidence !== undefined &&
      !matchesScalarFilter(match.confidence, where.confidence)
    ) {
      return false;
    }
    if (
      where.overallScore !== undefined &&
      !matchesScalarFilter(match.overallScore, where.overallScore)
    ) {
      return false;
    }
    if (where.profile && typeof where.profile === 'object') {
      const profileWhere = where.profile as { userId?: string };
      const ownerProfile = profiles.find((p) => p.id === match.profileId);
      if (!ownerProfile) return false;
      if (profileWhere.userId !== undefined && ownerProfile.userId !== profileWhere.userId) {
        return false;
      }
    }
    if (where.opportunity && typeof where.opportunity === 'object') {
      const opp = opportunities.find((o) => o.id === match.opportunityId);
      if (!opp || !matchesOpportunityWhere(opp, where.opportunity as Record<string, unknown>)) {
        return false;
      }
    }
    return true;
  };

  const matchesOpportunityWhere = (
    opp: StoredOpportunityRecord,
    where?: Record<string, unknown>,
  ): boolean => {
    if (!where) return true;
    if (where.id !== undefined && !matchesScalarFilter(opp.id, where.id)) return false;
    if (where.category !== undefined && !matchesScalarFilter(opp.category, where.category)) {
      return false;
    }
    if (
      where.countryCode !== undefined &&
      !matchesScalarFilter(opp.countryCode, where.countryCode)
    ) {
      return false;
    }
    if (where.workMode !== undefined && !matchesScalarFilter(opp.workMode, where.workMode)) {
      return false;
    }
    if (where.status !== undefined && !matchesScalarFilter(opp.status, where.status)) {
      return false;
    }
    if (where.matches && typeof where.matches === 'object') {
      const mFilter = where.matches as { some?: Record<string, unknown> };
      if (mFilter.some) {
        const hasMatch = opportunityMatches.some(
          (m) => m.opportunityId === opp.id && matchesOpportunityMatchWhere(m, mFilter.some),
        );
        if (!hasMatch) return false;
      }
    }
    if (
      where.applicationDeadline &&
      typeof where.applicationDeadline === 'object' &&
      where.applicationDeadline !== null
    ) {
      const dlFilter = where.applicationDeadline as { not?: null; gt?: Date; lte?: Date };
      if (dlFilter.not === null && opp.applicationDeadline === null) return false;
      if (
        dlFilter.gt &&
        (opp.applicationDeadline === null || opp.applicationDeadline <= dlFilter.gt)
      ) {
        return false;
      }
      if (
        dlFilter.lte &&
        (opp.applicationDeadline === null || opp.applicationDeadline > dlFilter.lte)
      ) {
        return false;
      }
    }
    if (Array.isArray(where.OR)) {
      const orMatched = (where.OR as Array<Record<string, unknown>>).some((clause) => {
        if (clause.title && typeof clause.title === 'object') {
          const titleFilter = clause.title as { contains?: string };
          if (titleFilter.contains) {
            return opp.title.toLowerCase().includes(titleFilter.contains.toLowerCase());
          }
        }
        if (clause.organization && typeof clause.organization === 'object') {
          const orgFilter = clause.organization as { contains?: string };
          if (orgFilter.contains) {
            return (opp.organization ?? '')
              .toLowerCase()
              .includes(orgFilter.contains.toLowerCase());
          }
        }
        return matchesOpportunityWhere(opp, clause);
      });
      if (!orMatched) return false;
    }
    return true;
  };

  const opportunityDelegate = {
    async findUnique(args: { where: { id?: string; dedupeKey?: string }; include?: unknown }) {
      const match = opportunities.find((o) =>
        args.where.id !== undefined ? o.id === args.where.id : o.dedupeKey === args.where.dedupeKey,
      );
      if (!match) return null;
      return hydrateOpportunity(match);
    },

    async findMany(args?: {
      where?: Record<string, unknown>;
      orderBy?: Array<Record<string, unknown>> | Record<string, unknown>;
      skip?: number;
      take?: number;
    }) {
      const orderList = Array.isArray(args?.orderBy)
        ? args.orderBy
        : args?.orderBy
          ? [args.orderBy]
          : [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { firstDiscoveredAt: 'desc' }];

      const compareNullsAware = (
        av: Date | string | null,
        bv: Date | string | null,
        spec: unknown,
      ): number => {
        const dir =
          typeof spec === 'string'
            ? spec
            : ((spec as { sort?: 'asc' | 'desc' } | undefined)?.sort ?? 'asc');
        const nulls =
          typeof spec === 'object' && spec !== null
            ? (spec as { nulls?: 'first' | 'last' }).nulls
            : undefined;
        if (av === null && bv === null) return 0;
        if (av === null) return nulls === 'first' ? -1 : 1;
        if (bv === null) return nulls === 'first' ? 1 : -1;
        const cmp =
          av instanceof Date && bv instanceof Date
            ? av.getTime() - bv.getTime()
            : String(av).localeCompare(String(bv));
        return dir === 'desc' ? -cmp : cmp;
      };

      const filtered = opportunities
        .filter((o) => matchesOpportunityWhere(o, args?.where))
        .sort((a, b) => {
          for (const entry of orderList) {
            for (const [key, spec] of Object.entries(entry)) {
              const cmp = compareNullsAware(
                (a[key as keyof StoredOpportunityRecord] as Date | string | null) ?? null,
                (b[key as keyof StoredOpportunityRecord] as Date | string | null) ?? null,
                spec,
              );
              if (cmp !== 0) return cmp;
            }
          }
          return a.id.localeCompare(b.id);
        });
      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      return filtered.slice(skip, skip + take).map(hydrateOpportunity);
    },

    async count(args?: { where?: Record<string, unknown> }) {
      return opportunities.filter((o) => matchesOpportunityWhere(o, args?.where)).length;
    },

    async create(args: { data: Record<string, unknown> }) {
      const dedupeKey = String(args.data.dedupeKey);
      if (opportunities.some((o) => o.dedupeKey === dedupeKey)) {
        throw makeP2002('dedupeKey');
      }
      const now = new Date();
      const id = nextId('opp');
      const record: StoredOpportunityRecord = {
        id,
        dedupeKey,
        title: String(args.data.title),
        organization: (args.data.organization as string | null) ?? null,
        category: String(args.data.category ?? 'UNKNOWN'),
        description: String(args.data.description),
        applicationUrl: String(args.data.applicationUrl),
        canonicalApplicationUrl: String(args.data.canonicalApplicationUrl),
        countryCode: String(args.data.countryCode ?? 'UNKNOWN'),
        location: (args.data.location as string | null) ?? null,
        workMode: String(args.data.workMode ?? 'UNKNOWN'),
        employmentType: (args.data.employmentType as string | null) ?? null,
        eligibilityCriteria: (args.data.eligibilityCriteria as string | null) ?? null,
        degreeRequirements: [...((args.data.degreeRequirements as string[]) ?? [])],
        graduationYears: [...((args.data.graduationYears as number[]) ?? [])],
        applicationDeadline: (args.data.applicationDeadline as Date | null) ?? null,
        sourceDeadlineText: (args.data.sourceDeadlineText as string | null) ?? null,
        publishedAt: (args.data.publishedAt as Date | null) ?? null,
        firstDiscoveredAt: (args.data.firstDiscoveredAt as Date) ?? now,
        lastVerifiedAt: (args.data.lastVerifiedAt as Date | null) ?? null,
        status: String(args.data.status ?? 'OPEN'),
        statusReason: (args.data.statusReason as string | null) ?? null,
        contentDigest: (args.data.contentDigest as string | null) ?? null,
        createdAt: now,
        updatedAt: now,
      };
      opportunities.push(record);

      const skillsCreate = (args.data.skills as { create?: Array<{ name: string; normalizedName: string }> })?.create;
      if (skillsCreate) {
        addSkillsForOpportunity(id, skillsCreate);
      }

      const srCreate = (args.data.sourceRecords as { create?: Record<string, unknown> })?.create;
      if (srCreate) {
        addSourceRecordForOpportunity(id, srCreate);
      }

      return hydrateOpportunity(record);
    },

    async update(args: { where: { id: string }; data: Record<string, unknown> }) {
      const target = opportunities.find((o) => o.id === args.where.id);
      if (!target) throw new Error(`Opportunity ${args.where.id} not found`);

      const scalarFields = [
        'title',
        'organization',
        'category',
        'description',
        'applicationUrl',
        'canonicalApplicationUrl',
        'countryCode',
        'location',
        'workMode',
        'employmentType',
        'eligibilityCriteria',
        'degreeRequirements',
        'graduationYears',
        'applicationDeadline',
        'sourceDeadlineText',
        'publishedAt',
        'lastVerifiedAt',
        'status',
        'statusReason',
        'contentDigest',
      ] as const;

      for (const field of scalarFields) {
        if (field in args.data && args.data[field] !== undefined) {
          (target as unknown as Record<string, unknown>)[field] = structuredClone(args.data[field]);
        }
      }
      target.updatedAt = new Date();

      const skillsOp = args.data.skills as {
        deleteMany?: Record<string, unknown>;
        create?: Array<{ name: string; normalizedName: string }>;
      } | undefined;

      if (skillsOp?.deleteMany) {
        for (let i = opportunitySkills.length - 1; i >= 0; i -= 1) {
          if (opportunitySkills[i]?.opportunityId === target.id) {
            opportunitySkills.splice(i, 1);
          }
        }
      }
      if (skillsOp?.create) {
        addSkillsForOpportunity(target.id, skillsOp.create);
      }

      const srOp = args.data.sourceRecords as {
        update?: { where: { id: string }; data: Record<string, unknown> };
        create?: Record<string, unknown>;
      } | undefined;
      if (srOp?.update) {
        const srTarget = opportunitySourceRecords.find((sr) => sr.id === srOp.update?.where.id);
        if (srTarget) {
          Object.assign(srTarget, {
            ...srOp.update.data,
            rawPayload:
              'rawPayload' in srOp.update.data
                ? normalizeDbJson(srOp.update.data.rawPayload)
                : srTarget.rawPayload,
            updatedAt: new Date(),
          });
        }
      }
      if (srOp?.create) {
        addSourceRecordForOpportunity(target.id, srOp.create);
      }

      return hydrateOpportunity(target);
    },

    async updateMany(args: { where?: Record<string, unknown>; data: Record<string, unknown> }) {
      let count = 0;
      for (const opp of opportunities) {
        if (matchesOpportunityWhere(opp, args.where)) {
          Object.assign(opp, args.data, { updatedAt: new Date() });
          count += 1;
        }
      }
      return { count };
    },
  };

  const opportunitySourceRecordDelegate = {
    async findUnique(args: {
      where: { sourceId_externalId?: { sourceId: string; externalId: string } };
      include?: { opportunity?: boolean | { select?: Record<string, boolean> } };
    }) {
      const key = args.where.sourceId_externalId;
      if (!key) return null;
      const match = opportunitySourceRecords.find(
        (sr) => sr.sourceId === key.sourceId && sr.externalId === key.externalId,
      );
      if (!match) return null;
      const opp = opportunities.find((o) => o.id === match.opportunityId) ?? null;
      return {
        ...structuredClone(match),
        ...(args.include?.opportunity ? { opportunity: opp ? structuredClone(opp) : null } : {}),
      };
    },

    async findMany(args?: { where?: { sourceId?: string; availability?: string } }) {
      return opportunitySourceRecords
        .filter((sr) => {
          if (args?.where?.sourceId && sr.sourceId !== args.where.sourceId) return false;
          if (args?.where?.availability && sr.availability !== args.where.availability) return false;
          return true;
        })
        .map((sr) => structuredClone(sr));
    },

    async update(args: { where: { id: string }; data: Record<string, unknown> }) {
      const target = opportunitySourceRecords.find((sr) => sr.id === args.where.id);
      if (!target) throw new Error(`OpportunitySourceRecord ${args.where.id} not found`);
      Object.assign(target, args.data, { updatedAt: new Date() });
      return structuredClone(target);
    },
  };

  const syncProfilePreferenceOnRecord = (profileId: string) => {
    const prof = profiles.find((p) => p.id === profileId);
    if (prof) {
      prof.preference =
        structuredClone(profilePreferences.find((pp) => pp.profileId === profileId) ?? null);
    }
  };

  const profilePreferenceDelegate = {
    async findUnique(args: { where: { id?: string; profileId?: string } }) {
      const match = profilePreferences.find((pp) =>
        args.where.id !== undefined
          ? pp.id === args.where.id
          : pp.profileId === args.where.profileId,
      );
      return match ? structuredClone(match) : null;
    },
    async create(args: { data: Record<string, unknown> }) {
      const profileId = String(args.data.profileId);
      if (profilePreferences.some((pp) => pp.profileId === profileId)) {
        throw makeP2002('profileId');
      }
      const now = new Date();
      const record: StoredProfilePreferenceRecord = {
        id: nextId('pref'),
        profileId,
        preferredCategories: [...((args.data.preferredCategories as string[]) ?? [])],
        preferredWorkModes: [...((args.data.preferredWorkModes as string[]) ?? [])],
        preferredCountryCodes: [...((args.data.preferredCountryCodes as string[]) ?? [])],
        preferredLocations: [...((args.data.preferredLocations as string[]) ?? [])],
        willingToRelocate: (args.data.willingToRelocate as boolean | null) ?? null,
        citizenshipCountryCode: (args.data.citizenshipCountryCode as string | null) ?? null,
        workAuthorizationCountries: [
          ...((args.data.workAuthorizationCountries as string[]) ?? []),
        ],
        targetGraduationYear: (args.data.targetGraduationYear as number | null) ?? null,
        currentDegreeLevel: (args.data.currentDegreeLevel as string | null) ?? null,
        createdAt: now,
        updatedAt: now,
      };
      profilePreferences.push(record);
      syncProfilePreferenceOnRecord(profileId);
      return structuredClone(record);
    },
    async update(args: {
      where: { id?: string; profileId?: string };
      data: Record<string, unknown>;
    }) {
      const target = profilePreferences.find((pp) =>
        args.where.id !== undefined
          ? pp.id === args.where.id
          : pp.profileId === args.where.profileId,
      );
      if (!target) {
        throw new Error('ProfilePreference not found');
      }
      const scalarKeys = [
        'preferredCategories',
        'preferredWorkModes',
        'preferredCountryCodes',
        'preferredLocations',
        'willingToRelocate',
        'citizenshipCountryCode',
        'workAuthorizationCountries',
        'targetGraduationYear',
        'currentDegreeLevel',
      ] as const;
      for (const key of scalarKeys) {
        if (key in args.data && args.data[key] !== undefined) {
          (target as unknown as Record<string, unknown>)[key] = structuredClone(args.data[key]);
        }
      }
      target.updatedAt = new Date();
      syncProfilePreferenceOnRecord(target.profileId);
      return structuredClone(target);
    },
    async upsert(args: {
      where: { profileId: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) {
      const existing = profilePreferences.find((pp) => pp.profileId === args.where.profileId);
      if (existing) {
        return profilePreferenceDelegate.update({
          where: { profileId: args.where.profileId },
          data: args.update,
        });
      }
      return profilePreferenceDelegate.create({
        data: {
          profileId: args.where.profileId,
          ...args.create,
        },
      });
    },
  };

  const projectOpportunityMatch = (
    match: StoredOpportunityMatchRecord,
    args?: { include?: Record<string, unknown>; select?: Record<string, unknown> },
  ): Record<string, unknown> => {
    const base = structuredClone(match) as unknown as Record<string, unknown>;
    if (args?.include?.opportunity) {
      const opp = opportunities.find((o) => o.id === match.opportunityId);
      base.opportunity = opp ? hydrateOpportunity(opp) : null;
    }
    if (args?.include?.profile) {
      const prof = profiles.find((p) => p.id === match.profileId);
      base.profile = prof ? cloneProfile(prof) : null;
    }
    if (args?.select) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args.select)) {
        if (v) {
          if (k === 'opportunity') {
            const opp = opportunities.find((o) => o.id === match.opportunityId);
            out.opportunity = opp ? hydrateOpportunity(opp) : null;
          } else if (k === 'profile') {
            const prof = profiles.find((p) => p.id === match.profileId);
            out.profile = prof ? cloneProfile(prof) : null;
          } else if (k in base) {
            out[k] = base[k];
          }
        }
      }
      return out;
    }
    return base;
  };

  const sortOpportunityMatches = (
    rows: StoredOpportunityMatchRecord[],
    orderBy?: Array<Record<string, 'asc' | 'desc'>> | Record<string, 'asc' | 'desc'>,
  ): StoredOpportunityMatchRecord[] => {
    const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
    if (list.length === 0) return rows;
    return [...rows].sort((a, b) => {
      for (const item of list) {
        for (const [key, dir] of Object.entries(item)) {
          const factor = dir === 'desc' ? -1 : 1;
          const av = a[key as keyof StoredOpportunityMatchRecord];
          const bv = b[key as keyof StoredOpportunityMatchRecord];
          if (av instanceof Date && bv instanceof Date) {
            if (av.getTime() !== bv.getTime()) {
              return (av.getTime() - bv.getTime()) * factor;
            }
          } else if (typeof av === 'number' && typeof bv === 'number') {
            if (av !== bv) return (av - bv) * factor;
          } else if (String(av ?? '') !== String(bv ?? '')) {
            return String(av ?? '').localeCompare(String(bv ?? '')) * factor;
          }
        }
      }
      return 0;
    });
  };

  const opportunityMatchDelegate = {
    async findUnique(args: {
      where: {
        id?: string;
        profileId_opportunityId?: { profileId: string; opportunityId: string };
      };
      include?: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) {
      const match = opportunityMatches.find((m) =>
        args.where.id !== undefined
          ? m.id === args.where.id
          : args.where.profileId_opportunityId
            ? m.profileId === args.where.profileId_opportunityId.profileId &&
              m.opportunityId === args.where.profileId_opportunityId.opportunityId
            : false,
      );
      return match ? projectOpportunityMatch(match, args) : null;
    },
    async findMany(args?: {
      where?: Record<string, unknown>;
      orderBy?: Array<Record<string, 'asc' | 'desc'>> | Record<string, 'asc' | 'desc'>;
      skip?: number;
      take?: number;
      include?: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) {
      const filtered = sortOpportunityMatches(
        opportunityMatches.filter((m) => matchesOpportunityMatchWhere(m, args?.where)),
        args?.orderBy,
      );
      const skip = args?.skip ?? 0;
      const take = args?.take ?? filtered.length;
      return filtered
        .slice(skip, skip + take)
        .map((m) => projectOpportunityMatch(m, args));
    },
    async count(args?: { where?: Record<string, unknown> }) {
      return opportunityMatches.filter((m) => matchesOpportunityMatchWhere(m, args?.where)).length;
    },
    async create(args: {
      data: Record<string, unknown>;
      include?: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) {
      const profileId = String(args.data.profileId);
      const opportunityId = String(args.data.opportunityId);
      if (
        opportunityMatches.some(
          (m) => m.profileId === profileId && m.opportunityId === opportunityId,
        )
      ) {
        throw makeP2002('profileId, opportunityId');
      }
      const now = new Date();
      const record: StoredOpportunityMatchRecord = {
        id: nextId('match'),
        profileId,
        opportunityId,
        eligibilityStatus: String(args.data.eligibilityStatus),
        eligibilityChecks: normalizeDbJson(args.data.eligibilityChecks),
        overallScore: Number(args.data.overallScore),
        componentScores: normalizeDbJson(args.data.componentScores),
        confidence: String(args.data.confidence),
        evidenceCoverage: Number(args.data.evidenceCoverage),
        matchingSkills: [...((args.data.matchingSkills as string[]) ?? [])],
        missingSkills: [...((args.data.missingSkills as string[]) ?? [])],
        strengths: [...((args.data.strengths as string[]) ?? [])],
        weaknesses: [...((args.data.weaknesses as string[]) ?? [])],
        explanation: String(args.data.explanation),
        verifiedEvidence: normalizeDbJson(args.data.verifiedEvidence),
        scoringVersion: String(args.data.scoringVersion),
        promptVersion: (args.data.promptVersion as string | null) ?? null,
        modelId: (args.data.modelId as string | null) ?? null,
        aiEvaluationStatus: (args.data.aiEvaluationStatus as string | null) ?? null,
        profileDigest: String(args.data.profileDigest),
        opportunityDigest: String(args.data.opportunityDigest),
        computedAt: (args.data.computedAt as Date) ?? now,
        createdAt: now,
        updatedAt: now,
      };
      opportunityMatches.push(record);
      return projectOpportunityMatch(record, args);
    },
    async update(args: {
      where: {
        id?: string;
        profileId_opportunityId?: { profileId: string; opportunityId: string };
      };
      data: Record<string, unknown>;
      include?: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) {
      const target = opportunityMatches.find((m) =>
        args.where.id !== undefined
          ? m.id === args.where.id
          : args.where.profileId_opportunityId
            ? m.profileId === args.where.profileId_opportunityId.profileId &&
              m.opportunityId === args.where.profileId_opportunityId.opportunityId
            : false,
      );
      if (!target) {
        throw makeP2025('OpportunityMatch record not found.');
      }

      const scalarFields = [
        'eligibilityStatus',
        'overallScore',
        'confidence',
        'evidenceCoverage',
        'matchingSkills',
        'missingSkills',
        'strengths',
        'weaknesses',
        'explanation',
        'scoringVersion',
        'promptVersion',
        'modelId',
        'aiEvaluationStatus',
        'profileDigest',
        'opportunityDigest',
        'computedAt',
      ] as const;

      for (const field of scalarFields) {
        if (field in args.data && args.data[field] !== undefined) {
          (target as unknown as Record<string, unknown>)[field] = structuredClone(args.data[field]);
        }
      }
      if ('eligibilityChecks' in args.data) {
        target.eligibilityChecks = normalizeDbJson(args.data.eligibilityChecks);
      }
      if ('componentScores' in args.data) {
        target.componentScores = normalizeDbJson(args.data.componentScores);
      }
      if ('verifiedEvidence' in args.data) {
        target.verifiedEvidence = normalizeDbJson(args.data.verifiedEvidence);
      }
      target.updatedAt = new Date();
      return projectOpportunityMatch(target, args);
    },
    async upsert(args: {
      where: { profileId_opportunityId: { profileId: string; opportunityId: string } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
      include?: Record<string, unknown>;
      select?: Record<string, unknown>;
    }) {
      const existing = opportunityMatches.find(
        (m) =>
          m.profileId === args.where.profileId_opportunityId.profileId &&
          m.opportunityId === args.where.profileId_opportunityId.opportunityId,
      );
      if (existing) {
        return opportunityMatchDelegate.update({
          where: { profileId_opportunityId: args.where.profileId_opportunityId },
          data: args.update,
          include: args.include,
          select: args.select,
        });
      }
      return opportunityMatchDelegate.create({
        data: {
          profileId: args.where.profileId_opportunityId.profileId,
          opportunityId: args.where.profileId_opportunityId.opportunityId,
          ...args.create,
        },
        include: args.include,
        select: args.select,
      });
    },
    async deleteMany(args?: { where?: Record<string, unknown> }) {
      let count = 0;
      for (let i = opportunityMatches.length - 1; i >= 0; i -= 1) {
        if (matchesOpportunityMatchWhere(opportunityMatches[i]!, args?.where)) {
          opportunityMatches.splice(i, 1);
          count += 1;
        }
      }
      return { count };
    },
  };

  const flattenSqlCall = (
    firstArg: unknown,
    restArgs: readonly unknown[],
  ): { strings: string[]; values: unknown[] } | null => {
    const appendSqlNode = (
      strings: readonly string[],
      values: readonly unknown[],
      outStrings: string[],
      outValues: unknown[],
    ) => {
      for (let i = 0; i < strings.length; i += 1) {
        outStrings[outStrings.length - 1] += strings[i] ?? '';
        if (i < values.length) {
          const v = values[i];
          if (
            v &&
            typeof v === 'object' &&
            'strings' in v &&
            'values' in v &&
            Array.isArray((v as { strings: unknown }).strings) &&
            Array.isArray((v as { values: unknown }).values)
          ) {
            const nested = v as { strings: readonly string[]; values: readonly unknown[] };
            appendSqlNode(nested.strings, nested.values, outStrings, outValues);
          } else {
            outValues.push(v);
            outStrings.push('');
          }
        }
      }
    };

    const outStrings = [''];
    const outValues: unknown[] = [];
    if (Array.isArray(firstArg)) {
      appendSqlNode(firstArg as readonly string[], restArgs, outStrings, outValues);
      return { strings: outStrings, values: outValues };
    }
    if (
      firstArg &&
      typeof firstArg === 'object' &&
      'strings' in firstArg &&
      'values' in firstArg &&
      Array.isArray((firstArg as { strings: unknown }).strings) &&
      Array.isArray((firstArg as { values: unknown }).values)
    ) {
      const node = firstArg as { strings: readonly string[]; values: readonly unknown[] };
      appendSqlNode(node.strings, node.values, outStrings, outValues);
      return { strings: outStrings, values: outValues };
    }
    return null;
  };

  const evaluateMatchSqlQuery = (
    queryArg: unknown,
    restArgs: readonly unknown[] = [],
  ): unknown[] | null => {
    const sqlObj = flattenSqlCall(queryArg, restArgs);
    if (!sqlObj) {
      return null;
    }

    const fullText = sqlObj.strings.join(' ? ');
    const { strings, values } = sqlObj;

    const assessRowFreshnessForSql = (input: {
      om: StoredOpportunityMatchRecord;
      opp: StoredOpportunityRecord;
      currentProfileDigest: string;
      nowDate: Date;
      activeModelIsNull: boolean;
      activeModelId: string | null;
      activeModelIds: string[] | null;
    }) => {
      const oppDigest =
        input.opp.contentDigest ?? computeOpportunityContentDigest(hydrateOpportunity(input.opp));
      const baseAssessment = assessMatchFreshness({
        stored: {
          ...input.om,
          eligibilityStatus: input.om.eligibilityStatus as MatchEligibilityStatus,
          aiEvaluationStatus:
            (input.om.aiEvaluationStatus as MatchAiEvaluationStatus | null | undefined) ?? null,
        },
        currentProfileDigest: input.currentProfileDigest,
        currentOpportunityDigest: oppDigest,
        opportunity: {
          status: input.opp.status as OpportunityStatus,
          applicationDeadline: input.opp.applicationDeadline,
        },
        activeModelId: input.activeModelIds !== null ? null : input.activeModelId,
        now: input.nowDate,
      });

      if (
        !input.activeModelIsNull &&
        input.activeModelIds !== null &&
        input.om.eligibilityStatus !== 'INELIGIBLE' &&
        baseAssessment.parsedEvidence.aiEvaluationStatus === 'EVALUATED'
      ) {
        const matchesModelArray =
          input.om.modelId !== null && input.activeModelIds.includes(input.om.modelId);
        if (!matchesModelArray) {
          return {
            ...baseAssessment,
            freshnessStatus: 'STALE' as const,
            staleReasons: [...baseAssessment.staleReasons, 'MODEL_CHANGED' as const],
          };
        }
      }

      return baseAssessment;
    };

    const parseFreshnessAndFilters = () => {
      let profileId: string | undefined;
      let eligibilityStatus: string | undefined;
      let confidence: string | undefined;
      let minScore: number | undefined;
      let category: string | undefined;
      let workMode: string | undefined;
      let countryCode: string | undefined;
      let deadlineGt: Date | undefined;
      let deadlineLte: Date | undefined;
      let searchTerm: string | undefined;
      let currentProfileDigest = '';
      let nowDate = new Date();
      let activeModelIsNull = true;
      let activeModelId: string | null = null;
      let activeModelIds: string[] | null = null;
      let freshnessFilter: 'CURRENT' | 'STALE' | undefined;
      let limit = 20;
      let offset = 0;

      let accSql = '';
      for (let i = 0; i < values.length; i += 1) {
        accSql += strings[i] ?? '';
        const trimmedAcc = accSql.trimEnd();
        const val = values[i];
        if (trimmedAcc.endsWith('om."profileId" =')) {
          profileId = String(val);
        } else if (trimmedAcc.endsWith('om."eligibilityStatus" =')) {
          eligibilityStatus = String(val);
        } else if (trimmedAcc.endsWith('om."confidence" =')) {
          confidence = String(val);
        } else if (trimmedAcc.endsWith('om."overallScore" >=')) {
          minScore = Number(val);
        } else if (trimmedAcc.endsWith('o."category" =')) {
          category = String(val);
        } else if (trimmedAcc.endsWith('o."workMode" =')) {
          workMode = String(val);
        } else if (trimmedAcc.endsWith('o."countryCode" =')) {
          countryCode = String(val);
        } else if (
          trimmedAcc.endsWith('o."applicationDeadline" >') &&
          !trimmedAcc.includes('om."profileDigest" =')
        ) {
          deadlineGt = val as Date;
        } else if (trimmedAcc.endsWith('o."applicationDeadline" <=')) {
          deadlineLte = val as Date;
        } else if (trimmedAcc.endsWith('ILIKE')) {
          const rawLike = String(val);
          searchTerm = rawLike
            .slice(1, -1)
            .replace(/\\\\/g, '\\')
            .replace(/\\%/g, '%')
            .replace(/\\_/g, '_')
            .toLowerCase();
        } else if (trimmedAcc.endsWith('om."profileDigest" =')) {
          currentProfileDigest = String(val);
          if (/\bNOT\s*\(\s*om\."profileDigest"\s*=$/.test(trimmedAcc)) {
            freshnessFilter = 'STALE';
          } else if (fullText.includes('/* match:list_')) {
            freshnessFilter = 'CURRENT';
          }
        } else if (trimmedAcc.endsWith('o."applicationDeadline" >')) {
          nowDate = val as Date;
        } else if (trimmedAcc.endsWith('AND (')) {
          activeModelIsNull = Boolean(val);
        } else if (trimmedAcc.endsWith('om."modelId" =')) {
          activeModelIds = null;
          activeModelId = activeModelIsNull || val === null ? null : String(val);
        } else if (trimmedAcc.endsWith('om."modelId" = ANY(')) {
          if (activeModelIsNull) {
            activeModelIds = null;
            activeModelId = null;
          } else if (Array.isArray(val)) {
            activeModelIds = val.filter((v): v is string => typeof v === 'string');
            activeModelId = activeModelIds.length > 0 ? activeModelIds[0]! : null;
          } else {
            activeModelIds = [];
            activeModelId = null;
          }
        } else if (/\bLIMIT$/.test(trimmedAcc)) {
          limit = Number(val);
        } else if (/\bOFFSET$/.test(trimmedAcc)) {
          offset = Number(val);
        }
      }

      const matching = opportunityMatches.filter((om) => {
        if (profileId !== undefined && om.profileId !== profileId) return false;
        if (eligibilityStatus !== undefined && om.eligibilityStatus !== eligibilityStatus) return false;
        if (confidence !== undefined && om.confidence !== confidence) return false;
        if (minScore !== undefined && om.overallScore < minScore) return false;
        const opp = opportunities.find((o) => o.id === om.opportunityId);
        if (!opp) return false;
        if (category !== undefined && opp.category !== category) return false;
        if (workMode !== undefined && opp.workMode !== workMode) return false;
        if (countryCode !== undefined && opp.countryCode !== countryCode) return false;
        if (
          deadlineGt &&
          (opp.applicationDeadline === null || opp.applicationDeadline <= deadlineGt)
        ) {
          return false;
        }
        if (
          deadlineLte &&
          (opp.applicationDeadline === null || opp.applicationDeadline > deadlineLte)
        ) {
          return false;
        }
        if (searchTerm !== undefined) {
          const haystack = `${opp.title}\n${opp.organization ?? ''}`.toLowerCase();
          if (!haystack.includes(searchTerm)) return false;
        }
        if (freshnessFilter !== undefined) {
          const assessment = assessRowFreshnessForSql({
            om,
            opp,
            currentProfileDigest,
            nowDate,
            activeModelIsNull,
            activeModelId,
            activeModelIds,
          });
          if (assessment.freshnessStatus !== freshnessFilter) return false;
        }
        return true;
      });

      return {
        matching,
        currentProfileDigest,
        nowDate,
        activeModelIsNull,
        activeModelId,
        activeModelIds,
        limit,
        offset,
      };
    };

    if (fullText.includes('/* match:list_count */')) {
      const { matching } = parseFreshnessAndFilters();
      return [{ total: matching.length }];
    }

    if (fullText.includes('/* match:list_ids */')) {
      const { matching, limit, offset } = parseFreshnessAndFilters();
      const sorted = [...matching].sort((a, b) => {
        if (fullText.includes('o."applicationDeadline" ASC NULLS LAST')) {
          const oppA = opportunities.find((o) => o.id === a.opportunityId);
          const oppB = opportunities.find((o) => o.id === b.opportunityId);
          const dlA = oppA?.applicationDeadline?.getTime() ?? null;
          const dlB = oppB?.applicationDeadline?.getTime() ?? null;
          if (dlA === null && dlB !== null) return 1;
          if (dlA !== null && dlB === null) return -1;
          if (dlA !== null && dlB !== null && dlA !== dlB) return dlA - dlB;
        }
        if (fullText.includes('ORDER BY om."computedAt" DESC')) {
          if (b.computedAt.getTime() !== a.computedAt.getTime()) {
            return b.computedAt.getTime() - a.computedAt.getTime();
          }
          if (b.overallScore !== a.overallScore) return b.overallScore - a.overallScore;
          return a.id.localeCompare(b.id);
        }
        if (b.overallScore !== a.overallScore) return b.overallScore - a.overallScore;
        if (b.computedAt.getTime() !== a.computedAt.getTime()) {
          return b.computedAt.getTime() - a.computedAt.getTime();
        }
        return a.id.localeCompare(b.id);
      });
      return sorted.slice(offset, offset + limit).map((row) => ({ id: row.id }));
    }

    if (fullText.includes('/* match:status_agg */')) {
      const {
        matching,
        currentProfileDigest,
        nowDate,
        activeModelIsNull,
        activeModelId,
        activeModelIds,
      } = parseFreshnessAndFilters();
      let current = 0;
      let eligible = 0;
      let eligibilityUnknown = 0;
      let ineligible = 0;
      let lastComputedAt: Date | null = null;

      for (const om of matching) {
        if (om.eligibilityStatus === 'ELIGIBLE') eligible += 1;
        else if (om.eligibilityStatus === 'ELIGIBILITY_UNKNOWN') eligibilityUnknown += 1;
        else if (om.eligibilityStatus === 'INELIGIBLE') ineligible += 1;

        if (!lastComputedAt || om.computedAt.getTime() > lastComputedAt.getTime()) {
          lastComputedAt = om.computedAt;
        }

        const opp = opportunities.find((o) => o.id === om.opportunityId);
        if (!opp) continue;
        const assessment = assessRowFreshnessForSql({
          om,
          opp,
          currentProfileDigest,
          nowDate,
          activeModelIsNull,
          activeModelId,
          activeModelIds,
        });
        if (assessment.freshnessStatus === 'CURRENT') {
          current += 1;
        }
      }

      return [
        {
          total: matching.length,
          current,
          eligible,
          eligibilityUnknown,
          ineligible,
          lastComputedAt,
        },
      ];
    }

    if (fullText.includes('/* match:queue_agg */')) {
      const profileId = String(values[0] ?? '');
      const pendingFanoutCount = matchFanoutRequests.filter(
        (f) =>
          (f.status === 'PENDING' || f.status === 'PROCESSING') &&
          (f.targetType === 'OPPORTUNITY' || f.profileId === profileId),
      ).length;
      const queuedJobsCount = matchRecalculationJobs.filter(
        (j) => j.profileId === profileId && j.status === 'QUEUED',
      ).length;
      const runningJobsCount = matchRecalculationJobs.filter(
        (j) => j.profileId === profileId && j.status === 'RUNNING',
      ).length;
      const failedJobsCount = matchRecalculationJobs.filter(
        (j) => j.profileId === profileId && j.status === 'FAILED',
      ).length;

      return [
        {
          pendingFanoutCount,
          queuedJobsCount,
          runningJobsCount,
          failedJobsCount,
        },
      ];
    }

    return null;
  };

  const txScopedDelegates = {
    user: userDelegate,
    profile: profileDelegate,
    profilePreference: profilePreferenceDelegate,
    opportunityMatch: opportunityMatchDelegate,
    sourceDefinition: sourceDefinitionDelegate,
    ingestionRun: ingestionRunDelegate,
    opportunity: opportunityDelegate,
    opportunitySourceRecord: opportunitySourceRecordDelegate,
    async $executeRaw(): Promise<number> {
      return 0;
    },
    async $queryRaw<R = unknown>(
      queryArg?: unknown,
      ...restArgs: unknown[]
    ): Promise<R[]> {
      const evaluated = evaluateMatchSqlQuery(queryArg, restArgs);
      return (evaluated ?? []) as R[];
    },
  };

  let txQueue: Promise<unknown> = Promise.resolve();

  const txClient = {
    ...txScopedDelegates,
    async $transaction<T>(
      fn: (tx: typeof txScopedDelegates) => Promise<T>,
    ): Promise<T> {
      const runTx = async (): Promise<T> => {
        const userSnapshot = structuredClone(users);
        const profileSnapshot = structuredClone(profiles);
        const sourceSnapshot = structuredClone(sources);
        const runSnapshot = structuredClone(ingestionRuns);
        const oppSnapshot = structuredClone(opportunities);
        const oppSkillSnapshot = structuredClone(opportunitySkills);
        const oppSrSnapshot = structuredClone(opportunitySourceRecords);
        const prefSnapshot = structuredClone(profilePreferences);
        const matchSnapshot = structuredClone(opportunityMatches);
        const fanoutSnapshot = structuredClone(matchFanoutRequests);
        const jobSnapshot = structuredClone(matchRecalculationJobs);
        try {
          return await fn(txScopedDelegates);
        } catch (error) {
          users.length = 0;
          users.push(...userSnapshot);
          profiles.length = 0;
          profiles.push(...profileSnapshot);
          sources.length = 0;
          sources.push(...sourceSnapshot);
          ingestionRuns.length = 0;
          ingestionRuns.push(...runSnapshot);
          opportunities.length = 0;
          opportunities.push(...oppSnapshot);
          opportunitySkills.length = 0;
          opportunitySkills.push(...oppSkillSnapshot);
          opportunitySourceRecords.length = 0;
          opportunitySourceRecords.push(...oppSrSnapshot);
          profilePreferences.length = 0;
          profilePreferences.push(...prefSnapshot);
          opportunityMatches.length = 0;
          opportunityMatches.push(...matchSnapshot);
          matchFanoutRequests.length = 0;
          matchFanoutRequests.push(...fanoutSnapshot);
          matchRecalculationJobs.length = 0;
          matchRecalculationJobs.push(...jobSnapshot);
          throw error;
        }
      };

      const nextTx = txQueue.then(runTx, runTx);
      txQueue = nextTx.catch(() => undefined);
      return nextTx;
    },
  };

  return {
    client: txClient as unknown as PrismaClient,
    getProfiles: () => profiles.map(cloneProfile),
    getUsers: () => users.map(cloneUser),
    getSources: () => sources.map((s) => structuredClone(s)),
    getIngestionRuns: () => ingestionRuns.map((r) => structuredClone(r)),
    getOpportunities: () => opportunities.map((o) => structuredClone(o)),
    getOpportunitySkills: () => opportunitySkills.map((s) => structuredClone(s)),
    getOpportunitySourceRecords: () => opportunitySourceRecords.map((sr) => structuredClone(sr)),
    getOpportunityMatches: () => opportunityMatches.map((m) => structuredClone(m)),
    getMatchFanoutRequests: () => matchFanoutRequests.map((f) => structuredClone(f)),
    getMatchRecalculationJobs: () => matchRecalculationJobs.map((j) => structuredClone(j)),
    seedMatchFanoutRequest: (row: StoredMatchFanoutRequestRecord) => {
      matchFanoutRequests.push(structuredClone(row));
    },
    seedMatchRecalculationJob: (row: StoredMatchRecalculationJobRecord) => {
      matchRecalculationJobs.push(structuredClone(row));
    },
  };
}
