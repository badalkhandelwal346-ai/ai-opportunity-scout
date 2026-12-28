'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import { fetchProfile, updateProfilePreferences } from '@/lib/api';
import type {
  OpportunityCategory,
  OpportunityWorkMode,
} from '@/types/opportunity';
import type {
  DegreeLevel,
  Profile,
  UpdateProfilePreferencesInput,
  UpdateProfilePreferencesResult,
} from '@/types/profile';

const CATEGORY_OPTIONS: Array<{ value: OpportunityCategory; label: string }> = [
  { value: 'INTERNSHIP', label: 'Internship' },
  { value: 'FELLOWSHIP', label: 'Fellowship' },
  { value: 'OTHER', label: 'Other' },
  { value: 'UNKNOWN', label: 'Unspecified' },
];

const WORK_MODE_OPTIONS: Array<{ value: OpportunityWorkMode; label: string }> = [
  { value: 'REMOTE', label: 'Remote' },
  { value: 'HYBRID', label: 'Hybrid' },
  { value: 'ONSITE', label: 'Onsite' },
  { value: 'UNKNOWN', label: 'Unspecified' },
];

const DEGREE_OPTIONS: Array<{ value: DegreeLevel; label: string }> = [
  { value: 'HIGH_SCHOOL', label: 'High School' },
  { value: 'ASSOCIATE', label: 'Associate' },
  { value: 'BACHELORS', label: "Bachelor's" },
  { value: 'MASTERS', label: "Master's" },
  { value: 'PHD', label: 'PhD' },
  { value: 'POSTDOC', label: 'Postdoc' },
  { value: 'OTHER', label: 'Other' },
];

interface PreferenceFormState {
  preferredCategories: OpportunityCategory[];
  preferredWorkModes: OpportunityWorkMode[];
  preferredCountryCodes: string[];
  preferredLocations: string[];
  willingToRelocate: 'unset' | 'true' | 'false';
  currentDegreeLevel: '' | DegreeLevel;
  targetGraduationYear: string;
  citizenshipCountryCode: string;
  workAuthorizationCountries: string[];
}

function toFormState(profile: Profile): PreferenceFormState {
  const pref = profile.preference;
  return {
    preferredCategories: [...(pref?.preferredCategories ?? [])],
    preferredWorkModes: [...(pref?.preferredWorkModes ?? [])],
    preferredCountryCodes: [...(pref?.preferredCountryCodes ?? [])],
    preferredLocations: [...(pref?.preferredLocations ?? [])],
    willingToRelocate:
      pref?.willingToRelocate === true
        ? 'true'
        : pref?.willingToRelocate === false
          ? 'false'
          : 'unset',
    currentDegreeLevel: pref?.currentDegreeLevel ?? '',
    targetGraduationYear:
      pref?.targetGraduationYear !== null && pref?.targetGraduationYear !== undefined
        ? String(pref.targetGraduationYear)
        : '',
    citizenshipCountryCode: pref?.citizenshipCountryCode ?? '',
    workAuthorizationCountries: [...(pref?.workAuthorizationCountries ?? [])],
  };
}

export function PreferencesEditorView() {
  const auth = useOptionalAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [form, setForm] = useState<PreferenceFormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [saveResult, setSaveResult] = useState<UpdateProfilePreferencesResult | null>(null);

  const [countryInput, setCountryInput] = useState('');
  const [locationInput, setLocationInput] = useState('');
  const [workAuthInput, setWorkAuthInput] = useState('');
  const authLoading = Boolean(auth?.loading);
  const authBlocked = Boolean(auth && !auth.user);

  const loadPreferences = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    try {
      const loaded = await fetchProfile();
      if (!loaded) {
        setProfile(null);
        setForm(null);
      } else {
        setProfile(loaded);
        setForm(toFormState(loaded));
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to load your preferences.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authLoading || authBlocked) {
      return undefined;
    }
    let active = true;

    void fetchProfile()
      .then((loaded) => {
        if (!active) return;
        if (!loaded) {
          setProfile(null);
          setForm(null);
        } else {
          setProfile(loaded);
          setForm(toFormState(loaded));
        }
        setErrorMessage(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to load your preferences.',
        );
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [authLoading, authBlocked]);

  function addChip(
    field: 'preferredCountryCodes' | 'preferredLocations' | 'workAuthorizationCountries',
    rawValue: string,
    uppercase: boolean,
    clearInput: () => void,
  ) {
    if (!form) return;
    const collapsed = rawValue.replace(/\s+/g, ' ').trim();
    if (!collapsed) return;
    const normalized = uppercase ? collapsed.toUpperCase() : collapsed;
    const existing = form[field];
    if (
      existing.some((item) => item.toLowerCase() === normalized.toLowerCase())
    ) {
      clearInput();
      return;
    }
    setForm({
      ...form,
      [field]: [...existing, normalized],
    });
    clearInput();
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!form || saving) return;

    setSaving(true);
    setErrorMessage(null);
    setSaveResult(null);

    try {
      const trimmedYear = form.targetGraduationYear.trim();
      let parsedYear: number | null = null;
      if (trimmedYear.length > 0) {
        parsedYear = Number(trimmedYear);
        if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
          throw new Error('Target graduation year must be a whole number between 2000 and 2100.');
        }
      }

      const trimmedCitizenship = form.citizenshipCountryCode.trim().toUpperCase();
      if (trimmedCitizenship.length > 0 && !/^[A-Z]{2}$/.test(trimmedCitizenship)) {
        throw new Error('Citizenship country code must be a 2-letter ISO code (e.g. US, IN, DE).');
      }

      const payload: UpdateProfilePreferencesInput = {
        preferredCategories: form.preferredCategories,
        preferredWorkModes: form.preferredWorkModes,
        preferredCountryCodes: form.preferredCountryCodes,
        preferredLocations: form.preferredLocations,
        willingToRelocate:
          form.willingToRelocate === 'true'
            ? true
            : form.willingToRelocate === 'false'
              ? false
              : null,
        currentDegreeLevel: form.currentDegreeLevel || null,
        targetGraduationYear: parsedYear,
        citizenshipCountryCode: trimmedCitizenship || null,
        workAuthorizationCountries: form.workAuthorizationCountries,
      };

      const res = await updateProfilePreferences(payload);
      setSaveResult(res);
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              preference: res.preference,
              contentDigest: res.contentDigest,
            }
          : prev,
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unable to save matching preferences.',
      );
    } finally {
      setSaving(false);
    }
  }

  if (authLoading) {
    return (
      <div className="rounded-lg border border-[#E2DDD2] bg-white p-8 text-sm text-[#5B6675]">
        Checking authentication status...
      </div>
    );
  }

  if (authBlocked) {
    return (
      <div className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Authentication Required
        </p>
        <h1 className="text-xl font-semibold text-[#122033]">
          Sign in to edit matching preferences
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Your preferences are private to your account and synchronize your profile matching digest.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link
            href="/login"
            className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4]"
          >
            Sign In
          </Link>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="space-y-4" aria-busy="true">
        <div className="h-24 animate-pulse rounded-lg border border-[#E2DDD2] bg-[#F2EFE7]" />
        <div className="h-64 animate-pulse rounded-lg border border-[#E2DDD2] bg-white" />
      </div>
    );
  }

  if (!profile || !form) {
    if (errorMessage) {
      return (
        <div
          role="alert"
          className="space-y-3 rounded-lg border border-[#E7BFC4] bg-[#FDF1F2] p-6 text-sm text-[#8B2635]"
        >
          <p className="font-semibold">Unable to load preferences</p>
          <p>{errorMessage}</p>
          <button
            type="button"
            onClick={() => void loadPreferences()}
            className="rounded bg-[#1B314B] px-3 py-1.5 text-xs font-medium text-[#FAF8F4]"
          >
            Retry
          </button>
        </div>
      );
    }

    return (
      <div className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-8">
        <h1 className="text-xl font-semibold text-[#122033]">
          Upload your CV before configuring preferences
        </h1>
        <p className="max-w-xl text-sm text-[#5B6675]">
          Preferences attach directly to your extracted CV profile so matching digests and
          recalculation queues stay synchronized cleanly.
        </p>
        <Link
          href="/"
          className="inline-block rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4]"
        >
          Upload CV
        </Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
            Personal Matching Signals
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
            Matching Preferences
          </h1>
          <p className="text-xs text-[#5B6675]">
            Preferences tune deterministic preference alignment and diagnostics. Leaving a field
            unset preserves neutral scoring—missing preference fields never auto-reject roles.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Link
            href="/profile"
            className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-3.5 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
          >
            Edit CV Profile
          </Link>
          <Link
            href="/dashboard"
            className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3.5 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#DCE6EE]"
          >
            Match Dashboard
          </Link>
          <button
            type="submit"
            disabled={saving}
            className="rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Preferences'}
          </button>
        </div>
      </section>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-md border border-[#E7BFC4] bg-[#FDF1F2] px-4 py-3 text-sm text-[#8B2635]"
        >
          {errorMessage}
        </div>
      )}

      {saveResult && (
        <div
          role="status"
          className="space-y-2 rounded-md border border-[#B9D8BF] bg-[#EDF5EE] px-4 py-3 text-xs text-[#1E5631]"
        >
          <p className="font-semibold">
            {saveResult.digestChanged
              ? 'Preferences saved and profile matching digest updated.'
              : 'Preferences saved (no change to profile matching digest).'}
          </p>
          {saveResult.digestChanged && (
            <p>
              Background recalculation has been enqueued in PostgreSQL if a matching worker is
              running, or you can inspect stale matches and recompute manually from the Match
              Dashboard.
            </p>
          )}
        </div>
      )}

      {/* Opportunity Categories & Work Modes */}
      <section className="grid gap-6 rounded-lg border border-[#E2DDD2] bg-white p-6 md:grid-cols-2">
        <div className="space-y-2.5">
          <h2 className="text-sm font-semibold text-[#122033]">Preferred Categories</h2>
          <div className="flex flex-wrap gap-2">
            {CATEGORY_OPTIONS.map((opt) => {
              const checked = form.preferredCategories.includes(opt.value);
              return (
                <label
                  key={opt.value}
                  className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium ${
                    checked
                      ? 'border-[#1B314B] bg-[#E8EFF5] text-[#1B314B]'
                      : 'border-[#E2DDD2] bg-[#FAF8F4] text-[#475569]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...form.preferredCategories, opt.value]
                        : form.preferredCategories.filter((c) => c !== opt.value);
                      setForm({ ...form, preferredCategories: next });
                    }}
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="space-y-2.5">
          <h2 className="text-sm font-semibold text-[#122033]">Preferred Work Modes</h2>
          <div className="flex flex-wrap gap-2">
            {WORK_MODE_OPTIONS.map((opt) => {
              const checked = form.preferredWorkModes.includes(opt.value);
              return (
                <label
                  key={opt.value}
                  className={`flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium ${
                    checked
                      ? 'border-[#1B314B] bg-[#E8EFF5] text-[#1B314B]'
                      : 'border-[#E2DDD2] bg-[#FAF8F4] text-[#475569]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...form.preferredWorkModes, opt.value]
                        : form.preferredWorkModes.filter((w) => w !== opt.value);
                      setForm({ ...form, preferredWorkModes: next });
                    }}
                  />
                  <span>{opt.label}</span>
                </label>
              );
            })}
          </div>
        </div>
      </section>

      {/* Geography & Relocation */}
      <section className="space-y-5 rounded-lg border border-[#E2DDD2] bg-white p-6">
        <h2 className="text-base font-semibold text-[#122033]">Geography & Relocation</h2>

        <div className="grid gap-5 md:grid-cols-2">
          {/* Preferred Countries */}
          <div className="space-y-2">
            <label htmlFor="pref-country-input" className="block text-xs font-medium text-[#475569]">
              Preferred Country Codes (ISO-2 or GLOBAL)
            </label>
            <div className="flex gap-2">
              <input
                id="pref-country-input"
                type="text"
                placeholder="e.g. DE, US, GLOBAL"
                value={countryInput}
                onChange={(e) => setCountryInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addChip('preferredCountryCodes', countryInput, true, () => setCountryInput(''));
                  }
                }}
                className="flex-1 rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-xs uppercase text-[#122033]"
              />
              <button
                type="button"
                onClick={() =>
                  addChip('preferredCountryCodes', countryInput, true, () => setCountryInput(''))
                }
                className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1.5 text-xs font-medium text-[#1B314B]"
              >
                Add
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {form.preferredCountryCodes.map((code) => (
                <span
                  key={code}
                  className="inline-flex items-center gap-1 rounded border border-[#C9D3DC] bg-[#E8EFF5] px-2 py-0.5 text-xs text-[#1B314B]"
                >
                  {code}
                  <button
                    type="button"
                    aria-label={`Remove preferred country ${code}`}
                    onClick={() =>
                      setForm({
                        ...form,
                        preferredCountryCodes: form.preferredCountryCodes.filter((c) => c !== code),
                      })
                    }
                    className="font-bold text-[#3E5D78] hover:text-[#8B2635]"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>

          {/* Preferred Locations */}
          <div className="space-y-2">
            <label htmlFor="pref-location-input" className="block text-xs font-medium text-[#475569]">
              Preferred Cities or Regions
            </label>
            <div className="flex gap-2">
              <input
                id="pref-location-input"
                type="text"
                placeholder="e.g. Berlin, Bengaluru"
                value={locationInput}
                onChange={(e) => setLocationInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addChip('preferredLocations', locationInput, false, () => setLocationInput(''));
                  }
                }}
                className="flex-1 rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-xs text-[#122033]"
              />
              <button
                type="button"
                onClick={() =>
                  addChip('preferredLocations', locationInput, false, () => setLocationInput(''))
                }
                className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1.5 text-xs font-medium text-[#1B314B]"
              >
                Add
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {form.preferredLocations.map((loc) => (
                <span
                  key={loc}
                  className="inline-flex items-center gap-1 rounded border border-[#C9D3DC] bg-[#E8EFF5] px-2 py-0.5 text-xs text-[#1B314B]"
                >
                  {loc}
                  <button
                    type="button"
                    aria-label={`Remove preferred location ${loc}`}
                    onClick={() =>
                      setForm({
                        ...form,
                        preferredLocations: form.preferredLocations.filter((l) => l !== loc),
                      })
                    }
                    className="font-bold text-[#3E5D78] hover:text-[#8B2635]"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Tri-state Relocation */}
        <div className="space-y-2 border-t border-[#E2DDD2] pt-4">
          <span className="block text-xs font-medium text-[#475569]">
            Willing to Relocate
          </span>
          <div className="flex flex-wrap gap-3 text-xs">
            {[
              { value: 'unset' as const, label: 'Unset (do not specify)' },
              { value: 'true' as const, label: 'Yes — open to relocating' },
              { value: 'false' as const, label: 'No — prefer current location / remote' },
            ].map((opt) => (
              <label key={opt.value} className="flex cursor-pointer items-center gap-1.5 text-[#122033]">
                <input
                  type="radio"
                  name="willingToRelocate"
                  value={opt.value}
                  checked={form.willingToRelocate === opt.value}
                  onChange={() => setForm({ ...form, willingToRelocate: opt.value })}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
      </section>

      {/* Academic & Work Authorization */}
      <section className="grid gap-5 rounded-lg border border-[#E2DDD2] bg-white p-6 md:grid-cols-2">
        <label className="block space-y-1 text-xs font-medium text-[#475569]">
          <span>Current Degree Level</span>
          <select
            value={form.currentDegreeLevel}
            onChange={(e) =>
              setForm({ ...form, currentDegreeLevel: e.target.value as '' | DegreeLevel })
            }
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033]"
          >
            <option value="">Not specified (unset)</option>
            {DEGREE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <label className="block space-y-1 text-xs font-medium text-[#475569]">
          <span>Target Graduation Year (2000–2100)</span>
          <input
            type="number"
            min={2000}
            max={2100}
            placeholder="Leave empty if unset (e.g. 2027)"
            value={form.targetGraduationYear}
            onChange={(e) => setForm({ ...form, targetGraduationYear: e.target.value })}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033]"
          />
        </label>

        <label className="block space-y-1 text-xs font-medium text-[#475569]">
          <span>Citizenship Country Code (ISO-2)</span>
          <input
            type="text"
            maxLength={2}
            placeholder="Leave empty if unset (e.g. IN)"
            value={form.citizenshipCountryCode}
            onChange={(e) => setForm({ ...form, citizenshipCountryCode: e.target.value })}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm uppercase text-[#122033]"
          />
        </label>

        <div className="space-y-2">
          <label htmlFor="pref-workauth-input" className="block text-xs font-medium text-[#475569]">
            Work Authorization Countries (ISO-2)
          </label>
          <div className="flex gap-2">
            <input
              id="pref-workauth-input"
              type="text"
              maxLength={2}
              placeholder="e.g. US, DE"
              value={workAuthInput}
              onChange={(e) => setWorkAuthInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addChip('workAuthorizationCountries', workAuthInput, true, () =>
                    setWorkAuthInput(''),
                  );
                }
              }}
              className="flex-1 rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-1.5 text-xs uppercase text-[#122033]"
            />
            <button
              type="button"
              onClick={() =>
                addChip('workAuthorizationCountries', workAuthInput, true, () =>
                  setWorkAuthInput(''),
                )
              }
              className="rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3 py-1.5 text-xs font-medium text-[#1B314B]"
            >
              Add
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {form.workAuthorizationCountries.map((code) => (
              <span
                key={code}
                className="inline-flex items-center gap-1 rounded border border-[#C9D3DC] bg-[#E8EFF5] px-2 py-0.5 text-xs text-[#1B314B]"
              >
                {code}
                <button
                  type="button"
                  aria-label={`Remove work auth country ${code}`}
                  onClick={() =>
                    setForm({
                      ...form,
                      workAuthorizationCountries: form.workAuthorizationCountries.filter(
                        (c) => c !== code,
                      ),
                    })
                  }
                  className="font-bold text-[#3E5D78] hover:text-[#8B2635]"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      </section>
    </form>
  );
}
