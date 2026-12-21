import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { validateOriginUrl } from '../config/securityConfig.js';
import { ForbiddenError } from '../utils/appError.js';
import { getAuthCookieName } from './auth.middleware.js';

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CsrfOriginOptions {
  allowedOrigin: string;
  cookieName?: string;
}

function parseOriginHeader(rawValue: string): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return null;
  }

  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * Server-side CSRF Origin/Referer validation for state-changing endpoints.
 *
 * Policy:
 * 1. Safe HTTP methods (GET, HEAD, OPTIONS) bypass Origin checks.
 * 2. For POST/PUT/PATCH/DELETE, if `Origin` is present it must parse to and match `allowedOrigin`.
 * 3. If `Origin` is absent and `Referer` is present, its origin must match `allowedOrigin`.
 * 4. If both `Origin` and `Referer` are missing:
 *    - Cookie-authenticated requests (carrying the session cookie) fail closed with 403.
 *    - Unauthenticated requests without cookies (e.g., non-browser CLI `/auth/login` or `/auth/register`,
 *      while protected `/profile/*` still enforces 401 via `requireAuth`) are allowed to proceed.
 */
export function createCsrfOriginProtection(options: CsrfOriginOptions): RequestHandler {
  const expectedOrigin = validateOriginUrl(options.allowedOrigin, {
    name: 'CSRF allowedOrigin',
  });
  const cookieName = getAuthCookieName(options.cookieName);

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!STATE_CHANGING_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }

    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string') {
      const parsedOrigin = parseOriginHeader(rawOrigin);
      if (!parsedOrigin || parsedOrigin !== expectedOrigin) {
        next(
          new ForbiddenError(
            'Request origin is not permitted for state-changing requests.',
            'CSRF_ORIGIN_MISMATCH',
          ),
        );
        return;
      }
      next();
      return;
    }

    const rawReferer = req.headers.referer;
    if (typeof rawReferer === 'string') {
      const parsedRefererOrigin = parseOriginHeader(rawReferer);
      if (!parsedRefererOrigin || parsedRefererOrigin !== expectedOrigin) {
        next(
          new ForbiddenError(
            'Request referer is not permitted for state-changing requests.',
            'CSRF_ORIGIN_MISMATCH',
          ),
        );
        return;
      }
      next();
      return;
    }

    const cookies = req.cookies as Record<string, unknown> | undefined;
    const cookieToken = cookies?.[cookieName];
    const hasSessionCookie =
      typeof cookieToken === 'string' && cookieToken.trim().length > 0;

    if (hasSessionCookie) {
      next(
        new ForbiddenError(
          'Origin or Referer header is required for cookie-authenticated state-changing requests.',
          'CSRF_ORIGIN_REQUIRED',
        ),
      );
      return;
    }

    next();
  };
}
