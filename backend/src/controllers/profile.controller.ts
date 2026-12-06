import type { Request, Response } from 'express';
import { BadRequestError } from '../utils/appError.js';
import * as defaultProfileService from '../services/profile.service.js';
import type { UpdateProfileInput } from '../validators/profile.validator.js';

export interface ProfileServiceLike {
  processUploadedCv: typeof defaultProfileService.processUploadedCv;
  getCurrentProfile: typeof defaultProfileService.getCurrentProfile;
  updateCurrentProfile: typeof defaultProfileService.updateCurrentProfile;
  getCurrentProfileSkills: typeof defaultProfileService.getCurrentProfileSkills;
}

export function createProfileController(
  profileService: ProfileServiceLike = defaultProfileService,
) {
  return {
    async uploadCv(req: Request, res: Response): Promise<void> {
      if (!req.file) {
        throw new BadRequestError('No CV file uploaded.', 'MISSING_FILE');
      }

      const profile = await profileService.processUploadedCv(req.file.buffer);
      res.status(201).json({
        success: true,
        data: profile,
      });
    },

    async getProfile(_req: Request, res: Response): Promise<void> {
      const profile = await profileService.getCurrentProfile();
      res.status(200).json({
        success: true,
        data: profile,
      });
    },

    async updateProfile(req: Request, res: Response): Promise<void> {
      const profile = await profileService.updateCurrentProfile(
        req.body as UpdateProfileInput,
      );
      res.status(200).json({
        success: true,
        data: profile,
      });
    },

    async getSkills(_req: Request, res: Response): Promise<void> {
      const skills = await profileService.getCurrentProfileSkills();
      res.status(200).json({
        success: true,
        data: { skills },
      });
    },
  };
}
