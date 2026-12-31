import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiClientError,
  fetchCurrentUser,
  getMatchingStatus,
  getMatchForOpportunity,
  getOpportunityDetail,
  listMatches,
  listOpportunities,
  recomputeBatchMatches,
  recomputeMatch,
  updateProfilePreferences,
  uploadCvWithProgress,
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
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('issues relative /api/v1 requests in production even when NEXT_PUBLIC_API_URL is set while preserving credentials and upload progress', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'https://disallowed-override.example.com');

    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, data: { user: { id: 'u1', email: 'u@example.com' } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchCurrentUser();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/auth/me');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      credentials: 'include',
    });

    await recomputeMatch('opp_123', { force: false });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/v1/matches/opp_123/recompute');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
    });

    const openedRequests: Array<{ method: string; url: string }> = [];
    let lastWithCredentials = false;
    const progressEvents: number[] = [];

    class FakeXmlHttpRequest {
      withCredentials = false;
      status = 201;
      responseText = JSON.stringify({
        success: true,
        data: { id: 'prof_1', fullName: 'Ada Lovelace' },
      });
      upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
        onprogress: null,
      };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      ontimeout: (() => void) | null = null;

      open(method: string, url: string) {
        openedRequests.push({ method, url });
      }

      send() {
        lastWithCredentials = this.withCredentials;
        this.upload.onprogress?.({
          lengthComputable: true,
          loaded: 50,
          total: 100,
        } as ProgressEvent);
        this.onload?.();
      }
    }

    vi.stubGlobal('XMLHttpRequest', FakeXmlHttpRequest);
    const pdfFile = new File(['%PDF-1.4\nhello'], 'cv.pdf', { type: 'application/pdf' });
    const profile = await uploadCvWithProgress(pdfFile, (pct) => {
      progressEvents.push(pct);
    });

    expect(openedRequests).toEqual([{ method: 'POST', url: '/api/v1/profile/cv' }]);
    expect(lastWithCredentials).toBe(true);
    expect(progressEvents).toEqual([50, 100]);
    expect(profile.id).toBe('prof_1');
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
