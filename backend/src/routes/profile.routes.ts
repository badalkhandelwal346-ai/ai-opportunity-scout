import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import {
  createProfileController,
  type ProfileServiceLike,
} from '../controllers/profile.controller.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import { uploadCvMiddleware } from '../middleware/upload.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { updateProfileSchema } from '../validators/profile.validator.js';

export interface CreateProfileRouterOptions {
  profileService?: ProfileServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  cvUploadRateLimiter?: RequestHandler;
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
  const controller = createProfileController(options.profileService);
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const cvUploadLimiter = options.cvUploadRateLimiter ?? createCvUploadRateLimiter();

  router.use(requireAuthMiddleware);

  router.post('/cv', cvUploadLimiter, uploadCvMiddleware, controller.uploadCv);
  router.get('/', controller.getProfile);
  router.patch('/', validateBody(updateProfileSchema), controller.updateProfile);
  router.get('/skills', controller.getSkills);

  return router;
}
