'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import {
  AiEvaluationBadge,
  ConfidenceBadge,
  EligibilityBadge,
  FreshnessBadge,
  OpportunityStatusBadge,
} from '@/components/badges/MatchStatusBadges';
import { EvidenceProvenancePanel } from '@/components/EvidenceProvenancePanel';
import {
  ApiClientError,
  getMatchForOpportunity,
  getOpportunityDetail,
  recomputeMatch,
} from '@/lib/api';
import {
  formatDateTime,
  formatDeadlineCountdown,
  formatEnumLabel,
  formatShortDate,
  formatStaleReasonLabel,
  isSafeHttpUrl,
} from '@/lib/formatters';
import type { OpportunityMatchDto } from '@/types/matching';
import type { OpportunityDetailResponse } from '@/types/opportunity';

export function OpportunityMatchDetailView({
  opportunityId,
}: {
  opportunityId: string;
}) {
  const auth = useOptionalAuth();
  const [detail, setDetail] = useState<OpportunityDetailResponse | null>(null);
  const [match, setMatch] = useState<OpportunityMatchDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    tone: 'info' | 'error';
    message: string;
  } | null>(null);
  const [recomputing, setRecomputing] = useState(false);
  const [forceRecompute, setForceRecompute] = useState(false);
  const authLoading = Boolean(auth?.loading);
  const authBlocked = Boolean(auth && !auth.user);

  const fetchDetailAndMatch = useCallback(
    async (signal?: AbortSignal) => {
      const oppData = await getOpportunityDetail(opportunityId, signal);
      let fullMatch: OpportunityMatchDto | null = null;
      if (oppData.hasProfile && oppData.matchSummary) {
        try {
          fullMatch = await getMatchForOpportunity(opportunityId, signal);
        } catch (err) {
          if (!(err instanceof ApiClientError && err.code === 'MATCH_NOT_FOUND')) {
            throw err;
          }
        }
      }
      return { oppData, fullMatch };
    },
    [opportunityId],
  );

  const loadDetail = useCallback(
    async (options: { signal?: AbortSignal } = {}) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        const { oppData, fullMatch } = await fetchDetailAndMatch(options.signal);
        setDetail(oppData);
        setMatch(fullMatch);
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return;
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to load opportunity details.',
        );
      } finally {
        setLoading(false);
      }
    },
    [fetchDetailAndMatch],
  );

  useEffect(() => {
    if (authLoading || authBlocked) {
      return undefined;
    }
    const controller = new AbortController();
    let active = true;

    void fetchDetailAndMatch(controller.signal)
      .then(({ oppData, fullMatch }) => {
        if (!active) return;
        setDetail(oppData);
        setMatch(fullMatch);
        setErrorMessage(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active || (err as { name?: string })?.name === 'AbortError') return;
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to load opportunity details.',
        );
        setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [authLoading, authBlocked, fetchDetailAndMatch]);

  async function handleRecompute(forceOverride?: boolean) {
    if (recomputing) return;
    setRecomputing(true);
    setActionBanner(null);

    const forceFlag = forceOverride ?? forceRecompute;
    try {
      const result = await recomputeMatch(opportunityId, { force: forceFlag });
      setMatch(result.match);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              matchSummary: {
                id: result.match.id,
                eligibilityStatus: result.match.eligibilityStatus,
                overallScore: result.match.overallScore,
                confidence: result.match.confidence,
                freshnessStatus: result.match.freshnessStatus,
                staleReasons: result.match.staleReasons,
                aiEvaluationStatus: result.match.aiEvaluationStatus,
                computedAt: result.match.computedAt,
              },
            }
          : prev,
      );
      setActionBanner({
        tone: 'info',
        message: result.cacheHit
          ? 'Existing match is already current (cache hit).'
          : `Match evaluation completed (${result.match.overallScore}/100).`,
      });
    } catch (err) {
      setActionBanner({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Match evaluation failed. Any previous persisted match has been preserved.',
      });
    } finally {
      setRecomputing(false);
    }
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
          Sign in to inspect this opportunity
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Sign in to view full requirements, source provenance, and your match evidence.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link
            href="/login"
            className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4]"
          >
            Sign In
          </Link>
        </div>
      </div>
    );
  }

  if (loading && !detail) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="h-32 animate-pulse rounded-lg border border-[#E2DDD2] bg-[#F2EFE7]" />
        <div className="h-64 animate-pulse rounded-lg border border-[#E2DDD2] bg-white" />
      </div>
    );
  }

  if (errorMessage && !detail) {
    return (
      <div
        role="alert"
        className="space-y-4 rounded-lg border border-[#E7BFC4] bg-[#FDF1F2] p-6 text-sm text-[#8B2635]"
      >
        <p className="font-semibold">Unable to load opportunity details</p>
        <p>{errorMessage}</p>
        <div className="flex flex-wrap gap-2">
          <Link
            href="/opportunities"
            className="rounded border border-[#E2DDD2] bg-white px-3 py-1.5 text-xs font-medium text-[#1B314B]"
          >
            Back to Opportunities
          </Link>
          <button
            type="button"
            onClick={() => void loadDetail()}
            className="rounded bg-[#1B314B] px-3 py-1.5 text-xs font-medium text-[#FAF8F4]"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!detail) return null;

  const { opportunity, hasProfile } = detail;
  const deadline = formatDeadlineCountdown(opportunity.applicationDeadline);
  const safeApplyUrl = isSafeHttpUrl(opportunity.applicationUrl);

  return (
    <div className="space-y-6">
      {/* Breadcrumb */}
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-xs text-[#5B6675]">
        <Link href="/dashboard" className="hover:text-[#122033] hover:underline">
          Dashboard
        </Link>
        <span>/</span>
        <Link href="/opportunities" className="hover:text-[#122033] hover:underline">
          Opportunities
        </Link>
        <span>/</span>
        <span className="truncate font-medium text-[#122033]">{opportunity.title}</span>
      </nav>

      {/* Opportunity Header */}
      <section className="rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <OpportunityStatusBadge status={opportunity.status} />
              <span className="rounded-full border border-[#E2DDD2] bg-[#FAF8F4] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
                {formatEnumLabel(opportunity.category)}
              </span>
              <span className="rounded-full border border-[#E2DDD2] bg-[#FAF8F4] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
                {formatEnumLabel(opportunity.workMode)}
              </span>
              {match && (
                <>
                  <EligibilityBadge status={match.eligibilityStatus} />
                  <FreshnessBadge status={match.freshnessStatus} />
                  <ConfidenceBadge confidence={match.confidence} />
                  <AiEvaluationBadge status={match.aiEvaluationStatus} />
                </>
              )}
            </div>

            <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
              {opportunity.title}
            </h1>
            <p className="text-sm text-[#475569]">
              {opportunity.organization || 'Organization not listed'} ·{' '}
              {opportunity.location || opportunity.countryCode}
              {opportunity.employmentType ? ` · ${opportunity.employmentType}` : ''}
            </p>
            <p
              className={`text-xs font-medium ${
                deadline.isPassed
                  ? 'text-[#8B2635]'
                  : deadline.isUrgent
                    ? 'text-[#7A4F0B]'
                    : 'text-[#5B6675]'
              }`}
            >
              {deadline.label}
              {opportunity.sourceDeadlineText
                ? ` · Source deadline text: "${opportunity.sourceDeadlineText}"`
                : ''}
            </p>
          </div>

          <div className="flex flex-col items-end gap-2">
            {match ? (
              <div className="rounded-md border border-[#C9D3DC] bg-[#E8EFF5] px-4 py-2 text-right">
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#3E5D78]">
                  Overall Fit Score
                </span>
                <span className="text-2xl font-bold text-[#122033]">
                  {match.overallScore}
                  <span className="text-xs font-normal text-[#5B6675]">/100</span>
                </span>
              </div>
            ) : null}

            {safeApplyUrl ? (
              <a
                href={opportunity.applicationUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033]"
              >
                Open Application Posting
              </a>
            ) : (
              <span className="rounded border border-[#E7BFC4] bg-[#FDF1F2] px-3 py-1.5 text-xs text-[#8B2635]">
                External application link unavailable or unsafe
              </span>
            )}
          </div>
        </div>
      </section>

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

      {/* Match Evaluation Status / Controls */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#122033]">
              Personalized Match Evaluation
            </h2>
            {match ? (
              <p className="text-xs text-[#5B6675]">
                Last computed {formatDateTime(match.computedAt)} · Evidence coverage{' '}
                {Math.round(match.evidenceCoverage * 100)}%
              </p>
            ) : (
              <p className="text-xs text-[#5B6675]">
                This posting has not been evaluated for your profile yet.
              </p>
            )}
          </div>

          {hasProfile ? (
            <div className="flex flex-wrap items-center gap-3">
              {match && (
                <label className="flex items-center gap-1.5 text-xs text-[#475569]">
                  <input
                    type="checkbox"
                    checked={forceRecompute}
                    onChange={(e) => setForceRecompute(e.target.checked)}
                    className="rounded border-[#D4CEC2]"
                  />
                  <span>Force AI & deterministic recompute</span>
                </label>
              )}
              <button
                type="button"
                disabled={recomputing}
                onClick={() => void handleRecompute()}
                className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:opacity-50"
              >
                {recomputing
                  ? 'Evaluating...'
                  : match
                    ? 'Recompute Match'
                    : 'Evaluate Fit Now'}
              </button>
            </div>
          ) : (
            <Link
              href="/"
              className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4]"
            >
              Upload CV to Evaluate
            </Link>
          )}
        </div>

        {match && match.eligibilityStatus === 'ELIGIBILITY_UNKNOWN' && (
          <div className="rounded-md border border-[#E6CFA3] bg-[#FDF7EB] px-4 py-3 text-xs text-[#7A4F0B]">
            <strong>Conservative Eligibility Notice:</strong>{' '}
            <code>ELIGIBILITY_UNKNOWN</code> does <strong>not</strong> mean confirmed
            eligibility. Critical requirements could not be verified from stored data—please confirm
            all requirements directly on the source posting before applying.
          </div>
        )}

        {match && match.freshnessStatus === 'STALE' && (
          <div className="rounded-md border border-[#E6CFA3] bg-[#FDF7EB] px-4 py-3 text-xs text-[#7A4F0B]">
            <strong>Stale Evaluation Notice:</strong>{' '}
            {match.staleReasons.map(formatStaleReasonLabel).join('; ')}. Click{' '}
            <strong>Recompute Match</strong> to evaluate against your current profile and posting.
          </div>
        )}

        {match && match.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC' && (
          <div className="rounded-md border border-[#C9D3DC] bg-[#E8EFF5] px-4 py-3 text-xs text-[#1B314B]">
            <strong>Deterministic Fallback Notice:</strong> Semantic AI evaluation fell back to
            deterministic scoring ({match.aiFallback.reasonCode ?? 'unavailable'}). Qualitative AI
            insights are omitted so nothing is fabricated.
          </div>
        )}

        {match && <p className="text-sm leading-relaxed text-[#334155]">{match.explanation}</p>}
      </section>

      {match && <EvidenceProvenancePanel match={match} />}

      {/* Posting Details & Source Provenance */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <h2 className="text-base font-semibold text-[#122033]">
          Opportunity Details & Source Provenance
        </h2>

        <div className="grid gap-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4 text-xs sm:grid-cols-3">
          <div>
            <span className="font-semibold text-[#3E5D78]">Degree Requirements</span>
            <p className="mt-1 text-[#122033]">
              {opportunity.degreeRequirements.length > 0
                ? opportunity.degreeRequirements.join(', ')
                : 'Not specified in source metadata'}
            </p>
          </div>
          <div>
            <span className="font-semibold text-[#3E5D78]">Target Graduation Years</span>
            <p className="mt-1 text-[#122033]">
              {opportunity.graduationYears.length > 0
                ? opportunity.graduationYears.join(', ')
                : 'Not specified in source metadata'}
            </p>
          </div>
          <div>
            <span className="font-semibold text-[#3E5D78]">Published / Verified</span>
            <p className="mt-1 text-[#122033]">
              Published: {formatShortDate(opportunity.publishedAt)} · Verified:{' '}
              {formatShortDate(opportunity.lastVerifiedAt)}
            </p>
          </div>
        </div>

        {opportunity.eligibilityCriteria && (
          <div className="space-y-1">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
              Source Eligibility Criteria
            </h3>
            <p className="whitespace-pre-line rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3 text-sm leading-relaxed text-[#334155]">
              {opportunity.eligibilityCriteria}
            </p>
          </div>
        )}

        <div className="space-y-1">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
            Description
          </h3>
          <p className="whitespace-pre-line text-sm leading-relaxed text-[#334155]">
            {opportunity.description}
          </p>
        </div>

        {opportunity.skills.length > 0 && (
          <div className="space-y-1.5">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
              Extracted Opportunity Skills
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {opportunity.skills.map((skill) => (
                <span
                  key={skill.id}
                  className="rounded border border-[#E2DDD2] bg-[#FAF8F4] px-2 py-0.5 text-xs text-[#334155]"
                >
                  {skill.name}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-2 border-t border-[#E2DDD2] pt-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
            Source Records ({opportunity.sources.length})
          </h3>
          {opportunity.sources.length === 0 ? (
            <p className="text-xs text-[#5B6675]">No linked source records.</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {opportunity.sources.map((src) => (
                <div
                  key={src.id}
                  className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3 text-xs"
                >
                  <p className="font-medium text-[#122033]">
                    {src.sourceName || src.sourceId} ({src.provider || 'OTHER'})
                  </p>
                  <p className="mt-0.5 text-[#5B6675]">
                    Status: {src.availability} · Last seen: {formatShortDate(src.lastSeenAt)}
                  </p>
                  {isSafeHttpUrl(src.sourceUrl) && (
                    <a
                      href={src.sourceUrl!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 inline-block text-[#3E5D78] underline hover:text-[#122033]"
                    >
                      View Source Listing
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
