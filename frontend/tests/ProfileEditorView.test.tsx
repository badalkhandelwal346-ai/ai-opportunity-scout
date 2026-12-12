import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ProfileEditorView } from '@/components/ProfileEditorView';
import * as api from '@/lib/api';
import type { Profile } from '@/types/profile';

const SAMPLE_PROFILE: Profile = {
  id: 'prof_1',
  fullName: 'Vikram Rao',
  email: 'vikram@example.edu',
  phone: '+91-9988776655',
  location: 'Hyderabad, India',
  headline: 'Distributed Systems Student',
  summary: 'Researching fault-tolerant storage systems.',
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
  profileLinks: [
    { platform: 'github', label: 'GitHub', url: 'https://github.com/vikram' },
  ],
  educations: [
    {
      institution: 'IIIT Hyderabad',
      degree: 'B.Tech',
      fieldOfStudy: 'Computer Science',
      startDate: '2022',
      endDate: '2026',
      description: 'Honors in Systems',
    },
  ],
  skills: [
    { name: 'Go', category: 'Languages', evidenceType: 'demonstrated' },
    { name: 'Rust', category: 'Languages', evidenceType: 'claimed' },
  ],
  projects: [
    {
      title: 'Raft KV Store',
      description: 'Consensus-backed key-value store',
      technologies: ['Go', 'gRPC'],
      url: 'https://github.com/vikram/raft-kv',
      startDate: 'Aug 2025',
      endDate: 'Present',
      status: 'Active',
    },
  ],
  experiences: [
    {
      organization: 'Cloud Systems Lab',
      role: 'Undergraduate Researcher',
      description: 'Implemented snapshot compaction.',
      startDate: 'May 2025',
      endDate: 'Aug 2025',
    },
  ],
  achievements: [{ title: 'ICPC Regionalist', description: null }],
  interests: [{ name: 'Consensus Protocols' }],
  researchWorks: [
    {
      title: 'Log Compaction Benchmarks',
      type: 'Research Paper',
      domain: 'Distributed Systems',
      status: 'In Progress',
      startDate: 'Sep 2025',
      endDate: 'Present',
      description: 'Benchmarks snapshot overhead.',
    },
  ],
  leadershipRoles: [
    {
      organization: 'Systems Reading Group',
      role: 'Coordinator',
      kind: 'leadership',
      location: 'Hyderabad',
      startDate: '2024',
      endDate: '2025',
      description: 'Hosted weekly paper discussions.',
    },
  ],
  extracurriculars: [
    {
      title: 'Varsity Basketball',
      category: 'Athletics',
      description: 'Point guard.',
      startDate: null,
      endDate: null,
    },
  ],
  competitiveProfiles: [
    {
      platform: 'LeetCode',
      handle: null,
      profileUrl: null,
      problemsSolved: 280,
      rating: 1700,
      details: 'Contest Rating 1700',
    },
  ],
};

describe('ProfileEditorView', () => {
  it('renders loading state and then empty state when no profile exists', async () => {
    vi.spyOn(api, 'fetchProfile').mockResolvedValue(null);

    render(<ProfileEditorView />);
    expect(screen.getByText('Loading profile...')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('No profile extracted yet')).toBeInTheDocument();
    });
  });

  it('renders error state when fetching profile fails', async () => {
    vi.spyOn(api, 'fetchProfile').mockRejectedValue(
      new api.ApiClientError('Database connection unavailable', 500, 'DB_ERROR'),
    );

    render(<ProfileEditorView />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Database connection unavailable');
    });
  });

  it('renders extracted profile sections and saves edited fields', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'fetchProfile').mockResolvedValue(SAMPLE_PROFILE);
    const updateSpy = vi.spyOn(api, 'updateProfile').mockImplementation(async (payload) => ({
      ...SAMPLE_PROFILE,
      ...payload,
      updatedAt: '2026-12-03T01:00:00.000Z',
    }));

    render(<ProfileEditorView />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Vikram Rao' })).toBeInTheDocument();
    });

    expect(screen.getByDisplayValue('https://github.com/vikram')).toBeInTheDocument();
    expect(screen.getByDisplayValue('IIIT Hyderabad')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Go')).toBeInTheDocument();
    expect(screen.getAllByText('Demonstrated').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Claimed').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByDisplayValue('Raft KV Store')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Cloud Systems Lab')).toBeInTheDocument();
    expect(screen.getByDisplayValue('ICPC Regionalist')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Consensus Protocols')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Log Compaction Benchmarks')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Systems Reading Group')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Varsity Basketball')).toBeInTheDocument();
    expect(screen.getByDisplayValue('LeetCode')).toBeInTheDocument();

    const locationInput = screen.getByDisplayValue('Hyderabad, India');
    await user.clear(locationInput);
    await user.type(locationInput, 'Bengaluru, India');

    await user.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(updateSpy).toHaveBeenCalledTimes(1);
    });
    expect(updateSpy.mock.calls[0]?.[0].location).toBe('Bengaluru, India');
    expect(screen.getByRole('status')).toHaveTextContent('Profile changes saved to Neon PostgreSQL.');
  });
});
