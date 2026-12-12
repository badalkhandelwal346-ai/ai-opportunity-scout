import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { UnauthorizedError } from '../utils/appError.js';
import { verifyAuthToken } from '../utils/jwt.js';

export interface AuthMiddlewareOptions {
  jwtSecret?: string;
  cookieName?: string;
}

export function getAuthCookieName(explicitName?: string): string {
  const configured = explicitName ?? process.env.AUTH_COOKIE_NAME;
  return configured && configured.trim().length > 0 ? configured.trim() : 'aos_token';
}

export function extractAuthToken(req: Request, cookieName?: string): string | null {
  const resolvedCookieName = getAuthCookieName(cookieName);
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const cookieToken = cookies?.[resolvedCookieName];

  if (typeof cookieToken === 'string' && cookieToken.trim().length > 0) {
    return cookieToken.trim();
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearerToken = authHeader.slice('Bearer '.length).trim();
    if (bearerToken.length > 0) {
      return bearerToken;
    }
  }

  return null;
}

export function createRequireAuth(options: AuthMiddlewareOptions = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = extractAuthToken(req, options.cookieName);
    if (!token) {
      next(new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED'));
      return;
    }

    const payload = verifyAuthToken(token, options.jwtSecret);
    req.user = {
      id: payload.sub,
      email: payload.email,
    };
    next();
  };
}

export const requireAuth = createRequireAuth();
