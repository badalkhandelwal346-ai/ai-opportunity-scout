import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import type { StructuredLogger } from '../config/logger.js';
import {
  createIngestionAdminController,
  type IngestionObservabilityServiceLike,
  type IngestionRunServiceLike,
} from '../controllers/ingestionAdmin.controller.js';
import type { ShutdownCoordinator } from '../config/shutdownCoordinator.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { SourceIngestionOrchestrator } from '../ingestion/orchestrator.js';
import { createRequireAdmin } from '../middleware/admin.middleware.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../middleware/validate.middleware.js';
import {
  listSourceIngestionRunsQuerySchema,
  recoverSourceIngestionInputSchema,
  retrySourceIngestionInputSchema,
  sourceHealthOverviewQuerySchema,
  sourceHealthQuerySchema,
  sourceIdParamSchema,
  sourceRecoveryQuerySchema,
  sourceRunIdParamsSchema,
  staleRunsQuerySchema,
} from '../validators/opportunity.validator.js';

export interface CreateIngestionAdminRouterOptions {
  db?: PrismaClient;
  adminEmails?: readonly string[];
  jwtSecret?: string;
  cookieName?: string;
  observabilityService?: IngestionObservabilityServiceLike;
  runService?: IngestionRunServiceLike;
  orchestrator?: SourceIngestionOrchestrator;
  retryRateLimiter?: RequestHandler;
  shutdownCoordinator?: ShutdownCoordinator;
  logger?: StructuredLogger;
}

export function createAdminRetryRateLimiter(maxRequests = 30): RequestHandler {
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
          message: 'Too many manual ingestion retry attempts. Please try again later.',
        },
      });
    },
  });
}

export function createIngestionAdminRouter(
  options: CreateIngestionAdminRouterOptions = {},
): Router {
  const router = Router();
  const controller = createIngestionAdminController({
    db: options.db,
    observabilityService: options.observabilityService,
    runService: options.runService,
    orchestrator: options.orchestrator,
    shutdownCoordinator: options.shutdownCoordinator,
    logger: options.logger,
  });
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const requireAdminMiddleware = createRequireAdmin({
    db: options.db,
    adminEmails: options.adminEmails,
  });
  const retryLimiter = options.retryRateLimiter ?? createAdminRetryRateLimiter();

  router.use(requireAuthMiddleware, requireAdminMiddleware);

  router.get(
    '/sources',
    validateQuery(sourceHealthOverviewQuerySchema),
    controller.listSourcesHealth,
  );
  router.get(
    '/sources/:sourceId/health',
    validateParams(sourceIdParamSchema),
    validateQuery(sourceHealthQuerySchema),
    controller.getSourceHealth,
  );
  router.get(
    '/sources/:sourceId/runs',
    validateParams(sourceIdParamSchema),
    validateQuery(listSourceIngestionRunsQuerySchema),
    controller.listSourceRuns,
  );
  router.get(
    '/sources/:sourceId/runs/:runId',
    validateParams(sourceRunIdParamsSchema),
    controller.getSourceRun,
  );
  router.get(
    '/stale-runs',
    validateQuery(staleRunsQuerySchema),
    controller.listStaleRuns,
  );
  router.post(
    '/sources/:sourceId/retry',
    retryLimiter,
    validateParams(sourceIdParamSchema),
    validateBody(retrySourceIngestionInputSchema, { defaultEmptyObject: true }),
    controller.retrySource,
  );
  router.get(
    '/sources/:sourceId/recovery',
    validateParams(sourceIdParamSchema),
    validateQuery(sourceRecoveryQuerySchema),
    controller.inspectSourceRecovery,
  );
  router.post(
    '/sources/:sourceId/recover',
    retryLimiter,
    validateParams(sourceIdParamSchema),
    validateBody(recoverSourceIngestionInputSchema, { defaultEmptyObject: true }),
    controller.recoverSource,
  );

  return router;
}
