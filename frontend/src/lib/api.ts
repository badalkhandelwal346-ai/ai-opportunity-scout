import type { AuthUser, LoginPayload, RegisterPayload } from '@/types/auth';
import type {
  ListMatchesQuery,
  ListUserMatchesResponse,
  OpportunityMatchDto,
  RecomputeBatchMatchesBody,
  RecomputeBatchMatchesResponse,
  RecomputeMatchResponse,
  UserMatchingStatus,
} from '@/types/matching';
import type {
  DiscoverOpportunitiesQuery,
  ListOpportunitiesResponse,
  OpportunityDetailResponse,
} from '@/types/opportunity';
import type {
  Profile,
  ProfileUpdatePayload,
  UpdateProfilePreferencesInput,
  UpdateProfilePreferencesResult,
} from '@/types/profile';

export const MAX_CV_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export function getApiBaseUrl(): string {
  if (process.env.NODE_ENV === 'production') {
    return '';
  }
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (configured && configured.length > 0) {
    return configured.replace(/\/+$/, '');
  }
  return 'http://localhost:5001';
}

export function validateCvFile(file: File): string | null {
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    return 'Only .pdf files are supported.';
  }
  const normalizedType = file.type.trim().toLowerCase();
  if (
    normalizedType.length > 0 &&
    normalizedType !== 'application/pdf' &&
    normalizedType !== 'application/x-pdf'
  ) {
    return 'Invalid file type. Please select a valid PDF document.';
  }
  if (file.size === 0) {
    return 'The selected PDF file is empty.';
  }
  if (file.size > MAX_CV_SIZE_BYTES) {
    return 'File size exceeds the 5 MB limit.';
  }
  return null;
}

interface ApiErrorPayload {
  success?: false;
  error?: {
    code?: string;
    message?: string;
  };
}

interface ApiSuccessPayload<T> {
  success: true;
  data: T;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(message: string, status: number, code = 'API_ERROR') {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

export function uploadCvWithProgress(
  file: File,
  onProgress: (percent: number) => void,
): Promise<Profile> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = `${getApiBaseUrl()}/api/v1/profile/cv`;
    const formData = new FormData();
    formData.append('cv', file);

    xhr.open('POST', url);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event: ProgressEvent) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      let parsed: ApiSuccessPayload<Profile> | ApiErrorPayload | null = null;
      try {
        parsed = JSON.parse(xhr.responseText) as ApiSuccessPayload<Profile> | ApiErrorPayload;
      } catch {
        // Handled below
      }

      if (xhr.status >= 200 && xhr.status < 300 && parsed && 'data' in parsed) {
        onProgress(100);
        resolve(parsed.data);
        return;
      }

      const errorPayload = parsed && 'error' in parsed ? parsed.error : undefined;
      reject(
        new ApiClientError(
          errorPayload?.message ?? `Upload failed with status ${xhr.status}.`,
          xhr.status,
          errorPayload?.code ?? 'UPLOAD_FAILED',
        ),
      );
    };

    xhr.onerror = () => {
      reject(
        new ApiClientError(
          'Unable to reach the backend server. Ensure the API server is running.',
          0,
          'NETWORK_ERROR',
        ),
      );
    };

    xhr.onabort = () => {
      reject(new ApiClientError('CV upload was cancelled.', 0, 'UPLOAD_ABORTED'));
    };

    xhr.ontimeout = () => {
      reject(
        new ApiClientError(
          'CV upload timed out before extraction finished. Please retry.',
          408,
          'UPLOAD_TIMEOUT',
        ),
      );
    };

    xhr.send(formData);
  });
}

export async function registerUser(payload: RegisterPayload): Promise<AuthUser> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/register`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const body = (await response.json()) as ApiSuccessPayload<{ user: AuthUser }> | ApiErrorPayload;

  if (!response.ok || !('data' in body)) {
    const errorPayload = 'error' in body ? body.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? 'Registration failed.',
      response.status,
      errorPayload?.code ?? 'REGISTER_FAILED',
    );
  }

  return body.data.user;
}

export async function loginUser(payload: LoginPayload): Promise<AuthUser> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/login`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const body = (await response.json()) as ApiSuccessPayload<{ user: AuthUser }> | ApiErrorPayload;

  if (!response.ok || !('data' in body)) {
    const errorPayload = 'error' in body ? body.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? 'Login failed.',
      response.status,
      errorPayload?.code ?? 'LOGIN_FAILED',
    );
  }

  return body.data.user;
}

export async function logoutUser(): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/logout`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
    },
  });

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as ApiErrorPayload | null;
    throw new ApiClientError(
      body?.error?.message ?? 'Logout failed.',
      response.status,
      body?.error?.code ?? 'LOGOUT_FAILED',
    );
  }
}

export async function fetchCurrentUser(): Promise<AuthUser | null> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/auth/me`, {
    method: 'GET',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
    },
    cache: 'no-store',
  });

  if (response.status === 401) {
    return null;
  }

  const body = (await response.json()) as ApiSuccessPayload<{ user: AuthUser }> | ApiErrorPayload;

  if (!response.ok || !('data' in body)) {
    const errorPayload = 'error' in body ? body.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? 'Failed to verify authentication session.',
      response.status,
      errorPayload?.code ?? 'AUTH_CHECK_FAILED',
    );
  }

  return body.data.user;
}

export async function fetchProfile(): Promise<Profile | null> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/profile`, {
    method: 'GET',
    credentials: 'include',
    headers: {
      Accept: 'application/json',
    },
    cache: 'no-store',
  });

  if (response.status === 404) {
    return null;
  }

  const body = (await response.json()) as ApiSuccessPayload<Profile> | ApiErrorPayload;

  if (!response.ok || !('data' in body)) {
    const errorPayload = 'error' in body ? body.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? 'Failed to load profile.',
      response.status,
      errorPayload?.code ?? 'FETCH_PROFILE_FAILED',
    );
  }

  return body.data;
}

function emptyToNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function toProfileUpdatePayload(profile: Profile): ProfileUpdatePayload {
  return {
    fullName: emptyToNull(profile.fullName),
    email: emptyToNull(profile.email),
    phone: emptyToNull(profile.phone),
    location: emptyToNull(profile.location),
    headline: emptyToNull(profile.headline),
    summary: emptyToNull(profile.summary),
    profileLinks: (profile.profileLinks ?? []).map((link) => ({
      platform: link.platform.trim(),
      label: emptyToNull(link.label),
      url: link.url.trim(),
    })),
    educations: profile.educations.map((edu) => ({
      institution: edu.institution.trim(),
      degree: edu.degree.trim(),
      fieldOfStudy: edu.fieldOfStudy.trim(),
      startDate: emptyToNull(edu.startDate),
      endDate: emptyToNull(edu.endDate),
      description: emptyToNull(edu.description),
    })),
    skills: profile.skills.map((skill) => ({
      name: skill.name.trim(),
      category: emptyToNull(skill.category),
      evidenceType: skill.evidenceType ?? null,
    })),
    projects: profile.projects.map((project) => ({
      title: project.title.trim(),
      description: project.description.trim(),
      technologies: project.technologies.map((tech) => tech.trim()).filter(Boolean),
      url: emptyToNull(project.url),
      startDate: emptyToNull(project.startDate),
      endDate: emptyToNull(project.endDate),
      status: emptyToNull(project.status),
    })),
    experiences: profile.experiences.map((exp) => ({
      organization: exp.organization.trim(),
      role: exp.role.trim(),
      description: exp.description.trim(),
      startDate: emptyToNull(exp.startDate),
      endDate: emptyToNull(exp.endDate),
    })),
    achievements: profile.achievements.map((ach) => ({
      title: ach.title.trim(),
      description: emptyToNull(ach.description),
    })),
    interests: profile.interests.map((interest) => ({
      name: interest.name.trim(),
    })),
    researchWorks: (profile.researchWorks ?? []).map((rw) => ({
      title: rw.title.trim(),
      type: emptyToNull(rw.type),
      domain: emptyToNull(rw.domain),
      status: emptyToNull(rw.status),
      startDate: emptyToNull(rw.startDate),
      endDate: emptyToNull(rw.endDate),
      description: rw.description.trim(),
    })),
    leadershipRoles: (profile.leadershipRoles ?? []).map((lr) => ({
      organization: lr.organization.trim(),
      role: lr.role.trim(),
      kind: lr.kind,
      location: emptyToNull(lr.location),
      startDate: emptyToNull(lr.startDate),
      endDate: emptyToNull(lr.endDate),
      description: lr.description.trim(),
    })),
    extracurriculars: (profile.extracurriculars ?? []).map((ec) => ({
      title: ec.title.trim(),
      category: emptyToNull(ec.category),
      description: ec.description.trim(),
      startDate: emptyToNull(ec.startDate),
      endDate: emptyToNull(ec.endDate),
    })),
    competitiveProfiles: (profile.competitiveProfiles ?? []).map((cp) => ({
      platform: cp.platform.trim(),
      handle: emptyToNull(cp.handle),
      profileUrl: emptyToNull(cp.profileUrl),
      problemsSolved: cp.problemsSolved ?? null,
      rating: cp.rating ?? null,
      details: emptyToNull(cp.details),
    })),
  };
}

export async function updateProfile(payload: ProfileUpdatePayload): Promise<Profile> {
  const response = await fetch(`${getApiBaseUrl()}/api/v1/profile`, {
    method: 'PATCH',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const body = (await response.json()) as ApiSuccessPayload<Profile> | ApiErrorPayload;

  if (!response.ok || !('data' in body)) {
    const errorPayload = 'error' in body ? body.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? 'Failed to save profile changes.',
      response.status,
      errorPayload?.code ?? 'UPDATE_PROFILE_FAILED',
    );
  }

  return body.data;
}

async function requestJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH';
    body?: unknown;
    fallbackErrorMessage: string;
    fallbackErrorCode: string;
    signal?: AbortSignal;
  },
): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: options.method ?? 'GET',
    credentials: 'include',
    headers: {
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Accept: 'application/json',
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const payload = (await response.json()) as ApiSuccessPayload<T> | ApiErrorPayload;

  if (!response.ok || !('data' in payload)) {
    const errorPayload = 'error' in payload ? payload.error : undefined;
    throw new ApiClientError(
      errorPayload?.message ?? options.fallbackErrorMessage,
      response.status,
      errorPayload?.code ?? options.fallbackErrorCode,
    );
  }

  return payload.data;
}

function buildQueryString(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      sp.set(key, String(value));
    }
  }
  const qs = sp.toString();
  return qs.length > 0 ? `?${qs}` : '';
}

export async function updateProfilePreferences(
  payload: UpdateProfilePreferencesInput,
): Promise<UpdateProfilePreferencesResult> {
  return requestJson<UpdateProfilePreferencesResult>('/api/v1/profile/preferences', {
    method: 'PATCH',
    body: payload,
    fallbackErrorMessage: 'Failed to save preferences.',
    fallbackErrorCode: 'UPDATE_PREFERENCES_FAILED',
  });
}

export async function listOpportunities(
  query: DiscoverOpportunitiesQuery = {},
  signal?: AbortSignal,
): Promise<ListOpportunitiesResponse> {
  const qs = buildQueryString({
    search: query.search?.trim(),
    category: query.category,
    workMode: query.workMode,
    countryCode: query.countryCode?.trim(),
    status: query.status,
    deadlineWithinDays: query.deadlineWithinDays,
    sortBy: query.sortBy,
    page: query.page,
    limit: query.limit,
  });
  return requestJson<ListOpportunitiesResponse>(`/api/v1/opportunities${qs}`, {
    fallbackErrorMessage: 'Failed to load opportunities.',
    fallbackErrorCode: 'LIST_OPPORTUNITIES_FAILED',
    signal,
  });
}

export async function getOpportunityDetail(
  opportunityId: string,
  signal?: AbortSignal,
): Promise<OpportunityDetailResponse> {
  return requestJson<OpportunityDetailResponse>(
    `/api/v1/opportunities/${encodeURIComponent(opportunityId)}`,
    {
      fallbackErrorMessage: 'Failed to load opportunity details.',
      fallbackErrorCode: 'GET_OPPORTUNITY_FAILED',
      signal,
    },
  );
}

export async function getMatchingStatus(
  signal?: AbortSignal,
): Promise<UserMatchingStatus> {
  return requestJson<UserMatchingStatus>('/api/v1/matches/status', {
    fallbackErrorMessage: 'Failed to load matching status.',
    fallbackErrorCode: 'GET_MATCHING_STATUS_FAILED',
    signal,
  });
}

export async function listMatches(
  query: ListMatchesQuery = {},
  signal?: AbortSignal,
): Promise<ListUserMatchesResponse> {
  const qs = buildQueryString({
    eligibilityStatus: query.eligibilityStatus,
    confidence: query.confidence,
    freshnessStatus: query.freshnessStatus,
    minScore: query.minScore,
    category: query.category,
    workMode: query.workMode,
    countryCode: query.countryCode?.trim(),
    search: query.search?.trim(),
    deadlineWithinDays: query.deadlineWithinDays,
    sortBy: query.sortBy,
    page: query.page,
    limit: query.limit,
  });
  return requestJson<ListUserMatchesResponse>(`/api/v1/matches${qs}`, {
    fallbackErrorMessage: 'Failed to load matches.',
    fallbackErrorCode: 'LIST_MATCHES_FAILED',
    signal,
  });
}

export async function getMatchForOpportunity(
  opportunityId: string,
  signal?: AbortSignal,
): Promise<OpportunityMatchDto> {
  return requestJson<OpportunityMatchDto>(
    `/api/v1/matches/${encodeURIComponent(opportunityId)}`,
    {
      fallbackErrorMessage: 'Failed to load match details.',
      fallbackErrorCode: 'GET_MATCH_FAILED',
      signal,
    },
  );
}

export async function recomputeMatch(
  opportunityId: string,
  options: { force?: boolean; aiFailureMode?: 'resilient' | 'strict' } = {},
): Promise<RecomputeMatchResponse> {
  return requestJson<RecomputeMatchResponse>(
    `/api/v1/matches/${encodeURIComponent(opportunityId)}/recompute`,
    {
      method: 'POST',
      body: options,
      fallbackErrorMessage: 'Failed to evaluate match.',
      fallbackErrorCode: 'RECOMPUTE_MATCH_FAILED',
    },
  );
}

export async function recomputeBatchMatches(
  body: RecomputeBatchMatchesBody = {},
): Promise<RecomputeBatchMatchesResponse> {
  return requestJson<RecomputeBatchMatchesResponse>('/api/v1/matches/recompute', {
    method: 'POST',
    body,
    fallbackErrorMessage: 'Failed to recompute matches.',
    fallbackErrorCode: 'RECOMPUTE_BATCH_FAILED',
  });
}
