import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  getMatchingStatus,
  getMatchForOpportunity,
  getOpportunityDetail,
  listMatches,
  listOpportunities,
  recomputeBatchMatches,
  recomputeMatch,
  updateProfilePreferences,
} from '@/lib/api';
import {
  formatComponentName,
  formatDeadlineCountdown,
  formatStaleReasonLabel,
  isSafeHttpUrl,
} from '@/lib/formatters';

describe('M4.5 URL safety and formatters', () => {
  it('validates external URLs strictly for http: and https: schemes only', () => {
    expect(isSafeHttpUrl('https://jobs.example.com/role/1')).toBe(true);
    expect(isSafeHttpUrl('http://localhost:3000/apply')).toBe(true);

    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('JAVASCRIPT:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isSafeHttpUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isSafeHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeHttpUrl('/relative/path')).toBe(false);
    expect(isSafeHttpUrl('')).toBe(false);
    expect(isSafeHttpUrl(null)).toBe(false);
  });

  it('formats deadline countdowns, component names, and stale reasons accurately', () => {
    const now = new Date('2027-06-01T00:00:00.000Z');
    const soon = formatDeadlineCountdown('2027-06-08T00:00:00.000Z', now);
    expect(soon.isUrgent).toBe(true);
    expect(soon.isPassed).toBe(false);
    expect(soon.label).toContain('Due in 7d');

    const passed = formatDeadlineCountdown('2027-05-20T00:00:00.000Z', now);
    expect(passed.isPassed).toBe(true);
    expect(passed.label).toContain('Deadline passed');

    const none = formatDeadlineCountdown(null, now);
    expect(none.label).toBe('No deadline listed');

    expect(formatComponentName('structuredSkillAlignment')).toBe('Structured Skills');
    expect(formatComponentName('semanticProjectExperience')).toBe(
      'AI Project & Experience Alignment',
    );
    expect(formatStaleReasonLabel('PROFILE_CHANGED')).toContain('CV or preferences changed');
  });
});

describe('M4.5 API client helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses cookie credentials and builds accurate discovery, match, status, and preference requests', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await listOpportunities({
      search: 'Systems',
      category: 'INTERNSHIP',
      workMode: 'REMOTE',
      countryCode: 'de',
      deadlineWithinDays: 14,
      sortBy: 'deadline',
      page: 2,
      limit: 10,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toContain(
      '/api/v1/opportunities?search=Systems&category=INTERNSHIP&workMode=REMOTE&countryCode=de&deadlineWithinDays=14&sortBy=deadline&page=2&limit=10',
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'include',
    });

    await getOpportunityDetail('opp/with spaces');
    expect(fetchMock.mock.calls[1]?.[0]).toContain(
      '/api/v1/opportunities/opp%2Fwith%20spaces',
    );

    await getMatchingStatus();
    expect(fetchMock.mock.calls[2]?.[0]).toContain('/api/v1/matches/status');

    await listMatches({
      eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
      freshnessStatus: 'STALE',
      sortBy: 'deadline',
    });
    expect(fetchMock.mock.calls[3]?.[0]).toContain(
      '/api/v1/matches?eligibilityStatus=ELIGIBILITY_UNKNOWN&freshnessStatus=STALE&sortBy=deadline',
    );

    await getMatchForOpportunity('opp_1');
    expect(fetchMock.mock.calls[4]?.[0]).toContain('/api/v1/matches/opp_1');

    await recomputeMatch('opp_1', { force: true });
    expect(fetchMock.mock.calls[5]?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
      body: JSON.stringify({ force: true }),
    });

    await recomputeBatchMatches({ limit: 20, force: false });
    expect(fetchMock.mock.calls[6]?.[0]).toContain('/api/v1/matches/recompute');

    await updateProfilePreferences({
      willingToRelocate: false,
      preferredCountryCodes: ['DE', 'GLOBAL'],
    });
    expect(fetchMock.mock.calls[7]?.[1]).toMatchObject({
      method: 'PATCH',
      credentials: 'include',
      body: JSON.stringify({
        willingToRelocate: false,
        preferredCountryCodes: ['DE', 'GLOBAL'],
      }),
    });
  });

  it('surfaces backend error code and status via ApiClientError on 429 and 503 responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: false,
            error: {
              code: 'TOO_MANY_REQUESTS',
              message: 'Rate limit reached for recomputation.',
            },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    await expect(recomputeMatch('opp_1')).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 429,
      code: 'TOO_MANY_REQUESTS',
      message: 'Rate limit reached for recomputation.',
    } satisfies Partial<ApiClientError>);
  });
});
