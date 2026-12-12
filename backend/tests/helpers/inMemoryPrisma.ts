import type { PrismaClient } from '../../src/generated/prisma/client.js';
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
  createdAt: Date;
  updatedAt: Date;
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

/**
 * Controlled in-memory Prisma test double so database service tests never mutate
 * an external development or production database.
 */
export function createInMemoryPrismaMock(): {
  client: PrismaClient;
  getProfiles: () => StoredProfileRecord[];
  getUsers: () => StoredUserRecord[];
} {
  let idSeq = 1;
  const nextId = (prefix: string) => `${prefix}_${idSeq++}`;
  const users: StoredUserRecord[] = [];
  const profiles: StoredProfileRecord[] = [];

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
        createdAt: now,
        updatedAt: now,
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

  const txClient = {
    user: userDelegate,
    profile: profileDelegate,
    async $transaction<T>(
      fn: (tx: { user: typeof userDelegate; profile: typeof profileDelegate }) => Promise<T>,
    ): Promise<T> {
      const userSnapshot = structuredClone(users);
      const profileSnapshot = structuredClone(profiles);
      try {
        return await fn({ user: userDelegate, profile: profileDelegate });
      } catch (error) {
        users.length = 0;
        users.push(...userSnapshot);
        profiles.length = 0;
        profiles.push(...profileSnapshot);
        throw error;
      }
    },
  };

  return {
    client: txClient as unknown as PrismaClient,
    getProfiles: () => profiles.map(cloneProfile),
    getUsers: () => users.map(cloneUser),
  };
}
