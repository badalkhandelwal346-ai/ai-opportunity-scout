import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpportunityDiscoveryView } from '@/components/OpportunityDiscoveryView';
import * as api from '@/lib/api';
import type { ListOpportunitiesResponse } from '@/types/opportunity';

const MIXED_FEED: ListOpportunitiesResponse = {
  hasProfile: true,
  currentProfileDigest: 'dig_1',
  items: [
    {
      id: 'opp_eval',
      title: 'Evaluated Systems Intern',
      organization: 'Lab One',
      category: 'INTERNSHIP',
      workMode: 'HYBRID',
      countryCode: 'DE',
      location: 'Berlin',
      employmentType: 'Internship',
      status: 'OPEN',
      applicationUrl: 'https://example.org/eval',
      applicationDeadline: '2027-06-15T00:00:00.000Z',
      sourceDeadlineText: null,
      publishedAt: '2027-05-01T00:00:00.000Z',
      lastVerifiedAt: null,
      skills: [{ id: 's1', name: 'TypeScript', normalizedName: 'typescript' }],
      matchSummary: {
        id: 'm1',
        eligibilityStatus: 'ELIGIBLE',
        overallScore: 86,
        confidence: 'HIGH',
        freshnessStatus: 'CURRENT',
        staleReasons: [],
        aiEvaluationStatus: 'EVALUATED',
        computedAt: '2027-05-20T00:00:00.000Z',
      },
    },
    {
      id: 'opp_uneval',
      title: 'Unevaluated AI Fellowship',
      organization: 'Lab Two',
      category: 'FELLOWSHIP',
      workMode: 'REMOTE',
      countryCode: 'GLOBAL',
      location: 'Remote',
      employmentType: 'Fellowship',
      status: 'OPEN',
      applicationUrl: 'https://example.org/uneval',
      applicationDeadline: null,
      sourceDeadlineText: null,
      publishedAt: '2027-05-10T00:00:00.000Z',
      lastVerifiedAt: null,
      skills: [{ id: 's2', name: 'Python', normalizedName: 'python' }],
      matchSummary: null,
    },
  ],
  pagination: { total: 2, page: 1, limit: 20, totalPages: 1 },
};

describe('OpportunityDiscoveryView', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders both evaluated and unevaluated opportunities without fake scores and supports sorting & on-demand evaluation', async () => {
    const user = userEvent.setup();
    const listSpy = vi.spyOn(api, 'listOpportunities').mockResolvedValue(MIXED_FEED);
    const recomputeSpy = vi
      .spyOn(api, 'recomputeMatch')
      .mockRejectedValueOnce(
        new api.ApiClientError('Rate limit exceeded', 429, 'TOO_MANY_REQUESTS'),
      );

    render(<OpportunityDiscoveryView />);

    await waitFor(() => {
      expect(screen.getByText('Evaluated Systems Intern')).toBeInTheDocument();
    });

    expect(screen.getByText('Unevaluated AI Fellowship')).toBeInTheDocument();
    expect(screen.getByText('Not yet evaluated')).toBeInTheDocument();
    expect(screen.getByText('Unscored')).toBeInTheDocument();

    // Sort by deadline passes sortBy=deadline to API
    await user.selectOptions(screen.getByLabelText(/Sort by/i), 'deadline');
    await waitFor(() => {
      expect(listSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ sortBy: 'deadline' }),
        expect.any(AbortSignal),
      );
    });

    // Click Evaluate Fit -> 429 surfaced without wiping list
    await user.click(screen.getByRole('button', { name: /^Evaluate Fit$/i }));
    await waitFor(() => {
      expect(recomputeSpy).toHaveBeenCalledWith('opp_uneval', { force: false });
      expect(screen.getByText('Rate limit exceeded')).toBeInTheDocument();
    });
    expect(screen.getByText('Unevaluated AI Fellowship')).toBeInTheDocument();
  });
});
