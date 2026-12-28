import type { StructuredLogger } from './logger.js';

export interface HttpMetricsSnapshot {
  requestsTotal: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  status503: number;
  durationMsTotal: number;
  durationMsMax: number;
  durationMsAvg: number;
}

export interface ReadinessMetricsSnapshot {
  checksTotal: number;
  failuresTotal: number;
  timeoutsTotal: number;
  lastReady: boolean | null;
  lastCheckedAt: string | null;
}

export interface IngestionWorkerMetricsSnapshot {
  cyclesTotal: number;
  cycleFailuresTotal: number;
  runsExecutedTotal: number;
  runsSucceededTotal: number;
  runsPartialTotal: number;
  runsFailedTotal: number;
  runsSkippedRunningTotal: number;
  staleRunsRecoveredTotal: number;
  deadlinesExpiredTotal: number;
}

export interface MatchingWorkerMetricsSnapshot {
  cyclesTotal: number;
  cycleFailuresTotal: number;
  fanoutChunksProcessedTotal: number;
  fanoutJobsEnqueuedTotal: number;
  jobsClaimedTotal: number;
  jobsSucceededTotal: number;
  jobsFallbackRequeuedTotal: number;
  jobsFallbackSuppressedTotal: number;
  jobsStaleDeferredTotal: number;
  jobsStaleExhaustedTotal: number;
  jobsOperationalRetriedTotal: number;
  jobsReleasedOnShutdownTotal: number;
  reconcileRunsTotal: number;
}

export interface AiMetricsSnapshot {
  callsTotal: number;
  failuresTotal: number;
  budgetExhaustedTotal: number;
  rateLimitedTotal: number;
}

export interface MetricsSnapshot {
  startedAt: string;
  capturedAt: string;
  http: HttpMetricsSnapshot;
  readiness: ReadinessMetricsSnapshot;
  ingestion: IngestionWorkerMetricsSnapshot;
  matching: MatchingWorkerMetricsSnapshot;
  ai: AiMetricsSnapshot;
}

export interface MetricsRecorder {
  recordHttpRequest(statusCode: number, durationMs: number): void;
  recordReadinessCheck(outcome: { ready: boolean; code?: string }): void;
  recordIngestionCycle(outcome: {
    failed?: boolean;
    executedCount?: number;
    successCount?: number;
    partialCount?: number;
    failedCount?: number;
    skippedAlreadyRunningCount?: number;
    recoveredCount?: number;
    expiredOpportunitiesCount?: number;
  }): void;
  recordMatchingCycle(outcome: {
    failed?: boolean;
    ranReconciliation?: boolean;
    fanoutChunksProcessed?: number;
    fanoutJobsEnqueued?: number;
    jobsClaimed?: number;
    jobsSucceeded?: number;
    jobsFallbackRequeued?: number;
    jobsFallbackSuppressed?: number;
    jobsStaleDeferred?: number;
    jobsStaleExhausted?: number;
    jobsOperationalRetried?: number;
    jobsReleasedOnShutdown?: number;
  }): void;
  recordAiCall(outcome: {
    failed?: boolean;
    budgetExhausted?: boolean;
    rateLimited?: boolean;
  }): void;
  getSnapshot(): MetricsSnapshot;
  reset(): void;
}

/**
 * Creates a bounded, zero-dependency, low-cardinality metrics registry safe for
 * structured JSON log snapshots (never stores dynamic path IDs, payloads, or PII).
 */
export function createMetricsRegistry(now: () => Date = () => new Date()): MetricsRecorder {
  let startedAt = now().toISOString();

  let http = {
    requestsTotal: 0,
    status2xx: 0,
    status4xx: 0,
    status5xx: 0,
    status503: 0,
    durationMsTotal: 0,
    durationMsMax: 0,
  };

  let readiness = {
    checksTotal: 0,
    failuresTotal: 0,
    timeoutsTotal: 0,
    lastReady: null as boolean | null,
    lastCheckedAt: null as string | null,
  };

  let ingestion = {
    cyclesTotal: 0,
    cycleFailuresTotal: 0,
    runsExecutedTotal: 0,
    runsSucceededTotal: 0,
    runsPartialTotal: 0,
    runsFailedTotal: 0,
    runsSkippedRunningTotal: 0,
    staleRunsRecoveredTotal: 0,
    deadlinesExpiredTotal: 0,
  };

  let matching = {
    cyclesTotal: 0,
    cycleFailuresTotal: 0,
    fanoutChunksProcessedTotal: 0,
    fanoutJobsEnqueuedTotal: 0,
    jobsClaimedTotal: 0,
    jobsSucceededTotal: 0,
    jobsFallbackRequeuedTotal: 0,
    jobsFallbackSuppressedTotal: 0,
    jobsStaleDeferredTotal: 0,
    jobsStaleExhaustedTotal: 0,
    jobsOperationalRetriedTotal: 0,
    jobsReleasedOnShutdownTotal: 0,
    reconcileRunsTotal: 0,
  };

  let ai = {
    callsTotal: 0,
    failuresTotal: 0,
    budgetExhaustedTotal: 0,
    rateLimitedTotal: 0,
  };

  return {
    recordHttpRequest(statusCode: number, durationMs: number): void {
      const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
      http.requestsTotal += 1;
      http.durationMsTotal = Math.round((http.durationMsTotal + safeDuration) * 100) / 100;
      if (safeDuration > http.durationMsMax) {
        http.durationMsMax = Math.round(safeDuration * 100) / 100;
      }
      if (statusCode >= 500) {
        http.status5xx += 1;
        if (statusCode === 503) {
          http.status503 += 1;
        }
      } else if (statusCode >= 400) {
        http.status4xx += 1;
      } else if (statusCode >= 200 && statusCode < 300) {
        http.status2xx += 1;
      }
    },

    recordReadinessCheck(outcome): void {
      readiness.checksTotal += 1;
      readiness.lastReady = outcome.ready;
      readiness.lastCheckedAt = now().toISOString();
      if (!outcome.ready) {
        readiness.failuresTotal += 1;
        if (outcome.code === 'READINESS_CHECK_TIMEOUT') {
          readiness.timeoutsTotal += 1;
        }
      }
    },

    recordIngestionCycle(outcome): void {
      ingestion.cyclesTotal += 1;
      if (outcome.failed) {
        ingestion.cycleFailuresTotal += 1;
      }
      ingestion.runsExecutedTotal += outcome.executedCount ?? 0;
      ingestion.runsSucceededTotal += outcome.successCount ?? 0;
      ingestion.runsPartialTotal += outcome.partialCount ?? 0;
      ingestion.runsFailedTotal += outcome.failedCount ?? 0;
      ingestion.runsSkippedRunningTotal += outcome.skippedAlreadyRunningCount ?? 0;
      ingestion.staleRunsRecoveredTotal += outcome.recoveredCount ?? 0;
      ingestion.deadlinesExpiredTotal += outcome.expiredOpportunitiesCount ?? 0;
    },

    recordMatchingCycle(outcome): void {
      matching.cyclesTotal += 1;
      if (outcome.failed) {
        matching.cycleFailuresTotal += 1;
      }
      if (outcome.ranReconciliation) {
        matching.reconcileRunsTotal += 1;
      }
      matching.fanoutChunksProcessedTotal += outcome.fanoutChunksProcessed ?? 0;
      matching.fanoutJobsEnqueuedTotal += outcome.fanoutJobsEnqueued ?? 0;
      matching.jobsClaimedTotal += outcome.jobsClaimed ?? 0;
      matching.jobsSucceededTotal += outcome.jobsSucceeded ?? 0;
      matching.jobsFallbackRequeuedTotal += outcome.jobsFallbackRequeued ?? 0;
      matching.jobsFallbackSuppressedTotal += outcome.jobsFallbackSuppressed ?? 0;
      matching.jobsStaleDeferredTotal += outcome.jobsStaleDeferred ?? 0;
      matching.jobsStaleExhaustedTotal += outcome.jobsStaleExhausted ?? 0;
      matching.jobsOperationalRetriedTotal += outcome.jobsOperationalRetried ?? 0;
      matching.jobsReleasedOnShutdownTotal += outcome.jobsReleasedOnShutdown ?? 0;
    },

    recordAiCall(outcome): void {
      ai.callsTotal += 1;
      if (outcome.failed) {
        ai.failuresTotal += 1;
      }
      if (outcome.budgetExhausted) {
        ai.budgetExhaustedTotal += 1;
      }
      if (outcome.rateLimited) {
        ai.rateLimitedTotal += 1;
      }
    },

    getSnapshot(): MetricsSnapshot {
      const durationMsAvg =
        http.requestsTotal > 0
          ? Math.round((http.durationMsTotal / http.requestsTotal) * 100) / 100
          : 0;
      return {
        startedAt,
        capturedAt: now().toISOString(),
        http: {
          ...http,
          durationMsAvg,
        },
        readiness: {
          ...readiness,
        },
        ingestion: {
          ...ingestion,
        },
        matching: {
          ...matching,
        },
        ai: {
          ...ai,
        },
      };
    },

    reset(): void {
      startedAt = now().toISOString();
      http = {
        requestsTotal: 0,
        status2xx: 0,
        status4xx: 0,
        status5xx: 0,
        status503: 0,
        durationMsTotal: 0,
        durationMsMax: 0,
      };
      readiness = {
        checksTotal: 0,
        failuresTotal: 0,
        timeoutsTotal: 0,
        lastReady: null,
        lastCheckedAt: null,
      };
      ingestion = {
        cyclesTotal: 0,
        cycleFailuresTotal: 0,
        runsExecutedTotal: 0,
        runsSucceededTotal: 0,
        runsPartialTotal: 0,
        runsFailedTotal: 0,
        runsSkippedRunningTotal: 0,
        staleRunsRecoveredTotal: 0,
        deadlinesExpiredTotal: 0,
      };
      matching = {
        cyclesTotal: 0,
        cycleFailuresTotal: 0,
        fanoutChunksProcessedTotal: 0,
        fanoutJobsEnqueuedTotal: 0,
        jobsClaimedTotal: 0,
        jobsSucceededTotal: 0,
        jobsFallbackRequeuedTotal: 0,
        jobsFallbackSuppressedTotal: 0,
        jobsStaleDeferredTotal: 0,
        jobsStaleExhaustedTotal: 0,
        jobsOperationalRetriedTotal: 0,
        jobsReleasedOnShutdownTotal: 0,
        reconcileRunsTotal: 0,
      };
      ai = {
        callsTotal: 0,
        failuresTotal: 0,
        budgetExhaustedTotal: 0,
        rateLimitedTotal: 0,
      };
    },
  };
}

export const defaultMetrics: MetricsRecorder = createMetricsRegistry();

export function emitMetricsSnapshot(
  logger: Pick<StructuredLogger, 'info'>,
  component: 'api' | 'ingestion-worker' | 'matching-worker',
  metrics: MetricsRecorder = defaultMetrics,
): MetricsSnapshot {
  const snapshot = metrics.getSnapshot();
  logger.info('metrics.snapshot', {
    component,
    ...snapshot,
  });
  return snapshot;
}
