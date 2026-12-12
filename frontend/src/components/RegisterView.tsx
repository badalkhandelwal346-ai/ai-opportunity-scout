'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { useAuth } from '@/components/AuthProvider';
import { ApiClientError } from '@/lib/api';

export function RegisterView() {
  const router = useRouter();
  const { user, loading: authLoading, register } = useAuth();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    const trimmedEmail = email.trim().toLowerCase();
    const trimmedName = fullName.trim();

    if (!trimmedEmail) {
      setErrorMessage('Please enter a valid email address.');
      return;
    }

    if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      setErrorMessage(
        'Password must be at least 8 characters and include at least one letter and one number.',
      );
      return;
    }

    if (new TextEncoder().encode(password).length > 72) {
      setErrorMessage('Password must be at most 72 bytes in UTF-8 encoding.');
      return;
    }

    setSubmitting(true);
    try {
      await register({
        email: trimmedEmail,
        password,
        ...(trimmedName.length > 0 ? { fullName: trimmedName } : {}),
      });
      router.push('/');
      router.refresh();
    } catch (error) {
      if (error instanceof ApiClientError) {
        setErrorMessage(error.message);
      } else {
        setErrorMessage('Unable to create account right now. Please try again.');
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
          You already have an active session
        </h1>
        <p className="text-sm text-[#5B6675]">
          Signed in as {user.fullName || user.email}.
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
          Get Started
        </p>
        <h1 className="text-2xl font-semibold tracking-tight text-[#122033]">
          Create your account
        </h1>
        <p className="text-sm text-[#5B6675]">
          Each account owns its own isolated CV extraction and editable profile in Neon PostgreSQL.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-lg border border-[#E2DDD2] bg-white p-6"
      >
        <div className="space-y-1.5">
          <label htmlFor="register-fullName" className="block text-sm font-medium text-[#122033]">
            Full name <span className="text-xs font-normal text-[#5B6675]">(optional)</span>
          </label>
          <input
            id="register-fullName"
            type="text"
            autoComplete="name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="Ananya Sharma"
            disabled={submitting}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="register-email" className="block text-sm font-medium text-[#122033]">
            Email address
          </label>
          <input
            id="register-email"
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
          <label htmlFor="register-password" className="block text-sm font-medium text-[#122033]">
            Password
          </label>
          <input
            id="register-password"
            type="password"
            autoComplete="new-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Minimum 8 characters"
            disabled={submitting}
            className="w-full rounded-md border border-[#D4CEC2] bg-[#FAF8F4] px-3 py-2 text-sm text-[#122033] focus:border-[#5B7C99] focus:bg-white focus:outline-none"
          />
          <p className="text-xs text-[#5B6675]">
            Use at least 8 characters with at least one letter and one number.
          </p>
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
          {submitting ? 'Creating account...' : 'Create Account'}
        </button>

        <p className="border-t border-[#F0ECE3] pt-4 text-center text-sm text-[#5B6675]">
          Already have an account?{' '}
          <Link href="/login" className="font-medium text-[#1B314B] hover:underline">
            Sign in
          </Link>
        </p>
      </form>
    </div>
  );
}
