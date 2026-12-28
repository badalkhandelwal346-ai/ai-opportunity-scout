import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatchingDashboardView } from '@/components/MatchingDashboardView';
import * as api from '@/lib/api';
import type {
  ListUserMatchesResponse,
  OpportunityMatchDto,
  UserMatchingStatus,
} from '@/types/matching';

function makeSampleMatch(overrides: Partial<OpportunityMatchDto> = {}): OpportunityMatchDto {
  return {
    id: 'match_1',
    profileId: 'prof_1',
    opportunityId: 'opp_1',
    eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
    eligibilityChecks: [],
    overallScore: 79,
    componentScores: null,
    confidence: 'MEDIUM',
    evidenceCoverage: 0.75,
    matchingSkills: ['TypeScript', 'PostgreSQL'],
    missingSkills: ['Kubernetes'],
    strengths: ['Built TypeScript distributed queue'],
    weaknesses: [],
    explanation: 'Strong TypeScript fit with missing degree year metadata.',
    verifiedEvidence: {
      deterministic: [],
      semanticLinks: [],
      semanticEvaluation: null,
    },
    scoringVersion: 'm4.2.3-hybrid-v1',
    promptVersion: 'm4.2.3-prompt-v1',
    modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    aiEvaluationStatus: 'EVALUATED',
    aiFallback: { used: false, reasonCode: null, failureCategory: null, mode: 'resilient' },
    freshnessStatus: 'CURRENT',
    staleReasons: [],
    profileDigest: 'p1',
    opportunityDigest: 'o1',
    currentProfileDigest: 'p1',
    currentOpportunityDigest: 'o1',
    computedAt: '2027-05-30T10:00:00.000Z',
    createdAt: '2027-05-30T10:00:00.000Z',
    updatedAt: '2027-05-30T10:00:00.000Z',
    opportunity: {
      id: 'opp_1',
      title: 'Distributed Systems Intern',
      organization: 'Nordic Compute',
      category: 'INTERNSHIP',
      applicationUrl: 'https://jobs.example.com/opp_1',
      countryCode: 'DE',
      location: 'Berlin',
      workMode: 'HYBRID',
      employmentType: 'Internship',
      applicationDeadline: '2027-06-20T00:00:00.000Z',
      sourceDeadlineText: null,
      publishedAt: '2027-05-01T00:00:00.000Z',
      status: 'OPEN',
      skills: [{ name: 'TypeScript', normalizedName: 'typescript' }],
    },
    ...overrides,
  };
}

function makeStatus(overrides: Partial<UserMatchingStatus> = {}): UserMatchingStatus {
  return {
    hasProfile: true,
    profileId: 'prof_1',
    currentProfileDigest: 'p1',
    matchCounts: {
      total: 1,
      current: 1,
      stale: 0,
      eligible: 0,
      eligibilityUnknown: 1,
      ineligible: 0,
    },
    upcomingOpenDeadlinesCount: 5,
    dueWithin14DaysCount: 2,
    queue: {
      pendingFanoutCount: 0,
      queuedJobsCount: 0,
      runningJobsCount: 0,
      failedJobsCount: 0,
    },
    workerActivity: {
      status: 'IDLE',
      note: 'No queued or running background recalculation jobs for your profile.',
    },
    lastComputedAt: '2027-05-30T10:00:00.000Z',
    ...overrides,
  };
}

describe('MatchingDashboardView', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders onboarding prompt when user has no CV profile', async () => {
    vi.spyOn(api, 'getMatchingStatus').mockResolvedValue(
      makeStatus({
        hasProfile: false,
        profileId: null,
        currentProfileDigest: null,
        matchCounts: {
          total: 0,
          current: 0,
          stale: 0,
          eligible: 0,
          eligibilityUnknown: 0,
          ineligible: 0,
        },
        upcomingOpenDeadlinesCount: 3,
      }),
    );
    const listSpy = vi.spyOn(api, 'listMatches');

    render(<MatchingDashboardView />);

    await waitFor(() => {
      expect(
        screen.getByText(/Upload your CV to unlock personalized matching/i),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/3 open deadlines/i)).toBeInTheDocument();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('renders KPIs, match cards, batch <= 20 evaluation, and filtered empty state recovery', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'getMatchingStatus').mockResolvedValue(
      makeStatus({
        matchCounts: {
          total: 2,
          current: 1,
          stale: 1,
          eligible: 1,
          eligibilityUnknown: 1,
          ineligible: 0,
        },
      }),
    );
    const populated: ListUserMatchesResponse = {
      profileId: 'prof_1',
      currentProfileDigest: 'p1',
      items: [
        makeSampleMatch(),
        makeSampleMatch({
          id: 'match_2',
          opportunityId: 'opp_2',
          eligibilityStatus: 'ELIGIBLE',
          freshnessStatus: 'STALE',
          staleReasons: ['PROFILE_CHANGED'],
          aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
          opportunity: {
            ...makeSampleMatch().opportunity,
            id: 'opp_2',
            title: 'Fellowship Role',
          },
        }),
      ],
      pagination: { total: 2, page: 1, limit: 20, totalPages: 1 },
    };
    const emptyFiltered: ListUserMatchesResponse = {
      profileId: 'prof_1',
      currentProfileDigest: 'p1',
      items: [],
      pagination: { total: 0, page: 1, limit: 20, totalPages: 0 },
    };

    const listSpy = vi
      .spyOn(api, 'listMatches')
      .mockImplementation(async (query) =>
        query?.search ? emptyFiltered : populated,
      );

    const batchSpy = vi.spyOn(api, 'recomputeBatchMatches').mockResolvedValue({
      profileId: 'prof_1',
      currentProfileDigest: 'p1',
      requestedLimit: 20,
      scannedCount: 2,
      evaluatedCount: 1,
      cacheHitCount: 1,
      failedCount: 0,
      stoppedEarlyReason: null,
      results: [],
    });

    render(<MatchingDashboardView />);

    await waitFor(() => {
      expect(screen.getByText('Distributed Systems Intern')).toBeInTheDocument();
    });
    expect(screen.getByText('Fellowship Role')).toBeInTheDocument();
    expect(screen.getByText(/1 persisted match is marked/i)).toBeInTheDocument();

    // Trigger batch recompute (max 20)
    await user.click(screen.getByRole('button', { name: /Evaluate Due Matches/i }));
    await waitFor(() => {
      expect(batchSpy).toHaveBeenCalledWith({ limit: 20, force: false });
      expect(
        screen.getByText(/Batch evaluation completed: 1 newly evaluated, 1 already current/i),
      ).toBeInTheDocument();
    });

    // Apply search filter yielding zero results -> filtered empty state -> reset
    await user.type(screen.getByPlaceholderText(/CERN, Robotics/i), 'Nonexistent');
    await waitFor(() => {
      expect(
        screen.getByText(/No evaluated matches match these filters/i),
      ).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /^Reset Filters$/i }));
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalled();
    });
  });

  it('does not poll when idle, polls with backoff when backlog exists, pauses on hidden tab, and cleans up on unmount', async () => {
    vi.useFakeTimers();

    const emptyMatches: ListUserMatchesResponse = {
      profileId: 'prof_1',
      currentProfileDigest: 'p1',
      items: [],
      pagination: { total: 0, page: 1, limit: 20, totalPages: 0 },
    };

    const statusSpy = vi
      .spyOn(api, 'getMatchingStatus')
      .mockResolvedValueOnce(
        makeStatus({
          queue: {
            pendingFanoutCount: 1,
            queuedJobsCount: 2,
            runningJobsCount: 0,
            failedJobsCount: 0,
          },
          workerActivity: {
            status: 'BACKLOG_QUEUED',
            note: 'Work queued in PostgreSQL.',
          },
        }),
      )
      .mockResolvedValueOnce(
        makeStatus({
          queue: {
            pendingFanoutCount: 0,
            queuedJobsCount: 1,
            runningJobsCount: 0,
            failedJobsCount: 0,
          },
          workerActivity: {
            status: 'BACKLOG_QUEUED',
            note: 'Still queued.',
          },
        }),
      )
      .mockResolvedValue(
        makeStatus({
          queue: {
            pendingFanoutCount: 0,
            queuedJobsCount: 0,
            runningJobsCount: 0,
            failedJobsCount: 0,
          },
        }),
      );
    vi.spyOn(api, 'listMatches').mockResolvedValue(emptyMatches);

    const view = render(<MatchingDashboardView />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusSpy).toHaveBeenCalledTimes(1);

    // First backoff interval is 5s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);

    // Simulate hidden tab -> should pause polling during 10s interval
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(statusSpy).toHaveBeenCalledTimes(2);

    // Restore visibility -> schedules remaining 10s backoff poll and sees drained queue (0 pending)
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(statusSpy).toHaveBeenCalledTimes(3);

    // Queue is now idle -> advancing 60s must trigger ZERO more polls
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(statusSpy).toHaveBeenCalledTimes(3);

    view.unmount();
  });
});
