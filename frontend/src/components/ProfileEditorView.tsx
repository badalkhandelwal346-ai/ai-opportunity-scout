'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import {
  ApiClientError,
  fetchProfile,
  toProfileUpdatePayload,
  updateProfile,
} from '@/lib/api';
import type { LeadershipKind, Profile, SkillEvidenceType } from '@/types/profile';

export function ProfileEditorView() {
  const auth = useOptionalAuth();
  const authLoading = auth?.loading ?? false;
  const authUserId = auth?.user?.id ?? null;
  const hasAuthProvider = auth !== null;

  const [profile, setProfile] = useState<Profile | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<Profile | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  const applyLoadedProfile = useCallback((loaded: Profile | null) => {
    setProfile(loaded);
    setSavedSnapshot(loaded ? structuredClone(loaded) : null);
  }, []);

  const refreshAuthUser = auth?.refreshUser;

  const applyLoadError = useCallback(
    (error: unknown) => {
      if (error instanceof ApiClientError) {
        if (error.status === 401) {
          void refreshAuthUser?.();
          setErrorMessage('Your session has expired. Please sign in to view your profile.');
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage('Failed to load profile from the backend.');
      }
    },
    [refreshAuthUser],
  );

  useEffect(() => {
    if (hasAuthProvider && (authLoading || !authUserId)) {
      return;
    }

    let active = true;
    fetchProfile()
      .then((loaded) => {
        if (active) applyLoadedProfile(loaded);
      })
      .catch((error: unknown) => {
        if (active) applyLoadError(error);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applyLoadError, applyLoadedProfile, authLoading, authUserId, hasAuthProvider]);

  const handleRetry = () => {
    setLoading(true);
    setErrorMessage(null);
    fetchProfile()
      .then(applyLoadedProfile)
      .catch(applyLoadError)
      .finally(() => setLoading(false));
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!profile) return;

    setSaving(true);
    setErrorMessage(null);
    setSaveMessage(null);

    try {
      const payload = toProfileUpdatePayload(profile);
      const updated = await updateProfile(payload);
      setProfile(updated);
      setSavedSnapshot(structuredClone(updated));
      setSaveMessage('Profile changes saved to Neon PostgreSQL.');
    } catch (error) {
      if (error instanceof ApiClientError) {
        if (error.status === 401) {
          await auth?.refreshUser();
          setErrorMessage('Your session has expired. Please sign in again.');
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage('An unexpected error occurred while saving your profile.');
      }
    } finally {
      setSaving(false);
    }
  };

  if (auth?.loading) {
    return (
      <div className="rounded-lg border border-[#E2DDD2] bg-white p-8 text-sm text-[#5B6675]">
        Checking authentication status...
      </div>
    );
  }

  if (auth && !auth.user) {
    return (
      <div className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Authentication Required
        </p>
        <h1 className="text-xl font-semibold text-[#122033]">
          Sign in to view your profile
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Your extracted CV profile is private to your account. Sign in or create an account to
          access and edit your saved details.
        </p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Link
            href="/login"
            className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033]"
          >
            Sign In
          </Link>
          <Link
            href="/register"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Create Account
          </Link>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="rounded-lg border border-[#E2DDD2] bg-white p-8 text-sm text-[#5B6675]">
        Loading profile...
      </div>
    );
  }

  if (!profile && errorMessage) {
    return (
      <div className="space-y-4 rounded-lg border border-[#E7BFC4] bg-[#FDF1F2] p-6">
        <p role="alert" className="text-sm font-medium text-[#8B2635]">
          {errorMessage}
        </p>
        <button
          type="button"
          onClick={handleRetry}
          className="rounded-md border border-[#8B2635] bg-white px-4 py-2 text-sm font-medium text-[#8B2635] hover:bg-[#FDF1F2]"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-8">
        <h1 className="text-xl font-semibold text-[#122033]">No profile extracted yet</h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Upload your CV in PDF format to extract your education, skills, projects, experience,
          achievements, and interests into an editable profile.
        </p>
        <div>
          <Link
            href="/"
            className="inline-block rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033]"
          >
            Upload CV
          </Link>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
            Extracted Profile
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-[#122033] sm:text-3xl">
            {profile.fullName || 'Unnamed Candidate'}
          </h1>
          <p className="text-xs text-[#5B6675]">
            Review all extracted fields carefully. AI-generated summaries are not verified evidence.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/preferences"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Matching Preferences
          </Link>
          <button
            type="button"
            disabled={saving || !savedSnapshot}
            onClick={() => {
              if (savedSnapshot) {
                setProfile(structuredClone(savedSnapshot));
                setSaveMessage(null);
                setErrorMessage(null);
              }
            }}
            className="rounded-md border border-[#E2DDD2] bg-white px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#F2EFE7] disabled:opacity-50"
          >
            Reset
          </button>
          <button
            type="submit"
            disabled={saving}
            className="rounded-md bg-[#1B314B] px-5 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </div>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-md border border-[#E7BFC4] bg-[#FDF1F2] px-4 py-3 text-sm text-[#8B2635]"
        >
          {errorMessage}
        </div>
      )}

      {saveMessage && (
        <div
          role="status"
          className="rounded-md border border-[#B9D8BF] bg-[#EDF5EE] px-4 py-3 text-sm text-[#1E5631]"
        >
          {saveMessage}
        </div>
      )}

      {/* Personal Information */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <h2 className="text-base font-semibold text-[#122033]">Personal Information</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Full Name</span>
            <input
              type="text"
              value={profile.fullName ?? ''}
              onChange={(e) => setProfile({ ...profile, fullName: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Email</span>
            <input
              type="email"
              value={profile.email ?? ''}
              onChange={(e) => setProfile({ ...profile, email: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Phone</span>
            <input
              type="text"
              value={profile.phone ?? ''}
              onChange={(e) => setProfile({ ...profile, phone: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-[#475569]">
            <span>Location</span>
            <input
              type="text"
              value={profile.location ?? ''}
              onChange={(e) => setProfile({ ...profile, location: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
            <span>Headline</span>
            <input
              type="text"
              value={profile.headline ?? ''}
              onChange={(e) => setProfile({ ...profile, headline: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
            <span>Summary</span>
            <textarea
              rows={3}
              value={profile.summary ?? ''}
              onChange={(e) => setProfile({ ...profile, summary: e.target.value })}
              className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
            />
          </label>
        </div>

        <div className="space-y-3 border-t border-[#E2DDD2] pt-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-[#122033]">Profile Links</h3>
            <button
              type="button"
              onClick={() =>
                setProfile({
                  ...profile,
                  profileLinks: [
                    ...(profile.profileLinks ?? []),
                    { platform: 'linkedin', label: null, url: '' },
                  ],
                })
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
            >
              + Add Link
            </button>
          </div>
          {(profile.profileLinks ?? []).length === 0 ? (
            <p className="text-sm text-[#5B6675]">No profile links extracted.</p>
          ) : (
            <div className="space-y-2.5">
              {(profile.profileLinks ?? []).map((link, index) => (
                <div
                  key={`link-${index}`}
                  className="grid gap-2 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3 sm:grid-cols-12"
                >
                  <input
                    type="text"
                    required
                    placeholder="Platform (e.g. linkedin)"
                    aria-label={`Link platform ${index + 1}`}
                    value={link.platform}
                    onChange={(e) => {
                      const next = [...(profile.profileLinks ?? [])];
                      next[index] = { ...link, platform: e.target.value };
                      setProfile({ ...profile, profileLinks: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033] sm:col-span-3"
                  />
                  <input
                    type="text"
                    placeholder="Label (optional)"
                    aria-label={`Link label ${index + 1}`}
                    value={link.label ?? ''}
                    onChange={(e) => {
                      const next = [...(profile.profileLinks ?? [])];
                      next[index] = { ...link, label: e.target.value };
                      setProfile({ ...profile, profileLinks: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033] sm:col-span-3"
                  />
                  <input
                    type="text"
                    required
                    placeholder="https://..."
                    aria-label={`Link URL ${index + 1}`}
                    value={link.url}
                    onChange={(e) => {
                      const next = [...(profile.profileLinks ?? [])];
                      next[index] = { ...link, url: e.target.value };
                      setProfile({ ...profile, profileLinks: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033] sm:col-span-5"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        profileLinks: (profile.profileLinks ?? []).filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline sm:col-span-1"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Education */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#122033]">Education</h2>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                educations: [
                  ...profile.educations,
                  {
                    institution: '',
                    degree: '',
                    fieldOfStudy: '',
                    startDate: null,
                    endDate: null,
                    description: null,
                  },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Education
          </button>
        </div>
        {profile.educations.length === 0 ? (
          <p className="text-sm text-[#5B6675]">No education entries extracted.</p>
        ) : (
          <div className="space-y-4">
            {profile.educations.map((edu, index) => (
              <div
                key={`edu-${index}`}
                className="space-y-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#3E5D78]">
                    Education #{index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        educations: profile.educations.filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Institution *</span>
                    <input
                      type="text"
                      required
                      value={edu.institution}
                      onChange={(e) => {
                        const next = [...profile.educations];
                        next[index] = { ...edu, institution: e.target.value };
                        setProfile({ ...profile, educations: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Degree *</span>
                    <input
                      type="text"
                      required
                      value={edu.degree}
                      onChange={(e) => {
                        const next = [...profile.educations];
                        next[index] = { ...edu, degree: e.target.value };
                        setProfile({ ...profile, educations: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Field of Study</span>
                    <input
                      type="text"
                      value={edu.fieldOfStudy}
                      onChange={(e) => {
                        const next = [...profile.educations];
                        next[index] = { ...edu, fieldOfStudy: e.target.value };
                        setProfile({ ...profile, educations: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>Start Date</span>
                      <input
                        type="text"
                        value={edu.startDate ?? ''}
                        onChange={(e) => {
                          const next = [...profile.educations];
                          next[index] = { ...edu, startDate: e.target.value };
                          setProfile({ ...profile, educations: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>End Date</span>
                      <input
                        type="text"
                        value={edu.endDate ?? ''}
                        onChange={(e) => {
                          const next = [...profile.educations];
                          next[index] = { ...edu, endDate: e.target.value };
                          setProfile({ ...profile, educations: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Description</span>
                    <textarea
                      rows={2}
                      value={edu.description ?? ''}
                      onChange={(e) => {
                        const next = [...profile.educations];
                        next[index] = { ...edu, description: e.target.value };
                        setProfile({ ...profile, educations: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Skills */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-[#122033]">Skills</h2>
            <p className="text-xs text-[#5B6675]">
              Distinguishes skills demonstrated in work/projects from claimed skills.
            </p>
          </div>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                skills: [
                  ...profile.skills,
                  { name: '', category: null, evidenceType: 'claimed' },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Skill
          </button>
        </div>
        {profile.skills.length === 0 ? (
          <p className="text-sm text-[#5B6675]">No skills extracted.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {profile.skills.map((skill, index) => (
              <div
                key={`skill-${index}`}
                className="flex flex-col gap-2 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={
                      skill.evidenceType === 'demonstrated'
                        ? 'rounded border border-[#5B7C99] bg-[#E8EFF5] px-2 py-0.5 text-[11px] font-medium text-[#1B314B]'
                        : 'rounded border border-[#D4CEC2] bg-[#F2EFE7] px-2 py-0.5 text-[11px] font-medium text-[#5B6675]'
                    }
                  >
                    {skill.evidenceType === 'demonstrated' ? 'Demonstrated' : 'Claimed'}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        skills: profile.skills.filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    type="text"
                    required
                    placeholder="Skill name"
                    aria-label={`Skill name ${index + 1}`}
                    value={skill.name}
                    onChange={(e) => {
                      const next = [...profile.skills];
                      next[index] = { ...skill, name: e.target.value };
                      setProfile({ ...profile, skills: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                  />
                  <input
                    type="text"
                    placeholder="Category"
                    aria-label={`Skill category ${index + 1}`}
                    value={skill.category ?? ''}
                    onChange={(e) => {
                      const next = [...profile.skills];
                      next[index] = { ...skill, category: e.target.value };
                      setProfile({ ...profile, skills: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                  />
                  <select
                    aria-label={`Skill evidence ${index + 1}`}
                    value={skill.evidenceType ?? 'claimed'}
                    onChange={(e) => {
                      const next = [...profile.skills];
                      next[index] = {
                        ...skill,
                        evidenceType: e.target.value as SkillEvidenceType,
                      };
                      setProfile({ ...profile, skills: next });
                    }}
                    className="rounded-md border border-[#D4CEC2] bg-white px-2 py-1.5 text-sm text-[#122033]"
                  >
                    <option value="demonstrated">Demonstrated</option>
                    <option value="claimed">Claimed</option>
                  </select>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Experience */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#122033]">Work Experience</h2>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                experiences: [
                  ...profile.experiences,
                  {
                    organization: '',
                    role: '',
                    description: '',
                    startDate: null,
                    endDate: null,
                  },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Experience
          </button>
        </div>
        {profile.experiences.length === 0 ? (
          <p className="text-sm text-[#5B6675]">No work experience entries extracted.</p>
        ) : (
          <div className="space-y-4">
            {profile.experiences.map((exp, index) => (
              <div
                key={`exp-${index}`}
                className="space-y-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#3E5D78]">
                    Experience #{index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        experiences: profile.experiences.filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Organization *</span>
                    <input
                      type="text"
                      required
                      value={exp.organization}
                      onChange={(e) => {
                        const next = [...profile.experiences];
                        next[index] = { ...exp, organization: e.target.value };
                        setProfile({ ...profile, experiences: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Role *</span>
                    <input
                      type="text"
                      required
                      value={exp.role}
                      onChange={(e) => {
                        const next = [...profile.experiences];
                        next[index] = { ...exp, role: e.target.value };
                        setProfile({ ...profile, experiences: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Start Date</span>
                    <input
                      type="text"
                      value={exp.startDate ?? ''}
                      onChange={(e) => {
                        const next = [...profile.experiences];
                        next[index] = { ...exp, startDate: e.target.value };
                        setProfile({ ...profile, experiences: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>End Date</span>
                    <input
                      type="text"
                      value={exp.endDate ?? ''}
                      onChange={(e) => {
                        const next = [...profile.experiences];
                        next[index] = { ...exp, endDate: e.target.value };
                        setProfile({ ...profile, experiences: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Description</span>
                    <textarea
                      rows={2}
                      value={exp.description}
                      onChange={(e) => {
                        const next = [...profile.experiences];
                        next[index] = { ...exp, description: e.target.value };
                        setProfile({ ...profile, experiences: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Projects */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#122033]">Projects</h2>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                projects: [
                  ...profile.projects,
                  {
                    title: '',
                    description: '',
                    technologies: [],
                    url: null,
                    startDate: null,
                    endDate: null,
                    status: null,
                  },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Project
          </button>
        </div>
        {profile.projects.length === 0 ? (
          <p className="text-sm text-[#5B6675]">No projects extracted.</p>
        ) : (
          <div className="space-y-4">
            {profile.projects.map((project, index) => (
              <div
                key={`proj-${index}`}
                className="space-y-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#3E5D78]">
                    Project #{index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        projects: profile.projects.filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Title *</span>
                    <input
                      type="text"
                      required
                      value={project.title}
                      onChange={(e) => {
                        const next = [...profile.projects];
                        next[index] = { ...project, title: e.target.value };
                        setProfile({ ...profile, projects: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>URL</span>
                    <input
                      type="url"
                      placeholder="https://..."
                      value={project.url ?? ''}
                      onChange={(e) => {
                        const next = [...profile.projects];
                        next[index] = { ...project, url: e.target.value };
                        setProfile({ ...profile, projects: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Start Date</span>
                    <input
                      type="text"
                      value={project.startDate ?? ''}
                      onChange={(e) => {
                        const next = [...profile.projects];
                        next[index] = { ...project, startDate: e.target.value };
                        setProfile({ ...profile, projects: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>End Date</span>
                      <input
                        type="text"
                        value={project.endDate ?? ''}
                        onChange={(e) => {
                          const next = [...profile.projects];
                          next[index] = { ...project, endDate: e.target.value };
                          setProfile({ ...profile, projects: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>Status</span>
                      <input
                        type="text"
                        value={project.status ?? ''}
                        onChange={(e) => {
                          const next = [...profile.projects];
                          next[index] = { ...project, status: e.target.value };
                          setProfile({ ...profile, projects: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Technologies (comma-separated)</span>
                    <input
                      type="text"
                      value={project.technologies.join(', ')}
                      onChange={(e) => {
                        const next = [...profile.projects];
                        next[index] = {
                          ...project,
                          technologies: e.target.value
                            .split(',')
                            .map((t) => t.trim())
                            .filter(Boolean),
                        };
                        setProfile({ ...profile, projects: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Description</span>
                    <textarea
                      rows={2}
                      value={project.description}
                      onChange={(e) => {
                        const next = [...profile.projects];
                        next[index] = { ...project, description: e.target.value };
                        setProfile({ ...profile, projects: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Achievements & Interests */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#122033]">Achievements</h2>
            <button
              type="button"
              onClick={() =>
                setProfile({
                  ...profile,
                  achievements: [...profile.achievements, { title: '', description: null }],
                })
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
            >
              + Add Achievement
            </button>
          </div>
          {profile.achievements.length === 0 ? (
            <p className="text-sm text-[#5B6675]">No achievements extracted.</p>
          ) : (
            <div className="space-y-3">
              {profile.achievements.map((ach, index) => (
                <div
                  key={`ach-${index}`}
                  className="space-y-2 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#3E5D78]">
                      Achievement #{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setProfile({
                          ...profile,
                          achievements: profile.achievements.filter((_, i) => i !== index),
                        })
                      }
                      className="text-xs font-medium text-[#8B2635] hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                  <input
                    type="text"
                    required
                    placeholder="Achievement title"
                    value={ach.title}
                    onChange={(e) => {
                      const next = [...profile.achievements];
                      next[index] = { ...ach, title: e.target.value };
                      setProfile({ ...profile, achievements: next });
                    }}
                    className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                  />
                  <input
                    type="text"
                    placeholder="Description (optional)"
                    value={ach.description ?? ''}
                    onChange={(e) => {
                      const next = [...profile.achievements];
                      next[index] = { ...ach, description: e.target.value };
                      setProfile({ ...profile, achievements: next });
                    }}
                    className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#122033]">Interests</h2>
            <button
              type="button"
              onClick={() =>
                setProfile({
                  ...profile,
                  interests: [...profile.interests, { name: '' }],
                })
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
            >
              + Add Interest
            </button>
          </div>
          {profile.interests.length === 0 ? (
            <p className="text-sm text-[#5B6675]">No interests extracted.</p>
          ) : (
            <div className="space-y-2.5">
              {profile.interests.map((interest, index) => (
                <div key={`int-${index}`} className="flex items-center gap-2">
                  <input
                    type="text"
                    required
                    placeholder="Interest"
                    aria-label={`Interest ${index + 1}`}
                    value={interest.name}
                    onChange={(e) => {
                      const next = [...profile.interests];
                      next[index] = { ...interest, name: e.target.value };
                      setProfile({ ...profile, interests: next });
                    }}
                    className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-sm text-[#122033] focus:bg-white"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        interests: profile.interests.filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Research & Scholarly Work */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#122033]">Research &amp; Scholarly Work</h2>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                researchWorks: [
                  ...(profile.researchWorks ?? []),
                  {
                    title: '',
                    type: null,
                    domain: null,
                    status: null,
                    startDate: null,
                    endDate: null,
                    description: '',
                  },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Research
          </button>
        </div>
        {(profile.researchWorks ?? []).length === 0 ? (
          <p className="text-sm text-[#5B6675]">No research entries extracted.</p>
        ) : (
          <div className="space-y-4">
            {(profile.researchWorks ?? []).map((rw, index) => (
              <div
                key={`rw-${index}`}
                className="space-y-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#3E5D78]">
                    Research #{index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        researchWorks: (profile.researchWorks ?? []).filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Title *</span>
                    <input
                      type="text"
                      required
                      value={rw.title}
                      onChange={(e) => {
                        const next = [...(profile.researchWorks ?? [])];
                        next[index] = { ...rw, title: e.target.value };
                        setProfile({ ...profile, researchWorks: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Type</span>
                    <input
                      type="text"
                      value={rw.type ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.researchWorks ?? [])];
                        next[index] = { ...rw, type: e.target.value };
                        setProfile({ ...profile, researchWorks: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Domain</span>
                    <input
                      type="text"
                      value={rw.domain ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.researchWorks ?? [])];
                        next[index] = { ...rw, domain: e.target.value };
                        setProfile({ ...profile, researchWorks: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Status</span>
                    <input
                      type="text"
                      value={rw.status ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.researchWorks ?? [])];
                        next[index] = { ...rw, status: e.target.value };
                        setProfile({ ...profile, researchWorks: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>Start Date</span>
                      <input
                        type="text"
                        value={rw.startDate ?? ''}
                        onChange={(e) => {
                          const next = [...(profile.researchWorks ?? [])];
                          next[index] = { ...rw, startDate: e.target.value };
                          setProfile({ ...profile, researchWorks: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-[#475569]">
                      <span>End Date</span>
                      <input
                        type="text"
                        value={rw.endDate ?? ''}
                        onChange={(e) => {
                          const next = [...(profile.researchWorks ?? [])];
                          next[index] = { ...rw, endDate: e.target.value };
                          setProfile({ ...profile, researchWorks: next });
                        }}
                        className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                      />
                    </label>
                  </div>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Description</span>
                    <textarea
                      rows={2}
                      value={rw.description}
                      onChange={(e) => {
                        const next = [...(profile.researchWorks ?? [])];
                        next[index] = { ...rw, description: e.target.value };
                        setProfile({ ...profile, researchWorks: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Leadership & Volunteering */}
      <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-[#122033]">Leadership &amp; Volunteering</h2>
          <button
            type="button"
            onClick={() =>
              setProfile({
                ...profile,
                leadershipRoles: [
                  ...(profile.leadershipRoles ?? []),
                  {
                    organization: '',
                    role: '',
                    kind: 'leadership',
                    location: null,
                    startDate: null,
                    endDate: null,
                    description: '',
                  },
                ],
              })
            }
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            + Add Role
          </button>
        </div>
        {(profile.leadershipRoles ?? []).length === 0 ? (
          <p className="text-sm text-[#5B6675]">No leadership or volunteering entries extracted.</p>
        ) : (
          <div className="space-y-4">
            {(profile.leadershipRoles ?? []).map((lr, index) => (
              <div
                key={`lr-${index}`}
                className="space-y-3 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#3E5D78]">
                    Role #{index + 1}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile({
                        ...profile,
                        leadershipRoles: (profile.leadershipRoles ?? []).filter((_, i) => i !== index),
                      })
                    }
                    className="text-xs font-medium text-[#8B2635] hover:underline"
                  >
                    Remove
                  </button>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Organization *</span>
                    <input
                      type="text"
                      required
                      value={lr.organization}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, organization: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Role *</span>
                    <input
                      type="text"
                      required
                      value={lr.role}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, role: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Kind</span>
                    <select
                      value={lr.kind}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, kind: e.target.value as LeadershipKind };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    >
                      <option value="leadership">Leadership</option>
                      <option value="volunteering">Volunteering</option>
                    </select>
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Location</span>
                    <input
                      type="text"
                      value={lr.location ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, location: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>Start Date</span>
                    <input
                      type="text"
                      value={lr.startDate ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, startDate: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569]">
                    <span>End Date</span>
                    <input
                      type="text"
                      value={lr.endDate ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, endDate: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                  <label className="block space-y-1 text-xs font-medium text-[#475569] sm:col-span-2">
                    <span>Description</span>
                    <textarea
                      rows={2}
                      value={lr.description}
                      onChange={(e) => {
                        const next = [...(profile.leadershipRoles ?? [])];
                        next[index] = { ...lr, description: e.target.value };
                        setProfile({ ...profile, leadershipRoles: next });
                      }}
                      className="w-full rounded-md border border-[#D4CEC2] bg-white px-3 py-1.5 text-sm text-[#122033]"
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Competitive Programming & Extracurriculars */}
      <div className="grid gap-6 lg:grid-cols-2">
        <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#122033]">Competitive Programming</h2>
            <button
              type="button"
              onClick={() =>
                setProfile({
                  ...profile,
                  competitiveProfiles: [
                    ...(profile.competitiveProfiles ?? []),
                    {
                      platform: '',
                      handle: null,
                      profileUrl: null,
                      problemsSolved: null,
                      rating: null,
                      details: null,
                    },
                  ],
                })
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
            >
              + Add Platform
            </button>
          </div>
          {(profile.competitiveProfiles ?? []).length === 0 ? (
            <p className="text-sm text-[#5B6675]">No competitive programming profiles extracted.</p>
          ) : (
            <div className="space-y-3">
              {(profile.competitiveProfiles ?? []).map((cp, index) => (
                <div
                  key={`cp-${index}`}
                  className="space-y-2 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#3E5D78]">
                      Platform #{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setProfile({
                          ...profile,
                          competitiveProfiles: (profile.competitiveProfiles ?? []).filter(
                            (_, i) => i !== index,
                          ),
                        })
                      }
                      className="text-xs font-medium text-[#8B2635] hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      required
                      placeholder="Platform (e.g. LeetCode)"
                      value={cp.platform}
                      onChange={(e) => {
                        const next = [...(profile.competitiveProfiles ?? [])];
                        next[index] = { ...cp, platform: e.target.value };
                        setProfile({ ...profile, competitiveProfiles: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                    <input
                      type="text"
                      placeholder="Handle (optional)"
                      value={cp.handle ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.competitiveProfiles ?? [])];
                        next[index] = { ...cp, handle: e.target.value };
                        setProfile({ ...profile, competitiveProfiles: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                    <input
                      type="number"
                      min={0}
                      placeholder="Problems solved"
                      value={cp.problemsSolved ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.competitiveProfiles ?? [])];
                        next[index] = {
                          ...cp,
                          problemsSolved: e.target.value === '' ? null : Number(e.target.value),
                        };
                        setProfile({ ...profile, competitiveProfiles: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                    <input
                      type="number"
                      min={0}
                      placeholder="Rating"
                      value={cp.rating ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.competitiveProfiles ?? [])];
                        next[index] = {
                          ...cp,
                          rating: e.target.value === '' ? null : Number(e.target.value),
                        };
                        setProfile({ ...profile, competitiveProfiles: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="Details"
                    value={cp.details ?? ''}
                    onChange={(e) => {
                      const next = [...(profile.competitiveProfiles ?? [])];
                      next[index] = { ...cp, details: e.target.value };
                      setProfile({ ...profile, competitiveProfiles: next });
                    }}
                    className="w-full rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                  />
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#122033]">
              Athletics &amp; Extracurriculars
            </h2>
            <button
              type="button"
              onClick={() =>
                setProfile({
                  ...profile,
                  extracurriculars: [
                    ...(profile.extracurriculars ?? []),
                    { title: '', category: null, description: '', startDate: null, endDate: null },
                  ],
                })
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
            >
              + Add Activity
            </button>
          </div>
          {(profile.extracurriculars ?? []).length === 0 ? (
            <p className="text-sm text-[#5B6675]">No extracurricular entries extracted.</p>
          ) : (
            <div className="space-y-3">
              {(profile.extracurriculars ?? []).map((ec, index) => (
                <div
                  key={`ec-${index}`}
                  className="space-y-2 rounded-md border border-[#E2DDD2] bg-[#FAF8F4] p-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#3E5D78]">
                      Activity #{index + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setProfile({
                          ...profile,
                          extracurriculars: (profile.extracurriculars ?? []).filter(
                            (_, i) => i !== index,
                          ),
                        })
                      }
                      className="text-xs font-medium text-[#8B2635] hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      required
                      placeholder="Activity title"
                      value={ec.title}
                      onChange={(e) => {
                        const next = [...(profile.extracurriculars ?? [])];
                        next[index] = { ...ec, title: e.target.value };
                        setProfile({ ...profile, extracurriculars: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                    <input
                      type="text"
                      placeholder="Category (e.g. Athletics)"
                      value={ec.category ?? ''}
                      onChange={(e) => {
                        const next = [...(profile.extracurriculars ?? [])];
                        next[index] = { ...ec, category: e.target.value };
                        setProfile({ ...profile, extracurriculars: next });
                      }}
                      className="rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                    />
                  </div>
                  <textarea
                    rows={2}
                    placeholder="Description"
                    value={ec.description}
                    onChange={(e) => {
                      const next = [...(profile.extracurriculars ?? [])];
                      next[index] = { ...ec, description: e.target.value };
                      setProfile({ ...profile, extracurriculars: next });
                    }}
                    className="w-full rounded-md border border-[#D4CEC2] bg-white px-2.5 py-1.5 text-sm text-[#122033]"
                  />
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </form>
  );
}
