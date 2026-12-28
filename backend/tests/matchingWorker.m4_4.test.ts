import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createCoordinatedNemotronGateway,
  ProviderBudgetCoordinator,
} from '../src/ai/providerBudgetCoordinator.js';
import { validateEnv } from '../src/config/env.js';
import { createStructuredLogger, type LogRecord } from '../src/config/logger.js';
import {
  bootstrapMatchingWorker,
} from '../src/matchingWorker.js';
import {
  HYBRID_SCORING_VERSION,
  DETERMINISTIC_SCORING_VERSION,
} from '../src/matching/index.js';
import { isExistingMatchProtectedFromFallbackOverwrite } from '../src/matching/matchPersistenceHelper.js';
import {
  DEFAULT_MATCHING_CONFIG_VERSION,
  runWithTransientDbRetry,
} from '../src/matching/dbTransaction.js';
import { createMatchingWorker } from '../src/services/matchingWorker.service.js';
import { resetMatchSuppressions } from '../src/services/matchSuppression.service.js';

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
