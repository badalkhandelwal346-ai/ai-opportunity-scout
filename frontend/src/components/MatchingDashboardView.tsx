'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import { MatchCard } from '@/components/MatchCard';
import {
  getMatchingStatus,
  listMatches,
  recomputeBatchMatches,
  recomputeMatch,
} from '@/lib/api';
import { formatDateTime } from '@/lib/formatters';
import type {
  ListMatchesQuery,
  ListUserMatchesResponse,
  MatchConfidence,
  MatchEligibilityStatus,
  MatchFreshnessStatus,
  MatchSortBy,
  RecomputeBatchMatchesResponse,
  UserMatchingStatus,
} from '@/types/matching';
import type { OpportunityCategory, OpportunityWorkMode } from '@/types/opportunity';

const POLL_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;
const MAX_AUTO_POLL_CYCLES = 8;

interface FilterDraft {
  search: string;
  eligibilityStatus: '' | MatchEligibilityStatus;
  freshnessStatus: '' | MatchFreshnessStatus;
  confidence: '' | MatchConfidence;
  category: '' | OpportunityCategory;
  workMode: '' | OpportunityWorkMode;
  countryCode: string;
  minScore: string;
  deadlineWithinDays: '' | '7' | '14' | '30';
  sortBy: MatchSortBy;
  page: number;
}

const DEFAULT_FILTERS: FilterDraft = {
  search: '',
  eligibilityStatus: '',
  freshnessStatus: '',
  confidence: '',
  category: '',
  workMode: '',
  countryCode: '',
  minScore: '',
  deadlineWithinDays: '',
  sortBy: 'score',
  page: 1,
};

function hasActiveWork(status: UserMatchingStatus | null): boolean {
  if (!status || !status.hasProfile) return false;
  return (
    status.queue.pendingFanoutCount > 0 ||
    status.queue.queuedJobsCount > 0 ||
    status.queue.runningJobsCount > 0
  );
}

export function MatchingDashboardView() {
  const auth = useOptionalAuth();
  const [filters, setFilters] = useState<FilterDraft>(DEFAULT_FILTERS);
  const [status, setStatus] = useState<UserMatchingStatus | null>(null);
  const [matchesData, setMatchesData] = useState<ListUserMatchesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    tone: 'info' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchSummary, setBatchSummary] = useState<RecomputeBatchMatchesResponse | null>(null);
  const [recomputingOppId, setRecomputingOppId] = useState<string | null>(null);
  const [pollCycles, setPollCycles] = useState(0);
  const [pollPausedByLimit, setPollPausedByLimit] = useState(false);

  const pollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const authLoading = Boolean(auth?.loading);
  const authBlocked = Boolean(auth && !auth.user);

  const queryPayload = useMemo<ListMatchesQuery>(() => {
    const parsedMin = filters.minScore.trim() ? Number(filters.minScore.trim()) : undefined;
    return {
      search: filters.search.trim() || undefined,
      eligibilityStatus: filters.eligibilityStatus || undefined,
      freshnessStatus: filters.freshnessStatus || undefined,
      confidence: filters.confidence || undefined,
      category: filters.category || undefined,
      workMode: filters.workMode || undefined,
      countryCode: filters.countryCode.trim().toUpperCase() || undefined,
      minScore:
        parsedMin !== undefined && Number.isFinite(parsedMin) && parsedMin >= 0 && parsedMin <= 100
          ? Math.round(parsedMin)
          : undefined,
      deadlineWithinDays: filters.deadlineWithinDays
        ? (Number(filters.deadlineWithinDays) as 7 | 14 | 30)
        : undefined,
      sortBy: filters.sortBy,
      page: filters.page,
      limit: 20,
    };
  }, [filters]);

  const hasNonDefaultFilters = Boolean(
    filters.search ||
      filters.eligibilityStatus ||
      filters.freshnessStatus ||
      filters.confidence ||
      filters.category ||
      filters.workMode ||
      filters.countryCode ||
      filters.minScore ||
      filters.deadlineWithinDays ||
      filters.sortBy !== 'score',
  );

  const fetchDashboardData = useCallback(
    async (signal?: AbortSignal) => {
      const nextStatus = await getMatchingStatus(signal);
      if (!nextStatus.hasProfile) {
        return { nextStatus, nextMatches: null as ListUserMatchesResponse | null };
      }
      const nextMatches = await listMatches(queryPayload, signal);
      return { nextStatus, nextMatches };
    },
    [queryPayload],
  );

  const loadDashboard = useCallback(
    async (options: { silent?: boolean; signal?: AbortSignal } = {}) => {
      if (!options.silent) {
        setLoading(true);
      }
      setErrorMessage(null);

      try {
        const { nextStatus, nextMatches } = await fetchDashboardData(options.signal);
        setStatus(nextStatus);
        setMatchesData(nextMatches);
        if (!hasActiveWork(nextStatus)) {
          setPollCycles(0);
          setPollPausedByLimit(false);
        }
        return nextStatus;
      } catch (error) {
        if ((error as { name?: string })?.name === 'AbortError') {
          return null;
        }
        setErrorMessage(
          error instanceof Error ? error.message : 'Unable to load your matching dashboard.',
        );
        return null;
      } finally {
        if (!options.silent) {
          setLoading(false);
        }
      }
    },
    [fetchDashboardData],
  );

  useEffect(() => {
    if (authLoading || authBlocked) {
      return undefined;
    }
    const controller = new AbortController();
    let active = true;

    void fetchDashboardData(controller.signal)
      .then(({ nextStatus, nextMatches }) => {
        if (!active) return;
        setStatus(nextStatus);
        setMatchesData(nextMatches);
        setErrorMessage(null);
        if (!hasActiveWork(nextStatus)) {
          setPollCycles(0);
          setPollPausedByLimit(false);
        }
        setLoading(false);
      })
      .catch((error) => {
        if (!active || (error as { name?: string })?.name === 'AbortError') return;
        setErrorMessage(
          error instanceof Error ? error.message : 'Unable to load your matching dashboard.',
        );
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [authLoading, authBlocked, fetchDashboardData]);

  // Bounded conditional polling ONLY while recalculation fanout/jobs are active
  useEffect(() => {
    if (pollTimeoutRef.current) {
      clearTimeout(pollTimeoutRef.current);
      pollTimeoutRef.current = null;
    }

    if (authLoading || authBlocked || !hasActiveWork(status)) {
      return undefined;
    }

    if (pollCycles >= MAX_AUTO_POLL_CYCLES) {
      return undefined;
    }

    let cancelled = false;
    const scheduleNext = () => {
      if (cancelled || (typeof document !== 'undefined' && document.hidden)) {
        return;
      }
      const delayMs =
        POLL_BACKOFF_MS[Math.min(pollCycles, POLL_BACKOFF_MS.length - 1)] ?? 60_000;
      pollTimeoutRef.current = setTimeout(async () => {
        if (cancelled || (typeof document !== 'undefined' && document.hidden)) {
          return;
        }
        await loadDashboard({ silent: true });
        if (!cancelled) {
          setPollCycles((c) => {
            const nextCount = c + 1;
            if (nextCount >= MAX_AUTO_POLL_CYCLES) {
              setPollPausedByLimit(true);
            }
            return nextCount;
          });
        }
      }, delayMs);
    };

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) {
        if (pollTimeoutRef.current) {
          clearTimeout(pollTimeoutRef.current);
          pollTimeoutRef.current = null;
        }
      } else if (!pollTimeoutRef.current && hasActiveWork(status) && pollCycles < MAX_AUTO_POLL_CYCLES) {
        scheduleNext();
      }
    };

    scheduleNext();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      cancelled = true;
      if (pollTimeoutRef.current) {
        clearTimeout(pollTimeoutRef.current);
        pollTimeoutRef.current = null;
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [authLoading, authBlocked, status, pollCycles, loadDashboard]);

  async function handleBatchRecompute() {
    if (batchRunning) return;
    setBatchRunning(true);
    setActionBanner(null);
    setBatchSummary(null);

    try {
      const result = await recomputeBatchMatches({
        limit: 20,
        force: false,
      });
      setBatchSummary(result);
      await loadDashboard({ silent: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Batch match evaluation failed. Existing persisted matches were preserved.',
      });
    } finally {
      setBatchRunning(false);
    }
  }

  async function handleSingleRecompute(opportunityId: string) {
    if (recomputingOppId) return;
    setRecomputingOppId(opportunityId);
    setActionBanner(null);
    try {
      const res = await recomputeMatch(opportunityId, { force: true });
      setActionBanner({
        tone: 'info',
        message: `Updated evaluation for "${res.match.opportunity.title}" (${res.match.overallScore}/100).`,
      });
      await loadDashboard({ silent: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to recompute this opportunity right now.',
      });
    } finally {
      setRecomputingOppId(null);
    }
  }

  function updateFilter<K extends keyof FilterDraft>(key: K, value: FilterDraft[K]) {
    setFilters((prev) => ({
      ...prev,
      [key]: value,
      ...(key === 'page' ? {} : { page: 1 }),
    }));
  }

  if (authLoading) {
    return (
      <div className="rounded-lg border border-[#E2DDD2] bg-white p-8 text-sm text-[#5B6675]">
        Checking authentication status...
      </div>
    );
  }

  if (authBlocked) {
    return (
      <div className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Authentication Required
        </p>
        <h1 className="text-xl font-semibold text-[#122033]">
          Sign in to view your match dashboard
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Your match scores, queue state, and evidence reports are private to your account.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link
            href="/login"
            className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4]"
          >
            Sign In
          </Link>
          <Link
            href="/register"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-4 py-2 text-sm font-medium text-[#1B314B]"
          >
            Create Account
          </Link>
        </div>
      </div>
    );
  }

  if (loading && !status) {
    return (
      <div className="space-y-6" aria-busy="true">
        <div className="h-24 animate-pulse rounded-lg border border-[#E2DDD2] bg-[#F2EFE7]" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map((item) => (
            <div
              key={item}
              className="h-24 animate-pulse rounded-lg border border-[#E2DDD2] bg-white"
            />
          ))}
        </div>
        <div className="h-48 animate-pulse rounded-lg border border-[#E2DDD2] bg-white" />
      </div>
    );
  }

  if (errorMessage && !status) {
    return (
      <div
        role="alert"
        className="space-y-4 rounded-lg border border-[#E7BFC4] bg-[#FDF1F2] p-6 text-sm text-[#8B2635]"
      >
        <p className="font-semibold">Unable to load your matching dashboard</p>
        <p>{errorMessage}</p>
        <button
          type="button"
          onClick={() => void loadDashboard()}
          className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033]"
        >
          Retry
        </button>
      </div>
    );
  }

  // State 3: Authenticated user without an extracted profile yet
  if (status && !status.hasProfile) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-[#E2DDD2] bg-white p-8">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
            Getting Started
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#122033]">
            Upload your CV to unlock personalized matching
          </h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[#5B6675]">
            Your account does not have a structured CV profile yet. Upload a PDF CV to extract your
            skills, projects, and education, or browse all currently tracked opportunities first.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Link
              href="/"
              className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033]"
            >
              Upload CV
            </Link>
            <Link
              href="/opportunities"
              className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
            >
              Browse Opportunities ({status.upcomingOpenDeadlinesCount} open deadlines)
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const backlogActive = hasActiveWork(status);

  return (
    <div className="space-y-6">
      {/* Header & Primary Actions */}
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
            Opportunity Matching Workbench
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
            Match Dashboard
          </h1>
          <p className="text-xs text-[#5B6675]">
            Last evaluated:{' '}
            <span className="font-medium text-[#122033]">
              {formatDateTime(status?.lastComputedAt)}
            </span>{' '}
            · Background batch actions process up to 20 un-cached or stale opportunities per click.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/preferences"
            className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-3.5 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
          >
            Edit Preferences
          </Link>
          <Link
            href="/opportunities"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3.5 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Discover All Opportunities
          </Link>
          <button
            type="button"
            disabled={batchRunning}
            onClick={() => void handleBatchRecompute()}
            className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {batchRunning ? 'Evaluating up to 20...' : 'Evaluate Due Matches (Max 20)'}
          </button>
        </div>
      </section>

      {/* KPI Metrics Strip */}
      {status && (
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label="Matching KPIs">
          <div className="rounded-lg border border-[#E2DDD2] bg-white p-4">
            <span className="text-xs font-medium text-[#5B6675]">Evaluated Matches</span>
            <p className="mt-1 text-2xl font-bold text-[#122033]">{status.matchCounts.total}</p>
            <p className="mt-1 text-xs text-[#5B6675]">
              {status.matchCounts.current} up to date · {status.matchCounts.stale} stale
            </p>
          </div>

          <div className="rounded-lg border border-[#E2DDD2] bg-white p-4">
            <span className="text-xs font-medium text-[#5B6675]">Eligibility Breakdown</span>
            <p className="mt-1 text-2xl font-bold text-[#1E5631]">{status.matchCounts.eligible}</p>
            <p className="mt-1 text-xs text-[#5B6675]">
              {status.matchCounts.eligibilityUnknown} unknown · {status.matchCounts.ineligible}{' '}
              ineligible
            </p>
          </div>

          <div className="rounded-lg border border-[#E2DDD2] bg-white p-4">
            <span className="text-xs font-medium text-[#5B6675]">Upcoming Open Deadlines</span>
            <p className="mt-1 text-2xl font-bold text-[#122033]">
              {status.upcomingOpenDeadlinesCount}
            </p>
            <p className="mt-1 text-xs text-[#7A4F0B]">
              {status.dueWithin14DaysCount} closing within 14 days
            </p>
          </div>

          <div className="rounded-lg border border-[#E2DDD2] bg-white p-4">
            <span className="text-xs font-medium text-[#5B6675]">Recalculation Queue</span>
            <p className="mt-1 text-2xl font-bold text-[#1B314B]">
              {status.queue.queuedJobsCount + status.queue.runningJobsCount + status.queue.pendingFanoutCount}
            </p>
            <p className="mt-1 text-xs text-[#5B6675]">
              {status.queue.runningJobsCount} running · {status.queue.queuedJobsCount} queued ·{' '}
              {status.queue.pendingFanoutCount} fanout · {status.queue.failedJobsCount} failed
            </p>
          </div>
        </section>
      )}

      {/* Queue / Worker Disclosure Banner */}
      {status && (backlogActive || status.queue.failedJobsCount > 0 || status.matchCounts.stale > 0) && (
        <section
          className={`space-y-2 rounded-lg border p-4 text-xs ${
            backlogActive
              ? 'border-[#C9D3DC] bg-[#E8EFF5] text-[#1B314B]'
              : 'border-[#E6CFA3] bg-[#FDF7EB] text-[#7A4F0B]'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold">
              Queue Status: {status.workerActivity.status.replace(/_/g, ' ')}
            </p>
            <div className="flex items-center gap-2">
              {backlogActive && !pollPausedByLimit && (
                <span>Auto-refreshing while queue work is pending...</span>
              )}
              {pollPausedByLimit && (
                <button
                  type="button"
                  onClick={() => {
                    setPollCycles(0);
                    setPollPausedByLimit(false);
                    void loadDashboard({ silent: true });
                  }}
                  className="rounded border border-[#1B314B] bg-white px-2.5 py-1 font-medium text-[#1B314B]"
                >
                  Check Again
                </button>
              )}
            </div>
          </div>
          <p>{status.workerActivity.note}</p>
          {status.matchCounts.stale > 0 && (
            <p>
              {status.matchCounts.stale} persisted{' '}
              {status.matchCounts.stale === 1 ? 'match is' : 'matches are'} marked{' '}
              <strong>Stale</strong> because your CV, preferences, or posting details changed.
            </p>
          )}
        </section>
      )}

      {/* Alerts & Batch Result Summary */}
      {actionBanner && (
        <div
          role="alert"
          className={`rounded-md border px-4 py-3 text-sm ${
            actionBanner.tone === 'error'
              ? 'border-[#E7BFC4] bg-[#FDF1F2] text-[#8B2635]'
              : 'border-[#C9D3DC] bg-[#E8EFF5] text-[#1B314B]'
          }`}
        >
          {actionBanner.message}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-md border border-[#E7BFC4] bg-[#FDF1F2] px-4 py-3 text-sm text-[#8B2635]"
        >
          {errorMessage}
        </div>
      )}

      {batchSummary && (
        <div
          role="status"
          className="rounded-md border border-[#B9D8BF] bg-[#EDF5EE] px-4 py-3 text-xs text-[#1E5631]"
        >
          <p className="font-semibold">
            Batch evaluation completed: {batchSummary.evaluatedCount} newly evaluated,{' '}
            {batchSummary.cacheHitCount} already current, {batchSummary.failedCount} failed (out of{' '}
            {batchSummary.scannedCount} scanned).
          </p>
          {batchSummary.stoppedEarlyReason && (
            <p className="mt-1">Stopped early: {batchSummary.stoppedEarlyReason}</p>
          )}
        </div>
      )}

      {/* Filter & Sort Controls */}
      <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="block space-y-1 text-xs font-medium text-[#475569] lg:col-span-2">
            <span>Search title or organization</span>
            <input
              type="search"
              placeholder="e.g. CERN, Robotics, TypeScript..."
              value={filters.search}
              onChange={(e) => updateFilter('search', e.target.value)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Eligibility</span>
            <select
              value={filters.eligibilityStatus}
              onChange={(e) =>
                updateFilter('eligibilityStatus', e.target.value as FilterDraft['eligibilityStatus'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-sm text-[#122033]"
            >
              <option value="">All Eligibility</option>
              <option value="ELIGIBLE">Eligible</option>
              <option value="ELIGIBILITY_UNKNOWN">Eligibility Unknown</option>
              <option value="INELIGIBLE">Ineligible</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Freshness</span>
            <select
              value={filters.freshnessStatus}
              onChange={(e) =>
                updateFilter('freshnessStatus', e.target.value as FilterDraft['freshnessStatus'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-sm text-[#122033]"
            >
              <option value="">All Freshness</option>
              <option value="CURRENT">Up to Date</option>
              <option value="STALE">Stale</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Sort by</span>
            <select
              value={filters.sortBy}
              onChange={(e) => updateFilter('sortBy', e.target.value as MatchSortBy)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-sm text-[#122033]"
            >
              <option value="score">Highest Score</option>
              <option value="deadline">Nearest Deadline</option>
              <option value="computedAt">Most Recently Evaluated</option>
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Confidence</span>
            <select
              value={filters.confidence}
              onChange={(e) =>
                updateFilter('confidence', e.target.value as FilterDraft['confidence'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">Any Confidence</option>
              <option value="HIGH">High</option>
              <option value="MEDIUM">Medium</option>
              <option value="LOW">Low</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Category</span>
            <select
              value={filters.category}
              onChange={(e) =>
                updateFilter('category', e.target.value as FilterDraft['category'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">All Categories</option>
              <option value="INTERNSHIP">Internship</option>
              <option value="FELLOWSHIP">Fellowship</option>
              <option value="OTHER">Other</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Work Mode</span>
            <select
              value={filters.workMode}
              onChange={(e) =>
                updateFilter('workMode', e.target.value as FilterDraft['workMode'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">All Work Modes</option>
              <option value="REMOTE">Remote</option>
              <option value="HYBRID">Hybrid</option>
              <option value="ONSITE">Onsite</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Country (ISO)</span>
            <input
              type="text"
              maxLength={6}
              placeholder="US, DE, GLOBAL"
              value={filters.countryCode}
              onChange={(e) => updateFilter('countryCode', e.target.value)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs uppercase text-[#122033]"
            />
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Deadline Window</span>
            <select
              value={filters.deadlineWithinDays}
              onChange={(e) =>
                updateFilter('deadlineWithinDays', e.target.value as FilterDraft['deadlineWithinDays'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">Any Deadline</option>
              <option value="7">Next 7 days</option>
              <option value="14">Next 14 days</option>
              <option value="30">Next 30 days</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Min Score (0–100)</span>
            <input
              type="number"
              min={0}
              max={100}
              placeholder="e.g. 60"
              value={filters.minScore}
              onChange={(e) => updateFilter('minScore', e.target.value)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            />
          </label>
        </div>

        {hasNonDefaultFilters && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setFilters(DEFAULT_FILTERS)}
              className="text-xs font-medium text-[#3E5D78] underline hover:text-[#122033]"
            >
              Reset all filters
            </button>
          </div>
        )}
      </section>

      {/* Results List */}
      {matchesData && matchesData.items.length === 0 ? (
        hasNonDefaultFilters ? (
          <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-8 text-center">
            <h2 className="text-lg font-semibold text-[#122033]">
              No evaluated matches match these filters
            </h2>
            <p className="text-sm text-[#5B6675]">
              Adjust your search terms or reset filters to see all evaluated opportunities.
            </p>
            <div>
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_FILTERS)}
                className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033]"
              >
                Reset Filters
              </button>
            </div>
          </section>
        ) : (
          <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-8 text-center">
            <h2 className="text-lg font-semibold text-[#122033]">
              No opportunities have been evaluated for your profile yet
            </h2>
            <p className="mx-auto max-w-xl text-sm text-[#5B6675]">
              {backlogActive
                ? 'Background recalculation requests are currently queued. You can wait for background processing or evaluate a batch right now.'
                : 'Trigger a batch evaluation of up to 20 open opportunities now, or browse individual postings in Opportunities.'}
            </p>
            <div className="flex flex-wrap justify-center gap-3 pt-1">
              <button
                type="button"
                disabled={batchRunning}
                onClick={() => void handleBatchRecompute()}
                className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:opacity-50"
              >
                {batchRunning ? 'Evaluating...' : 'Evaluate Due Matches (Max 20)'}
              </button>
              <Link
                href="/opportunities"
                className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-4 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
              >
                Browse All Opportunities
              </Link>
            </div>
          </section>
        )
      ) : (
        <section className="space-y-4">
          {matchesData?.items.map((match) => (
            <MatchCard
              key={match.id}
              match={match}
              isRecomputing={recomputingOppId === match.opportunityId}
              onRecompute={(id) => void handleSingleRecompute(id)}
            />
          ))}

          {matchesData && matchesData.pagination.totalPages > 1 && (
            <div className="flex items-center justify-between rounded-lg border border-[#E2DDD2] bg-white px-4 py-3 text-xs">
              <span className="text-[#5B6675]">
                Page {matchesData.pagination.page} of {matchesData.pagination.totalPages} (
                {matchesData.pagination.total} total)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={matchesData.pagination.page <= 1}
                  onClick={() => updateFilter('page', Math.max(1, filters.page - 1))}
                  className="rounded border border-[#E2DDD2] bg-[#FAF8F4] px-3 py-1 font-medium text-[#1B314B] disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={matchesData.pagination.page >= matchesData.pagination.totalPages}
                  onClick={() => updateFilter('page', filters.page + 1)}
                  className="rounded border border-[#E2DDD2] bg-[#FAF8F4] px-3 py-1 font-medium text-[#1B314B] disabled:opacity-40"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
