import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import type { ProfileServiceLike } from './controllers/profile.controller.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createProfileRouter } from './routes/profile.routes.js';

export interface CreateAppOptions {
  frontendUrl?: string;
  profileService?: ProfileServiceLike;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const allowedOrigin = options.frontendUrl ?? process.env.FRONTEND_URL ?? 'http://localhost:3000';

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: allowedOrigin,
      methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type'],
    }),
  );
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

  app.use('/api/v1/profile', createProfileRouter(options.profileService));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
