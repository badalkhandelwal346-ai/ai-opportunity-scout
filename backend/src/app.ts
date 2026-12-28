import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import helmet from 'helmet';
import {
  defaultApiLogger,
  type StructuredLogger,
} from './config/logger.js';
import { defaultMetrics, type MetricsRecorder } from './config/metrics.js';
import { prisma as defaultPrisma } from './config/prisma.js';
import type { ShutdownCoordinator } from './config/shutdownCoordinator.js';
import {
  assertSameSiteDeploymentCompatibility,
  resolveTrustedProxyHops,
  validateOriginUrl,
} from './config/securityConfig.js';
import type {
  IngestionObservabilityServiceLike,
  IngestionRunServiceLike,
} from './controllers/ingestionAdmin.controller.js';
import type { ProfileServiceLike } from './controllers/profile.controller.js';
import type { PrismaClient } from './generated/prisma/client.js';
import type { SourceIngestionOrchestrator } from './ingestion/orchestrator.js';
import { createCsrfOriginProtection } from './middleware/csrf.middleware.js';
import { createErrorHandler, notFoundHandler } from './middleware/error.middleware.js';
import { createRequestContextMiddleware } from './middleware/requestContext.middleware.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createIngestionAdminRouter } from './routes/ingestionAdmin.routes.js';
import { createMatchRouter } from './routes/match.routes.js';
import { createOpportunityRouter } from './routes/opportunity.routes.js';
import { createProfileRouter } from './routes/profile.routes.js';
import type { AuthServiceLike } from './services/auth.service.js';
import type { MatchServiceLike } from './services/match.service.js';
import type { OpportunityDiscoveryServiceLike } from './services/opportunity.service.js';
import { serializeSafeError } from './utils/redaction.js';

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
  matchService?: MatchServiceLike;
  opportunityService?: OpportunityDiscoveryServiceLike;
  jwtSecret?: string;
  jwtExpiresIn?: string;
  cookieName?: string;
  authRateLimiter?: RequestHandler;
  registerRateLimiter?: RequestHandler;
  loginRateLimiter?: RequestHandler;
  cvUploadRateLimiter?: RequestHandler;
  profilePreferencesRateLimiter?: RequestHandler;
  opportunityReadRateLimiter?: RequestHandler;
  matchRecomputeRateLimiter?: RequestHandler;
  matchBatchRecomputeRateLimiter?: RequestHandler;
  adminRetryRateLimiter?: RequestHandler;
  shutdownCoordinator?: ShutdownCoordinator;
  logger?: StructuredLogger;
  metrics?: MetricsRecorder;
  readinessTimeoutMs?: number;
}

const DEFAULT_READINESS_TIMEOUT_MS = 3_000;

interface DatabaseReadinessOutcome {
  ready: boolean;
  code?: 'DATABASE_UNAVAILABLE' | 'READINESS_CHECK_TIMEOUT';
  message?: string;
}

function parseReadinessTimeoutMs(explicitTimeoutMs?: number): number {
  if (explicitTimeoutMs !== undefined) {
    return Math.max(50, Math.min(30_000, explicitTimeoutMs));
  }
  const raw = process.env.READY_CHECK_TIMEOUT_MS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= 100 && parsed <= 30_000) {
      return parsed;
    }
  }
  return DEFAULT_READINESS_TIMEOUT_MS;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const logger = options.logger ?? defaultApiLogger;
  const metrics = options.metrics ?? defaultMetrics;
  const readinessTimeoutMs = parseReadinessTimeoutMs(options.readinessTimeoutMs);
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
  app.use(createRequestContextMiddleware({ logger, metrics }));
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
      allowedHeaders: ['Content-Type', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id'],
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

  // Liveness endpoint: confirms the Node.js HTTP process is responsive (does not query DB).
  app.get('/api/v1/health', (_req, res) => {
    res.status(200).json({
      success: true,
      data: {
        status: 'ok',
        service: 'ai-opportunity-scout-backend',
      },
    });
  });

  // Maintain at most ONE unresolved PostgreSQL SELECT 1 probe across concurrent and repeated
  // requests. Timeout bounds the HTTP response without claiming query cancellation; until the
  // underlying driver promise settles, subsequent probes reuse it instead of piling up queries.
  let activeDatabaseQuery: Promise<DatabaseReadinessOutcome> | null = null;
  let activeQueryTimedOut = false;

  const getOrStartDatabaseQuery = (): Promise<DatabaseReadinessOutcome> => {
    if (activeDatabaseQuery) {
      return activeDatabaseQuery;
    }

    const readyDb = options.db ?? defaultPrisma;
    activeQueryTimedOut = false;

    const underlyingQuery = Promise.resolve()
      .then(() => readyDb.$queryRaw`SELECT 1`)
      .then(
        () => ({ ready: true }) satisfies DatabaseReadinessOutcome,
        (err: unknown) => {
          if (!activeQueryTimedOut) {
            logger.warn('http.readiness.database_unavailable', {
              error: serializeSafeError(err, { includeStack: false }),
            });
          } else {
            logger.debug('http.readiness.late_database_error', {
              error: serializeSafeError(err, { includeStack: false }),
            });
          }
          return {
            ready: false,
            code: 'DATABASE_UNAVAILABLE' as const,
            message: 'Database readiness check failed.',
          } satisfies DatabaseReadinessOutcome;
        },
      )
      .finally(() => {
        if (activeDatabaseQuery === underlyingQuery) {
          activeDatabaseQuery = null;
          activeQueryTimedOut = false;
        }
      });

    activeDatabaseQuery = underlyingQuery;
    return underlyingQuery;
  };

  const runBoundedReadinessProbe = (): Promise<DatabaseReadinessOutcome> => {
    const queryPromise = getOrStartDatabaseQuery();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const timeoutPromise = new Promise<DatabaseReadinessOutcome>((resolve) => {
      timer = setTimeout(() => {
        activeQueryTimedOut = true;
        logger.warn('http.readiness.database_timeout', {
          timeoutMs: readinessTimeoutMs,
        });
        resolve({
          ready: false,
          code: 'READINESS_CHECK_TIMEOUT',
          message: 'Database readiness check timed out.',
        });
      }, readinessTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
    });

    return Promise.race([queryPromise, timeoutPromise]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });
  };

  // Readiness endpoint: verifies live PostgreSQL connectivity via a bounded SELECT 1 probe.
  app.get('/api/v1/ready', async (_req, res) => {
    const result = await runBoundedReadinessProbe();
    metrics.recordReadinessCheck(result);
    if (result.ready) {
      res.status(200).json({
        success: true,
        data: {
          status: 'ready',
          service: 'ai-opportunity-scout-backend',
          checks: {
            database: 'up',
          },
        },
      });
      return;
    }

    res.status(503).json({
      success: false,
      error: {
        code: result.code ?? 'DATABASE_UNAVAILABLE',
        message: result.message ?? 'Database readiness check failed.',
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
      preferencesRateLimiter: options.profilePreferencesRateLimiter,
    }),
  );
  app.use(
    '/api/v1/opportunities',
    createOpportunityRouter({
      db: options.db,
      opportunityService: options.opportunityService,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      readRateLimiter: options.opportunityReadRateLimiter,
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
      logger,
    }),
  );

  app.use(
    '/api/v1/matches',
    createMatchRouter({
      db: options.db,
      matchService: options.matchService,
      jwtSecret: options.jwtSecret,
      cookieName: options.cookieName,
      recomputeRateLimiter: options.matchRecomputeRateLimiter,
      batchRecomputeRateLimiter: options.matchBatchRecomputeRateLimiter,
      shutdownCoordinator: options.shutdownCoordinator,
    }),
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler({ logger }));

  return app;
}
