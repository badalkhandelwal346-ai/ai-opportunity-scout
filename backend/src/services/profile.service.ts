import { prisma } from '../config/prisma.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { BadRequestError, NotFoundError, UnauthorizedError } from '../utils/appError.js';
import { computeProfileContentDigest } from '../utils/matchingDigests.js';
import { extractTextFromPdf } from '../utils/pdf.js';
import type {
  ExtractedProfileInput,
  UpdateProfileInput,
  UpdateProfilePreferencesInput,
} from '../validators/profile.validator.js';
import { enqueueProfileFanoutInTx } from './matchFanout.service.js';
import {
  extractProfileFromCvText,
  type ExtractProfileOptions,
} from './nemotron.service.js';

export const PROFILE_INCLUDE = {
  preference: true,
  profileLinks: true,
  educations: true,
  skills: true,
  projects: true,
  experiences: true,
  achievements: true,
  interests: true,
  researchWorks: true,
  leadershipRoles: true,
  extracurriculars: true,
  competitiveProfiles: true,
} as const;

type SkillInput = {
  name: string;
  category: string | null;
  evidenceType?: 'demonstrated' | 'claimed' | null;
};

type InterestInput = {
  name: string;
};

type ProfileLinkInput = {
  platform: string;
  label: string | null;
  url: string;
};

type CompetitiveProfileInput = {
  platform: string;
  handle: string | null;
  profileUrl: string | null;
  problemsSolved: number | null;
  rating: number | null;
  details: string | null;
};

function deduplicateSkills(skills: SkillInput[]): Array<{
  name: string;
  category: string | null;
  evidenceType: string | null;
}> {
  const seen = new Map<
    string,
    { name: string; category: string | null; evidenceType: string | null }
  >();

  for (const skill of skills) {
    const trimmedName = skill.name.trim();
    const key = trimmedName.toLowerCase();
    const existing = seen.get(key);
    const nextEvidence = skill.evidenceType ?? null;

    if (!existing) {
      seen.set(key, {
        name: trimmedName,
        category: skill.category ?? null,
        evidenceType: nextEvidence,
      });
    } else {
      // Preserve demonstrated evidence if either occurrence is demonstrated
      const mergedEvidence =
        existing.evidenceType === 'demonstrated' || nextEvidence === 'demonstrated'
          ? 'demonstrated'
          : (existing.evidenceType ?? nextEvidence);
      seen.set(key, {
        name: existing.name,
        category: existing.category ?? skill.category ?? null,
        evidenceType: mergedEvidence,
      });
    }
  }

  return Array.from(seen.values());
}

function deduplicateInterests(interests: InterestInput[]): Array<{ name: string }> {
  const seen = new Map<string, { name: string }>();
  for (const interest of interests) {
    const trimmedName = interest.name.trim();
    const key = trimmedName.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, { name: trimmedName });
    }
  }
  return Array.from(seen.values());
}

function deduplicateProfileLinks(links: ProfileLinkInput[]): Array<{
  platform: string;
  label: string | null;
  url: string;
}> {
  const seen = new Map<string, { platform: string; label: string | null; url: string }>();
  for (const link of links) {
    const trimmedUrl = link.url.trim();
    const key = trimmedUrl.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, {
        platform: link.platform.trim().toLowerCase(),
        label: link.label ?? null,
        url: trimmedUrl,
      });
    }
  }
  return Array.from(seen.values());
}

function deduplicateCompetitiveProfiles(
  profiles: CompetitiveProfileInput[],
): Array<CompetitiveProfileInput> {
  const seen = new Map<string, CompetitiveProfileInput>();
  for (const item of profiles) {
    const trimmedPlatform = item.platform.trim();
    const key = trimmedPlatform.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, {
        platform: trimmedPlatform,
        handle: item.handle ?? null,
        profileUrl: item.profileUrl ?? null,
        problemsSolved: item.problemsSolved ?? null,
        rating: item.rating ?? null,
        details: item.details ?? null,
      });
    }
  }
  return Array.from(seen.values());
}

const NEON_TRANSACTION_OPTIONS = {
  maxWait: 15000,
  timeout: 30000,
};

function assertUserId(userId: string): string {
  const trimmed = userId.trim();
  if (!trimmed) {
    throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
  }
  return trimmed;
}

async function syncPersistedProfileDigestInTransaction(
  tx: Prisma.TransactionClient,
  persisted: Prisma.ProfileGetPayload<{ include: typeof PROFILE_INCLUDE }>,
  triggerReason = 'PROFILE_UPDATED',
) {
  const nextDigest = computeProfileContentDigest(persisted);
  if (persisted.contentDigest === nextDigest) {
    return persisted;
  }

  const updated = await tx.profile.update({
    where: { id: persisted.id },
    data: { contentDigest: nextDigest },
    include: PROFILE_INCLUDE,
  });

  await enqueueProfileFanoutInTx(tx, {
    profileId: updated.id,
    targetDigest: nextDigest,
    triggerReason,
  });

  return updated;
}

/**
 * Recomputes and updates `Profile.contentDigest` inside an active Prisma transaction using
 * the freshly persisted profile and matching-relevant relations (including `ProfilePreference`),
 * and enqueues/advances a coalesced `PROFILE`-targeted fanout request when the digest changes.
 */
export async function syncProfileContentDigestInTransaction(
  tx: Prisma.TransactionClient,
  profileId: string,
) {
  const trimmedProfileId = profileId.trim();
  if (!trimmedProfileId) {
    throw new BadRequestError('Profile ID is required.', 'INVALID_PROFILE_ID');
  }

  const persisted = await tx.profile.findUnique({
    where: { id: trimmedProfileId },
    include: PROFILE_INCLUDE,
  });

  if (!persisted) {
    throw new NotFoundError(
      `Profile "${trimmedProfileId}" was not found.`,
      'PROFILE_NOT_FOUND',
    );
  }

  return syncPersistedProfileDigestInTransaction(tx, persisted, 'PROFILE_PREFERENCES_UPDATED');
}

export async function saveExtractedProfile(
  userId: string,
  data: ExtractedProfileInput,
  db: PrismaClient = prisma,
) {
  const ownerId = assertUserId(userId);
  const dedupedLinks = deduplicateProfileLinks(data.profileLinks);
  const dedupedSkills = deduplicateSkills(data.skills);
  const dedupedInterests = deduplicateInterests(data.interests);
  const dedupedCompetitiveProfiles = deduplicateCompetitiveProfiles(data.competitiveProfiles);

  return db.$transaction(async (tx) => {
    const existing = await tx.profile.findUnique({
      where: { userId: ownerId },
      select: { id: true },
    });

    if (existing) {
      const updated = await tx.profile.update({
        where: { id: existing.id },
        data: {
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          location: data.location,
          headline: data.headline,
          summary: data.summary,
          profileLinks: {
            deleteMany: {},
            create: dedupedLinks,
          },
          educations: {
            deleteMany: {},
            create: data.educations,
          },
          skills: {
            deleteMany: {},
            create: dedupedSkills,
          },
          projects: {
            deleteMany: {},
            create: data.projects,
          },
          experiences: {
            deleteMany: {},
            create: data.experiences,
          },
          achievements: {
            deleteMany: {},
            create: data.achievements,
          },
          interests: {
            deleteMany: {},
            create: dedupedInterests,
          },
          researchWorks: {
            deleteMany: {},
            create: data.researchWorks,
          },
          leadershipRoles: {
            deleteMany: {},
            create: data.leadershipRoles,
          },
          extracurriculars: {
            deleteMany: {},
            create: data.extracurriculars,
          },
          competitiveProfiles: {
            deleteMany: {},
            create: dedupedCompetitiveProfiles,
          },
        },
        include: PROFILE_INCLUDE,
      });

      return syncPersistedProfileDigestInTransaction(tx, updated, 'PROFILE_CV_EXTRACTED');
    }

    const created = await tx.profile.create({
      data: {
        userId: ownerId,
        fullName: data.fullName,
        email: data.email,
        phone: data.phone,
        location: data.location,
        headline: data.headline,
        summary: data.summary,
        profileLinks: { create: dedupedLinks },
        educations: { create: data.educations },
        skills: { create: dedupedSkills },
        projects: { create: data.projects },
        experiences: { create: data.experiences },
        achievements: { create: data.achievements },
        interests: { create: dedupedInterests },
        researchWorks: { create: data.researchWorks },
        leadershipRoles: { create: data.leadershipRoles },
        extracurriculars: { create: data.extracurriculars },
        competitiveProfiles: { create: dedupedCompetitiveProfiles },
      },
      include: PROFILE_INCLUDE,
    });

    return syncPersistedProfileDigestInTransaction(tx, created, 'PROFILE_CREATED');
  }, NEON_TRANSACTION_OPTIONS);
}

export interface ProcessCvDependencies {
  db?: PrismaClient;
  aiOptions?: ExtractProfileOptions;
  extractText?: (buffer: Buffer) => Promise<string>;
  extractProfile?: (
    text: string,
    options?: ExtractProfileOptions,
  ) => Promise<ExtractedProfileInput>;
}

export async function processUploadedCv(
  userId: string,
  buffer: Buffer,
  deps: ProcessCvDependencies = {},
) {
  const ownerId = assertUserId(userId);
  const extractText = deps.extractText ?? extractTextFromPdf;
  const extractProfile = deps.extractProfile ?? extractProfileFromCvText;
  const db = deps.db ?? prisma;

  const cvText = await extractText(buffer);
  const structuredProfile = await extractProfile(cvText, deps.aiOptions);
  return saveExtractedProfile(ownerId, structuredProfile, db);
}

export async function getCurrentProfile(
  userId: string,
  db: PrismaClient = prisma,
) {
  const ownerId = assertUserId(userId);
  const profile = await db.profile.findUnique({
    where: { userId: ownerId },
    include: PROFILE_INCLUDE,
  });

  if (!profile) {
    throw new NotFoundError(
      'No profile found. Upload a CV to create your profile.',
      'PROFILE_NOT_FOUND',
    );
  }

  return profile;
}

export async function updateCurrentProfile(
  userId: string,
  input: UpdateProfileInput,
  db: PrismaClient = prisma,
) {
  const ownerId = assertUserId(userId);
  const existing = await db.profile.findUnique({
    where: { userId: ownerId },
    select: { id: true },
  });

  if (!existing) {
    throw new NotFoundError(
      'No profile found. Upload a CV before updating your profile.',
      'PROFILE_NOT_FOUND',
    );
  }

  return db.$transaction(async (tx) => {
    const updated = await tx.profile.update({
      where: { id: existing.id },
      data: {
        ...(input.fullName !== undefined ? { fullName: input.fullName } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.headline !== undefined ? { headline: input.headline } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.profileLinks !== undefined
          ? {
              profileLinks: {
                deleteMany: {},
                create: deduplicateProfileLinks(input.profileLinks),
              },
            }
          : {}),
        ...(input.educations !== undefined
          ? {
              educations: {
                deleteMany: {},
                create: input.educations,
              },
            }
          : {}),
        ...(input.skills !== undefined
          ? {
              skills: {
                deleteMany: {},
                create: deduplicateSkills(input.skills),
              },
            }
          : {}),
        ...(input.projects !== undefined
          ? {
              projects: {
                deleteMany: {},
                create: input.projects,
              },
            }
          : {}),
        ...(input.experiences !== undefined
          ? {
              experiences: {
                deleteMany: {},
                create: input.experiences,
              },
            }
          : {}),
        ...(input.achievements !== undefined
          ? {
              achievements: {
                deleteMany: {},
                create: input.achievements,
              },
            }
          : {}),
        ...(input.interests !== undefined
          ? {
              interests: {
                deleteMany: {},
                create: deduplicateInterests(input.interests),
              },
            }
          : {}),
        ...(input.researchWorks !== undefined
          ? {
              researchWorks: {
                deleteMany: {},
                create: input.researchWorks,
              },
            }
          : {}),
        ...(input.leadershipRoles !== undefined
          ? {
              leadershipRoles: {
                deleteMany: {},
                create: input.leadershipRoles,
              },
            }
          : {}),
        ...(input.extracurriculars !== undefined
          ? {
              extracurriculars: {
                deleteMany: {},
                create: input.extracurriculars,
              },
            }
          : {}),
        ...(input.competitiveProfiles !== undefined
          ? {
              competitiveProfiles: {
                deleteMany: {},
                create: deduplicateCompetitiveProfiles(input.competitiveProfiles),
              },
            }
          : {}),
      },
      include: PROFILE_INCLUDE,
    });

    return syncPersistedProfileDigestInTransaction(tx, updated);
  }, NEON_TRANSACTION_OPTIONS);
}

export async function getCurrentProfileSkills(
  userId: string,
  db: PrismaClient = prisma,
) {
  const ownerId = assertUserId(userId);
  const profile = await db.profile.findUnique({
    where: { userId: ownerId },
    select: {
      id: true,
      skills: {
        orderBy: { name: 'asc' },
      },
    },
  });

  if (!profile) {
    throw new NotFoundError(
      'No profile found. Upload a CV to extract skills.',
      'PROFILE_NOT_FOUND',
    );
  }

  return profile.skills;
}

export interface UpdateProfilePreferencesResult {
  profileId: string;
  preference: Prisma.ProfilePreferenceGetPayload<Record<string, never>> | null;
  contentDigest: string | null;
  digestChanged: boolean;
}

export async function updateCurrentProfilePreferences(
  userId: string,
  input: UpdateProfilePreferencesInput,
  db: PrismaClient = prisma,
): Promise<UpdateProfilePreferencesResult> {
  const ownerId = assertUserId(userId);

  return db.$transaction(async (tx) => {
    const existing = await tx.profile.findUnique({
      where: { userId: ownerId },
      select: {
        id: true,
        contentDigest: true,
      },
    });

    if (!existing) {
      throw new NotFoundError(
        'No profile found. Upload a CV before updating preferences.',
        'PROFILE_NOT_FOUND',
      );
    }

    const previousDigest = existing.contentDigest;

    const updateData: Prisma.ProfilePreferenceUncheckedUpdateInput = {
      ...(input.preferredCategories !== undefined
        ? { preferredCategories: input.preferredCategories }
        : {}),
      ...(input.preferredWorkModes !== undefined
        ? { preferredWorkModes: input.preferredWorkModes }
        : {}),
      ...(input.preferredCountryCodes !== undefined
        ? { preferredCountryCodes: input.preferredCountryCodes }
        : {}),
      ...(input.preferredLocations !== undefined
        ? { preferredLocations: input.preferredLocations }
        : {}),
      ...(input.willingToRelocate !== undefined
        ? { willingToRelocate: input.willingToRelocate }
        : {}),
      ...(input.currentDegreeLevel !== undefined
        ? { currentDegreeLevel: input.currentDegreeLevel }
        : {}),
      ...(input.targetGraduationYear !== undefined
        ? { targetGraduationYear: input.targetGraduationYear }
        : {}),
      ...(input.citizenshipCountryCode !== undefined
        ? { citizenshipCountryCode: input.citizenshipCountryCode }
        : {}),
      ...(input.workAuthorizationCountries !== undefined
        ? { workAuthorizationCountries: input.workAuthorizationCountries }
        : {}),
    };

    const createData: Prisma.ProfilePreferenceUncheckedCreateWithoutProfileInput = {
      preferredCategories: input.preferredCategories ?? [],
      preferredWorkModes: input.preferredWorkModes ?? [],
      preferredCountryCodes: input.preferredCountryCodes ?? [],
      preferredLocations: input.preferredLocations ?? [],
      willingToRelocate: input.willingToRelocate ?? null,
      currentDegreeLevel: input.currentDegreeLevel ?? null,
      targetGraduationYear: input.targetGraduationYear ?? null,
      citizenshipCountryCode: input.citizenshipCountryCode ?? null,
      workAuthorizationCountries: input.workAuthorizationCountries ?? [],
    };

    await tx.profilePreference.upsert({
      where: { profileId: existing.id },
      create: {
        profileId: existing.id,
        ...createData,
      },
      update: updateData,
    });

    const synced = await syncProfileContentDigestInTransaction(tx, existing.id);

    return {
      profileId: synced.id,
      preference: synced.preference,
      contentDigest: synced.contentDigest,
      digestChanged: previousDigest !== synced.contentDigest,
    };
  }, NEON_TRANSACTION_OPTIONS);
}

/**
 * Creates a database-scoped profile service bound to the provided PrismaClient instance,
 * ensuring isolated tests and custom runtimes never touch the default singleton.
 */
export function createProfileService(db: PrismaClient = prisma) {
  return {
    processUploadedCv: (
      userId: string,
      buffer: Buffer,
      deps: Omit<ProcessCvDependencies, 'db'> = {},
    ) => processUploadedCv(userId, buffer, { ...deps, db }),
    getCurrentProfile: (userId: string) => getCurrentProfile(userId, db),
    updateCurrentProfile: (userId: string, input: UpdateProfileInput) =>
      updateCurrentProfile(userId, input, db),
    getCurrentProfileSkills: (userId: string) => getCurrentProfileSkills(userId, db),
    updateCurrentProfilePreferences: (
      userId: string,
      input: UpdateProfilePreferencesInput,
    ) => updateCurrentProfilePreferences(userId, input, db),
  };
}
