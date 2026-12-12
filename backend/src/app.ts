import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type { ProfileServiceLike } from './controllers/profile.controller.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createProfileRouter } from './routes/profile.routes.js';
import type { AuthServiceLike } from './services/auth.service.js';

export interface CreateAppOptions {
  frontendUrl?: string;
  profileService?: ProfileServiceLike;
  authService?: AuthServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  authRateLimiter?: RequestHandler;
  cvUploadRateLimiter?: RequestHandler;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const allowedOrigin = options.frontendUrl ?? process.env.FRONTEND_URL ?? 'http://localhost:3000';

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: allowedOrigin,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/v1/health', (_req, res) => {
    res.status(200).json({
      success: true,
      data: {
        status: 'ok',
        service: 'ai-opportunity-scout-backend',
      },
    });
  });

  app.use(
    '/api/v1/auth',
    createAuthRouter({
      authService: options.authService,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      rateLimiter: options.authRateLimiter,
    }),
  );
  app.use(
    '/api/v1/profile',
    createProfileRouter({
      profileService: options.profileService,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      cvUploadRateLimiter: options.cvUploadRateLimiter,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
