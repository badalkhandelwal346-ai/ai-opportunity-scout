import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import type {
  IngestionObservabilityServiceLike,
  IngestionRunServiceLike,
} from './controllers/ingestionAdmin.controller.js';
import type { ProfileServiceLike } from './controllers/profile.controller.js';
import type { PrismaClient } from './generated/prisma/client.js';
import type { SourceIngestionOrchestrator } from './ingestion/orchestrator.js';
import type { ShutdownCoordinator } from './config/shutdownCoordinator.js';
import {
  assertSameSiteDeploymentCompatibility,
  resolveTrustedProxyHops,
  validateOriginUrl,
} from './config/securityConfig.js';
import { createCsrfOriginProtection } from './middleware/csrf.middleware.js';
import { errorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createIngestionAdminRouter } from './routes/ingestionAdmin.routes.js';
import { createProfileRouter } from './routes/profile.routes.js';
import type { AuthServiceLike } from './services/auth.service.js';

export interface CreateAppOptions {
  frontendUrl?: string;
  publicBackendUrl?: string;
  nodeEnv?: string;
  trustedProxyHops?: number | string;
  db?: PrismaClient;
  adminEmails?: readonly string[];
  profileService?: ProfileServiceLike;
  authService?: AuthServiceLike;
  ingestionObservabilityService?: IngestionObservabilityServiceLike;
  ingestionRunService?: IngestionRunServiceLike;
  ingestionOrchestrator?: SourceIngestionOrchestrator;
  jwtSecret?: string;
  jwtExpiresIn?: string;
  cookieName?: string;
  authRateLimiter?: RequestHandler;
  registerRateLimiter?: RequestHandler;
  loginRateLimiter?: RequestHandler;
  cvUploadRateLimiter?: RequestHandler;
  adminRetryRateLimiter?: RequestHandler;
  shutdownCoordinator?: ShutdownCoordinator;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const effectiveNodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const isProduction = effectiveNodeEnv === 'production';

  const allowedOrigin = validateOriginUrl(
    options.frontendUrl ?? process.env.FRONTEND_URL ?? 'http://localhost:3000',
    {
      name: 'FRONTEND_URL',
      requireHttps: isProduction,
    },
  );

  const rawBackendUrl = options.publicBackendUrl ?? process.env.PUBLIC_BACKEND_URL;
  if (rawBackendUrl !== undefined) {
    const backendOrigin = validateOriginUrl(rawBackendUrl, {
      name: 'PUBLIC_BACKEND_URL',
      requireHttps: isProduction,
    });
    assertSameSiteDeploymentCompatibility(allowedOrigin, backendOrigin);
  }

  const trustedProxyHops = resolveTrustedProxyHops(
    options.trustedProxyHops ?? process.env.TRUSTED_PROXY_HOPS,
  );
  app.set('trust proxy', trustedProxyHops > 0 ? trustedProxyHops : false);

  app.disable('x-powered-by');
  app.use(helmet());
  app.use(
    cors({
      origin: (requestOrigin, callback) => {
        if (!requestOrigin) {
          callback(null, false);
          return;
        }
        callback(null, requestOrigin === allowedOrigin ? allowedOrigin : false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
      allowedHeaders: ['Content-Type'],
    }),
  );
  app.use((_req, res, next) => {
    if (options.shutdownCoordinator?.isShuttingDown()) {
      res.setHeader('Connection', 'close');
      res.status(503).json({
        success: false,
        error: {
          code: 'SERVER_SHUTTING_DOWN',
          message: 'Server is shutting down and not accepting new requests.',
        },
      });
      return;
    }
    next();
  });
  app.use(cookieParser());
  app.use(
    createCsrfOriginProtection({
      allowedOrigin,
      cookieName: options.cookieName,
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

  app.use(
    '/api/v1/auth',
    createAuthRouter({
      db: options.db,
      authService: options.authService,
      jwtSecret: options.jwtSecret,
      jwtExpiresIn: options.jwtExpiresIn,
      cookieName: options.cookieName,
      nodeEnv: effectiveNodeEnv,
      rateLimiter: options.authRateLimiter,
      registerRateLimiter: options.registerRateLimiter,
      loginRateLimiter: options.loginRateLimiter,
    }),
  );
  app.use(
    '/api/v1/profile',
    createProfileRouter({
      db: options.db,
      profileService: options.profileService,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      cvUploadRateLimiter: options.cvUploadRateLimiter,
    }),
  );
  app.use(
    '/api/v1/admin/ingestion',
    createIngestionAdminRouter({
      db: options.db,
      adminEmails: options.adminEmails,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      observabilityService: options.ingestionObservabilityService,
      runService: options.ingestionRunService,
      orchestrator: options.ingestionOrchestrator,
      retryRateLimiter: options.adminRetryRateLimiter,
      shutdownCoordinator: options.shutdownCoordinator,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
