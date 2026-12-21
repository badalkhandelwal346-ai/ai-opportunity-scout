import type { CookieOptions, Request, Response } from 'express';
import { getAuthCookieName } from '../middleware/auth.middleware.js';
import { defaultAuthService, type AuthServiceLike } from '../services/auth.service.js';
import { UnauthorizedError } from '../utils/appError.js';
import { parseDurationToMs } from '../utils/duration.js';
import type { LoginInput, RegisterInput } from '../validators/auth.validator.js';

export interface AuthControllerOptions {
  authService?: AuthServiceLike;
  cookieName?: string;
  jwtExpiresIn?: string;
  nodeEnv?: string;
}

export function buildAuthCookieOptions(isProduction: boolean): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/',
  };
}

function getBaseCookieOptions(nodeEnv?: string): CookieOptions {
  const isProduction = (nodeEnv ?? process.env.NODE_ENV) === 'production';
  return buildAuthCookieOptions(isProduction);
}

function resolveCookieMaxAgeMs(jwtExpiresIn?: string): number {
  const configured = jwtExpiresIn ?? process.env.JWT_EXPIRES_IN?.trim() ?? '24h';
  const durationMs = parseDurationToMs(configured);
  if (durationMs === null) {
    throw new Error(`Invalid JWT_EXPIRES_IN configuration for cookie maxAge: "${configured}"`);
  }
  return durationMs;
}

export function createAuthController(options: AuthControllerOptions = {}) {
  const authService = options.authService ?? defaultAuthService;
  const cookieName = getAuthCookieName(options.cookieName);
  const cookieMaxAgeMs = resolveCookieMaxAgeMs(options.jwtExpiresIn);

  return {
    async register(req: Request, res: Response): Promise<void> {
      const { user, token } = await authService.register(req.body as RegisterInput);
      res.cookie(cookieName, token, {
        ...getBaseCookieOptions(options.nodeEnv),
        maxAge: cookieMaxAgeMs,
      });
      res.status(201).json({
        success: true,
        data: { user },
      });
    },

    async login(req: Request, res: Response): Promise<void> {
      const { user, token } = await authService.login(req.body as LoginInput);
      res.cookie(cookieName, token, {
        ...getBaseCookieOptions(options.nodeEnv),
        maxAge: cookieMaxAgeMs,
      });
      res.status(200).json({
        success: true,
        data: { user },
      });
    },

    async logout(_req: Request, res: Response): Promise<void> {
      res.clearCookie(cookieName, getBaseCookieOptions(options.nodeEnv));
      res.status(200).json({
        success: true,
        data: { message: 'Logged out successfully.' },
      });
    },

    async me(req: Request, res: Response): Promise<void> {
      if (!req.user?.id) {
        throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
      }

      const user = await authService.getCurrentUserById(req.user.id);
      res.status(200).json({
        success: true,
        data: { user },
      });
    },
  };
}
