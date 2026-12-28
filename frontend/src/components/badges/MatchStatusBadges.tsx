'use client';

import type {
  HybridAiEvaluationStatus,
  MatchConfidence,
  MatchEligibilityStatus,
  MatchFreshnessStatus,
} from '@/types/matching';
import type { OpportunityStatus } from '@/types/opportunity';

export function EligibilityBadge({ status }: { status: MatchEligibilityStatus }) {
  const styles =
    status === 'ELIGIBLE'
      ? 'border-[#B9D8BF] bg-[#EDF5EE] text-[#1E5631]'
      : status === 'ELIGIBILITY_UNKNOWN'
        ? 'border-[#E6CFA3] bg-[#FDF7EB] text-[#7A4F0B]'
        : 'border-[#E7BFC4] bg-[#FDF1F2] text-[#8B2635]';

  const label =
    status === 'ELIGIBLE'
      ? 'Eligible'
      : status === 'ELIGIBILITY_UNKNOWN'
        ? 'Eligibility Unknown'
        : 'Ineligible';

  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${styles}`}>
      {label}
    </span>
  );
}

export function FreshnessBadge({ status }: { status: MatchFreshnessStatus }) {
  const styles =
    status === 'CURRENT'
      ? 'border-[#C9D3DC] bg-[#E8EFF5] text-[#1B314B]'
      : 'border-[#E6CFA3] bg-[#FDF7EB] text-[#7A4F0B]';

  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${styles}`}>
      {status === 'CURRENT' ? 'Up to Date' : 'Stale'}
    </span>
  );
}

export function ConfidenceBadge({ confidence }: { confidence: MatchConfidence }) {
  const styles =
    confidence === 'HIGH'
      ? 'border-[#B9D8BF] bg-[#EDF5EE] text-[#1E5631]'
      : confidence === 'MEDIUM'
        ? 'border-[#C9D3DC] bg-[#E8EFF5] text-[#1B314B]'
        : 'border-[#E2DDD2] bg-[#F2EFE7] text-[#475569]';

  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${styles}`}>
      {confidence === 'HIGH' ? 'High Confidence' : confidence === 'MEDIUM' ? 'Medium Confidence' : 'Low Confidence'}
    </span>
  );
}

export function AiEvaluationBadge({ status }: { status: HybridAiEvaluationStatus }) {
  if (status === 'EVALUATED') {
    return (
      <span className="inline-flex items-center rounded-full border border-[#C9D3DC] bg-[#E8EFF5] px-2.5 py-0.5 text-xs font-medium text-[#1B314B]">
        Hybrid AI Evaluated
      </span>
    );
  }
  if (status === 'FALLBACK_DETERMINISTIC') {
    return (
      <span className="inline-flex items-center rounded-full border border-[#E6CFA3] bg-[#FDF7EB] px-2.5 py-0.5 text-xs font-medium text-[#7A4F0B]">
        Deterministic Fallback
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-[#E2DDD2] bg-[#F2EFE7] px-2.5 py-0.5 text-xs font-medium text-[#475569]">
      AI Skipped (Ineligible)
    </span>
  );
}

export function OpportunityStatusBadge({ status }: { status: OpportunityStatus }) {
  const styles =
    status === 'OPEN'
      ? 'border-[#B9D8BF] bg-[#EDF5EE] text-[#1E5631]'
      : status === 'CLOSED' || status === 'EXPIRED'
        ? 'border-[#E7BFC4] bg-[#FDF1F2] text-[#8B2635]'
        : 'border-[#E2DDD2] bg-[#F2EFE7] text-[#475569]';

  const label =
    status === 'OPEN'
      ? 'Open'
      : status === 'CLOSED'
        ? 'Closed'
        : status === 'EXPIRED'
          ? 'Expired'
          : 'Unknown';

  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${styles}`}>
      {label}
    </span>
  );
}
