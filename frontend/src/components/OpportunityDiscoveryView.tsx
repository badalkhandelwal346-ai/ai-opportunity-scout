'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import { OpportunityCard } from '@/components/OpportunityCard';
import { listOpportunities, recomputeMatch } from '@/lib/api';
import type {
  DiscoverOpportunitiesQuery,
  ListOpportunitiesResponse,
  OpportunityCategory,
  OpportunitySortBy,
  OpportunityStatus,
  OpportunityWorkMode,
} from '@/types/opportunity';

interface DiscoveryFilterDraft {
  search: string;
  category: '' | OpportunityCategory;
  workMode: '' | OpportunityWorkMode;
  countryCode: string;
  status: '' | OpportunityStatus;
  deadlineWithinDays: '' | '7' | '14' | '30';
  sortBy: OpportunitySortBy;
  page: number;
}

const DEFAULT_DISCOVERY_FILTERS: DiscoveryFilterDraft = {
  search: '',
  category: '',
  workMode: '',
  countryCode: '',
  status: '',
  deadlineWithinDays: '',
  sortBy: 'publishedAt',
  page: 1,
};

export function OpportunityDiscoveryView() {
  const auth = useOptionalAuth();
  const [filters, setFilters] = useState<DiscoveryFilterDraft>(DEFAULT_DISCOVERY_FILTERS);
  const [data, setData] = useState<ListOpportunitiesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    tone: 'info' | 'error';
    message: string;
  } | null>(null);
  const [evaluatingOppId, setEvaluatingOppId] = useState<string | null>(null);
  const authLoading = Boolean(auth?.loading);
  const authBlocked = Boolean(auth && !auth.user);

  const query = useMemo<DiscoverOpportunitiesQuery>(
    () => ({
      search: filters.search.trim() || undefined,
      category: filters.category || undefined,
      workMode: filters.workMode || undefined,
      countryCode: filters.countryCode.trim().toUpperCase() || undefined,
      status: filters.status || undefined,
      deadlineWithinDays: filters.deadlineWithinDays
        ? (Number(filters.deadlineWithinDays) as 7 | 14 | 30)
        : undefined,
      sortBy: filters.sortBy,
      page: filters.page,
      limit: 20,
    }),
    [filters],
  );

  const loadOpportunities = useCallback(
    async (options: { silent?: boolean; signal?: AbortSignal } = {}) => {
      if (!options.silent) setLoading(true);
      setErrorMessage(null);
      try {
        const res = await listOpportunities(query, options.signal);
        setData(res);
      } catch (error) {
        if ((error as { name?: string })?.name === 'AbortError') return;
        setErrorMessage(
          error instanceof Error ? error.message : 'Unable to load opportunities.',
        );
      } finally {
        if (!options.silent) setLoading(false);
      }
    },
    [query],
  );

  useEffect(() => {
    if (authLoading || authBlocked) {
      return undefined;
    }
    const controller = new AbortController();
    let active = true;

    void listOpportunities(query, controller.signal)
      .then((res) => {
        if (!active) return;
        setData(res);
        setErrorMessage(null);
        setLoading(false);
      })
      .catch((error) => {
        if (!active || (error as { name?: string })?.name === 'AbortError') return;
        setErrorMessage(
          error instanceof Error ? error.message : 'Unable to load opportunities.',
        );
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [authLoading, authBlocked, query]);

  async function handleEvaluate(opportunityId: string) {
    if (evaluatingOppId) return;
    setEvaluatingOppId(opportunityId);
    setActionBanner(null);
    try {
      const res = await recomputeMatch(opportunityId, { force: false });
      setActionBanner({
        tone: 'info',
        message: res.cacheHit
          ? `Match for "${res.match.opportunity.title}" is already current (${res.match.overallScore}/100).`
          : `Evaluated "${res.match.opportunity.title}" (${res.match.overallScore}/100).`,
      });
      await loadOpportunities({ silent: true });
    } catch (error) {
      setActionBanner({
        tone: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'Evaluation request failed. Please try again later.',
      });
    } finally {
      setEvaluatingOppId(null);
    }
  }

  function updateFilter<K extends keyof DiscoveryFilterDraft>(
    key: K,
    value: DiscoveryFilterDraft[K],
  ) {
    setFilters((prev) => ({
      ...prev,
      [key]: value,
      ...(key === 'page' ? {} : { page: 1 }),
    }));
  }

  const hasFilters = Boolean(
    filters.search ||
      filters.category ||
      filters.workMode ||
      filters.countryCode ||
      filters.status ||
      filters.deadlineWithinDays ||
      filters.sortBy !== 'publishedAt',
  );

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
          Sign in to discover opportunities
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Sign in to search tracked internships and fellowships and evaluate your fit.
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

  return (
    <div className="space-y-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
            Verified Opportunity Feed
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
            Discover Opportunities
          </h1>
          <p className="text-xs text-[#5B6675]">
            Browse all ingested internships and fellowships—both evaluated matches and unevaluated
            postings. Evaluate fit on demand for any posting.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/dashboard"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3.5 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Back to Match Dashboard
          </Link>
        </div>
      </section>

      {data && !data.hasProfile && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#E6CFA3] bg-[#FDF7EB] px-4 py-3 text-xs text-[#7A4F0B]">
          <span>
            You do not have a CV profile yet. You can browse every opportunity now, or upload a CV
            to enable personalized match scoring.
          </span>
          <Link
            href="/"
            className="rounded bg-[#1B314B] px-3 py-1.5 font-medium text-[#FAF8F4] hover:bg-[#122033]"
          >
            Upload CV
          </Link>
        </div>
      )}

      {actionBanner && (
        <div
          role="alert"
          className={`rounded-md border px-4 py-3 text-sm ${
            actionBanner.tone === 'error'
              ? 'border-[#E7BFC4] bg-[#FDF1F2] text-[#8B2635]'
              : 'border-[#B9D8BF] bg-[#EDF5EE] text-[#1E5631]'
          }`}
        >
          {actionBanner.message}
        </div>
      )}

      {/* Filters */}
      <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-5">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block space-y-1 text-xs font-medium text-[#475569] lg:col-span-2">
            <span>Search title or organization</span>
            <input
              type="search"
              placeholder="Search postings..."
              value={filters.search}
              onChange={(e) => updateFilter('search', e.target.value)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Category</span>
            <select
              value={filters.category}
              onChange={(e) =>
                updateFilter('category', e.target.value as DiscoveryFilterDraft['category'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-sm text-[#122033]"
            >
              <option value="">All Categories</option>
              <option value="INTERNSHIP">Internship</option>
              <option value="FELLOWSHIP">Fellowship</option>
              <option value="OTHER">Other</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Sort by</span>
            <select
              value={filters.sortBy}
              onChange={(e) => updateFilter('sortBy', e.target.value as OpportunitySortBy)}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-sm text-[#122033]"
            >
              <option value="publishedAt">Recently Published</option>
              <option value="deadline">Nearest Deadline</option>
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Work Mode</span>
            <select
              value={filters.workMode}
              onChange={(e) =>
                updateFilter('workMode', e.target.value as DiscoveryFilterDraft['workMode'])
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
            <span>Posting Status</span>
            <select
              value={filters.status}
              onChange={(e) =>
                updateFilter('status', e.target.value as DiscoveryFilterDraft['status'])
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">All Statuses</option>
              <option value="OPEN">Open</option>
              <option value="CLOSED">Closed</option>
              <option value="EXPIRED">Expired</option>
            </select>
          </label>

          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Country (ISO / GLOBAL)</span>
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
                updateFilter(
                  'deadlineWithinDays',
                  e.target.value as DiscoveryFilterDraft['deadlineWithinDays'],
                )
              }
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#122033]"
            >
              <option value="">Any Deadline</option>
              <option value="7">Next 7 days</option>
              <option value="14">Next 14 days</option>
              <option value="30">Next 30 days</option>
            </select>
          </label>
        </div>

        {hasFilters && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setFilters(DEFAULT_DISCOVERY_FILTERS)}
              className="text-xs font-medium text-[#3E5D78] underline hover:text-[#122033]"
            >
              Reset all filters
            </button>
          </div>
        )}
      </section>

      {loading && !data ? (
        <div className="space-y-4" aria-busy="true">
          {[1, 2, 3].map((item) => (
            <div
              key={item}
              className="h-36 animate-pulse rounded-lg border border-[#E2DDD2] bg-white"
            />
          ))}
        </div>
      ) : errorMessage && !data ? (
        <div
          role="alert"
          className="space-y-3 rounded-lg border border-[#E7BFC4] bg-[#FDF1F2] p-6 text-sm text-[#8B2635]"
        >
          <p className="font-semibold">Unable to load opportunities</p>
          <p>{errorMessage}</p>
          <button
            type="button"
            onClick={() => void loadOpportunities()}
            className="rounded bg-[#1B314B] px-3 py-1.5 text-xs font-medium text-[#FAF8F4]"
          >
            Retry
          </button>
        </div>
      ) : data && data.items.length === 0 ? (
        <div className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-8 text-center">
          <h2 className="text-lg font-semibold text-[#122033]">
            {hasFilters ? 'No opportunities match these filters' : 'No opportunities ingested yet'}
          </h2>
          <p className="text-sm text-[#5B6675]">
            {hasFilters
              ? 'Try clearing your search or broadening category, country, or deadline filters.'
              : 'Ingested opportunities from connected sources will appear here once synced.'}
          </p>
          {hasFilters && (
            <button
              type="button"
              onClick={() => setFilters(DEFAULT_DISCOVERY_FILTERS)}
              className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4]"
            >
              Reset Filters
            </button>
          )}
        </div>
      ) : (
        <section className="space-y-4">
          {data?.items.map((opportunity) => (
            <OpportunityCard
              key={opportunity.id}
              opportunity={opportunity}
              hasProfile={data.hasProfile}
              isEvaluating={evaluatingOppId === opportunity.id}
              onEvaluate={(id) => void handleEvaluate(id)}
            />
          ))}

          {data && data.pagination.totalPages > 1 && (
            <div className="flex items-center justify-between rounded-lg border border-[#E2DDD2] bg-white px-4 py-3 text-xs">
              <span className="text-[#5B6675]">
                Page {data.pagination.page} of {data.pagination.totalPages} ({data.pagination.total}{' '}
                total)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={data.pagination.page <= 1}
                  onClick={() => updateFilter('page', Math.max(1, filters.page - 1))}
                  className="rounded border border-[#E2DDD2] bg-[#FAF8F4] px-3 py-1 font-medium text-[#1B314B] disabled:opacity-40"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={data.pagination.page >= data.pagination.totalPages}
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
