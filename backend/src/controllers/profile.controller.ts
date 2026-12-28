import type { Request, Response } from 'express';
import { BadRequestError, UnauthorizedError } from '../utils/appError.js';
import * as defaultProfileService from '../services/profile.service.js';
import type {
  UpdateProfileInput,
  UpdateProfilePreferencesInput,
} from '../validators/profile.validator.js';

export interface ProfileServiceLike {
  processUploadedCv: typeof defaultProfileService.processUploadedCv;
  getCurrentProfile: typeof defaultProfileService.getCurrentProfile;
  updateCurrentProfile: typeof defaultProfileService.updateCurrentProfile;
  getCurrentProfileSkills: typeof defaultProfileService.getCurrentProfileSkills;
  updateCurrentProfilePreferences: typeof defaultProfileService.updateCurrentProfilePreferences;
}

function getAuthenticatedUserId(req: Request): string {
  const userId = req.user?.id?.trim();
  if (!userId) {
    throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
  }
  return userId;
}

export function createProfileController(
  profileService: ProfileServiceLike = defaultProfileService,
) {
  return {
    async uploadCv(req: Request, res: Response): Promise<void> {
      const userId = getAuthenticatedUserId(req);
      if (!req.file) {
        throw new BadRequestError('No CV file uploaded.', 'MISSING_FILE');
      }

      const profile = await profileService.processUploadedCv(userId, req.file.buffer);
      res.status(201).json({
        success: true,
        data: profile,
      });
    },

    async getProfile(req: Request, res: Response): Promise<void> {
      const userId = getAuthenticatedUserId(req);
      const profile = await profileService.getCurrentProfile(userId);
      res.status(200).json({
        success: true,
        data: profile,
      });
    },

    async updateProfile(req: Request, res: Response): Promise<void> {
      const userId = getAuthenticatedUserId(req);
      const profile = await profileService.updateCurrentProfile(
        userId,
        req.body as UpdateProfileInput,
      );
      res.status(200).json({
        success: true,
        data: profile,
      });
    },

    async getSkills(req: Request, res: Response): Promise<void> {
      const userId = getAuthenticatedUserId(req);
      const skills = await profileService.getCurrentProfileSkills(userId);
      res.status(200).json({
        success: true,
        data: { skills },
      });
    },

    async updatePreferences(req: Request, res: Response): Promise<void> {
      const userId = getAuthenticatedUserId(req);
      const result = await profileService.updateCurrentProfilePreferences(
        userId,
        req.body as UpdateProfilePreferencesInput,
      );
      res.status(200).json({
        success: true,
        data: result,
      });
    },
  };
}
