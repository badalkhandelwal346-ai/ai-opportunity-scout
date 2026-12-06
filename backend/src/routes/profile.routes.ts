import { Router } from 'express';
import {
  createProfileController,
  type ProfileServiceLike,
} from '../controllers/profile.controller.js';
import { uploadCvMiddleware } from '../middleware/upload.middleware.js';
import { validateBody } from '../middleware/validate.middleware.js';
import { updateProfileSchema } from '../validators/profile.validator.js';

export function createProfileRouter(profileService?: ProfileServiceLike): Router {
  const router = Router();
  const controller = createProfileController(profileService);

  router.post('/cv', uploadCvMiddleware, controller.uploadCv);
  router.get('/', controller.getProfile);
  router.patch('/', validateBody(updateProfileSchema), controller.updateProfile);
  router.get('/skills', controller.getSkills);

  return router;
}
