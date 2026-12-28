'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { useOptionalAuth } from '@/components/AuthProvider';

const NAV_ITEMS = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/opportunities', label: 'Opportunities' },
  { href: '/', label: 'Upload CV' },
  { href: '/profile', label: 'Profile' },
  { href: '/preferences', label: 'Preferences' },
];

export function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const auth = useOptionalAuth();
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = async () => {
    if (!auth) return;
    setLoggingOut(true);
    try {
      await auth.logout();
      router.push('/login');
      router.refresh();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <header className="border-b border-[#E2DDD2] bg-[#FAF8F4]">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-md border border-[#1B314B] bg-[#1B314B] text-sm font-semibold tracking-tight text-[#FAF8F4]">
            OS
          </div>
          <div>
            <Link
              href={auth?.user ? '/dashboard' : '/'}
              className="text-base font-semibold tracking-tight text-[#122033]"
            >
              AI Opportunity Scout
            </Link>
            <p className="text-xs text-[#5B6675]">
              CV Discovery & Matching Workbench
            </p>
          </div>
        </div>

        <nav aria-label="Primary navigation" className="flex flex-wrap items-center gap-2">
          {auth?.loading ? (
            <span className="px-2 text-xs text-[#5B6675]">Checking session...</span>
          ) : auth && !auth.user ? (
            <>
              <Link
                href="/login"
                className={
                  pathname === '/login'
                    ? 'rounded-md border border-[#1B314B] bg-[#1B314B] px-3.5 py-1.5 text-sm font-medium text-[#FAF8F4]'
                    : 'rounded-md border border-[#E2DDD2] bg-white px-3.5 py-1.5 text-sm font-medium text-[#1B314B] hover:border-[#5B7C99] hover:bg-[#E8EFF5]'
                }
              >
                Sign In
              </Link>
              <Link
                href="/register"
                className={
                  pathname === '/register'
                    ? 'rounded-md border border-[#1B314B] bg-[#1B314B] px-3.5 py-1.5 text-sm font-medium text-[#FAF8F4]'
                    : 'rounded-md border border-[#5B7C99] bg-[#E8EFF5] px-3.5 py-1.5 text-sm font-medium text-[#1B314B] hover:bg-[#DCE6EE]'
                }
              >
                Create Account
              </Link>
            </>
          ) : (
            <>
              {NAV_ITEMS.map((item) => {
                const active = pathname === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={
                      active
                        ? 'rounded-md border border-[#1B314B] bg-[#1B314B] px-3.5 py-1.5 text-sm font-medium text-[#FAF8F4]'
                        : 'rounded-md border border-[#E2DDD2] bg-white px-3.5 py-1.5 text-sm font-medium text-[#1B314B] hover:border-[#5B7C99] hover:bg-[#E8EFF5]'
                    }
                  >
                    {item.label}
                  </Link>
                );
              })}

              {auth?.user && (
                <div className="ml-1 flex items-center gap-2 border-l border-[#E2DDD2] pl-3">
                  <span
                    title={auth.user.email}
                    className="max-w-[180px] truncate rounded-md border border-[#E2DDD2] bg-[#F2EFE7] px-2.5 py-1 text-xs font-medium text-[#122033]"
                  >
                    {auth.user.fullName || auth.user.email}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleLogout()}
                    disabled={loggingOut}
                    className="rounded-md border border-[#E2DDD2] bg-white px-3 py-1.5 text-xs font-medium text-[#1B314B] hover:border-[#5B7C99] hover:bg-[#E8EFF5] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {loggingOut ? 'Signing out...' : 'Log out'}
                  </button>
                </div>
              )}
            </>
          )}
        </nav>
      </div>
    </header>
  );
}
