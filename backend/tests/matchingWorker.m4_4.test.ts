import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import {
  createCoordinatedNemotronGateway,
  ProviderBudgetCoordinator,
} from '../src/ai/providerBudgetCoordinator.js';
import { validateEnv } from '../src/config/env.js';
import { createStructuredLogger, type LogRecord } from '../src/config/logger.js';
import { bootstrapMatchingWorker } from '../src/matchingWorker.js';
import {
  resolveConfiguredModelId,
  resolveExecutableModelId,
} from '../src/matching/freshness.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  HYBRID_SCORING_VERSION,
  SEMANTIC_PROMPT_VERSION,
  evaluateHybridMatch,
  type HybridMatchResult,
} from '../src/matching/index.js';
import { isExistingMatchProtectedFromFallbackOverwrite } from '../src/matching/matchPersistenceHelper.js';
import {
  DEFAULT_MATCHING_CONFIG_VERSION,
  runWithTransientDbRetry,
} from '../src/matching/dbTransaction.js';
import { reconcileMatchingState } from '../src/services/matchRecalculation.service.js';
import {
  createMatchingWorker,
  executeClaimedMatchJob,
} from '../src/services/matchingWorker.service.js';
import { resetMatchSuppressions } from '../src/services/matchSuppression.service.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../src/utils/matchingDigests.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createValidBaseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@ep-test-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require',
    NVIDIA_API_KEY: 'nvapi-test-key-00000000',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    JWT_SECRET: 'test_jwt_secret_minimum_32_characters_long_1234',
    ...overrides,
  };
}

describe('M4.4 Matching Worker, Coordinator & Non-Overwrite Unit Suite', () => {
  it('defaults MATCHING_WORKER_ENABLED to false and enforces HEARTBEAT < LEASE_DURATION', () => {
    const defaultEnv = validateEnv(createValidBaseEnv());
    expect(defaultEnv.MATCHING_WORKER_ENABLED).toBe(false);
    expect(defaultEnv.MATCHING_WORKER_HEARTBEAT_INTERVAL_MS).toBeLessThan(
      defaultEnv.MATCHING_WORKER_LEASE_DURATION_MS,
    );

    expect(() =>
      validateEnv(
        createValidBaseEnv({
          MATCHING_WORKER_LEASE_DURATION_MS: '10000',
          MATCHING_WORKER_HEARTBEAT_INTERVAL_MS: '10000',
        }),
      ),
    ).toThrow(/MATCHING_WORKER_HEARTBEAT_INTERVAL_MS/);
  });

  it('bootstrapMatchingWorker stays inactive when MATCHING_WORKER_ENABLED=false and handles early signal abort cleanly', async () => {
    const logs: LogRecord[] = [];
    const logger = createStructuredLogger({
      service: 'matching-worker-test',
      environment: 'test',
      level: 'info',
      format: 'json',
      sink: (_lvl, _line, rec) => logs.push(rec),
    });

    const disabledEnv = validateEnv(createValidBaseEnv({ MATCHING_WORKER_ENABLED: 'false' }));
    const disabledBoot = await bootstrapMatchingWorker({
      env: disabledEnv,
      logger,
      enableForceExitTimer: false,
    });
    expect(disabledBoot.started).toBe(false);
    expect(disabledBoot.reason).toBe('WORKER_DISABLED');

    const signalTarget = new EventEmitter();
    const enabledEnv = validateEnv(createValidBaseEnv({ MATCHING_WORKER_ENABLED: 'true' }));
    let exitCode: number | null = null;

    const fakeDb = {
      $queryRaw: vi.fn().mockImplementation(async () => {
        signalTarget.emit('SIGTERM');
        return [{ '?column?': 1 }];
      }),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('../src/generated/prisma/client.js').PrismaClient;

    const abortedBoot = await bootstrapMatchingWorker({
      env: enabledEnv,
      db: fakeDb,
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 500,
      forceExitTimeoutMs: 1000,
      logger,
      onExit: (code) => {
        exitCode = code;
      },
    });
    abortedBoot.detachSignals();

    expect(abortedBoot.started).toBe(false);
    expect(abortedBoot.reason).toBe('SHUTDOWN_REQUESTED');
    expect(exitCode).toBe(0);
  });

  it('createMatchingWorker respects enabled=false and bounded graceful stop when idle', async () => {
    const logs: LogRecord[] = [];
    const logger = createStructuredLogger({
      service: 'matching-worker-test',
      environment: 'test',
      level: 'info',
      format: 'json',
      sink: (_lvl, _line, rec) => logs.push(rec),
    });

    const worker = createMatchingWorker({
      enabled: false,
      logger,
    });

    const res = await worker.start();
    expect(res).toEqual({ started: false, reason: 'WORKER_DISABLED' });
    const stopRes = await worker.stop({ timeoutMs: 100 });
    expect(stopRes).toEqual({ drained: true, timedOut: false });
  });

  it('isExistingMatchProtectedFromFallbackOverwrite enforces exact 5-part invariant and ignores computedAt skew', () => {
    const base = {
      profileDigest: 'p-digest-1',
      opportunityDigest: 'o-digest-1',
      matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
      scoringVersion: HYBRID_SCORING_VERSION,
      aiEvaluationStatus: 'EVALUATED' as const,
      eligibilityStatus: 'ELIGIBLE' as const,
      verifiedEvidence: null,
    };

    // Protects current hybrid match
    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: base,
        freshProfileDigest: 'p-digest-1',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        opportunityApplicationDeadline: new Date('2027-01-01T00:00:00Z'),
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(true);

    // Protects authoritative INELIGIBLE match
    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: {
          ...base,
          scoringVersion: DETERMINISTIC_SCORING_VERSION,
          aiEvaluationStatus: 'SKIPPED_INELIGIBLE',
          eligibilityStatus: 'INELIGIBLE',
        },
        freshProfileDigest: 'p-digest-1',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        opportunityApplicationDeadline: new Date('2026-01-01T00:00:00Z'),
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(true);

    // Does NOT protect existing FALLBACK_DETERMINISTIC
    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: {
          ...base,
          scoringVersion: DETERMINISTIC_SCORING_VERSION,
          aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
        },
        freshProfileDigest: 'p-digest-1',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        opportunityApplicationDeadline: null,
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(false);

    // Does NOT protect when digest changed or config version bumped or deadline newly passed
    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: base,
        freshProfileDigest: 'p-digest-2',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        opportunityApplicationDeadline: null,
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(false);

    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: base,
        freshProfileDigest: 'p-digest-1',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: 'other-cfg',
        opportunityApplicationDeadline: null,
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(false);

    expect(
      isExistingMatchProtectedFromFallbackOverwrite({
        existing: base,
        freshProfileDigest: 'p-digest-1',
        freshOpportunityDigest: 'o-digest-1',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        opportunityApplicationDeadline: new Date('2026-11-01T00:00:00Z'),
        referenceClockMs: Date.parse('2026-12-01T00:00:00Z'),
      }),
    ).toBe(false);
  });

  it('ProviderBudgetCoordinator fails closed with AI_BUDGET_COORDINATOR_UNAVAILABLE and never calls upstream gateway', async () => {
    const logs: LogRecord[] = [];
    const logger = createStructuredLogger({
      service: 'budget-coordinator-test',
      environment: 'test',
      level: 'error',
      format: 'json',
      sink: (_lvl, _line, rec) => logs.push(rec),
    });

    const failingDb = {
      $transaction: async () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), {
          code: '57014',
        });
      },
    } as unknown as import('../src/generated/prisma/client.js').PrismaClient;

    const coordinator = new ProviderBudgetCoordinator(failingDb, { logger });
    const baseGateway = {
      completeJson: vi.fn(),
    };

    const coordinated = createCoordinatedNemotronGateway({
      coordinator,
      baseGateway,
      priorityClass: 'BACKGROUND',
      ownerId: 'worker-test-1',
      logger,
    });

    await expect(
      coordinated.completeJson({
        operation: 'semantic_match',
        messages: [{ role: 'user', content: 'test' }],
        maxTokens: 100,
      }),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'AI_BUDGET_COORDINATOR_UNAVAILABLE',
    });
    expect(baseGateway.completeJson).not.toHaveBeenCalled();
  });

  it('resetMatchSuppressions strictly validates GLOBAL, CONFIG, and PAIR scope arguments', async () => {
    const dummyDb = {} as import('../src/generated/prisma/client.js').PrismaClient;

    await expect(
      resetMatchSuppressions({ scope: 'GLOBAL', reason: '   ' }, dummyDb),
    ).rejects.toMatchObject({ code: 'INVALID_RESET_REASON' });

    await expect(
      resetMatchSuppressions(
        { scope: 'GLOBAL', profileId: 'p1', reason: 'bad global args' },
        dummyDb,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_RESET_SCOPE_ARGS' });

    await expect(
      resetMatchSuppressions(
        { scope: 'CONFIG', reason: 'missing config version' },
        dummyDb,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_RESET_SCOPE_ARGS' });

    await expect(
      resetMatchSuppressions(
        { scope: 'PAIR', profileId: 'p1', reason: 'missing opp id' },
        dummyDb,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_RESET_SCOPE_ARGS' });
  });

  it('runWithTransientDbRetry retries 40P01/40001/55P03 within bound and stops cleanly after maxRetries', async () => {
    let attempts = 0;
    const result = await runWithTransientDbRetry(
      async (attempt) => {
        attempts += 1;
        if (attempt < 2) {
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
        return 'ok';
      },
      {
        maxRetries: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
        sleep: async () => undefined,
      },
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);

    await expect(
      runWithTransientDbRetry(
        async () => {
          throw Object.assign(new Error('could not serialize access'), { code: '40001' });
        },
        {
          maxRetries: 2,
          baseDelayMs: 1,
          maxDelayMs: 5,
          sleep: async () => undefined,
        },
      ),
    ).rejects.toThrow(/could not serialize access/);
  });
});

interface ReconcileTestMatchRow {
  profileId: string;
  opportunityId: string;
  profileDigest: string;
  opportunityDigest: string;
  matchingConfigVersion: string;
  eligibilityStatus: 'ELIGIBLE' | 'ELIGIBILITY_UNKNOWN' | 'INELIGIBLE';
  scoringVersion: string;
  aiEvaluationStatus: 'EVALUATED' | 'SKIPPED_INELIGIBLE' | 'FALLBACK_DETERMINISTIC';
  promptVersion: string | null;
  modelId: string | null;
  verifiedEvidence: Record<string, unknown> | null;
}

function flattenRawSql(firstArg: unknown, restArgs: readonly unknown[]): {
  sqlText: string;
  values: unknown[];
} {
  if (
    firstArg &&
    typeof firstArg === 'object' &&
    'strings' in firstArg &&
    'values' in firstArg &&
    Array.isArray((firstArg as { strings: unknown }).strings) &&
    Array.isArray((firstArg as { values: unknown }).values)
  ) {
    const obj = firstArg as { strings: readonly string[]; values: readonly unknown[] };
    return { sqlText: obj.strings.join(' ? '), values: [...obj.values] };
  }
  if (Array.isArray(firstArg)) {
    return { sqlText: (firstArg as readonly string[]).join(' ? '), values: [...restArgs] };
  }
  return { sqlText: String(firstArg ?? ''), values: [...restArgs] };
}

function createReconcileSqlHarness(input: {
  profiles: Array<{ id: string; contentDigest: string }>;
  opportunities: Array<{ id: string; contentDigest: string; applicationDeadline: Date | null }>;
  matches: ReconcileTestMatchRow[];
  now?: Date;
}) {
  const now = input.now ?? new Date('2026-06-01T00:00:00.000Z');
  const enqueuedPairs: Array<{ profileId: string; opportunityId: string }> = [];
  const capturedReconcileQueries: Array<{ sqlText: string; values: unknown[] }> = [];

  const handleQueryRaw = async (queryArg: unknown, ...restArgs: unknown[]) => {
    const { sqlText, values } = flattenRawSql(queryArg, restArgs);

    if (sqlText.includes('/* match:reconcile_pairs */')) {
      capturedReconcileQueries.push({ sqlText, values });

      const configVersion = String(values[2]);
      const ineligibleScoringVersion = String(values[3]);
      const evaluatedScoringVersion = String(values[4]);
      const activePromptVersion = String(values[5]);
      const activeModelIsNull = Boolean(values[6]);
      const equivalentModelIds = Array.isArray(values[7])
        ? values[7].filter((v): v is string => typeof v === 'string')
        : [];
      const fallbackScoringVersion = String(values[8]);
      const batchLimit = Number(values[10] ?? 100);

      const candidatePairs: Array<{
        profileId: string;
        opportunityId: string;
        profileDigest: string;
        opportunityDigest: string;
      }> = [];

      for (const profile of input.profiles) {
        for (const opportunity of input.opportunities) {
          const isCurrentInSql = input.matches.some((om) => {
            if (
              om.profileId !== profile.id ||
              om.opportunityId !== opportunity.id ||
              om.profileDigest !== profile.contentDigest ||
              om.opportunityDigest !== opportunity.contentDigest ||
              om.matchingConfigVersion !== configVersion
            ) {
              return false;
            }

            const deadlineOk =
              om.eligibilityStatus === 'INELIGIBLE' ||
              opportunity.applicationDeadline === null ||
              opportunity.applicationDeadline.getTime() > now.getTime();
            if (!deadlineOk) return false;

            const ineligibleCurrent =
              om.eligibilityStatus === 'INELIGIBLE' &&
              om.scoringVersion === ineligibleScoringVersion;

            const modelMatches =
              activeModelIsNull ||
              (om.modelId !== null && equivalentModelIds.includes(om.modelId));
            const evaluatedCurrent =
              om.scoringVersion === evaluatedScoringVersion &&
              om.aiEvaluationStatus === 'EVALUATED' &&
              om.promptVersion === activePromptVersion &&
              modelMatches;

            const fallbackReason = (om.verifiedEvidence?.aiFallback as { reasonCode?: unknown } | undefined)
              ?.reasonCode;
            const deterministicNoSemanticCurrent =
              om.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC' &&
              om.scoringVersion === fallbackScoringVersion &&
              fallbackReason === 'NO_SEMANTIC_COMPONENTS_AVAILABLE';

            return ineligibleCurrent || evaluatedCurrent || deterministicNoSemanticCurrent;
          });

          if (!isCurrentInSql) {
            candidatePairs.push({
              profileId: profile.id,
              opportunityId: opportunity.id,
              profileDigest: profile.contentDigest,
              opportunityDigest: opportunity.contentDigest,
            });
          }
        }
      }

      return candidatePairs.slice(0, batchLimit);
    }

    return [];
  };

  const handleExecuteRaw = async (queryArg: unknown, ...restArgs: unknown[]) => {
    const { sqlText, values } = flattenRawSql(queryArg, restArgs);
    if (sqlText.includes('INSERT INTO "MatchRecalculationJob"')) {
      enqueuedPairs.push({
        profileId: String(values[1]),
        opportunityId: String(values[2]),
      });
      return 1;
    }
    return 0;
  };

  const client = {
    $executeRaw: vi.fn(handleExecuteRaw),
    $queryRaw: vi.fn(handleQueryRaw),
    profile: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    opportunity: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(client);
    },
  } as unknown as PrismaClient;

  return { client, enqueuedPairs, capturedReconcileQueries };
}

function buildFakeHybridResult(modelId: string | null): HybridMatchResult {
  return {
    eligibilityStatus: 'ELIGIBLE',
    eligibilityChecks: [],
    overallScore: 84,
    componentScores: {
      mode: 'hybrid-v1',
      structuredSkillAlignment: {
        score: 90,
        weight: 35,
        status: 'EVALUATED',
        rationale: 'Matched core skills.',
      },
      keywordOverlap: {
        score: 80,
        weight: 10,
        status: 'EVALUATED',
        rationale: 'Strong keyword match.',
      },
      preferenceAlignment: {
        score: 75,
        weight: 15,
        status: 'EVALUATED',
        rationale: 'Aligned preference.',
      },
      lifecycleSignal: {
        score: 80,
        weight: 10,
        status: 'EVALUATED',
        rationale: 'Open opportunity.',
      },
      semanticAlignment: {
        projectExperienceAlignment: {
          score: 88,
          weight: 20,
          status: 'EVALUATED',
          rationale: 'Strong project alignment.',
        },
        domainResearchAlignment: {
          score: 72,
          weight: 10,
          status: 'EVALUATED',
          rationale: 'Relevant domain experience.',
        },
      },
      activeWeightTotal: 100,
    },
    confidence: 'HIGH',
    evidenceCoverage: 0.9,
    matchingSkills: ['TypeScript'],
    missingSkills: [],
    strengths: ['Strong TypeScript background'],
    weaknesses: [],
    explanation: 'Strong hybrid match.',
    verifiedEvidence: [],
    verifiedSemanticEvidence: [],
    semanticEvaluation: null,
    scoringVersion: HYBRID_SCORING_VERSION,
    promptVersion: SEMANTIC_PROMPT_VERSION,
    modelId,
    profileDigest: 'p-digest-1',
    opportunityDigest: 'o-digest-1',
    aiEvaluationStatus: 'EVALUATED',
    aiFallback: {
      used: false,
      reasonCode: null,
      failureCategory: null,
      mode: 'resilient',
    },
    requestBudget: null,
  };
}

describe('M4.4 Reconciliation & Worker Model Identity Consistency', () => {
  const originalNvidiaModel = process.env.NVIDIA_MODEL;

  afterEach(() => {
    if (originalNvidiaModel === undefined) {
      delete process.env.NVIDIA_MODEL;
    } else {
      process.env.NVIDIA_MODEL = originalNvidiaModel;
    }
  });

  it('reconcileMatchingState enqueues EVALUATED matches on promptVersion/model mismatch while preserving NIM aliases, INELIGIBLE, and NO_SEMANTIC_COMPONENTS_AVAILABLE', async () => {
    const baseProfile = { id: 'prof-1', contentDigest: 'pd-1' };
    const baseOpp = {
      id: 'opp-1',
      contentDigest: 'od-1',
      applicationDeadline: new Date('2027-01-01T00:00:00.000Z'),
    };
    const baseMatch: ReconcileTestMatchRow = {
      profileId: 'prof-1',
      opportunityId: 'opp-1',
      profileDigest: 'pd-1',
      opportunityDigest: 'od-1',
      matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
      eligibilityStatus: 'ELIGIBLE',
      scoringVersion: HYBRID_SCORING_VERSION,
      aiEvaluationStatus: 'EVALUATED',
      promptVersion: SEMANTIC_PROMPT_VERSION,
      modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      verifiedEvidence: null,
    };

    // 1. Mismatched promptVersion -> enqueued
    const promptMismatch = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, promptVersion: 'm4.2.3-semantic-v0' }],
    });
    const r1 = await reconcileMatchingState(promptMismatch.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r1.pairsEnqueued).toBe(1);
    expect(promptMismatch.enqueuedPairs).toEqual([{ profileId: 'prof-1', opportunityId: 'opp-1' }]);
    expect(promptMismatch.capturedReconcileQueries[0]?.sqlText).toContain('om."promptVersion" =');
    expect(promptMismatch.capturedReconcileQueries[0]?.sqlText).toContain('om."modelId" = ANY(');

    // 2. Genuinely different active model -> enqueued
    const modelMismatch = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b' }],
    });
    const r2 = await reconcileMatchingState(modelMismatch.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r2.pairsEnqueued).toBe(1);

    // 3a. Verified NIM alias equivalence: stored alias, active canonical -> NOT enqueued
    const aliasStored = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, modelId: 'private/nvidia/nemotron-3.5-super-120b-a12b' }],
    });
    const r3a = await reconcileMatchingState(aliasStored.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r3a.pairsEnqueued).toBe(0);

    // 3b. Verified NIM alias equivalence: stored canonical, active alias -> NOT enqueued
    const aliasActive = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b' }],
    });
    const r3b = await reconcileMatchingState(aliasActive.client, {
      activeModelId: 'private/nvidia/nemotron-3.5-super-120b-a12b',
    });
    expect(r3b.pairsEnqueued).toBe(0);

    // 4. Unknown custom model IDs remain distinct -> enqueued
    const unknownDistinct = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, modelId: 'nvidia/custom-alpha' }],
    });
    const r4 = await reconcileMatchingState(unknownDistinct.client, {
      activeModelId: 'nvidia/custom-beta',
    });
    expect(r4.pairsEnqueued).toBe(1);

    // 5. null stored modelId when active model is configured -> enqueued
    const nullStoredModel = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [{ ...baseMatch, modelId: null }],
    });
    const r5 = await reconcileMatchingState(nullStoredModel.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r5.pairsEnqueued).toBe(1);

    // 6. Already-current EVALUATED match -> NOT enqueued
    const currentMatch = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [baseOpp],
      matches: [baseMatch],
    });
    const r6 = await reconcileMatchingState(currentMatch.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r6.pairsEnqueued).toBe(0);

    // 7. INELIGIBLE and FALLBACK_DETERMINISTIC (NO_SEMANTIC_COMPONENTS_AVAILABLE) stay skipped
    const deterministicMatches = createReconcileSqlHarness({
      profiles: [baseProfile],
      opportunities: [
        baseOpp,
        { id: 'opp-2', contentDigest: 'od-2', applicationDeadline: baseOpp.applicationDeadline },
      ],
      matches: [
        {
          ...baseMatch,
          opportunityId: 'opp-1',
          opportunityDigest: 'od-1',
          eligibilityStatus: 'INELIGIBLE',
          scoringVersion: DETERMINISTIC_SCORING_VERSION,
          aiEvaluationStatus: 'SKIPPED_INELIGIBLE',
          promptVersion: null,
          modelId: null,
        },
        {
          ...baseMatch,
          opportunityId: 'opp-2',
          opportunityDigest: 'od-2',
          eligibilityStatus: 'ELIGIBLE',
          scoringVersion: DETERMINISTIC_SCORING_VERSION,
          aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
          promptVersion: null,
          modelId: null,
          verifiedEvidence: {
            aiFallback: {
              used: true,
              reasonCode: 'NO_SEMANTIC_COMPONENTS_AVAILABLE',
              failureCategory: 'semantic_unavailable',
              mode: 'resilient',
            },
          },
        },
      ],
    });
    const r7 = await reconcileMatchingState(deterministicMatches.client, {
      activeModelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    });
    expect(r7.pairsEnqueued).toBe(0);

    // 8a. Explicit null or blank activeModelId is rejected loudly without querying DB
    await expect(
      reconcileMatchingState(deterministicMatches.client, {
        activeModelId: null as unknown as string,
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });
    await expect(
      reconcileMatchingState(deterministicMatches.client, {
        activeModelId: '   ',
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });

    // 8b. Unconfigured env (NVIDIA_MODEL unset + activeModelId omitted) skips only model check while still enforcing promptVersion
    const savedEnvModel = process.env.NVIDIA_MODEL;
    delete process.env.NVIDIA_MODEL;
    try {
      const unconfiguredEnvPromptMismatch = createReconcileSqlHarness({
        profiles: [baseProfile],
        opportunities: [baseOpp],
        matches: [{ ...baseMatch, modelId: null, promptVersion: 'old-prompt' }],
      });
      const r8 = await reconcileMatchingState(unconfiguredEnvPromptMismatch.client);
      expect(r8.pairsEnqueued).toBe(1);

      const unconfiguredEnvCurrentPrompt = createReconcileSqlHarness({
        profiles: [baseProfile],
        opportunities: [baseOpp],
        matches: [{ ...baseMatch, modelId: 'some-prior-model' }],
      });
      const r8Current = await reconcileMatchingState(unconfiguredEnvCurrentPrompt.client);
      expect(r8Current.pairsEnqueued).toBe(0);
    } finally {
      if (savedEnvModel === undefined) {
        delete process.env.NVIDIA_MODEL;
      } else {
        process.env.NVIDIA_MODEL = savedEnvModel;
      }
    }
  });

  it('worker propagates injected model override consistently across freshness, evaluation, and reconciliation without leaking env defaults', async () => {
    process.env.NVIDIA_MODEL = 'nvidia/env-default-model';
    const mock = createInMemoryPrismaMock();
    const user = await mock.client.user.create({
      data: { email: 'worker-di@example.com', passwordHash: 'hash', fullName: 'Worker DI' },
    });
    const profile = await mock.client.profile.create({
      data: { userId: user.id, headline: 'Backend Engineer', summary: 'Systems' },
    });
    const opp = await mock.client.opportunity.create({
      data: {
        dedupeKey: 'worker-di-opp',
        title: 'AI Systems Fellowship',
        category: 'FELLOWSHIP',
        description: 'Build distributed ML systems.',
        applicationUrl: 'https://example.com/apply',
        canonicalApplicationUrl: 'https://example.com/apply',
        countryCode: 'US',
        workMode: 'REMOTE',
        status: 'OPEN',
        applicationDeadline: new Date('2027-01-01T00:00:00.000Z'),
      },
    });
    const freshProfile = await mock.client.profile.findUnique({ where: { id: profile.id } });
    const freshOpp = await mock.client.opportunity.findUnique({ where: { id: opp.id } });
    const pDigest = computeProfileContentDigest(freshProfile!);
    const oDigest = computeOpportunityContentDigest(freshOpp!);

    // Stored match uses env default model, so injected override MUST treat it as STALE and re-evaluate
    await mock.client.opportunityMatch.create({
      data: {
        profileId: profile.id,
        opportunityId: opp.id,
        eligibilityStatus: 'ELIGIBLE',
        eligibilityChecks: [],
        overallScore: 70,
        componentScores: {},
        confidence: 'HIGH',
        evidenceCoverage: 0.9,
        matchingSkills: [],
        missingSkills: [],
        strengths: [],
        weaknesses: [],
        explanation: 'Old env model result.',
        verifiedEvidence: { aiEvaluationStatus: 'EVALUATED' },
        scoringVersion: HYBRID_SCORING_VERSION,
        promptVersion: SEMANTIC_PROMPT_VERSION,
        modelId: 'nvidia/env-default-model',
        aiEvaluationStatus: 'EVALUATED',
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        profileDigest: pDigest,
        opportunityDigest: oDigest,
        computedAt: new Date('2026-06-01T00:00:00.000Z'),
      },
    });

    const evalModelsSeen: Array<string | undefined> = [];
    const evalFn = vi.fn(async (input) => {
      evalModelsSeen.push(input.model);
      return {
        ...buildFakeHybridResult(input.model ?? null),
        profileDigest: input.profileDigest!,
        opportunityDigest: input.opportunityDigest!,
      };
    });

    let claimServed = false;
    let activeLeaseToken = 'lease-di-1';
    let skippedAlreadyCurrent = false;
    const capturedReconcileValues: unknown[][] = [];

    const workerDb = {
      profile: {
        ...mock.client.profile,
        findMany: vi.fn().mockResolvedValue([]),
      },
      opportunity: {
        ...mock.client.opportunity,
        findMany: vi.fn().mockResolvedValue([]),
      },
      opportunityMatch: {
        ...mock.client.opportunityMatch,
        findUnique: async (args: Parameters<typeof mock.client.opportunityMatch.findUnique>[0]) => {
          const found = await mock.client.opportunityMatch.findUnique(args);
          return found
            ? { ...found, matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION }
            : null;
        },
      },
      $executeRaw: vi.fn(async (queryArg: unknown, ...restArgs: unknown[]) => {
        const { sqlText } = flattenRawSql(queryArg, restArgs);
        if (sqlText.includes("'SKIPPED_ALREADY_CURRENT'")) {
          skippedAlreadyCurrent = true;
        }
        return 1;
      }),
      $queryRaw: vi.fn(async (queryArg: unknown, ...restArgs: unknown[]) => {
        const { sqlText, values } = flattenRawSql(queryArg, restArgs);
        if (sqlText.includes('/* match:reconcile_pairs */')) {
          capturedReconcileValues.push(values);
          return [];
        }
        if (sqlText.includes('FROM "MatchSuppressionState"')) {
          return [{ currentEpoch: 1 }];
        }
        if (
          sqlText.includes('WITH claimed AS MATERIALIZED') &&
          sqlText.includes('FROM "MatchRecalculationJob"')
        ) {
          if (claimServed) return [];
          claimServed = true;
          activeLeaseToken = String(values[1] ?? 'lease-di-1');
          return [
            {
              id: 'job-di-1',
              profileId: profile.id,
              opportunityId: opp.id,
              matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
              attemptCount: 0,
              staleDeferralCount: 0,
              workerId: String(values[0] ?? 'worker-di-test'),
              leaseToken: activeLeaseToken,
            },
          ];
        }
        if (sqlText.includes('SELECT') && sqlText.includes('FROM "MatchRecalculationJob"')) {
          return [
            {
              id: 'job-di-1',
              profileId: profile.id,
              opportunityId: opp.id,
              matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
              status: 'RUNNING',
              workerId: 'worker-di-test',
              leaseToken: activeLeaseToken,
              leaseExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
              attemptCount: 0,
              staleDeferralCount: 0,
              cancelRequested: false,
              cancellationReason: null,
              baselineEpoch: 1,
              targetProfileDigest: pDigest,
              targetOpportunityDigest: oDigest,
              dbNow: new Date('2026-06-01T00:00:00.000Z'),
            },
          ];
        }
        if (sqlText.includes('SELECT clock_timestamp() AS "dbNow"')) {
          return [{ dbNow: new Date('2026-06-01T00:00:00.000Z') }];
        }
        return [];
      }),
      async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(workerDb);
      },
    } as unknown as PrismaClient;

    // 1. Injected model override overrides env default across reconcile + freshness + evalFn
    const worker = createMatchingWorker({
      db: workerDb,
      enabled: true,
      workerId: 'worker-di-test',
      model: 'nvidia/override-model',
      providerBudgetCoordinator: null,
      evaluateHybridMatchImpl: evalFn,
      heartbeatIntervalMs: 0,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    });
    expect(worker.config.model).toBe('nvidia/override-model');

    const cycle1 = await worker.runCycle(new Date('2026-06-01T00:00:00.000Z'));
    expect(cycle1.ranReconciliation).toBe(true);
    expect(cycle1.jobsSucceeded).toBe(1);
    expect(skippedAlreadyCurrent).toBe(false);
    expect(evalModelsSeen).toEqual(['nvidia/override-model']);
    expect(capturedReconcileValues[0]?.[7]).toEqual(['nvidia/override-model']);
    const persistedAfterCycle1 = mock.getOpportunityMatches();
    expect(persistedAfterCycle1[0]?.modelId).toBe('nvidia/override-model');

    // 2. Alias injection canonicalizes once: stored canonical match is treated CURRENT (skipped without eval)
    await mock.client.opportunityMatch.update({
      where: { profileId_opportunityId: { profileId: profile.id, opportunityId: opp.id } },
      data: { modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
    });
    claimServed = false;
    evalFn.mockClear();
    const aliasWorker = createMatchingWorker({
      db: workerDb,
      enabled: true,
      workerId: 'worker-di-test',
      model: 'private/nvidia/nemotron-3.5-super-120b-a12b',
      providerBudgetCoordinator: null,
      evaluateHybridMatchImpl: evalFn,
      heartbeatIntervalMs: 0,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    });
    expect(aliasWorker.config.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    const cycle2 = await aliasWorker.runCycle(new Date('2026-06-01T00:00:00.000Z'));
    expect(cycle2.jobsSucceeded).toBe(1);
    expect(skippedAlreadyCurrent).toBe(true);
    expect(evalFn).not.toHaveBeenCalled();
    expect(capturedReconcileValues[1]?.[7]).toEqual([
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'private/nvidia/nemotron-3.5-super-120b-a12b',
    ]);

    // 3. Omitting model falls back to env default across freshness, evalFn, and reconcile
    claimServed = false;
    skippedAlreadyCurrent = false;
    evalModelsSeen.length = 0;
    const defaultWorker = createMatchingWorker({
      db: workerDb,
      enabled: true,
      workerId: 'worker-di-test',
      providerBudgetCoordinator: null,
      evaluateHybridMatchImpl: evalFn,
      heartbeatIntervalMs: 0,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
    });
    expect(defaultWorker.config.model).toBe('nvidia/env-default-model');
    const cycle3 = await defaultWorker.runCycle(new Date('2026-06-01T00:00:00.000Z'));
    expect(cycle3.jobsSucceeded).toBe(1);
    expect(evalModelsSeen).toEqual(['nvidia/env-default-model']);
    expect(capturedReconcileValues[2]?.[7]).toEqual(['nvidia/env-default-model']);

    // 4. Deterministic INELIGIBLE match stays skipped without eval even when a custom model override is set
    await mock.client.opportunityMatch.update({
      where: { profileId_opportunityId: { profileId: profile.id, opportunityId: opp.id } },
      data: {
        eligibilityStatus: 'INELIGIBLE',
        scoringVersion: DETERMINISTIC_SCORING_VERSION,
        aiEvaluationStatus: 'SKIPPED_INELIGIBLE',
        promptVersion: null,
        modelId: null,
        verifiedEvidence: { aiEvaluationStatus: 'SKIPPED_INELIGIBLE' },
      },
    });
    evalFn.mockClear();
    skippedAlreadyCurrent = false;
    const directOutcome = await executeClaimedMatchJob(
      {
        id: 'job-di-det',
        profileId: profile.id,
        opportunityId: opp.id,
        matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        attemptCount: 0,
        staleDeferralCount: 0,
        workerId: 'worker-di-test',
        leaseToken: activeLeaseToken,
        snapshotProfileDigest: pDigest,
        snapshotOpportunityDigest: oDigest,
        baselineEpoch: 1n,
      },
      {
        db: workerDb,
        model: 'nvidia/override-model',
        providerBudgetCoordinator: null,
        evaluateHybridMatchImpl: evalFn,
        leaseDurationMs: 30_000,
        heartbeatIntervalMs: 0,
        suppressionTtlMs: 60_000,
        maxStaleDeferrals: 3,
        maxAttempts: 3,
        now: () => new Date('2026-06-01T00:00:00.000Z'),
      },
    );
    expect(directOutcome).toBe('SUCCEEDED');
    expect(skippedAlreadyCurrent).toBe(true);
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('rejects null, empty, and whitespace worker model overrides before reconciliation, evaluation, or persistence', async () => {
    const previousNvidiaModel = process.env.NVIDIA_MODEL;
    try {
      process.env.NVIDIA_MODEL = 'nvidia/env-default-model';
      const evalSpy = vi.fn();
      const neverTouchedDb = {
        $queryRaw: vi.fn(),
        $executeRaw: vi.fn(),
        profile: { findUnique: vi.fn(), findMany: vi.fn() },
        opportunity: { findUnique: vi.fn(), findMany: vi.fn() },
        opportunityMatch: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
        $transaction: vi.fn(),
      } as unknown as PrismaClient;

      // 1. resolveConfiguredModelId / resolveExecutableModelId distinguish omitted env vs invalid explicit overrides
      expect(resolveConfiguredModelId('private/nvidia/nemotron-3.5-super-120b-a12b')).toBe(
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
      );
      expect(() => resolveConfiguredModelId(null as unknown as string)).toThrowError(
        /model identifier|expected a non-empty model string/i,
      );
      expect(() => resolveConfiguredModelId('')).toThrowError(/must not be empty/i);
      expect(() => resolveConfiguredModelId('   ')).toThrowError(/must not be empty/i);

      for (const invalidModel of [null as unknown as string, '', '   ']) {
        expect(() => resolveExecutableModelId(invalidModel)).toThrowError();
        expect(() =>
          createMatchingWorker({
            db: neverTouchedDb,
            enabled: true,
            model: invalidModel,
            providerBudgetCoordinator: null,
            evaluateHybridMatchImpl: evalSpy,
          }),
        ).toThrowError();
        expect(() =>
          createMatchingWorker({
            db: neverTouchedDb,
            enabled: false,
            model: invalidModel,
            providerBudgetCoordinator: null,
            evaluateHybridMatchImpl: evalSpy,
          }),
        ).toThrowError();

        await expect(
          executeClaimedMatchJob(
            {
              id: 'job-invalid-model',
              profileId: 'prof-1',
              opportunityId: 'opp-1',
              matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
              attemptCount: 0,
              staleDeferralCount: 0,
              workerId: 'worker-test',
              leaseToken: 'lease-1',
              snapshotProfileDigest: 'pd',
              snapshotOpportunityDigest: 'od',
              baselineEpoch: 1n,
            },
            {
              db: neverTouchedDb,
              model: invalidModel,
              providerBudgetCoordinator: null,
              evaluateHybridMatchImpl: evalSpy,
              leaseDurationMs: 30_000,
              heartbeatIntervalMs: 0,
              suppressionTtlMs: 60_000,
              maxStaleDeferrals: 3,
              maxAttempts: 3,
            },
          ),
        ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });
      }

      // 2. When NVIDIA_MODEL is missing, enabled worker and executable runCycle reject before touching DB or gateway
      delete process.env.NVIDIA_MODEL;
      expect(resolveConfiguredModelId()).toBeNull();
      expect(() => resolveExecutableModelId()).toThrowError(/NVIDIA_MODEL/i);
      expect(() =>
        createMatchingWorker({
          db: neverTouchedDb,
          enabled: true,
          providerBudgetCoordinator: null,
          evaluateHybridMatchImpl: evalSpy,
        }),
      ).toThrowError(/NVIDIA_MODEL/i);

      const disabledWorkerWithoutEnv = createMatchingWorker({
        db: neverTouchedDb,
        enabled: false,
        providerBudgetCoordinator: null,
        evaluateHybridMatchImpl: evalSpy,
      });
      expect(disabledWorkerWithoutEnv.config.model).toBeUndefined();
      await expect(disabledWorkerWithoutEnv.runCycle()).rejects.toMatchObject({
        code: 'LOCAL_REQUEST_INVALID',
        statusCode: 400,
      });

      // 3. env.ts still requires NVIDIA_MODEL in validated runtime configuration
      expect(() => validateEnv(createValidBaseEnv({ NVIDIA_MODEL: '   ' }))).toThrow(/NVIDIA_MODEL/);
      expect(() => validateEnv(createValidBaseEnv({ NVIDIA_MODEL: undefined }))).toThrow(/NVIDIA_MODEL/);

      // 4. evaluateHybridMatch also rejects null/empty model overrides in both resilient and strict modes without invoking gateway
      const gatewaySpy = { completeJson: vi.fn() };
      const mock = createInMemoryPrismaMock();
      const user = await mock.client.user.create({
        data: { email: 'hybrid-model@example.com', passwordHash: 'h', fullName: 'Hybrid Model' },
      });
      const prof = await mock.client.profile.create({
        data: { userId: user.id, headline: 'ML Engineer', summary: 'PyTorch' },
      });
      const opp = await mock.client.opportunity.create({
        data: {
          dedupeKey: 'hybrid-model-opp',
          title: 'AI Fellowship',
          category: 'FELLOWSHIP',
          description: 'Build ML systems with PyTorch.',
          applicationUrl: 'https://example.com/fellowship',
          canonicalApplicationUrl: 'https://example.com/fellowship',
          countryCode: 'US',
          workMode: 'REMOTE',
          status: 'OPEN',
          applicationDeadline: new Date('2027-01-01T00:00:00.000Z'),
        },
      });

      for (const invalidModel of [null as unknown as string, '', '   ']) {
        await expect(
          evaluateHybridMatch({
            profile: prof,
            opportunity: opp,
            now: new Date('2026-06-01T00:00:00.000Z'),
            aiFailureMode: 'resilient',
            model: invalidModel,
            gateway: gatewaySpy,
          }),
        ).rejects.toMatchObject({ code: 'LOCAL_REQUEST_INVALID', statusCode: 400 });
      }

      expect(evalSpy).not.toHaveBeenCalled();
      expect(gatewaySpy.completeJson).not.toHaveBeenCalled();
      expect(neverTouchedDb.$queryRaw).not.toHaveBeenCalled();
      expect(neverTouchedDb.$executeRaw).not.toHaveBeenCalled();
      expect(neverTouchedDb.$transaction).not.toHaveBeenCalled();
    } finally {
      if (previousNvidiaModel === undefined) {
        delete process.env.NVIDIA_MODEL;
      } else {
        process.env.NVIDIA_MODEL = previousNvidiaModel;
      }
    }
  });
});
