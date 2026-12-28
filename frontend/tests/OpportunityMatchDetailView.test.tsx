import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpportunityMatchDetailView } from '@/components/OpportunityMatchDetailView';
import * as api from '@/lib/api';
import type { OpportunityMatchDto } from '@/types/matching';
import type { OpportunityDetailResponse } from '@/types/opportunity';

function makeDetail(applicationUrl: string, hasMatch = true): OpportunityDetailResponse {
  return {
    hasProfile: true,
    currentProfileDigest: 'p1',
    matchSummary: hasMatch
      ? {
          id: 'm1',
          eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
          overallScore: 68,
          confidence: 'MEDIUM',
          freshnessStatus: 'STALE',
          staleReasons: ['PROFILE_CHANGED'],
          aiEvaluationStatus: 'EVALUATED',
          computedAt: '2027-05-15T00:00:00.000Z',
        }
      : null,
    opportunity: {
      id: 'opp_detail_1',
      title: 'Kernel Engineering Internship',
      organization: 'Open Systems Foundation',
      category: 'INTERNSHIP',
      workMode: 'REMOTE',
      countryCode: 'GLOBAL',
      location: 'Remote',
      employmentType: 'Internship',
      status: 'OPEN',
      applicationUrl,
      applicationDeadline: '2027-07-01T00:00:00.000Z',
      sourceDeadlineText: 'July 1, 2027',
      publishedAt: '2027-05-01T00:00:00.000Z',
      lastVerifiedAt: '2027-05-10T00:00:00.000Z',
      firstDiscoveredAt: '2027-05-01T00:00:00.000Z',
      updatedAt: '2027-05-10T00:00:00.000Z',
      description: 'Work on Linux eBPF observability.',
      eligibilityCriteria: 'Enrolled undergraduate or masters students.',
      degreeRequirements: ['Bachelors'],
      graduationYears: [2027],
      statusReason: null,
      skills: [{ id: 's1', name: 'C', normalizedName: 'c' }],
      sources: [
        {
          id: 'src_1',
          sourceId: 's_gh',
          sourceName: 'OSF Greenhouse',
          provider: 'GREENHOUSE',
          externalId: 'ext_1',
          sourceTitle: 'Kernel Intern',
          sourceUrl: 'https://boards.greenhouse.io/osf/1',
          availability: 'ACTIVE',
          firstSeenAt: '2027-05-01T00:00:00.000Z',
          lastSeenAt: '2027-05-10T00:00:00.000Z',
        },
      ],
      matchSummary: null,
    },
  };
}

const SAMPLE_FULL_MATCH: OpportunityMatchDto = {
  id: 'm1',
  profileId: 'prof_1',
  opportunityId: 'opp_detail_1',
  eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
  eligibilityChecks: [
    {
      rule: 'DEGREE_MATCH',
      outcome: 'UNKNOWN',
      summary: 'Degree equivalence cannot be confirmed deterministically.',
    },
  ],
  overallScore: 68,
  componentScores: {
    structuredSkillAlignment: {
      score: 75,
      weight: 35,
      status: 'EVALUATED',
      rationale: 'Matched C skill.',
    },
    preferenceAlignment: {
      score: null,
      weight: 15,
      status: 'UNAVAILABLE',
      rationale: 'No preferences configured yet.',
    },
  },
  confidence: 'MEDIUM',
  evidenceCoverage: 0.65,
  matchingSkills: ['C'],
  missingSkills: ['eBPF'],
  strengths: ['Completed systems coursework'],
  weaknesses: [],
  explanation: 'Match with unverified degree requirement.',
  verifiedEvidence: {
    deterministic: [
      {
        kind: 'skill_match',
        label: 'Matched skill C',
        sourceSection: 'skills',
        matchedValue: 'C',
      },
    ],
    semanticLinks: [
      {
        id: 'link_1',
        kind: 'project_experience',
        statement: 'C systems project maps to kernel role.',
        profileEvidence: [
          {
            id: 'P-PRJ-1',
            category: 'project',
            label: 'Mini OS Kernel',
            excerpt: 'Implemented scheduler in C',
          },
        ],
        opportunityEvidence: [
          {
            id: 'O-DESC-1',
            category: 'description',
            label: 'Opportunity Description',
            excerpt: 'Work on Linux eBPF observability',
          },
        ],
      },
    ],
    semanticEvaluation: null,
  },
  scoringVersion: 'm4.2.3-hybrid-v1',
  promptVersion: 'm4.2.3-prompt-v1',
  modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  aiEvaluationStatus: 'EVALUATED',
  aiFallback: { used: false, reasonCode: null, failureCategory: null, mode: 'resilient' },
  freshnessStatus: 'STALE',
  staleReasons: ['PROFILE_CHANGED'],
  profileDigest: 'old_p',
  opportunityDigest: 'o1',
  currentProfileDigest: 'p1',
  currentOpportunityDigest: 'o1',
  computedAt: '2027-05-15T00:00:00.000Z',
  createdAt: '2027-05-15T00:00:00.000Z',
  updatedAt: '2027-05-15T00:00:00.000Z',
  opportunity: {
    id: 'opp_detail_1',
    title: 'Kernel Engineering Internship',
    organization: 'Open Systems Foundation',
    category: 'INTERNSHIP',
    applicationUrl: 'javascript:alert(1)',
    countryCode: 'GLOBAL',
    location: 'Remote',
    workMode: 'REMOTE',
    employmentType: 'Internship',
    applicationDeadline: '2027-07-01T00:00:00.000Z',
    sourceDeadlineText: 'July 1, 2027',
    publishedAt: '2027-05-01T00:00:00.000Z',
    status: 'OPEN',
    skills: [{ name: 'C', normalizedName: 'c' }],
  },
};

describe('OpportunityMatchDetailView', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows ELIGIBILITY_UNKNOWN caveat, STALE disclosure, UNAVAILABLE score label, verified evidence citations, and blocks unsafe URLs', async () => {
    vi.spyOn(api, 'getOpportunityDetail').mockResolvedValue(
      makeDetail('javascript:alert(1)', true),
    );
    vi.spyOn(api, 'getMatchForOpportunity').mockResolvedValue(SAMPLE_FULL_MATCH);

    render(<OpportunityMatchDetailView opportunityId="opp_detail_1" />);

    await waitFor(() => {
      expect(
        screen.getByRole('heading', { name: 'Kernel Engineering Internship' }),
      ).toBeInTheDocument();
    });

    // Conservative unknown eligibility disclosure
    expect(screen.getByText(/Conservative Eligibility Notice/i)).toBeInTheDocument();
    // Stale disclosure
    expect(screen.getByText(/Stale Evaluation Notice/i)).toBeInTheDocument();
    // UNAVAILABLE component shows "Unavailable", NOT "0/100"
    expect(screen.getByText(/Unavailable · w=15/i)).toBeInTheDocument();
    expect(screen.queryByText(/0\/100/i)).not.toBeInTheDocument();
    // Verified citations rendered
    expect(screen.getByText('[P-PRJ-1]')).toBeInTheDocument();
    expect(screen.getByText('[O-DESC-1]')).toBeInTheDocument();
    // Unsafe javascript: apply link rejected
    expect(
      screen.getByText(/External application link unavailable or unsafe/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open Application Posting/i })).not.toBeInTheDocument();
  });

  it('handles unevaluated opportunities cleanly without erroring', async () => {
    vi.spyOn(api, 'getOpportunityDetail').mockResolvedValue(
      makeDetail('https://example.org/apply', false),
    );
    const matchSpy = vi.spyOn(api, 'getMatchForOpportunity');

    render(<OpportunityMatchDetailView opportunityId="opp_detail_1" />);

    await waitFor(() => {
      expect(
        screen.getByText(/This posting has not been evaluated for your profile yet/i),
      ).toBeInTheDocument();
    });
    expect(matchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Evaluate Fit Now/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Application Posting/i })).toHaveAttribute(
      'href',
      'https://example.org/apply',
    );
  });
});
