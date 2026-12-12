import type { CookieOptions, Request, Response } from 'express';
import { getAuthCookieName } from '../middleware/auth.middleware.js';
import { defaultAuthService, type AuthServiceLike } from '../services/auth.service.js';
import { UnauthorizedError } from '../utils/appError.js';
import type { LoginInput, RegisterInput } from '../validators/auth.validator.js';

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export interface AuthControllerOptions {
  authService?: AuthServiceLike;
  cookieName?: string;
}

function getBaseCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
  };
}

export function createAuthController(options: AuthControllerOptions = {}) {
  const authService = options.authService ?? defaultAuthService;
  const cookieName = getAuthCookieName(options.cookieName);

  return {
    async register(req: Request, res: Response): Promise<void> {
      const { user, token } = await authService.register(req.body as RegisterInput);
      res.cookie(cookieName, token, {
        ...getBaseCookieOptions(),
        maxAge: TWENTY_FOUR_HOURS_MS,
      });
      res.status(201).json({
        success: true,
        data: { user },
      });
    },

    async login(req: Request, res: Response): Promise<void> {
      const { user, token } = await authService.login(req.body as LoginInput);
      res.cookie(cookieName, token, {
        ...getBaseCookieOptions(),
        maxAge: TWENTY_FOUR_HOURS_MS,
      });
      res.status(200).json({
        success: true,
        data: { user },
      });
    },

    async logout(_req: Request, res: Response): Promise<void> {
      res.clearCookie(cookieName, getBaseCookieOptions());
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
