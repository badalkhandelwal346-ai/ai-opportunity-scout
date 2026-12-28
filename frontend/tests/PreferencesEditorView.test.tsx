import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreferencesEditorView } from '@/components/PreferencesEditorView';
import * as api from '@/lib/api';
import type { Profile } from '@/types/profile';

function makeProfileWithPreference(
  preference: Profile['preference'] = null,
): Profile {
  return {
    id: 'prof_1',
    fullName: 'Asha Menon',
    email: 'asha@example.com',
    phone: null,
    location: 'Bengaluru',
    headline: 'CS Undergraduate',
    summary: 'Backend engineer',
    contentDigest: 'digest_old',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    preference,
    profileLinks: [],
    educations: [],
    skills: [],
    projects: [],
    experiences: [],
    achievements: [],
    interests: [],
    researchWorks: [],
    leadershipRoles: [],
    extracurriculars: [],
    competitiveProfiles: [],
  };
}

describe('PreferencesEditorView', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves unset and false tri-state fields, saves all 9 preference fields, and guards duplicate submits', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'fetchProfile').mockResolvedValue(
      makeProfileWithPreference({
        id: 'pref_1',
        profileId: 'prof_1',
        preferredCategories: ['INTERNSHIP'],
        preferredWorkModes: ['REMOTE'],
        preferredCountryCodes: ['DE'],
        preferredLocations: ['Berlin'],
        willingToRelocate: false,
        citizenshipCountryCode: null,
        workAuthorizationCountries: [],
        targetGraduationYear: null,
        currentDegreeLevel: null,
      }),
    );

    let resolveSave!: (value: Awaited<ReturnType<typeof api.updateProfilePreferences>>) => void;
    const saveSpy = vi.spyOn(api, 'updateProfilePreferences').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );

    render(<PreferencesEditorView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Matching Preferences' })).toBeInTheDocument();
    });

    // False tri-state preserved on load (not coerced to unset or true)
    const noRadio = screen.getByRole('radio', { name: /No — prefer current location/i });
    expect(noRadio).toBeChecked();

    // Add GLOBAL country code chip
    await user.type(screen.getByLabelText(/Preferred Country Codes/i), 'global');
    await user.click(screen.getAllByRole('button', { name: /^Add$/i })[0]!);
    expect(screen.getByText('GLOBAL')).toBeInTheDocument();

    // Submit once and attempt duplicate click while in-flight
    const submitBtn = screen.getByRole('button', { name: /Save Preferences/i });
    await user.click(submitBtn);
    await user.click(submitBtn);

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledWith({
      preferredCategories: ['INTERNSHIP'],
      preferredWorkModes: ['REMOTE'],
      preferredCountryCodes: ['DE', 'GLOBAL'],
      preferredLocations: ['Berlin'],
      willingToRelocate: false,
      currentDegreeLevel: null,
      targetGraduationYear: null,
      citizenshipCountryCode: null,
      workAuthorizationCountries: [],
    });

    resolveSave({
      profileId: 'prof_1',
      contentDigest: 'digest_new',
      digestChanged: true,
      preference: {
        id: 'pref_1',
        profileId: 'prof_1',
        preferredCategories: ['INTERNSHIP'],
        preferredWorkModes: ['REMOTE'],
        preferredCountryCodes: ['DE', 'GLOBAL'],
        preferredLocations: ['Berlin'],
        willingToRelocate: false,
        currentDegreeLevel: null,
        targetGraduationYear: null,
        citizenshipCountryCode: null,
        workAuthorizationCountries: [],
      },
    });

    await waitFor(() => {
      expect(
        screen.getByText(/Preferences saved and profile matching digest updated/i),
      ).toBeInTheDocument();
    });
  });
});
