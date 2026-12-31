import { describe, expect, it, vi } from 'vitest';
import {
  NemotronGateway,
  type NemotronFetchLike,
} from '../../src/ai/nemotronGateway.js';
import { createStructuredLogger, type LogRecord } from '../../src/config/logger.js';
import { ShutdownAbortedError } from '../../src/config/shutdownCoordinator.js';
import { PerHostRateLimiter } from '../../src/ingestion/rateLimiter.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  HYBRID_COMPONENT_WEIGHTS,
  HYBRID_SCORING_VERSION,
  SEMANTIC_PROMPT_VERSION,
  evaluateDeterministicMatch,
  evaluateHybridMatch,
  type HybridComponentScoresPayload,
  type NemotronGatewayLike,
} from '../../src/matching/index.js';
import { GatewayTimeoutError } from '../../src/utils/appError.js';
import type {
  OpportunityContentDigestInput,
  ProfileContentDigestInput,
} from '../../src/utils/matchingDigests.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function createClockHarness(startMs = 2_000_000) {
  let currentMs = startMs;
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    currentMs += ms;
  };
  return { now: () => currentMs, sleep };
}

function createGatewayWithFetch(fetchImpl: NemotronFetchLike) {
  const clock = createClockHarness();
  const logs: Array<{ level: string; line: string; record: LogRecord }> = [];
  const logger = createStructuredLogger({
    service: 'test-hybrid-engine',
    environment: 'test',
    level: 'debug',
    format: 'json',
    sink: (level, line, record) => {
      logs.push({ level, line, record });
    },
    now: () => new Date(clock.now()),
  });

  const rateLimiter = new PerHostRateLimiter({
    defaultPolicy: { maxConcurrent: 2, minDelayMs: 0 },
    now: clock.now,
    sleep: clock.sleep,
  });

  const gateway = new NemotronGateway({
    fetchImpl,
    apiKey: 'nvapi-hybrid-secret-key-98765',
    model: MODEL_ID,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter,
    logger,
    maxRetries: 2,
    baseBackoffMs: 10,
    maxBackoffMs: 50,
    maxRetryAfterMs: 60_000,
    defaultTotalTimeoutMs: 5_000,
    defaultAttemptTimeoutMs: 1_000,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0,
  });

  return { gateway, logger, logs };
}

function chatEnvelope(contentObj: unknown, model = MODEL_ID): Response {
  return new Response(
    JSON.stringify({
      model,
      usage: { prompt_tokens: 400, completion_tokens: 150, total_tokens: 550 },
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj),
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function createSampleProfile(
  overrides: Partial<ProfileContentDigestInput> = {},
): ProfileContentDigestInput {
  return {
    headline: 'Systems Engineer @alice_dev (alice@example.com) +1-415-555-0144',
    summary:
      'Built distributed databases at https://github.com/alice/db; SENSITIVE_RAW_CV_MARKER',
    location: 'Bengaluru, India',
    skills: [
      { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
      { name: 'PostgreSQL', category: 'Databases', evidenceType: 'claimed' },
    ],
    educations: [
      {
        institution: 'IIT Bombay',
        degree: 'B.Tech',
        fieldOfStudy: 'Computer Science',
        startDate: '2022',
        endDate: '2026',
        description: null,
      },
    ],
    projects: [
      {
        title: 'QueryMesh',
        description: 'Built distributed query planner in TypeScript.',
        technologies: ['TypeScript'],
      },
    ],
    experiences: [
      {
        organization: 'InfraCorp',
        role: 'Backend Intern',
        description: 'Improved TypeScript API throughput.',
      },
    ],
    researchWorks: [
      {
        title: 'Consensus Fault Tolerance',
        type: 'Paper',
        domain: 'Distributed Systems',
        status: 'Published',
        description: 'Benchmarked Raft recovery.',
      },
    ],
    preference: {
      preferredCategories: ['FELLOWSHIP'],
      preferredWorkModes: ['REMOTE'],
      preferredCountryCodes: ['IN'],
      currentDegreeLevel: 'BACHELORS',
      targetGraduationYear: 2026,
    },
    ...overrides,
  };
}

function createSampleOpportunity(
  overrides: Partial<OpportunityContentDigestInput> = {},
): OpportunityContentDigestInput {
  return {
    title: 'Distributed Systems Fellowship',
    description: 'Work on TypeScript and PostgreSQL query execution pipelines.',
    organization: 'Systems Foundation',
    category: 'FELLOWSHIP',
    countryCode: 'IN',
    location: 'Bengaluru',
    workMode: 'REMOTE',
    employmentType: 'FELLOWSHIP',
    eligibilityCriteria: 'Open to current Computer Science students graduating in 2026.',
    degreeRequirements: ['B.Tech'],
    graduationYears: [2026],
    applicationDeadline: new Date('2026-12-01T00:00:00.000Z'),
    status: 'OPEN',
    skills: [{ name: 'TypeScript' }, { name: 'PostgreSQL' }],
    ...overrides,
  };
}

function createValidModelJson(overrides: Record<string, unknown> = {}) {
  return {
    overallAssessment: 'INTERNAL_DIAGNOSTIC_RAW_MODEL_TEXT_SHOULD_NOT_REPLACE_EXPLANATION',
    projectExperienceAlignment: {
      score: 90,
      rationale: 'QueryMesh project and Backend Intern use TypeScript directly.',
      profileEvidenceIds: ['P-PRJ-1', 'P-SKL-1'],
      opportunityEvidenceIds: ['O-DESC-1', 'O-SKL-2'],
    },
    domainResearchAlignment: {
      score: 60,
      rationale: 'Consensus research and CS B.Tech align with distributed systems focus.',
      profileEvidenceIds: ['P-RES-1', 'P-EDU-1'],
      opportunityEvidenceIds: ['O-DESC-1'],
    },
    proseEligibilityAssessment: {
      status: 'LIKELY_ELIGIBLE',
      rationale: 'B.Tech 2026 aligns with stated 2026 B.Tech eligibility criteria.',
      profileEvidenceIds: ['P-EDU-1', 'P-PREF'],
      opportunityEvidenceIds: ['O-ELIG'],
    },
    skillEvidenceSignals: [
      {
        skillName: 'TypeScript',
        assessment: 'STRONG',
        rationale: 'Applied in QueryMesh and InfraCorp internship.',
        profileEvidenceIds: ['P-SKL-1', 'P-PRJ-1'],
        opportunityEvidenceIds: ['O-SKL-2'],
      },
    ],
    strengths: [
      {
        statement: 'Strong applied TypeScript distributed systems portfolio.',
        profileEvidenceIds: ['P-PRJ-1'],
        opportunityEvidenceIds: ['O-DESC-1'],
      },
    ],
    weaknesses: [
      {
        statement: 'PostgreSQL usage is claimed without dedicated project depth.',
        profileEvidenceIds: ['P-SKL-2'],
        opportunityEvidenceIds: ['O-SKL-1'],
      },
    ],
    ...overrides,
  };
}

describe('M4.2.3.3 Hybrid Matching Engine', () => {
  describe('Deterministic short-circuit and eligibility integrity', () => {
    it('short-circuits Stage A INELIGIBLE (CLOSED / EXPIRED / passed deadline) before building catalogs or calling gateway', async () => {
      const spy = vi.fn(async () => chatEnvelope(createValidModelJson()));
      const { gateway, logger } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      const cases: Array<Partial<OpportunityContentDigestInput>> = [
        { status: 'CLOSED' },
        { status: 'EXPIRED' },
        { status: 'OPEN', applicationDeadline: new Date('2026-05-01T00:00:00.000Z') },
      ];

      for (const oppOverride of cases) {
        const profile = createSampleProfile();
        const opportunity = createSampleOpportunity(oppOverride);
        const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });
        const result = await evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          gateway,
          logger,
        });

        expect(result.eligibilityStatus).toBe('INELIGIBLE');
        expect(result.overallScore).toBe(0);
        expect(result.componentScores).toBeNull();
        expect(result.confidence).toBe(det.confidence);
        expect(result.evidenceCoverage).toBe(det.evidenceCoverage);
        expect(result.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);
        expect(result.modelId).toBeNull();
        expect(result.promptVersion).toBeNull();
        expect(result.aiEvaluationStatus).toBe('SKIPPED_INELIGIBLE');
        expect(result.aiFallback).toMatchObject({ used: false, reasonCode: 'STAGE_A_INELIGIBLE' });
        expect(result.requestBudget).toBeNull();
      }

      expect(spy).not.toHaveBeenCalled();
    });

    it('proceeds to semantic evaluation on ELIGIBILITY_UNKNOWN and never lets model prose eligibility alter deterministic eligibilityStatus', async () => {
      const spy = vi.fn(async () =>
        chatEnvelope(
          createValidModelJson({
            proseEligibilityAssessment: {
              status: 'LIKELY_INELIGIBLE',
              rationale: 'Diagnostic opinion claiming ineligibility.',
              profileEvidenceIds: ['P-EDU-1'],
              opportunityEvidenceIds: ['O-ELIG'],
            },
          }),
        ),
      );
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      // Missing applicationDeadline and free-text eligibilityCriteria -> Stage A = ELIGIBILITY_UNKNOWN
      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity({
        applicationDeadline: null,
        eligibilityCriteria: 'Open to final-year CS students.',
      });

      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });
      expect(det.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');

      const result = await evaluateHybridMatch({ profile, opportunity, now: NOW, gateway });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN'); // Unchanged!
      expect(result.semanticEvaluation?.proseEligibilityAssessment.status).toBe(
        'LIKELY_INELIGIBLE',
      );
      expect(result.confidence).toBe(det.confidence);
      expect(result.evidenceCoverage).toBe(det.evidenceCoverage);
      expect(result.scoringVersion).toBe(HYBRID_SCORING_VERSION);
      expect(result.modelId).toBe(MODEL_ID);
      expect(result.promptVersion).toBe(SEMANTIC_PROMPT_VERSION);
    });
  });

  describe('Hybrid weighted mean, renormalization, and deterministic fallback math', () => {
    it('combines all 6 evaluated components using exact 35/10/15/10/20/10 weights and rounding', async () => {
      const spy = vi.fn(async () => chatEnvelope(createValidModelJson()));
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      const result = await evaluateHybridMatch({ profile, opportunity, now: NOW, gateway });

      expect(result.scoringVersion).toBe(HYBRID_SCORING_VERSION);
      expect(result.promptVersion).toBe(SEMANTIC_PROMPT_VERSION);
      expect(result.modelId).toBe(MODEL_ID);
      expect(result.aiEvaluationStatus).toBe('EVALUATED');
      expect(result.aiFallback).toEqual({
        used: false,
        reasonCode: null,
        failureCategory: null,
        mode: 'resilient',
      });

      const comp = result.componentScores as HybridComponentScoresPayload;
      expect(comp.mode).toBe('hybrid-v1');
      expect(comp.structuredSkillAlignment.weight).toBe(
        HYBRID_COMPONENT_WEIGHTS.structuredSkillAlignment,
      );
      expect(comp.keywordOverlap.weight).toBe(HYBRID_COMPONENT_WEIGHTS.keywordOverlap);
      expect(comp.preferenceAlignment.weight).toBe(HYBRID_COMPONENT_WEIGHTS.preferenceAlignment);
      expect(comp.lifecycleSignal.weight).toBe(HYBRID_COMPONENT_WEIGHTS.lifecycleSignal);
      expect(comp.semanticAlignment.projectExperienceAlignment.weight).toBe(20);
      expect(comp.semanticAlignment.domainResearchAlignment.weight).toBe(10);

      const activeComponents = [
        comp.structuredSkillAlignment,
        comp.keywordOverlap,
        comp.preferenceAlignment,
        comp.lifecycleSignal,
        comp.semanticAlignment.projectExperienceAlignment,
        comp.semanticAlignment.domainResearchAlignment,
      ].filter((c) => c.status === 'EVALUATED' && c.score !== null);

      const expectedWeightTotal = activeComponents.reduce((acc, c) => acc + c.weight, 0);
      const expectedScore = Math.round(
        activeComponents.reduce((acc, c) => acc + c.score! * c.weight, 0) / expectedWeightTotal,
      );

      expect(comp.activeWeightTotal).toBe(expectedWeightTotal);
      expect(result.overallScore).toBe(expectedScore);
      expect(Number.isInteger(result.overallScore)).toBe(true);
      expect(Number.isFinite(result.overallScore)).toBe(true);

      // M4.2.2 coverage & confidence remain identical; model overallAssessment is diagnostic only
      expect(result.confidence).toBe(det.confidence);
      expect(result.evidenceCoverage).toBe(det.evidenceCoverage);
      expect(result.semanticEvaluation?.overallAssessmentDiagnostic).toBe(
        'INTERNAL_DIAGNOSTIC_RAW_MODEL_TEXT_SHOULD_NOT_REPLACE_EXPLANATION',
      );
      expect(result.explanation).not.toContain(
        'INTERNAL_DIAGNOSTIC_RAW_MODEL_TEXT_SHOULD_NOT_REPLACE_EXPLANATION',
      );
      expect(result.explanation).toContain(`Hybrid score ${result.overallScore}/100`);
    });

    it('renormalizes accurately when only project/experience semantic component is evaluated (weight 10 excluded, not zeroed)', async () => {
      // domainResearchAlignment fails citations -> marked UNAVAILABLE, projectExperienceAlignment passes (weight 20)
      const spy = vi.fn(async () =>
        chatEnvelope(
          createValidModelJson({
            domainResearchAlignment: {
              score: 0,
              rationale: 'Uncited domain claim.',
              profileEvidenceIds: [],
              opportunityEvidenceIds: [],
            },
          }),
        ),
      );
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      const result = await evaluateHybridMatch({ profile, opportunity, now: NOW, gateway });
      const comp = result.componentScores as HybridComponentScoresPayload;

      expect(result.scoringVersion).toBe(HYBRID_SCORING_VERSION);
      expect(comp.semanticAlignment.projectExperienceAlignment.status).toBe('EVALUATED');
      expect(comp.semanticAlignment.domainResearchAlignment.status).toBe('UNAVAILABLE');
      expect(comp.semanticAlignment.domainResearchAlignment.score).toBeNull();

      // Deterministic components (35+10+15+10 = 70 when all evaluated) + 20 = 90
      const detActive = [
        { s: det.componentScores!.structuredSkillAlignment.score, w: 35, st: det.componentScores!.structuredSkillAlignment.status },
        { s: det.componentScores!.keywordOverlap.score, w: 10, st: det.componentScores!.keywordOverlap.status },
        { s: det.componentScores!.preferenceAlignment.score, w: 15, st: det.componentScores!.preferenceAlignment.status },
        { s: det.componentScores!.lifecycleSignal.score, w: 10, st: det.componentScores!.lifecycleSignal.status },
      ].filter((x) => x.st === 'EVALUATED' && x.s !== null);
      const expectedWeight = detActive.reduce((a, x) => a + x.w, 0) + 20;
      const expectedScore = Math.round(
        (detActive.reduce((a, x) => a + x.s! * x.w, 0) + 90 * 20) / expectedWeight,
      );

      expect(comp.activeWeightTotal).toBe(expectedWeight);
      expect(result.overallScore).toBe(expectedScore);
    });

    it('renormalizes accurately when only domain/research semantic component is evaluated and structuredSkillAlignment is UNAVAILABLE', async () => {
      // Sparse projects/experiences/demonstrated-skills -> projectExperienceAlignment !catalogEligible -> UNAVAILABLE (weight 20 excluded)
      // Empty opportunity skills -> structuredSkillAlignment UNAVAILABLE (weight 35 excluded)
      const spy = vi.fn(async () =>
        chatEnvelope(
          createValidModelJson({
            projectExperienceAlignment: {
              score: 0,
              rationale: 'No project evidence.',
              profileEvidenceIds: [],
              opportunityEvidenceIds: [],
            },
            domainResearchAlignment: {
              score: 84,
              rationale: 'Research paper aligns well.',
              profileEvidenceIds: ['P-RES-1', 'P-EDU-1'],
              opportunityEvidenceIds: ['O-DESC-1'],
            },
            skillEvidenceSignals: [],
            strengths: [
              {
                statement: 'Strong domain research match.',
                profileEvidenceIds: ['P-RES-1'],
                opportunityEvidenceIds: ['O-DESC-1'],
              },
            ],
            weaknesses: [],
          }),
        ),
      );
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      const profile = createSampleProfile({
        skills: [{ name: 'Python', evidenceType: 'claimed' }],
        projects: [],
        experiences: [],
      });
      const opportunity = createSampleOpportunity({
        skills: [],
      });
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      const result = await evaluateHybridMatch({ profile, opportunity, now: NOW, gateway });
      const comp = result.componentScores as HybridComponentScoresPayload;

      expect(result.scoringVersion).toBe(HYBRID_SCORING_VERSION);
      expect(comp.structuredSkillAlignment.status).toBe('UNAVAILABLE');
      expect(comp.semanticAlignment.projectExperienceAlignment.status).toBe('UNAVAILABLE');
      expect(comp.semanticAlignment.domainResearchAlignment.status).toBe('EVALUATED');
      expect(comp.semanticAlignment.domainResearchAlignment.score).toBe(84);

      const detActive = [
        { s: det.componentScores!.keywordOverlap.score, w: 10, st: det.componentScores!.keywordOverlap.status },
        { s: det.componentScores!.preferenceAlignment.score, w: 15, st: det.componentScores!.preferenceAlignment.status },
        { s: det.componentScores!.lifecycleSignal.score, w: 10, st: det.componentScores!.lifecycleSignal.status },
      ].filter((x) => x.st === 'EVALUATED' && x.s !== null);
      const expectedWeight = detActive.reduce((a, x) => a + x.w, 0) + 10;
      const expectedScore = Math.round(
        (detActive.reduce((a, x) => a + x.s! * x.w, 0) + 84 * 10) / expectedWeight,
      );

      expect(comp.activeWeightTotal).toBe(expectedWeight);
      expect(result.overallScore).toBe(expectedScore);
    });

    it('returns deterministic M4.2.2 scoring with zero gateway calls when sparse/truncated catalogs have no eligible semantic evidence (including in strict mode)', async () => {
      const spy = vi.fn(async () => chatEnvelope(createValidModelJson()));
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      // Profile with interests only -> both semantic alignment components !catalogEligible
      const profile = createSampleProfile({
        skills: [],
        projects: [],
        experiences: [],
        educations: [],
        researchWorks: [],
        preference: null,
        interests: [{ name: 'PostgreSQL' }],
      });
      const opportunity = createSampleOpportunity();
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      for (const mode of ['resilient', 'strict'] as const) {
        const result = await evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: mode,
          gateway,
        });

        expect(result.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);
        expect(result.modelId).toBeNull();
        expect(result.promptVersion).toBeNull();
        expect(result.overallScore).toBe(det.overallScore);
        expect(result.componentScores).toEqual(det.componentScores);
        expect(result.aiEvaluationStatus).toBe('FALLBACK_DETERMINISTIC');
        expect(result.aiFallback).toMatchObject({
          used: true,
          reasonCode: 'NO_SEMANTIC_COMPONENTS_AVAILABLE',
          mode,
        });
      }

      // Zero unnecessary gateway calls occurred in either mode
      expect(spy).not.toHaveBeenCalled();

      // Contrast: when eligible evidence DOES exist, an actual provider failure propagates in strict mode
      const failingSpy = vi.fn(async () => new Response('down', { status: 503 }));
      const { gateway: failingGateway } = createGatewayWithFetch(
        failingSpy as unknown as NemotronFetchLike,
      );
      await expect(
        evaluateHybridMatch({
          profile: createSampleProfile(),
          opportunity,
          now: NOW,
          aiFailureMode: 'strict',
          gateway: failingGateway,
        }),
      ).rejects.toMatchObject({ code: 'AI_UPSTREAM_ERROR' });
    });
  });

  describe('Failure policies (resilient vs strict, non-fallbackable errors, cancellation)', () => {
    it('falls back in resilient mode and propagates in strict mode across recoverable provider/response errors', async () => {
      const recoverableFetchScenarios: Array<{
        name: string;
        fetchImpl: NemotronFetchLike;
        expectedReason: string;
      }> = [
        {
          name: '429 retry exhaustion',
          fetchImpl: (async () =>
            new Response('rate limited', {
              status: 429,
              headers: { 'Retry-After': '0' },
            })) as unknown as NemotronFetchLike,
          expectedReason: 'AI_QUOTA_EXCEEDED',
        },
        {
          name: '503 retry exhaustion',
          fetchImpl: (async () =>
            new Response('unavailable', { status: 503 })) as unknown as NemotronFetchLike,
          expectedReason: 'AI_UPSTREAM_ERROR',
        },
        {
          name: 'network transport failure',
          fetchImpl: (async () => {
            throw new Error('ECONNRESET');
          }) as unknown as NemotronFetchLike,
          expectedReason: 'AI_UPSTREAM_ERROR',
        },
        {
          name: '3xx redirect rejection',
          fetchImpl: (async () =>
            ({
              status: 302,
              type: 'default',
              headers: new Headers({ Location: 'https://evil.example/' }),
              body: { cancel: async () => undefined },
            }) as unknown as Response) as unknown as NemotronFetchLike,
          expectedReason: 'AI_REDIRECT_REJECTED',
        },
        {
          name: 'malformed model JSON',
          fetchImpl: (async () => chatEnvelope('{broken json')) as unknown as NemotronFetchLike,
          expectedReason: 'AI_MALFORMED_OUTPUT',
        },
        {
          name: 'schema invalid output',
          fetchImpl: (async () =>
            chatEnvelope({ overallAssessment: 'only one field' })) as unknown as NemotronFetchLike,
          expectedReason: 'AI_SCHEMA_VALIDATION_FAILED',
        },
        {
          name: 'ungrounded citations (AI_UNGROUNDED_OUTPUT)',
          fetchImpl: (async () =>
            chatEnvelope(
              createValidModelJson({
                projectExperienceAlignment: {
                  score: 90,
                  rationale: 'Hallucinated citations.',
                  profileEvidenceIds: ['P-FAKE-1', 'P-FAKE-2', 'P-FAKE-3'],
                  opportunityEvidenceIds: ['O-DESC-1'],
                },
              }),
            )) as unknown as NemotronFetchLike,
          expectedReason: 'AI_UNGROUNDED_OUTPUT',
        },
      ];

      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      for (const scenario of recoverableFetchScenarios) {
        const { gateway } = createGatewayWithFetch(scenario.fetchImpl);

        const resilientResult = await evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          gateway,
        });

        expect(resilientResult.scoringVersion, scenario.name).toBe(
          DETERMINISTIC_SCORING_VERSION,
        );
        expect(resilientResult.modelId, scenario.name).toBeNull();
        expect(resilientResult.promptVersion, scenario.name).toBeNull();
        expect(resilientResult.overallScore, scenario.name).toBe(det.overallScore);
        expect(resilientResult.componentScores, scenario.name).toEqual(det.componentScores);
        expect(resilientResult.aiEvaluationStatus, scenario.name).toBe('FALLBACK_DETERMINISTIC');
        expect(resilientResult.aiFallback, scenario.name).toMatchObject({
          used: true,
          reasonCode: scenario.expectedReason,
          mode: 'resilient',
        });

        await expect(
          evaluateHybridMatch({
            profile,
            opportunity,
            now: NOW,
            aiFailureMode: 'strict',
            gateway,
          }),
        ).rejects.toMatchObject({ code: scenario.expectedReason });
      }

      // Gateway timeout also falls back in resilient and throws GatewayTimeoutError in strict
      const timeoutGateway: NemotronGatewayLike = {
        completeJson: vi.fn(async () => {
          throw new GatewayTimeoutError('Timed out');
        }),
      };
      const timeoutResilient = await evaluateHybridMatch({
        profile,
        opportunity,
        now: NOW,
        aiFailureMode: 'resilient',
        gateway: timeoutGateway,
      });
      expect(timeoutResilient.aiFallback.used).toBe(true);
      expect(timeoutResilient.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'strict',
          gateway: timeoutGateway,
        }),
      ).rejects.toBeInstanceOf(GatewayTimeoutError);
    });

    it('never swallows 401, 403, 404/invalid model, unsupported param, invalid payload, local validation, or programming errors in resilient mode', async () => {
      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();

      const nonFallbackHttpCases: Array<{ status: number; body: unknown; expectedCode: string }> = [
        { status: 401, body: { error: 'Unauthorized' }, expectedCode: 'AI_AUTH_ERROR' },
        { status: 403, body: { error: 'Forbidden' }, expectedCode: 'AI_PERMISSION_DENIED' },
        { status: 404, body: { error: 'Model not found' }, expectedCode: 'AI_MODEL_UNAVAILABLE' },
        { status: 400, body: { error: 'Invalid model identifier' }, expectedCode: 'AI_MODEL_UNAVAILABLE' },
        { status: 400, body: { error: 'Requested model does not exist' }, expectedCode: 'AI_MODEL_UNAVAILABLE' },
        {
          status: 400,
          body: { error: 'Unsupported parameter reasoning_effort' },
          expectedCode: 'AI_UNSUPPORTED_PARAMETER',
        },
        {
          status: 400,
          body: { error: 'Malformed messages payload' },
          expectedCode: 'AI_INVALID_REQUEST_PAYLOAD',
        },
        { status: 400, body: '', expectedCode: 'AI_INVALID_REQUEST_PAYLOAD' },
        { status: 422, body: { detail: 'Validation error' }, expectedCode: 'AI_INVALID_REQUEST_PAYLOAD' },
      ];

      for (const c of nonFallbackHttpCases) {
        for (const mode of ['resilient', 'strict'] as const) {
          const { gateway } = createGatewayWithFetch(
            (async () =>
              new Response(typeof c.body === 'string' ? c.body : JSON.stringify(c.body), {
                status: c.status,
                headers: { 'Content-Type': 'application/json' },
              })) as unknown as NemotronFetchLike,
          );

          await expect(
            evaluateHybridMatch({
              profile,
              opportunity,
              now: NOW,
              aiFailureMode: mode,
              gateway,
            }),
          ).rejects.toMatchObject({ code: c.expectedCode });
        }
      }

      // Local clock / Zod / baseUrl validation errors throw with zero gateway calls
      const neverCalledGateway: NemotronGatewayLike = {
        completeJson: vi.fn(),
      };
      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: new Date('invalid'),
          aiFailureMode: 'resilient',
          gateway: neverCalledGateway,
        }),
      ).rejects.toBeInstanceOf(TypeError);

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity: { ...opportunity, title: 123 as unknown as string },
          now: NOW,
          aiFailureMode: 'resilient',
          gateway: neverCalledGateway,
        }),
      ).rejects.toMatchObject({ name: 'ZodError' });

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'invalid' as unknown as 'resilient',
          gateway: neverCalledGateway,
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID' });

      expect(neverCalledGateway.completeJson).not.toHaveBeenCalled();

      // Local request-budget validation failure fails loudly in resilient mode
      const { gateway: badUrlGateway } = createGatewayWithFetch(
        vi.fn() as unknown as NemotronFetchLike,
      );
      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          baseUrl: 'https://user:pass@integrate.api.nvidia.com/v1',
          gateway: badUrlGateway,
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID' });

      for (const badModel of [null as unknown as string, '', '   ']) {
        await expect(
          evaluateHybridMatch({
            profile,
            opportunity,
            now: NOW,
            aiFailureMode: 'resilient',
            model: badModel,
            gateway: neverCalledGateway,
          }),
        ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });

        await expect(
          evaluateHybridMatch({
            profile,
            opportunity,
            now: NOW,
            aiFailureMode: 'strict',
            model: badModel,
            gateway: neverCalledGateway,
          }),
        ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });
      }

      // Programming errors (e.g. TypeError inside gateway) are never confused with fallback
      const bugGateway: NemotronGatewayLike = {
        completeJson: async () => {
          throw new TypeError('Cannot read properties of undefined');
        },
      };
      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          gateway: bugGateway,
        }),
      ).rejects.toBeInstanceOf(TypeError);
    });

    it('propagates caller AbortSignal and ShutdownAbortedError immediately in resilient mode without fallback', async () => {
      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();

      const shutdownController = new AbortController();
      shutdownController.abort(new ShutdownAbortedError('Server draining'));

      const spy = vi.fn(async () => chatEnvelope(createValidModelJson()));
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          signal: shutdownController.signal,
          gateway,
        }),
      ).rejects.toBeInstanceOf(ShutdownAbortedError);
      expect(spy).not.toHaveBeenCalled();

      // Mid-flight cancellation
      const midFlight = new AbortController();
      const slowFetch: NemotronFetchLike = (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      const { gateway: slowGateway } = createGatewayWithFetch(slowFetch);

      setTimeout(() => midFlight.abort(), 10);

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          signal: midFlight.signal,
          gateway: slowGateway,
        }),
      ).rejects.toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 });

      // Cancellation during retry backoff sleep (attempt 1 gets 503, aborts during sleep -> no attempt 2, no fallback)
      const retryCancel = new AbortController();
      const retryFetchSpy = vi.fn(async () => new Response('down', { status: 503 }));
      const retryGateway = new NemotronGateway({
        fetchImpl: retryFetchSpy as unknown as NemotronFetchLike,
        apiKey: 'nvapi-hybrid-secret-key-98765',
        model: MODEL_ID,
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        maxRetries: 2,
        baseBackoffMs: 50,
        sleep: async (_ms, signal) => {
          retryCancel.abort();
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
          }
        },
        random: () => 0,
      });

      await expect(
        evaluateHybridMatch({
          profile,
          opportunity,
          now: NOW,
          aiFailureMode: 'resilient',
          signal: retryCancel.signal,
          gateway: retryGateway,
        }),
      ).rejects.toMatchObject({ code: 'REQUEST_ABORTED', statusCode: 499 });
      expect(retryFetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Verification integration, outbound privacy, and safe logging', () => {
    it('strips invalid citations and ungrounded skill signals while keeping M4.2.2 skills and eligibility intact', async () => {
      const spy = vi.fn(async () =>
        chatEnvelope(
          createValidModelJson({
            skillEvidenceSignals: [
              {
                skillName: 'TypeScript',
                assessment: 'STRONG',
                rationale: 'Verified TypeScript usage.',
                profileEvidenceIds: ['P-SKL-1'],
                opportunityEvidenceIds: ['O-SKL-2'],
              },
              {
                skillName: 'Kubernetes', // NOT in opportunity skills -> dropped
                assessment: 'STRONG',
                rationale: 'Invented skill.',
                profileEvidenceIds: ['P-SKL-1'],
                opportunityEvidenceIds: ['O-SKL-2'],
              },
            ],
            strengths: [
              {
                statement: 'Strong TypeScript projects.',
                profileEvidenceIds: ['P-PRJ-1', 'P-META'], // P-META invalid -> stripped cleanly (1 invalid)
                opportunityEvidenceIds: ['O-DESC-1'],
              },
              {
                statement: 'One-sided strength missing opp ID.',
                profileEvidenceIds: ['P-PRJ-1'],
                opportunityEvidenceIds: [],
              },
            ],
          }),
        ),
      );
      const { gateway } = createGatewayWithFetch(spy as unknown as NemotronFetchLike);

      const profile = createSampleProfile();
      const opportunity = createSampleOpportunity();
      const det = evaluateDeterministicMatch({ profile, opportunity, now: NOW });

      const result = await evaluateHybridMatch({ profile, opportunity, now: NOW, gateway });

      expect(result.matchingSkills).toEqual(det.matchingSkills);
      expect(result.missingSkills).toEqual(det.missingSkills);
      expect(result.semanticEvaluation?.skillEvidenceSignals.map((s) => s.skillName)).toEqual([
        'TypeScript',
      ]);
      expect(result.semanticEvaluation?.strengths).toHaveLength(1);
      expect(
        result.semanticEvaluation?.strengths[0]?.profileCitations.map((c) => c.id),
      ).toEqual(['P-PRJ-1']);
      expect(result.verifiedSemanticEvidence.length).toBeGreaterThanOrEqual(4);
    });

    it('sends exactly 1 redacted POST request with zero PII and logs zero CV/PII/raw model output', async () => {
      const capturedBodies: string[] = [];
      const spy = vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(String(init?.body ?? ''));
        return chatEnvelope(createValidModelJson());
      });
      const { gateway, logger, logs } = createGatewayWithFetch(
        spy as unknown as NemotronFetchLike,
      );

      const result = await evaluateHybridMatch({
        profile: createSampleProfile(),
        opportunity: createSampleOpportunity(),
        now: NOW,
        gateway,
        logger,
      });

      expect(result.scoringVersion).toBe(HYBRID_SCORING_VERSION);
      expect(spy).toHaveBeenCalledTimes(1);

      const wireBody = capturedBodies[0] ?? '';
      expect(wireBody).not.toContain('alice@example.com');
      expect(wireBody).not.toContain('@alice_dev');
      expect(wireBody).not.toContain('415-555-0144');
      expect(wireBody).not.toContain('https://github.com/alice/db');
      expect(wireBody).toContain('<UNTRUSTED_OPPORTUNITY_DATA>');
      expect(wireBody).toContain('<UNTRUSTED_CANDIDATE_PROFILE_DATA>');

      // Also check fallback logging contains zero sensitive data or raw model text
      const ungroundedFetch = vi.fn(async () =>
        chatEnvelope(
          createValidModelJson({
            overallAssessment: 'RAW_SENSITIVE_MODEL_ASSESSMENT_MUST_NOT_BE_LOGGED',
            projectExperienceAlignment: {
              score: 90,
              rationale: 'RAW_RATIONALE_MUST_NOT_BE_LOGGED',
              profileEvidenceIds: ['P-FAKE-1', 'P-FAKE-2', 'P-FAKE-3'],
              opportunityEvidenceIds: ['O-DESC-1'],
            },
          }),
        ),
      );
      const { gateway: badGateway, logger: badLogger, logs: badLogs } = createGatewayWithFetch(
        ungroundedFetch as unknown as NemotronFetchLike,
      );
      await evaluateHybridMatch({
        profile: createSampleProfile(),
        opportunity: createSampleOpportunity(),
        now: NOW,
        gateway: badGateway,
        logger: badLogger,
      });

      const allSerializedLogs = JSON.stringify([...logs, ...badLogs]);
      expect(allSerializedLogs).not.toContain('nvapi-hybrid-secret-key-98765');
      expect(allSerializedLogs).not.toContain('SENSITIVE_RAW_CV_MARKER');
      expect(allSerializedLogs).not.toContain('alice@example.com');
      expect(allSerializedLogs).not.toContain('RAW_SENSITIVE_MODEL_ASSESSMENT_MUST_NOT_BE_LOGGED');
      expect(allSerializedLogs).not.toContain('RAW_RATIONALE_MUST_NOT_BE_LOGGED');
      expect(allSerializedLogs).not.toContain(
        'INTERNAL_DIAGNOSTIC_RAW_MODEL_TEXT_SHOULD_NOT_REPLACE_EXPLANATION',
      );
    });

    it('canonicalizes verified NVIDIA NIM serving model alias while preserving distinct models untouched', async () => {
      const aliasSpy = vi.fn(async () =>
        chatEnvelope(createValidModelJson(), 'private/nvidia/nemotron-3.5-super-120b-a12b'),
      );
      const { gateway: aliasGateway } = createGatewayWithFetch(
        aliasSpy as unknown as NemotronFetchLike,
      );

      const aliasResult = await evaluateHybridMatch({
        profile: createSampleProfile(),
        opportunity: createSampleOpportunity(),
        now: NOW,
        gateway: aliasGateway,
      });

      expect(aliasResult.aiEvaluationStatus).toBe('EVALUATED');
      expect(aliasResult.modelId).toBe(MODEL_ID);

      const distinctSpy = vi.fn(async () =>
        chatEnvelope(createValidModelJson(), 'nvidia/nemotron-3.5-lightning-30b-a3b'),
      );
      const { gateway: distinctGateway } = createGatewayWithFetch(
        distinctSpy as unknown as NemotronFetchLike,
      );

      const distinctResult = await evaluateHybridMatch({
        profile: createSampleProfile(),
        opportunity: createSampleOpportunity(),
        now: NOW,
        gateway: distinctGateway,
      });

      expect(distinctResult.aiEvaluationStatus).toBe('EVALUATED');
      expect(distinctResult.modelId).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    });
  });
});
