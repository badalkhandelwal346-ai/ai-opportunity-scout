'use client';

import Link from 'next/link';
import { useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';
import {
  ApiClientError,
  uploadCvWithProgress,
  validateCvFile,
} from '@/lib/api';
import type { Profile } from '@/types/profile';

type UploadPhase = 'idle' | 'uploading' | 'extracting' | 'success' | 'error';

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function CvUploadView() {
  const auth = useOptionalAuth();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [phase, setPhase] = useState<UploadPhase>('idle');
  const [progress, setProgress] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [extractedProfile, setExtractedProfile] = useState<Profile | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleFileSelection = (file: File | null) => {
    setErrorMessage(null);
    setExtractedProfile(null);
    setProgress(0);

    if (!file) {
      setSelectedFile(null);
      setPhase('idle');
      return;
    }

    const validationError = validateCvFile(file);
    if (validationError) {
      setSelectedFile(null);
      setPhase('error');
      setErrorMessage(validationError);
      return;
    }

    setSelectedFile(file);
    setPhase('idle');
  };

  const onInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    handleFileSelection(file);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    handleFileSelection(file);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedFile) {
      setPhase('error');
      setErrorMessage('Please select a PDF CV file before uploading.');
      return;
    }

    setErrorMessage(null);
    setExtractedProfile(null);
    setPhase('uploading');
    setProgress(0);

    try {
      const profile = await uploadCvWithProgress(selectedFile, (pct) => {
        setProgress(pct);
        if (pct >= 100) {
          setPhase('extracting');
        }
      });

      setExtractedProfile(profile);
      setPhase('success');
    } catch (error) {
      setPhase('error');
      if (error instanceof ApiClientError) {
        if (error.status === 401) {
          await auth?.refreshUser();
          setErrorMessage('Your session has expired. Please sign in to upload your CV.');
        } else {
          setErrorMessage(error.message);
        }
      } else {
        setErrorMessage('An unexpected error occurred while processing your CV.');
      }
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
          Private Workspace
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
          Sign in to upload your CV
        </h1>
        <p className="max-w-xl text-sm leading-relaxed text-[#5B6675]">
          Create an account or sign in so your extracted profile, skills, and documents remain
          strictly private to your account.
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

  const isBusy = phase === 'uploading' || phase === 'extracting';

  return (
    <div className="space-y-8">
      <section className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Milestone 1 · Profile Intelligence
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-[#122033] sm:text-3xl">
          Upload your CV
        </h1>
        <p className="max-w-2xl text-sm leading-relaxed text-[#5B6675]">
          Upload a text-based PDF CV (maximum 5 MB). Your document is processed in memory,
          structured using NVIDIA Nemotron without fabricating missing details, validated, and saved
          for review.
        </p>
      </section>

      <div className="grid gap-6 lg:grid-cols-3">
        <form
          onSubmit={handleSubmit}
          className="space-y-5 rounded-lg border border-[#E2DDD2] bg-white p-6 lg:col-span-2"
        >
          <div
            onDrop={onDrop}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            className={`rounded-md border-2 border-dashed p-8 text-center transition-colors ${
              isDragging
                ? 'border-[#1B314B] bg-[#E8EFF5]'
                : 'border-[#C9D3DC] bg-[#FAF8F4]'
            }`}
          >
            <input
              ref={inputRef}
              id="cv-file-input"
              type="file"
              accept=".pdf,application/pdf"
              aria-label="Upload CV PDF"
              disabled={isBusy}
              onChange={onInputChange}
              className="sr-only"
            />
            <div className="mx-auto max-w-md space-y-3">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full border border-[#C9D3DC] bg-white text-xs font-semibold text-[#3E5D78]">
                PDF
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-[#122033]">
                  Drag and drop your CV PDF here, or choose a file
                </p>
                <p className="text-xs text-[#5B6675]">
                  PDF only · Max 5 MB · Text-based PDF required
                </p>
              </div>
              <div>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => inputRef.current?.click()}
                  className="rounded-md border border-[#5B7C99] bg-white px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#E8EFF5] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Select PDF file
                </button>
              </div>
            </div>
          </div>

          {selectedFile && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#E2DDD2] bg-[#F2EFE7] px-4 py-3 text-sm">
              <div>
                <p className="font-medium text-[#122033]">{selectedFile.name}</p>
                <p className="text-xs text-[#5B6675]">
                  {formatFileSize(selectedFile.size)} · Ready for extraction
                </p>
              </div>
              {!isBusy && (
                <button
                  type="button"
                  onClick={() => {
                    if (inputRef.current) inputRef.current.value = '';
                    handleFileSelection(null);
                  }}
                  className="text-xs font-medium text-[#3E5D78] underline hover:text-[#122033]"
                >
                  Clear
                </button>
              )}
            </div>
          )}

          {isBusy && (
            <div
              className="space-y-2 rounded-md border border-[#C9D3DC] bg-[#E8EFF5] p-4"
              aria-live="polite"
            >
              <div className="flex items-center justify-between text-xs font-medium text-[#1B314B]">
                <span>
                  {phase === 'uploading'
                    ? 'Uploading PDF...'
                    : 'Extracting structured profile with NVIDIA Nemotron and saving...'}
                </span>
                <span>{progress}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white">
                <div
                  role="progressbar"
                  aria-valuenow={progress}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-full bg-[#1B314B] transition-all duration-200"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="rounded-md border border-[#E7BFC4] bg-[#FDF1F2] px-4 py-3 text-sm text-[#8B2635]"
            >
              {errorMessage}
            </div>
          )}

          {phase === 'success' && extractedProfile && (
            <div
              role="status"
              className="space-y-3 rounded-md border border-[#B9D8BF] bg-[#EDF5EE] p-4 text-sm text-[#1E5631]"
            >
              <div className="space-y-1">
                <p className="font-semibold">
                  Profile extracted and saved
                  {extractedProfile.fullName ? ` for ${extractedProfile.fullName}` : ''}.
                </p>
                {extractedProfile.headline && (
                  <p className="text-xs text-[#1E5631]">{extractedProfile.headline}</p>
                )}
                <p className="text-xs">
                  Captured {extractedProfile.educations.length} education{' '}
                  {extractedProfile.educations.length === 1 ? 'entry' : 'entries'},{' '}
                  {extractedProfile.skills.length} skills,{' '}
                  {extractedProfile.projects.length} projects,{' '}
                  {extractedProfile.experiences.length} experience{' '}
                  {extractedProfile.experiences.length === 1 ? 'entry' : 'entries'},{' '}
                  {extractedProfile.researchWorks?.length ?? 0} research{' '}
                  {(extractedProfile.researchWorks?.length ?? 0) === 1 ? 'entry' : 'entries'}, and{' '}
                  {extractedProfile.leadershipRoles?.length ?? 0} leadership/volunteering{' '}
                  {(extractedProfile.leadershipRoles?.length ?? 0) === 1 ? 'role' : 'roles'}.
                </p>
                {extractedProfile.skills.length > 0 && (
                  <p className="text-xs text-[#1E5631]">
                    Top extracted skills:{' '}
                    {extractedProfile.skills
                      .slice(0, 6)
                      .map((skill) => skill.name)
                      .join(', ')}
                    {extractedProfile.skills.length > 6
                      ? ` (+${extractedProfile.skills.length - 6} more)`
                      : ''}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href="/dashboard"
                  className="inline-block rounded-md bg-[#1B314B] px-4 py-2 text-xs font-medium text-[#FAF8F4] hover:bg-[#122033]"
                >
                  Open Match Dashboard
                </Link>
                <Link
                  href="/profile"
                  className="inline-block rounded-md border border-[#B9D8BF] bg-white px-4 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
                >
                  Review & Edit Profile
                </Link>
                <Link
                  href="/preferences"
                  className="inline-block rounded-md border border-[#B9D8BF] bg-white px-4 py-2 text-xs font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
                >
                  Set Preferences
                </Link>
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 border-t border-[#E2DDD2] pt-4">
            <Link
              href="/profile"
              className="rounded-md border border-[#E2DDD2] bg-white px-4 py-2 text-sm font-medium text-[#1B314B] hover:bg-[#F2EFE7]"
            >
              View Saved Profile
            </Link>
            <button
              type="submit"
              disabled={!selectedFile || isBusy}
              className="rounded-md bg-[#1B314B] px-5 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBusy ? 'Processing...' : 'Upload & Extract Profile'}
            </button>
          </div>
        </form>

        <aside className="space-y-4 rounded-lg border border-[#E2DDD2] bg-[#F2EFE7] p-5 text-sm">
          <h2 className="text-sm font-semibold text-[#122033]">How extraction works</h2>
          <ul className="space-y-2.5 text-xs leading-relaxed text-[#475569]">
            <li>
              <strong className="text-[#122033]">1. PDF validation:</strong> Only PDF files up to
              5 MB with a valid PDF signature are accepted.
            </li>
            <li>
              <strong className="text-[#122033]">2. Evidence-first parsing:</strong> Missing fields
              stay empty instead of being guessed or fabricated.
            </li>
            <li>
              <strong className="text-[#122033]">3. Skill distinction:</strong> Skills backed by
              projects or work are marked as demonstrated; others stay claimed.
            </li>
            <li>
              <strong className="text-[#122033]">4. Ephemeral handling:</strong> Uploaded PDF bytes
              stay in memory only and are never saved permanently.
            </li>
          </ul>
          <div className="rounded-md border border-[#E2DDD2] bg-white p-3 text-xs text-[#5B6675]">
            <p className="font-medium text-[#122033]">Private Account &amp; Match Evaluation</p>
            <p className="mt-1">
              Your extracted CV profile is scoped to your signed-in account. After saving, open the
              Match Dashboard to evaluate opportunities against your updated profile.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
