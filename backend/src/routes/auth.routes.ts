import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { createAuthController } from '../controllers/auth.controller.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { createAuthService, type AuthServiceLike } from '../services/auth.service.js';
import { loginSchema, registerSchema } from '../validators/auth.validator.js';

export interface CreateAuthRouterOptions {
  db?: PrismaClient;
  authService?: AuthServiceLike;
  jwtSecret?: string;
  jwtExpiresIn?: string;
  cookieName?: string;
  nodeEnv?: string;
  rateLimiter?: RequestHandler;
  registerRateLimiter?: RequestHandler;
  loginRateLimiter?: RequestHandler;
}

export function createAuthRateLimiter(
  maxRequests = 20,
  message = 'Too many authentication attempts. Please try again later.',
): RequestHandler {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: maxRequests,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({
        success: false,
        error: {
          code: 'TOO_MANY_REQUESTS',
          message,
        },
      });
    },
  });
}

export function createAuthRouter(options: CreateAuthRouterOptions = {}): Router {
  const router = Router();
  const authService =
    options.authService ??
    (options.db
      ? createAuthService(options.db, {
          secret: options.jwtSecret,
          expiresIn: options.jwtExpiresIn,
        })
      : undefined);
  const controller = createAuthController({
    authService,
    cookieName: options.cookieName,
    jwtExpiresIn: options.jwtExpiresIn,
    nodeEnv: options.nodeEnv,
  });
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });

  // Independent limiter instances so traffic on /login never consumes /register quota or vice versa.
  const registerLimiter =
    options.registerRateLimiter ??
    options.rateLimiter ??
    createAuthRateLimiter(20, 'Too many registration attempts. Please try again later.');
  const loginLimiter =
    options.loginRateLimiter ??
    options.rateLimiter ??
    createAuthRateLimiter(20, 'Too many login attempts. Please try again later.');

  router.post('/register', registerLimiter, validateBody(registerSchema), controller.register);
  router.post('/login', loginLimiter, validateBody(loginSchema), controller.login);
  router.post('/logout', controller.logout);
  router.get('/me', requireAuthMiddleware, controller.me);

  return router;
}
