'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { ApiClientError } from '@/lib/api';

export function LoginView() {
  const router = useRouter();
  const { user, loading: authLoading, login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !password) {
      setErrorMessage('Please enter both your email address and password.');
      return;
    }

    setSubmitting(true);
    try {
      await login({ email: trimmedEmail, password });
      router.push('/');
      router.refresh();
    } catch (error) {
      if (error instanceof ApiClientError) {
        setErrorMessage(error.message);
      } else {
        setErrorMessage('Unable to sign in right now. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (authLoading) {
    return (
      <div className="mx-auto max-w-md rounded-lg border border-[#E2DDD2] bg-white p-8 text-sm text-[#5B6675]">
        Checking session...
      </div>
    );
  }

  if (user) {
    return (
      <div className="mx-auto max-w-md space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6 sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Signed In
        </p>
        <h1 className="text-xl font-semibold text-[#122033]">
          You are signed in as {user.fullName || user.email}
        </h1>
        <p className="text-sm text-[#5B6675]">
          Continue to your private CV workspace to upload a resume or review your profile.
        </p>
        <div className="flex flex-wrap gap-3 pt-1">
          <Link
            href="/profile"
            className="rounded-md bg-[#1B314B] px-4 py-2 text-sm font-medium text-[#FAF8F4] hover:bg-[#122033]"
          >
            Go to Profile
          </Link>
          <Link
            href="/"
            className="rounded-md border border-[#E2DDD2] bg-[#FAF8F4] px-4 py-2 text-sm font-medium text-[#1B314B] hover:border-[#5B7C99] hover:bg-[#E8EFF5]"
          >
            Upload CV
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md space-y-6">
      <div className="space-y-1.5">
        <p className="text-xs font-semibold uppercase tracking-widest text-[#3E5D78]">
          Account Access
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
          Sign in to AI Opportunity Scout
        </h1>
        <p className="text-sm text-[#5B6675]">
          Access your private CV extraction workspace and saved profile intelligence.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6"
      >
        <div className="space-y-1.5">
          <label htmlFor="login-email" className="block text-sm font-medium text-[#122033]">
            Email address
          </label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@example.com"
            disabled={submitting}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="login-password" className="block text-sm font-medium text-[#122033]">
            Password
          </label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter your password"
            disabled={submitting}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
          />
        </div>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-md border border-[#E7BFC4] bg-[#FDF1F2] p-3 text-sm text-[#8B2635]"
          >
            {errorMessage}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full rounded-md bg-[#1B314B] px-4 py-2.5 text-sm font-medium text-[#FAF8F4] transition-colors hover:bg-[#122033] disabled:cursor-not-allowed disabled:opacity-60"
        >
          {submitting ? 'Signing in...' : 'Sign In'}
        </button>

        <p className="border-t border-[#F0ECE3] pt-4 text-center text-sm text-[#5B6675]">
          Need an account?{' '}
          <Link href="/register" className="font-medium text-[#1B314B] hover:underline">
            Create an account
          </Link>
        </p>
      </form>
    </div>
  );
}
