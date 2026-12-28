'use client';

import Link from 'next/link';
import {
  AiEvaluationBadge,
  ConfidenceBadge,
  EligibilityBadge,
  FreshnessBadge,
  OpportunityStatusBadge,
} from '@/components/badges/MatchStatusBadges';
import {
  formatDeadlineCountdown,
  formatEnumLabel,
  formatShortDate,
  isSafeHttpUrl,
} from '@/lib/formatters';
import type { OpportunityMatchDto } from '@/types/matching';

export interface MatchCardProps {
  match: OpportunityMatchDto;
  isRecomputing?: boolean;
  onRecompute?: (opportunityId: string) => void;
}

export function MatchCard({
  match,
  isRecomputing = false,
  onRecompute,
}: MatchCardProps) {
  const { opportunity } = match;
  const deadline = formatDeadlineCountdown(opportunity.applicationDeadline);
  const hasSafeApplyUrl = isSafeHttpUrl(opportunity.applicationUrl);

  return (
    <article className="rounded-lg border border-[#E2DDD2] bg-white p-5 transition-colors hover:border-[#C9D3DC]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <EligibilityBadge status={match.eligibilityStatus} />
            <FreshnessBadge status={match.freshnessStatus} />
            <ConfidenceBadge confidence={match.confidence} />
            <AiEvaluationBadge status={match.aiEvaluationStatus} />
            <OpportunityStatusBadge status={opportunity.status} />
          </div>

          <h2 className="text-lg font-semibold tracking-tight text-[#122033]">
            <Link
              href={`/opportunities/${opportunity.id}`}
              className="hover:text-[#3E5D78] hover:underline"
            >
              {opportunity.title}
            </Link>
          </h2>

          <p className="text-sm text-[#475569]">
            {opportunity.organization || 'Organization not listed'} ·{' '}
            {formatEnumLabel(opportunity.category)} ·{' '}
            {formatEnumLabel(opportunity.workMode)} ·{' '}
            {opportunity.location || opportunity.countryCode}
          </p>
        </div>

        <div className="flex flex-col items-end gap-1 text-right">
          <div className="rounded-md border border-[#C9D3DC] bg-[#E8EFF5] px-3 py-1.5">
            <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#3E5D78]">
              Fit Score
            </span>
            <span className="text-xl font-bold text-[#122033]">
              {match.overallScore}
              <span className="text-xs font-normal text-[#5B6675]">/100</span>
            </span>
          </div>
          <span
            className={`text-xs font-medium ${
              deadline.isPassed
                ? 'text-[#8B2635]'
                : deadline.isUrgent
                  ? 'text-[#7A4F0B]'
                  : 'text-[#5B6675]'
            }`}
          >
            {deadline.label}
          </span>
        </div>
      </div>

      <p className="mt-3 text-sm leading-relaxed text-[#334155]">
        {match.explanation}
      </p>

      {(match.matchingSkills.length > 0 || match.missingSkills.length > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {match.matchingSkills.slice(0, 5).map((skill) => (
            <span
              key={`matched-${skill}`}
              className="rounded border border-[#B9D8BF] bg-[#EDF5EE] px-2 py-0.5 text-xs text-[#1E5631]"
            >
              Matched: {skill}
            </span>
          ))}
          {match.missingSkills.slice(0, 4).map((skill) => (
            <span
              key={`missing-${skill}`}
              className="rounded border border-[#E6CFA3] bg-[#FDF7EB] px-2 py-0.5 text-xs text-[#7A4F0B]"
            >
              Gap: {skill}
            </span>
          ))}
        </div>
      )}

      {match.freshnessStatus === 'STALE' && (
        <p className="mt-3 rounded border border-[#E6CFA3] bg-[#FDF7EB] px-3 py-2 text-xs text-[#7A4F0B]">
          This evaluation is out of date ({match.staleReasons.join(', ')}). Recompute to refresh
          against your latest profile and posting state.
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#E2DDD2] pt-3">
        <span className="text-xs text-[#5B6675]">
          Evaluated {formatShortDate(match.computedAt)} · Evidence coverage{' '}
          {Math.round(match.evidenceCoverage * 100)}%
        </span>

        <div className="flex flex-wrap items-center gap-2">
          {onRecompute && (
            <button
              type="button"
              disabled={isRecomputing}
              onClick={() => onRecompute(opportunity.id)}
              className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-3 py-1.5 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isRecomputing ? 'Recomputing...' : 'Recompute'}
            </button>
          )}
          <Link
            href={`/opportunities/${opportunity.id}`}
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1.5 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Inspect Match & Evidence
          </Link>
          {hasSafeApplyUrl ? (
            <a
              href={opportunity.applicationUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md bg-[#1B314B] px-3 py-1.5 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033]"
            >
              Apply
            </a>
          ) : (
            <span className="text-xs text-[#8B2635]">External link unavailable</span>
          )}
        </div>
      </div>
    </article>
  );
}
