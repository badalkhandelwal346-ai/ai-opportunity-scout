import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import {
  createProfileController,
  type ProfileServiceLike,
} from '../controllers/profile.controller.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import { uploadCvMiddleware } from '../middleware/upload.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { createProfileService } from '../services/profile.service.js';
import {
  updateProfilePreferencesSchema,
  updateProfileSchema,
} from '../validators/profile.validator.js';

export interface CreateProfileRouterOptions {
  db?: PrismaClient;
  profileService?: ProfileServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  cvUploadRateLimiter?: RequestHandler;
  preferencesRateLimiter?: RequestHandler;
}

export function createProfilePreferencesRateLimiter(maxRequests = 60): RequestHandler {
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
          message: 'Too many preference update requests. Please try again later.',
        },
      });
    },
  });
}

export function createCvUploadRateLimiter(maxRequests = 15): RequestHandler {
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
          message: 'Too many CV upload attempts. Please try again later.',
        },
      });
    },
  });
}

export function createProfileRouter(
  options: CreateProfileRouterOptions = {},
): Router {
  const router = Router();
  const profileService =
    options.profileService ?? (options.db ? createProfileService(options.db) : undefined);
  const controller = createProfileController(profileService);
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const cvUploadLimiter = options.cvUploadRateLimiter ?? createCvUploadRateLimiter();
  const preferencesLimiter =
    options.preferencesRateLimiter ?? createProfilePreferencesRateLimiter();

  router.use(requireAuthMiddleware);

  router.post('/cv', cvUploadLimiter, uploadCvMiddleware, controller.uploadCv);
  router.get('/', controller.getProfile);
  router.patch('/', validateBody(updateProfileSchema), controller.updateProfile);
  router.patch(
    '/preferences',
    preferencesLimiter,
    validateBody(updateProfilePreferencesSchema),
    controller.updatePreferences,
  );
  router.get('/skills', controller.getSkills);

  return router;
}
