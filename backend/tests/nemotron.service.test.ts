import { describe, expect, it, vi } from 'vitest';
import {
  checkNvidiaConnectivity,
  extractProfileFromCvText,
  type NemotronFetchLike,
} from '../src/services/nemotron.service.js';
import {
  getCurrentProfile,
  processUploadedCv,
} from '../src/services/profile.service.js';
import {
  BadGatewayError,
  GatewayTimeoutError,
  TooManyRequestsError,
} from '../src/utils/appError.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

const TEST_OPTIONS = {
  apiKey: 'nvapi-test-key',
  model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  baseUrl: 'https://integrate.api.nvidia.com/v1',
  timeoutMs: 5000,
};

function createJsonFetchMock(
  status: number,
  body: unknown,
): { fetchImpl: NemotronFetchLike; spy: ReturnType<typeof vi.fn> } {
  const spy = vi.fn(async () => {
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { fetchImpl: spy as unknown as NemotronFetchLike, spy };
}

function chatCompletionEnvelope(content: string | null, finishReason = 'stop') {
  return {
    id: 'chatcmpl-test',
    choices: [
      {
        index: 0,
        finish_reason: finishReason,
        message: {
          role: 'assistant',
          content,
        },
      },
    ],
  };
}

describe('NVIDIA Nemotron extraction service', () => {
  it('1. verifies successful NVIDIA API connectivity with Bearer auth and configured model', async () => {
    const { fetchImpl, spy } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify({ status: 'ok' })),
    );

    const result = await checkNvidiaConnectivity({
      ...TEST_OPTIONS,
      fetchImpl,
    });

    expect(result).toEqual({
      ok: true,
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      status: 200,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://integrate.api.nvidia.com/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer nvapi-test-key');
  });

  it('2. extracts complete CV structure including links, project timelines, research, leadership, extracurriculars, competitive programming, and interests', async () => {
    const payload = {
      fullName: 'Priya Nair',
      email: 'priya@example.edu',
      phone: '+91-9876543210',
      location: 'Bengaluru, India',
      headline: 'Computer Science Undergraduate',
      summary: 'Undergraduate focused on distributed systems and backend engineering.',
      profileLinks: [
        { platform: 'linkedin', label: 'LinkedIn', url: 'linkedin.com/in/priya-nair' },
        { platform: 'github', label: 'GitHub', url: 'https://github.com/priya-nair' },
      ],
      educations: [
        {
          institution: 'NIT Karnataka',
          degree: 'B.Tech',
          fieldOfStudy: 'Computer Science',
          startDate: '2023',
          endDate: '2027',
          description: null,
        },
      ],
      skills: [
        { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
        { name: 'Rust', category: 'Languages', evidenceType: 'claimed' },
      ],
      projects: [
        {
          title: 'Log Indexer',
          description: 'Built an indexing service in TypeScript.',
          technologies: ['TypeScript', 'PostgreSQL'],
          url: 'https://github.com/example/log-indexer',
          startDate: 'Aug 2025',
          endDate: 'Present',
          status: 'Active',
        },
      ],
      experiences: [],
      achievements: [{ title: 'Dean Merit List', description: 'Top 5% in cohort' }],
      interests: [{ name: 'Systems Programming' }, { name: 'Swimming' }],
      researchWorks: [
        {
          title: 'Systems Thinking in Public Digital Infrastructure',
          type: 'Independent Research Article',
          domain: 'Governance Systems',
          status: 'In Preparation',
          startDate: 'Aug 2025',
          endDate: 'Present',
          description: 'Evaluates architectural bottlenecks in public portals.',
        },
      ],
      leadershipRoles: [
        {
          organization: 'Product Consulting Club',
          role: 'Core Member',
          kind: 'leadership',
          location: 'Bengaluru, India',
          startDate: 'Aug 2025',
          endDate: 'Present',
          description: 'Led product discovery sessions.',
        },
        {
          organization: 'Civic Fellows',
          role: 'Volunteer',
          kind: 'volunteering',
          location: null,
          startDate: '2024',
          endDate: '2025',
          description: 'Supported panel logistics.',
        },
      ],
      extracurriculars: [
        {
          title: 'District Basketball Tournament',
          category: 'Athletics',
          description: 'Represented school at district level.',
          startDate: null,
          endDate: null,
        },
      ],
      competitiveProfiles: [
        {
          platform: 'LeetCode',
          handle: null,
          profileUrl: null,
          problemsSolved: 300,
          rating: 1600,
          details: 'Contest Rating 1600+; Solved 300+ problems',
        },
        {
          platform: 'Codeforces',
          handle: null,
          profileUrl: null,
          problemsSolved: 110,
          rating: 800,
          details: 'Max Rating 800+; Solved 110+ problems',
        },
      ],
    };

    const { fetchImpl, spy } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(payload)),
    );

    const result = await extractProfileFromCvText('Priya Nair CV text...', {
      ...TEST_OPTIONS,
      fetchImpl,
    });

    // Verify prompt instructs scanning every section down to final lines & competitive stats
    const [, requestInit] = spy.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(String(requestInit.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const systemPrompt = sentBody.messages[0]?.content ?? '';
    expect(systemPrompt).toContain('Interests & Hobbies');
    expect(systemPrompt).toContain('competitiveProfiles');
    expect(systemPrompt).toContain('researchWorks');
    expect(systemPrompt).toContain('leadershipRoles');

    expect(result.fullName).toBe('Priya Nair');
    expect(result.profileLinks).toEqual([
      { platform: 'linkedin', label: 'LinkedIn', url: 'https://linkedin.com/in/priya-nair' },
      { platform: 'github', label: 'GitHub', url: 'https://github.com/priya-nair' },
    ]);
    expect(result.projects[0]?.startDate).toBe('Aug 2025');
    expect(result.projects[0]?.endDate).toBe('Present');
    expect(result.projects[0]?.status).toBe('Active');
    expect(result.researchWorks).toHaveLength(1);
    expect(result.leadershipRoles).toHaveLength(2);
    expect(result.extracurriculars).toHaveLength(1);
    expect(result.competitiveProfiles).toHaveLength(2);
    expect(result.interests).toHaveLength(2);
    expect(result.experiences).toEqual([]);
  });

  it('3. preserves genuinely empty sections and handles empty strings as null consistently', async () => {
    const emptyPayload = {
      fullName: 'Sam Lee',
      email: '',
      phone: '',
      location: '',
      headline: '',
      summary: '',
      profileLinks: [],
      educations: [],
      skills: [{ name: 'Python', category: '', evidenceType: 'claimed' }],
      projects: [],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    };

    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(emptyPayload)),
    );

    const result = await extractProfileFromCvText('Sam Lee\nSkills: Python', {
      ...TEST_OPTIONS,
      fetchImpl,
    });

    expect(result.email).toBeNull();
    expect(result.phone).toBeNull();
    expect(result.location).toBeNull();
    expect(result.skills[0]?.category).toBeNull();
    expect(result.profileLinks).toEqual([]);
    expect(result.researchWorks).toEqual([]);
    expect(result.leadershipRoles).toEqual([]);
    expect(result.extracurriculars).toEqual([]);
    expect(result.competitiveProfiles).toEqual([]);
    expect(result.experiences).toEqual([]);
  });

  it('4. rejects invalid JSON responses from Nemotron', async () => {
    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope('{ "fullName": "Broken JSON", '),
    );

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_MALFORMED_OUTPUT',
    });
  });

  it('5. rejects responses missing required schema fields', async () => {
    const incompletePayload = {
      fullName: 'Incomplete User',
      email: 'incomplete@example.com',
    };
    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(incompletePayload)),
    );

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_SCHEMA_VALIDATION_FAILED',
    });
  });

  it('6. rejects hallucinated, unsupported, or invalid fields in new and existing sections', async () => {
    const hallucinatedPayload = {
      fullName: 'Asha Rao',
      email: null,
      phone: null,
      location: null,
      headline: null,
      summary: null,
      profileLinks: [{ platform: 'linkedin', label: null, url: 'javascript:alert(1)' }],
      educations: [],
      skills: [],
      projects: [],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [
        {
          platform: 'LeetCode',
          handle: null,
          profileUrl: null,
          problemsSolved: -5,
          rating: 1600,
          details: null,
          hallucinatedRank: 'Top 1%',
        },
      ],
    };

    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(hallucinatedPayload)),
    );

    await expect(
      extractProfileFromCvText('Asha Rao', {
        ...TEST_OPTIONS,
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_SCHEMA_VALIDATION_FAILED',
    });
  });

  it('7. handles authentication and access failures (HTTP 401 and 403)', async () => {
    const { fetchImpl: fetch401 } = createJsonFetchMock(401, {
      error: { message: 'Invalid API key' },
    });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl: fetch401,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_AUTH_ERROR',
    });

    const { fetchImpl: fetch403 } = createJsonFetchMock(403, {
      error: { message: 'Forbidden' },
    });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl: fetch403,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_AUTH_ERROR',
    });
  });

  it('8. handles rate limiting (HTTP 429)', async () => {
    const { fetchImpl } = createJsonFetchMock(429, {
      error: { message: 'Rate limit exceeded' },
    });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl,
      }),
    ).rejects.toThrowError(TooManyRequestsError);
  });

  it('9. handles request timeouts cleanly', async () => {
    const slowFetch: NemotronFetchLike = () =>
      new Promise((resolve) => {
        setTimeout(() => {
          resolve(
            new Response(JSON.stringify(chatCompletionEnvelope('{}')), { status: 200 }),
          );
        }, 200);
      });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        timeoutMs: 25,
        fetchImpl: slowFetch,
      }),
    ).rejects.toThrowError(GatewayTimeoutError);
  });

  it('10. handles upstream server failures (5xx) and model unavailability (404)', async () => {
    const { fetchImpl: fetch503 } = createJsonFetchMock(503, {
      error: { message: 'Service Unavailable' },
    });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl: fetch503,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_UPSTREAM_ERROR',
    });

    const { fetchImpl: fetch404 } = createJsonFetchMock(404, {
      error: { message: 'Model not found' },
    });

    await expect(
      extractProfileFromCvText('Sample CV content', {
        ...TEST_OPTIONS,
        fetchImpl: fetch404,
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_MODEL_UNAVAILABLE',
    });
  });

  it('11. persists all new normalized categories to database and allows full retrieval', async () => {
    const { client: db, getProfiles } = createInMemoryPrismaMock();
    const pdfBuffer = createSimplePdfBuffer([
      'Rohan Verma',
      'linkedin.com/in/rohan-verma | github.com/rohan-verma',
      'B.Tech CSE, DTU (2022 - 2026)',
      'Project: QueryOptimizer (Aug 2025 - Present) using TypeScript and PostgreSQL',
      'Research: Edge Inference Study (In Progress)',
      'Leadership: Systems Club Coordinator',
      'Competitive Programming: LeetCode 300+ solved, Rating 1600+',
      'Interests: Distributed Systems, Basketball',
    ]);

    const extractedPayload = {
      fullName: 'Rohan Verma',
      email: null,
      phone: null,
      location: null,
      headline: 'CS Student',
      summary: null,
      profileLinks: [
        { platform: 'linkedin', label: null, url: 'linkedin.com/in/rohan-verma' },
        { platform: 'github', label: null, url: 'github.com/rohan-verma' },
      ],
      educations: [
        {
          institution: 'DTU',
          degree: 'B.Tech',
          fieldOfStudy: 'CSE',
          startDate: '2022',
          endDate: '2026',
          description: null,
        },
      ],
      skills: [
        { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
        { name: 'PostgreSQL', category: 'Databases', evidenceType: 'demonstrated' },
      ],
      projects: [
        {
          title: 'QueryOptimizer',
          description: 'Built using TypeScript and PostgreSQL',
          technologies: ['TypeScript', 'PostgreSQL'],
          url: null,
          startDate: 'Aug 2025',
          endDate: 'Present',
          status: null,
        },
      ],
      experiences: [],
      achievements: [],
      interests: [{ name: 'Distributed Systems' }, { name: 'Basketball' }],
      researchWorks: [
        {
          title: 'Edge Inference Study',
          type: 'Research Article',
          domain: 'AI Systems',
          status: 'In Progress',
          startDate: null,
          endDate: null,
          description: 'Evaluates latency tradeoffs.',
        },
      ],
      leadershipRoles: [
        {
          organization: 'Systems Club',
          role: 'Coordinator',
          kind: 'leadership',
          location: null,
          startDate: null,
          endDate: null,
          description: 'Organized systems workshops.',
        },
      ],
      extracurriculars: [],
      competitiveProfiles: [
        {
          platform: 'LeetCode',
          handle: null,
          profileUrl: null,
          problemsSolved: 300,
          rating: 1600,
          details: '300+ solved, Rating 1600+',
        },
      ],
    };

    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(extractedPayload)),
    );

    const saved = await processUploadedCv('user_test_1', pdfBuffer, {
      db,
      aiOptions: { ...TEST_OPTIONS, fetchImpl },
    });

    expect(saved.fullName).toBe('Rohan Verma');
    expect(getProfiles()).toHaveLength(1);

    const retrieved = await getCurrentProfile('user_test_1', db);
    expect(retrieved.id).toBe(saved.id);
    expect(retrieved.profileLinks).toHaveLength(2);
    expect(retrieved.projects[0]?.startDate).toBe('Aug 2025');
    expect(retrieved.researchWorks).toHaveLength(1);
    expect(retrieved.leadershipRoles).toHaveLength(1);
    expect(retrieved.competitiveProfiles).toHaveLength(1);
    expect(retrieved.interests).toHaveLength(2);
    expect(retrieved.experiences).toEqual([]);
  });

  it('12. writes no database records when Nemotron extraction fails', async () => {
    const { client: db, getProfiles } = createInMemoryPrismaMock();
    const pdfBuffer = createSimplePdfBuffer([
      'Rohan Verma',
      'Computer Science Student at Delhi Technological University',
    ]);
    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope('{invalid json'),
    );

    await expect(
      processUploadedCv('user_test_2', pdfBuffer, {
        db,
        aiOptions: { ...TEST_OPTIONS, fetchImpl },
      }),
    ).rejects.toThrowError(BadGatewayError);

    expect(getProfiles()).toHaveLength(0);
  });

  it('13. rejects truncated model responses (finish_reason=length) without saving', async () => {
    const { client: db, getProfiles } = createInMemoryPrismaMock();
    const pdfBuffer = createSimplePdfBuffer([
      'Rohan Verma',
      'Computer Science Student at Delhi Technological University',
    ]);
    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope('{"fullName": "Rohan"', 'length'),
    );

    await expect(
      processUploadedCv('user_test_3', pdfBuffer, {
        db,
        aiOptions: { ...TEST_OPTIONS, fetchImpl },
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      code: 'AI_TRUNCATED_RESPONSE',
    });

    expect(getProfiles()).toHaveLength(0);
  });

  it('14. leaves zero partial database records when DB transaction fails after successful AI inference', async () => {
    const { client: db, getProfiles } = createInMemoryPrismaMock();
    const pdfBuffer = createSimplePdfBuffer([
      'Rohan Verma',
      'B.Tech CSE, DTU (2022 - 2026)',
    ]);

    const validPayload = {
      fullName: 'Rohan Verma',
      email: null,
      phone: null,
      location: null,
      headline: null,
      summary: null,
      profileLinks: [],
      educations: [
        {
          institution: 'DTU',
          degree: 'B.Tech',
          fieldOfStudy: 'CSE',
          startDate: '2022',
          endDate: '2026',
          description: null,
        },
      ],
      skills: [{ name: 'TypeScript', category: 'Languages', evidenceType: 'claimed' }],
      projects: [],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    };

    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(validPayload)),
    );

    const failingDb = {
      ...db,
      $transaction: vi.fn(async () => {
        throw new Error('Simulated Neon connection failure during transaction commit');
      }),
    } as unknown as typeof db;

    await expect(
      processUploadedCv('user_test_4', pdfBuffer, {
        db: failingDb,
        aiOptions: { ...TEST_OPTIONS, fetchImpl },
      }),
    ).rejects.toThrow('Simulated Neon connection failure during transaction commit');

    expect(getProfiles()).toHaveLength(0);
  });

  it('15. disables thinking tokens via chat_template_kwargs and falls back cleanly if provider rejects the parameter', async () => {
    const validPayload = {
      fullName: 'Meera Krishnan',
      email: 'meera@example.edu',
      phone: null,
      location: null,
      headline: null,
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
    };

    const callBodies: Array<Record<string, unknown>> = [];
    let callIndex = 0;
    const fallbackFetch: NemotronFetchLike = async (_url, init) => {
      callIndex += 1;
      callBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (callIndex === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter chat_template_kwargs' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify(chatCompletionEnvelope(JSON.stringify(validPayload))), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await extractProfileFromCvText('Meera Krishnan\nSkills: Python', {
      ...TEST_OPTIONS,
      fetchImpl: fallbackFetch,
    });

    expect(result.fullName).toBe('Meera Krishnan');
    expect(callBodies).toHaveLength(2);
    expect(callBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(callBodies[0]?.reasoning_effort).toBeUndefined();
    expect(callBodies[1]?.chat_template_kwargs).toBeUndefined();
    expect(callBodies[1]?.reasoning_effort).toBe('low');
  });

  it('16. tolerates benign LLM placeholder strings and null descriptions while preserving security checks', async () => {
    const noisyPayload = {
      fullName: 'Kabir Das',
      email: 'N/A',
      phone: 'not provided',
      location: 'none',
      headline: null,
      summary: 'null',
      profileLinks: [
        { platform: 'email', label: 'Email', url: 'mailto:kabir@example.com' },
        { platform: 'github', label: null, url: 'github.com/kabir-das' },
      ],
      educations: [
        {
          institution: 'IIT Madras',
          degree: 'B.Tech',
          fieldOfStudy: null,
          startDate: '2022',
          endDate: '2026',
          description: 'none',
        },
      ],
      skills: [{ name: 'Go', category: 'N/A', evidenceType: 'demonstrated' }],
      projects: [
        {
          title: 'EdgeCache',
          description: null,
          technologies: ['Go'],
          url: 'N/A',
          startDate: null,
          endDate: null,
          status: 'not specified',
        },
      ],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    };

    const { fetchImpl } = createJsonFetchMock(
      200,
      chatCompletionEnvelope(JSON.stringify(noisyPayload)),
    );

    const extracted = await extractProfileFromCvText('Kabir Das\nIIT Madras\nEdgeCache', {
      ...TEST_OPTIONS,
      fetchImpl,
    });

    expect(extracted.email).toBeNull();
    expect(extracted.phone).toBeNull();
    expect(extracted.location).toBeNull();
    expect(extracted.summary).toBeNull();
    expect(extracted.profileLinks).toEqual([
      { platform: 'github', label: null, url: 'https://github.com/kabir-das' },
    ]);
    expect(extracted.educations[0]?.fieldOfStudy).toBe('');
    expect(extracted.educations[0]?.description).toBeNull();
    expect(extracted.skills[0]?.category).toBeNull();
    expect(extracted.projects[0]?.description).toBe('');
    expect(extracted.projects[0]?.url).toBeNull();
    expect(extracted.projects[0]?.status).toBeNull();
  });
});
