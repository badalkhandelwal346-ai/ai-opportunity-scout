import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CvUploadView } from '@/components/CvUploadView';
import * as api from '@/lib/api';
import type { Profile } from '@/types/profile';

const MOCK_PROFILE: Profile = {
  id: 'prof_123',
  fullName: 'Riya Kapoor',
  email: 'riya@example.com',
  phone: null,
  location: 'Delhi, India',
  headline: 'Software Engineering Intern',
  summary: 'Builds TypeScript and Python services.',
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z',
  profileLinks: [],
  educations: [
    {
      institution: 'DTU',
      degree: 'B.Tech',
      fieldOfStudy: 'CSE',
      startDate: '2022',
      endDate: '2026',
      description: null,
    },
  ],
  skills: [{ name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' }],
  projects: [],
  experiences: [],
  achievements: [],
  interests: [],
  researchWorks: [],
  leadershipRoles: [],
  extracurriculars: [],
  competitiveProfiles: [],
};

describe('CvUploadView', () => {
  it('shows validation error for non-PDF files', async () => {
    const user = userEvent.setup({ applyAccept: false });
    render(<CvUploadView />);

    const fileInput = screen.getByLabelText('Upload CV PDF');
    const txtFile = new File(['hello world'], 'notes.txt', { type: 'text/plain' });

    await user.upload(fileInput, txtFile);

    expect(screen.getByRole('alert')).toHaveTextContent('Only .pdf files are supported.');
  });

  it('shows loading progress state and success message when uploading a valid PDF', async () => {
    const user = userEvent.setup();
    let resolveUpload!: (profile: Profile) => void;
    const uploadSpy = vi.spyOn(api, 'uploadCvWithProgress').mockImplementation(
      (_file, onProgress) =>
        new Promise<Profile>((resolve) => {
          onProgress(55);
          resolveUpload = resolve;
        }),
    );

    render(<CvUploadView />);

    const fileInput = screen.getByLabelText('Upload CV PDF');
    const pdfFile = new File(['%PDF-1.4\nSample CV content'], 'resume.pdf', {
      type: 'application/pdf',
    });

    await user.upload(fileInput, pdfFile);
    expect(screen.getByText('resume.pdf')).toBeInTheDocument();

    const submitBtn = screen.getByRole('button', { name: 'Upload & Extract Profile' });
    await user.click(submitBtn);

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '55');
    expect(screen.getByText('Uploading PDF...')).toBeInTheDocument();

    resolveUpload(MOCK_PROFILE);

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Profile extracted and saved for Riya Kapoor.');
    });
    expect(screen.getByRole('link', { name: 'Review & Edit Profile' })).toHaveAttribute(
      'href',
      '/profile',
    );
  });

  it('accepts .pdf files when browser reports empty MIME type and displays extracted summary', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'uploadCvWithProgress').mockResolvedValue(MOCK_PROFILE);

    render(<CvUploadView />);

    const fileInput = screen.getByLabelText('Upload CV PDF');
    const pdfFile = new File(['%PDF-1.4\nSample CV'], 'resume.pdf', { type: '' });

    await user.upload(fileInput, pdfFile);
    await user.click(screen.getByRole('button', { name: 'Upload & Extract Profile' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Profile extracted and saved for Riya Kapoor.');
    });
    expect(screen.getByRole('status')).toHaveTextContent('Top extracted skills: TypeScript');
  });

  it('displays error message when backend upload fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'uploadCvWithProgress').mockRejectedValue(
      new api.ApiClientError('NVIDIA rate limit exceeded', 429, 'AI_QUOTA_EXCEEDED'),
    );

    render(<CvUploadView />);

    const fileInput = screen.getByLabelText('Upload CV PDF');
    const pdfFile = new File(['%PDF-1.4\nSample CV'], 'resume.pdf', {
      type: 'application/pdf',
    });

    await user.upload(fileInput, pdfFile);
    await user.click(screen.getByRole('button', { name: 'Upload & Extract Profile' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('NVIDIA rate limit exceeded');
    });
  });
});
