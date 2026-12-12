import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { createAuthController } from '../controllers/auth.controller.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import type { AuthServiceLike } from '../services/auth.service.js';
import { loginSchema, registerSchema } from '../validators/auth.validator.js';

export interface CreateAuthRouterOptions {
  authService?: AuthServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  rateLimiter?: RequestHandler;
}

export function createAuthRateLimiter(maxRequests = 20): RequestHandler {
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
          message: 'Too many authentication attempts. Please try again later.',
        },
      });
    },
  });
}

export function createAuthRouter(options: CreateAuthRouterOptions = {}): Router {
  const router = Router();
  const controller = createAuthController({
    authService: options.authService,
    cookieName: options.cookieName,
  });
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const authLimiter = options.rateLimiter ?? createAuthRateLimiter();

  router.post('/register', authLimiter, validateBody(registerSchema), controller.register);
  router.post('/login', authLimiter, validateBody(loginSchema), controller.login);
  router.post('/logout', controller.logout);
  router.get('/me', requireAuthMiddleware, controller.me);

  return router;
}
