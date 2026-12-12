import type { AuthUser, LoginPayload, RegisterPayload } from '@/types/auth';
import type { Profile, ProfileUpdatePayload } from '@/types/profile';

export const MAX_CV_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export function getApiBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (configured && configured.length > 0) {
    return configured.replace(/\/$/, '');
  }
  return 'http://localhost:5001';
}

export function validateCvFile(file: File): string | null {
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    return 'Only .pdf files are supported.';
  }
  if (file.type !== 'application/pdf') {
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
