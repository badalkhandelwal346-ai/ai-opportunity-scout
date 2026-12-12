import { describe, expect, it } from 'vitest';
import {
  getCurrentProfile,
  getCurrentProfileSkills,
  saveExtractedProfile,
  updateCurrentProfile,
} from '../src/services/profile.service.js';
import { NotFoundError } from '../src/utils/appError.js';
import {
  extractedProfileSchema,
  updateProfileSchema,
} from '../src/validators/profile.validator.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

describe('Database persistence & profile service (isolated store)', () => {
  it('creates a profile with all normalized collections and deduplicates links, skills, interests, and CP platforms', async () => {
    const { client: db } = createInMemoryPrismaMock();

    const saved = await saveExtractedProfile(
      'user_1',
      {
        fullName: 'Ananya Sharma',
        email: 'ananya@example.com',
        phone: '+91-9000000001',
        location: 'Pune, India',
        headline: 'Full-Stack Developer',
        summary: 'Builds web apps with Next.js and PostgreSQL.',
        profileLinks: [
          { platform: 'linkedin', label: 'LinkedIn', url: 'https://linkedin.com/in/ananya' },
          { platform: 'linkedin', label: 'Duplicate', url: 'https://linkedin.com/in/ananya' },
          { platform: 'github', label: 'GitHub', url: 'https://github.com/ananya' },
        ],
        educations: [
          {
            institution: 'COEP Technological University',
            degree: 'B.Tech',
            fieldOfStudy: 'Information Technology',
            startDate: '2022',
            endDate: '2026',
            description: 'CGPA 9.1',
          },
        ],
        skills: [
          { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
          { name: 'typescript', category: 'Languages', evidenceType: 'claimed' },
          { name: 'Docker', category: 'DevOps', evidenceType: 'claimed' },
        ],
        projects: [
          {
            title: 'Campus Scheduler',
            description: 'Timetable conflict solver',
            technologies: ['TypeScript', 'React'],
            url: 'https://github.com/ananya/scheduler',
            startDate: 'Aug 2025',
            endDate: 'Present',
            status: 'Active',
          },
        ],
        experiences: [
          {
            organization: 'Acme Corp',
            role: 'Backend Intern',
            description: 'Built Express APIs',
            startDate: 'June 2025',
            endDate: 'August 2025',
          },
        ],
        achievements: [{ title: 'Smart India Hackathon Finalist', description: null }],
        interests: [{ name: 'Open Source' }, { name: 'open source' }],
        researchWorks: [
          {
            title: 'Distributed Scheduling Study',
            type: 'Research Paper',
            domain: 'Systems',
            status: 'In Progress',
            startDate: 'Sep 2025',
            endDate: 'Present',
            description: 'Studies scheduling fairness.',
          },
        ],
        leadershipRoles: [
          {
            organization: 'Tech Club',
            role: 'Lead',
            kind: 'leadership',
            location: 'Pune',
            startDate: '2024',
            endDate: '2025',
            description: 'Organized workshops.',
          },
        ],
        extracurriculars: [
          {
            title: 'Inter-College Athletics',
            category: 'Athletics',
            description: '400m runner.',
            startDate: null,
            endDate: null,
          },
        ],
        competitiveProfiles: [
          {
            platform: 'LeetCode',
            handle: 'ananya',
            profileUrl: null,
            problemsSolved: 250,
            rating: 1650,
            details: 'Rating 1650',
          },
          {
            platform: 'leetcode',
            handle: 'ananya',
            profileUrl: null,
            problemsSolved: 250,
            rating: 1650,
            details: 'Duplicate',
          },
        ],
      },
      db,
    );

    expect(saved.id).toBeTruthy();
    expect(saved.fullName).toBe('Ananya Sharma');
    expect(saved.profileLinks).toHaveLength(2);
    expect(saved.educations).toHaveLength(1);
    expect(saved.educations[0]?.institution).toBe('COEP Technological University');
    expect(saved.skills).toHaveLength(2);
    expect(saved.skills.find((s) => s.name === 'TypeScript')?.evidenceType).toBe('demonstrated');
    expect(saved.projects[0]?.startDate).toBe('Aug 2025');
    expect(saved.projects[0]?.status).toBe('Active');
    expect(saved.experiences).toHaveLength(1);
    expect(saved.achievements).toHaveLength(1);
    expect(saved.interests).toHaveLength(1);
    expect(saved.researchWorks).toHaveLength(1);
    expect(saved.leadershipRoles).toHaveLength(1);
    expect(saved.extracurriculars).toHaveLength(1);
    expect(saved.competitiveProfiles).toHaveLength(1);
  });

  it('retrieves related records and skills for the current profile', async () => {
    const { client: db } = createInMemoryPrismaMock();

    await saveExtractedProfile(
      'user_2',
      {
        fullName: 'Kabir Das',
        email: null,
        phone: null,
        location: null,
        headline: null,
        summary: null,
        profileLinks: [],
        educations: [
          {
            institution: 'IIT Madras',
            degree: 'BS',
            fieldOfStudy: 'Data Science',
            startDate: null,
            endDate: null,
            description: null,
          },
        ],
        skills: [
          { name: 'SQL', category: 'Databases', evidenceType: 'demonstrated' },
          { name: 'Go', category: 'Languages', evidenceType: 'claimed' },
        ],
        projects: [],
        experiences: [],
        achievements: [],
        interests: [],
        researchWorks: [],
        leadershipRoles: [],
        extracurriculars: [],
        competitiveProfiles: [],
      },
      db,
    );

    const profile = await getCurrentProfile('user_2', db);
    expect(profile.fullName).toBe('Kabir Das');
    expect(profile.educations[0]?.degree).toBe('BS');

    const skills = await getCurrentProfileSkills('user_2', db);
    expect(skills.map((s) => s.name)).toEqual(['Go', 'SQL']);
  });

  it('updates profile scalar fields and new normalized collections', async () => {
    const { client: db } = createInMemoryPrismaMock();

    const initial = await saveExtractedProfile(
      'user_3',
      {
        fullName: 'Dev Patel',
        email: 'dev@example.com',
        phone: null,
        location: 'Ahmedabad',
        headline: 'ML Student',
        summary: null,
        profileLinks: [],
        educations: [],
        skills: [{ name: 'Python', category: 'Languages', evidenceType: 'claimed' }],
        projects: [],
        experiences: [],
        achievements: [],
        interests: [],
        researchWorks: [],
        leadershipRoles: [],
        extracurriculars: [],
        competitiveProfiles: [],
      },
      db,
    );

    const updated = await updateCurrentProfile(
      'user_3',
      {
        headline: 'Applied ML & Backend Engineer',
        profileLinks: [{ platform: 'github', label: null, url: 'https://github.com/dev' }],
        skills: [
          { name: 'Python', category: 'Languages', evidenceType: 'demonstrated' },
          { name: 'Prisma', category: 'ORM', evidenceType: 'demonstrated' },
        ],
        educations: [
          {
            institution: 'DAIICT',
            degree: 'B.Tech',
            fieldOfStudy: 'ICT',
            startDate: '2022',
            endDate: '2026',
            description: null,
          },
        ],
        competitiveProfiles: [
          {
            platform: 'Codeforces',
            handle: 'devp',
            profileUrl: null,
            problemsSolved: 150,
            rating: 1200,
            details: null,
          },
        ],
      },
      db,
    );

    expect(updated.id).toBe(initial.id);
    expect(updated.headline).toBe('Applied ML & Backend Engineer');
    expect(updated.location).toBe('Ahmedabad');
    expect(updated.profileLinks).toHaveLength(1);
    expect(updated.skills).toHaveLength(2);
    expect(updated.educations).toHaveLength(1);
    expect(updated.competitiveProfiles).toHaveLength(1);
  });

  it('throws NotFoundError when retrieving or updating before any profile exists', async () => {
    const { client: db } = createInMemoryPrismaMock();

    await expect(getCurrentProfile('user_missing', db)).rejects.toThrowError(NotFoundError);
    await expect(
      updateCurrentProfile('user_missing', { fullName: 'Nobody' }, db),
    ).rejects.toThrowError(NotFoundError);
  });

  it('isolates profiles by userId across multiple users in the same store', async () => {
    const { client: db } = createInMemoryPrismaMock();

    await saveExtractedProfile(
      'user_alpha',
      {
        fullName: 'Alpha User',
        email: 'alpha@example.com',
        phone: null,
        location: null,
        headline: 'Backend Dev',
        summary: null,
        profileLinks: [],
        educations: [],
        skills: [{ name: 'Go', category: 'Languages', evidenceType: 'demonstrated' }],
        projects: [],
        experiences: [],
        achievements: [],
        interests: [],
        researchWorks: [],
        leadershipRoles: [],
        extracurriculars: [],
        competitiveProfiles: [],
      },
      db,
    );

    await expect(getCurrentProfile('user_beta', db)).rejects.toThrowError(NotFoundError);

    await saveExtractedProfile(
      'user_beta',
      {
        fullName: 'Beta User',
        email: 'beta@example.com',
        phone: null,
        location: null,
        headline: 'Frontend Dev',
        summary: null,
        profileLinks: [],
        educations: [],
        skills: [{ name: 'React', category: 'Frontend', evidenceType: 'demonstrated' }],
        projects: [],
        experiences: [],
        achievements: [],
        interests: [],
        researchWorks: [],
        leadershipRoles: [],
        extracurriculars: [],
        competitiveProfiles: [],
      },
      db,
    );

    const alphaProfile = await getCurrentProfile('user_alpha', db);
    const betaProfile = await getCurrentProfile('user_beta', db);
    expect(alphaProfile.fullName).toBe('Alpha User');
    expect(betaProfile.fullName).toBe('Beta User');
  });

  it('rejects invalid records and forbidden ID/ownership fields via Zod validation', () => {
    const invalidExtracted = extractedProfileSchema.safeParse({
      fullName: 'Test',
      email: 'not-an-email',
      phone: null,
      location: null,
      headline: null,
      summary: null,
      profileLinks: [],
      educations: [
        {
          institution: '',
          degree: 'BS',
          fieldOfStudy: 'CS',
          startDate: null,
          endDate: null,
          description: null,
        },
      ],
      skills: [],
      projects: [],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    });
    expect(invalidExtracted.success).toBe(false);

    const idInjectionAttempt = updateProfileSchema.safeParse({
      id: 'evil-override-id',
      fullName: 'Hacker',
    });
    expect(idInjectionAttempt.success).toBe(false);

    const ownershipInjectionAttempt = updateProfileSchema.safeParse({
      educations: [
        {
          profileId: 'another-user-id',
          institution: 'MIT',
          degree: 'BS',
          fieldOfStudy: 'CS',
        },
      ],
    });
    expect(ownershipInjectionAttempt.success).toBe(false);
  });
});
