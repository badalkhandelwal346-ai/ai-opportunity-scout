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
import type { OpportunityDiscoveryItem } from '@/types/opportunity';

export interface OpportunityCardProps {
  opportunity: OpportunityDiscoveryItem;
  hasProfile: boolean;
  isEvaluating?: boolean;
  onEvaluate?: (opportunityId: string) => void;
}

export function OpportunityCard({
  opportunity,
  hasProfile,
  isEvaluating = false,
  onEvaluate,
}: OpportunityCardProps) {
  const deadline = formatDeadlineCountdown(opportunity.applicationDeadline);
  const summary = opportunity.matchSummary;
  const hasSafeApplyUrl = isSafeHttpUrl(opportunity.applicationUrl);

  return (
    <article className="rounded-lg border border-[#E2DDD2] bg-white p-5 transition-colors hover:border-[#C9D3DC]">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <OpportunityStatusBadge status={opportunity.status} />
            <span className="rounded-full border border-[#E2DDD2] bg-[#FAF8F4] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
              {formatEnumLabel(opportunity.category)}
            </span>
            <span className="rounded-full border border-[#E2DDD2] bg-[#FAF8F4] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
              {formatEnumLabel(opportunity.workMode)}
            </span>
            {summary ? (
              <>
                <EligibilityBadge status={summary.eligibilityStatus} />
                <FreshnessBadge status={summary.freshnessStatus} />
                <ConfidenceBadge confidence={summary.confidence} />
                <AiEvaluationBadge status={summary.aiEvaluationStatus} />
              </>
            ) : (
              <span className="inline-flex items-center rounded-full border border-[#E2DDD2] bg-[#F2EFE7] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
                Not yet evaluated
              </span>
            )}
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
            {opportunity.location || opportunity.countryCode}
            {opportunity.employmentType ? ` · ${opportunity.employmentType}` : ''}
          </p>
        </div>

        <div className="flex flex-col items-end gap-1 text-right">
          {summary ? (
            <div className="rounded-md border border-[#C9D3DC] bg-[#E8EFF5] px-3 py-1.5">
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#3E5D78]">
                Evaluated Fit
              </span>
              <span className="text-xl font-bold text-[#122033]">
                {summary.overallScore}
                <span className="text-xs font-normal text-[#5B6675]">/100</span>
              </span>
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5">
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#5B6675]">
                Match Status
              </span>
              <span className="text-xs font-medium text-[#475569]">
                Unscored
              </span>
            </div>
          )}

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

      {opportunity.skills.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {opportunity.skills.slice(0, 8).map((skill) => (
            <span
              key={skill.id}
              className="rounded border border-[#E2DDD2] bg-[#FAF8F4] px-2 py-0.5 text-xs text-[#334155]"
            >
              {skill.name}
            </span>
          ))}
          {opportunity.skills.length > 8 && (
            <span className="text-xs text-[#5B6675]">
              +{opportunity.skills.length - 8} more
            </span>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#E2DDD2] pt-3">
        <span className="text-xs text-[#5B6675]">
          {opportunity.publishedAt
            ? `Published ${formatShortDate(opportunity.publishedAt)}`
            : 'Published date not listed'}
          {summary ? ` · Evaluated ${formatShortDate(summary.computedAt)}` : ''}
        </span>

        <div className="flex flex-wrap items-center gap-2">
          {hasProfile && onEvaluate ? (
            <button
              type="button"
              disabled={isEvaluating}
              onClick={() => onEvaluate(opportunity.id)}
              className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-3 py-1.5 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isEvaluating
                ? 'Evaluating...'
                : summary
                  ? 'Recompute Fit'
                  : 'Evaluate Fit'}
            </button>
          ) : !hasProfile ? (
            <Link
              href="/"
              className="rounded-md border border-[#E6CFA3] bg-[#FDF7EB] px-3 py-1.5 text-xs font-medium text-[#7A4F0B] hover:bg-[#F8ECD3]"
            >
              Upload CV to Evaluate
            </Link>
          ) : null}

          <Link
            href={`/opportunities/${opportunity.id}`}
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1.5 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            View Details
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
