'use client';

import { formatComponentName, formatDateTime } from '@/lib/formatters';
import type { OpportunityMatchDto } from '@/types/matching';

export function EvidenceProvenancePanel({ match }: { match: OpportunityMatchDto }) {
  const componentEntries = match.componentScores
    ? Object.entries(match.componentScores).filter(
        ([key, item]) => key !== 'weightsUsed' && item && typeof item === 'object',
      )
    : [];

  return (
    <div className="space-y-6">
      {/* Component Breakdown */}
      <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-[#122033]">
            Scoring Component Breakdown
          </h2>
          <span className="text-xs text-[#5B6675]">
            Unavailable components are excluded from weighted normalization rather than counted as 0.
          </span>
        </div>

        {componentEntries.length === 0 ? (
          <p className="text-sm text-[#5B6675]">
            No component score breakdown was persisted for this match (for example, deterministic
            ineligibility short-circuit).
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {componentEntries.map(([key, item]) => {
              if (!item) return null;
              const isUnavailable = item.status === 'UNAVAILABLE' || item.score === null;
              return (
                <div
                  key={key}
                  className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-[#122033]">
                      {formatComponentName(key)}
                    </span>
                    {isUnavailable ? (
                      <span className="rounded-full border border-[#E2DDD2] bg-white px-2.5 py-0.5 text-xs font-medium text-[#5B6675]">
                        Unavailable · w={item.weight}
                      </span>
                    ) : (
                      <span className="rounded-full border border-[#C9D3DC] bg-[#E8EFF5] px-2.5 py-0.5 text-xs font-semibold text-[#1B314B]">
                        {item.score}/100 · w={item.weight}
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-[#475569]">
                    {item.rationale}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Rule-by-rule eligibility checks */}
      <section className="space-y-3 rounded-lg border border-[#E2DDD2] bg-white p-5">
        <h2 className="text-base font-semibold text-[#122033]">
          Eligibility Rule Diagnostics
        </h2>
        {match.eligibilityChecks.length === 0 ? (
          <p className="text-sm text-[#5B6675]">No rule diagnostics recorded.</p>
        ) : (
          <div className="space-y-2.5">
            {match.eligibilityChecks.map((check, idx) => {
              const badgeStyle =
                check.outcome === 'PASS'
                  ? 'border-[#B9D8BF] bg-[#EDF5EE] text-[#1E5631]'
                  : check.outcome === 'FAIL'
                    ? 'border-[#E7BFC4] bg-[#FDF1F2] text-[#8B2635]'
                    : check.outcome === 'UNKNOWN'
                      ? 'border-[#E6CFA3] bg-[#FDF7EB] text-[#7A4F0B]'
                      : 'border-[#E2DDD2] bg-[#F2EFE7] text-[#475569]';

              return (
                <div
                  key={`${check.rule}-${idx}`}
                  className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wide text-[#122033]">
                      {check.rule.replace(/_/g, ' ')}
                    </span>
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${badgeStyle}`}>
                      {check.outcome}
                    </span>
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[#334155]">{check.summary}</p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Strengths, Gaps, and Skills */}
      <div className="grid gap-4 md:grid-cols-2">
        <section className="space-y-2.5 rounded-lg border border-[#E2DDD2] bg-white p-5">
          <h3 className="text-sm font-semibold text-[#122033]">Verified Strengths & Matched Skills</h3>
          {match.matchingSkills.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {match.matchingSkills.map((skill) => (
                <span
                  key={skill}
                  className="rounded border border-[#B9D8BF] bg-[#EDF5EE] px-2 py-0.5 text-xs text-[#1E5631]"
                >
                  {skill}
                </span>
              ))}
            </div>
          )}
          {match.strengths.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-[#334155]">
              {match.strengths.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[#5B6675]">No grounded strengths recorded.</p>
          )}
        </section>

        <section className="space-y-2.5 rounded-lg border border-[#E2DDD2] bg-white p-5">
          <h3 className="text-sm font-semibold text-[#122033]">Skill Gaps & Weaknesses</h3>
          {match.missingSkills.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {match.missingSkills.map((skill) => (
                <span
                  key={skill}
                  className="rounded border border-[#E6CFA3] bg-[#FDF7EB] px-2 py-0.5 text-xs text-[#7A4F0B]"
                >
                  {skill}
                </span>
              ))}
            </div>
          )}
          {match.weaknesses.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 text-xs leading-relaxed text-[#334155]">
              {match.weaknesses.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[#5B6675]">No grounded weaknesses or gaps flagged.</p>
          )}
        </section>
      </div>

      {/* Deterministic & Semantic Evidence Citations */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-5">
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-[#122033]">
            Verified Evidence & Provenance
          </h2>
          <p className="text-xs text-[#5B6675]">
            Only schema-verified deterministic items and catalog-grounded semantic citations are shown.
          </p>
        </div>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
            Deterministic Evidence ({match.verifiedEvidence.deterministic.length})
          </h3>
          {match.verifiedEvidence.deterministic.length === 0 ? (
            <p className="text-xs text-[#5B6675]">No deterministic evidence items.</p>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {match.verifiedEvidence.deterministic.map((item, idx) => (
                <div
                  key={`${item.kind}-${idx}`}
                  className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-2.5 text-xs"
                >
                  <p className="font-medium text-[#122033]">{item.label}</p>
                  <p className="mt-0.5 text-[#5B6675]">
                    Section: {item.sourceSection}
                    {item.matchedValue ? ` · Value: ${item.matchedValue}` : ''}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 border-t border-[#E2DDD2] pt-3">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-[#3E5D78]">
            Semantic Evidence Citations ({match.verifiedEvidence.semanticLinks.length})
          </h3>
          {match.verifiedEvidence.semanticLinks.length === 0 ? (
            <p className="text-xs text-[#5B6675]">
              {match.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC'
                ? 'No verified AI citations because this match ran under deterministic fallback.'
                : match.aiEvaluationStatus === 'SKIPPED_INELIGIBLE'
                  ? 'No AI semantic citations because this opportunity was skipped due to ineligibility.'
                  : 'No semantic evidence links recorded.'}
            </p>
          ) : (
            <div className="space-y-3">
              {match.verifiedEvidence.semanticLinks.map((link) => (
                <div
                  key={link.id}
                  className="space-y-2 rounded-md border border-[#C9D3DC] bg-[#FAF8F4] p-3.5 text-xs"
                >
                  <p className="font-medium text-[#122033]">{link.statement}</p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <span className="font-semibold text-[#3E5D78]">Profile Citations:</span>
                      {link.profileEvidence.map((ref) => (
                        <div
                          key={ref.id}
                          className="rounded border border-[#E2DDD2] bg-white px-2.5 py-1.5"
                        >
                          <span className="font-mono font-semibold text-[#1B314B]">
                            [{ref.id}]
                          </span>{' '}
                          <span className="font-medium text-[#122033]">{ref.label}:</span>{' '}
                          <span className="text-[#475569]">{ref.excerpt}</span>
                        </div>
                      ))}
                    </div>
                    <div className="space-y-1">
                      <span className="font-semibold text-[#3E5D78]">Opportunity Citations:</span>
                      {link.opportunityEvidence.map((ref) => (
                        <div
                          key={ref.id}
                          className="rounded border border-[#E2DDD2] bg-white px-2.5 py-1.5"
                        >
                          <span className="font-mono font-semibold text-[#1B314B]">
                            [{ref.id}]
                          </span>{' '}
                          <span className="font-medium text-[#122033]">{ref.label}:</span>{' '}
                          <span className="text-[#475569]">{ref.excerpt}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Technical Version & Digest Footer */}
        <div className="grid gap-2 border-t border-[#E2DDD2] pt-3 text-[11px] text-[#5B6675] sm:grid-cols-2">
          <div>
            Scoring: <span className="font-mono">{match.scoringVersion}</span> · Prompt:{' '}
            <span className="font-mono">{match.promptVersion ?? 'none'}</span>
          </div>
          <div>
            Model: <span className="font-mono">{match.modelId ?? 'deterministic-only'}</span> ·
            Computed: {formatDateTime(match.computedAt)}
          </div>
          <div>
            Profile Digest Match:{' '}
            <span className="font-semibold text-[#122033]">
              {match.profileDigest === match.currentProfileDigest ? 'Current' : 'Changed'}
            </span>
          </div>
          <div>
            Opportunity Digest Match:{' '}
            <span className="font-semibold text-[#122033]">
              {match.opportunityDigest === match.currentOpportunityDigest ? 'Current' : 'Changed'}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
}
