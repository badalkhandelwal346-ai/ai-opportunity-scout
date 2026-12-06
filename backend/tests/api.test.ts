import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { NemotronFetchLike } from '../src/services/nemotron.service.js';
import {
  getCurrentProfile,
  getCurrentProfileSkills,
  processUploadedCv,
  updateCurrentProfile,
} from '../src/services/profile.service.js';
import type { ProfileServiceLike } from '../src/controllers/profile.controller.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

function createWiredTestApp(aiResponse: Record<string, unknown>) {
  const { client: db } = createInMemoryPrismaMock();
  const mockFetch: NemotronFetchLike = vi.fn(async () => {
    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(aiResponse) },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as NemotronFetchLike;

  const service: ProfileServiceLike = {
    processUploadedCv: (buffer) =>
      processUploadedCv(buffer, {
        db,
        aiOptions: {
          fetchImpl: mockFetch,
          apiKey: 'nvapi-test',
          model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          baseUrl: 'https://integrate.api.nvidia.com/v1',
          timeoutMs: 5000,
        },
      }),
    getCurrentProfile: () => getCurrentProfile(db),
    updateCurrentProfile: (input) => updateCurrentProfile(input, db),
    getCurrentProfileSkills: () => getCurrentProfileSkills(db),
  };

  const app = createApp({
    frontendUrl: 'http://localhost:3000',
    profileService: service,
  });

  return { app, mockFetch };
}

const SAMPLE_EXTRACTION = {
  fullName: 'Meera Iyer',
  email: 'meera@example.com',
  phone: '+91-9811122233',
  location: 'Chennai, India',
  headline: 'AI & Systems Research Intern',
  summary: 'CS student building reliable full-stack tools.',
  profileLinks: [
    { platform: 'linkedin', label: 'LinkedIn', url: 'https://linkedin.com/in/meera' },
  ],
  educations: [
    {
      institution: 'Anna University',
      degree: 'B.E.',
      fieldOfStudy: 'Computer Science',
      startDate: '2022',
      endDate: '2026',
      description: null,
    },
  ],
  skills: [
    { name: 'TypeScript', category: 'Programming', evidenceType: 'demonstrated' },
    { name: 'Kubernetes', category: 'Infrastructure', evidenceType: 'claimed' },
  ],
  projects: [
    {
      title: 'Telemetry Collector',
      description: 'Streams metrics to PostgreSQL.',
      technologies: ['TypeScript', 'PostgreSQL'],
      url: null,
      startDate: 'Sep 2025',
      endDate: 'Present',
      status: null,
    },
  ],
  experiences: [],
  achievements: [{ title: 'Grace Hopper Scholar', description: null }],
  interests: [{ name: 'Distributed Databases' }],
  researchWorks: [
    {
      title: 'Low-Latency Stream Storage',
      type: 'Research Paper',
      domain: 'Databases',
      status: 'In Progress',
      startDate: 'Aug 2025',
      endDate: 'Present',
      description: 'Evaluates WAL compression.',
    },
  ],
  leadershipRoles: [
    {
      organization: 'ACM Chapter',
      role: 'Vice Chair',
      kind: 'leadership',
      location: 'Chennai, India',
      startDate: '2024',
      endDate: '2025',
      description: 'Led coding mentorship.',
    },
  ],
  extracurriculars: [],
  competitiveProfiles: [
    {
      platform: 'LeetCode',
      handle: null,
      profileUrl: null,
      problemsSolved: 220,
      rating: 1580,
      details: '220+ solved, Rating 1580',
    },
  ],
};

describe('API endpoints (/api/v1)', () => {
  it('returns health status and security headers', async () => {
    const { app } = createWiredTestApp(SAMPLE_EXTRACTION);

    const res = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'http://localhost:3000');

    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(res.body).toEqual({
      success: true,
      data: {
        status: 'ok',
        service: 'ai-opportunity-scout-backend',
      },
    });
  });

  it('returns 404 when no profile exists yet', async () => {
    const { app } = createWiredTestApp(SAMPLE_EXTRACTION);

    const profileRes = await request(app).get('/api/v1/profile');
    expect(profileRes.status).toBe(404);
    expect(profileRes.body).toMatchObject({
      success: false,
      error: { code: 'PROFILE_NOT_FOUND' },
    });

    const skillsRes = await request(app).get('/api/v1/profile/skills');
    expect(skillsRes.status).toBe(404);
    expect(skillsRes.body).toMatchObject({
      success: false,
      error: { code: 'PROFILE_NOT_FOUND' },
    });
  });

  it('uploads CV PDF, retrieves saved profile and skills, and updates profile via PATCH', async () => {
    const { app } = createWiredTestApp(SAMPLE_EXTRACTION);
    const pdfBuffer = createSimplePdfBuffer([
      'Meera Iyer',
      'Anna University B.E. Computer Science',
      'Project: Telemetry Collector using TypeScript and PostgreSQL',
    ]);

    const uploadRes = await request(app)
      .post('/api/v1/profile/cv')
      .attach('cv', pdfBuffer, { filename: 'meera-cv.pdf', contentType: 'application/pdf' });

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.success).toBe(true);
    expect(uploadRes.body.data.fullName).toBe('Meera Iyer');
    expect(uploadRes.body.data.profileLinks).toHaveLength(1);
    expect(uploadRes.body.data.skills).toHaveLength(2);
    expect(uploadRes.body.data.researchWorks).toHaveLength(1);
    expect(uploadRes.body.data.leadershipRoles).toHaveLength(1);
    expect(uploadRes.body.data.competitiveProfiles).toHaveLength(1);

    const getRes = await request(app).get('/api/v1/profile');
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.email).toBe('meera@example.com');
    expect(getRes.body.data.projects).toHaveLength(1);
    expect(getRes.body.data.projects[0]?.startDate).toBe('Sep 2025');

    const skillsRes = await request(app).get('/api/v1/profile/skills');
    expect(skillsRes.status).toBe(200);
    expect(skillsRes.body.data.skills).toHaveLength(2);

    const patchRes = await request(app)
      .patch('/api/v1/profile')
      .send({
        location: 'Bengaluru, India',
        interests: [{ name: 'Compilers' }, { name: 'Distributed Databases' }],
      });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.location).toBe('Bengaluru, India');
    expect(patchRes.body.data.interests).toHaveLength(2);
  });

  it('rejects invalid PATCH payloads (empty body, invalid email, id tampering)', async () => {
    const { app } = createWiredTestApp(SAMPLE_EXTRACTION);
    const pdfBuffer = createSimplePdfBuffer(['Meera Iyer Computer Science Student']);
    await request(app)
      .post('/api/v1/profile/cv')
      .attach('cv', pdfBuffer, { filename: 'cv.pdf', contentType: 'application/pdf' });

    const emptyRes = await request(app).patch('/api/v1/profile').send({});
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.error.code).toBe('VALIDATION_ERROR');

    const badEmailRes = await request(app)
      .patch('/api/v1/profile')
      .send({ email: 'not-valid' });
    expect(badEmailRes.status).toBe(400);

    const tamperIdRes = await request(app)
      .patch('/api/v1/profile')
      .send({ id: 'hijacked-id', fullName: 'Changed' });
    expect(tamperIdRes.status).toBe(400);
  });

  it('returns 404 JSON on unknown API routes', async () => {
    const { app } = createWiredTestApp(SAMPLE_EXTRACTION);

    const res = await request(app).get('/api/v1/unknown-endpoint');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: 'ROUTE_NOT_FOUND' },
    });
  });
});
