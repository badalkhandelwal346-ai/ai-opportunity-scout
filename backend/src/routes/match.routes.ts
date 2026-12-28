import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import type { ShutdownCoordinator } from '../config/shutdownCoordinator.js';
import { createMatchController } from '../controllers/match.controller.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../middleware/validate.middleware.js';
import type { MatchServiceLike } from '../services/match.service.js';
import {
  listMatchesQuerySchema,
  matchOpportunityIdParamSchema,
  recomputeBatchMatchesBodySchema,
  recomputeMatchBodySchema,
} from '../validators/match.validator.js';

export interface CreateMatchRouterOptions {
  db?: PrismaClient;
  matchService?: MatchServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  recomputeRateLimiter?: RequestHandler;
  batchRecomputeRateLimiter?: RequestHandler;
  shutdownCoordinator?: ShutdownCoordinator;
}

export function createMatchRateLimiter(
  maxRequests = 30,
  message = 'Too many match recomputation requests. Please try again later.',
): RequestHandler {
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
          message,
        },
      });
    },
  });
}

export function createMatchRouter(options: CreateMatchRouterOptions = {}): Router {
  const router = Router();
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const controller = createMatchController({
    db: options.db,
    matchService: options.matchService,
    shutdownCoordinator: options.shutdownCoordinator,
  });

  const singleRecomputeLimiter =
    options.recomputeRateLimiter ??
    createMatchRateLimiter(
      30,
      'Too many match recomputation requests. Please try again later.',
    );
  const batchRecomputeLimiter =
    options.batchRecomputeRateLimiter ??
    createMatchRateLimiter(
      10,
      'Too many batch match recomputation requests. Please try again later.',
    );

  router.use(requireAuthMiddleware);

  router.get('/', validateQuery(listMatchesQuerySchema), controller.listMatches);
  router.get('/status', controller.getStatus);

  router.post(
    '/recompute',
    batchRecomputeLimiter,
    validateBody(recomputeBatchMatchesBodySchema, { defaultEmptyObject: true }),
    controller.recomputeBatch,
  );

  router.get(
    '/:opportunityId',
    validateParams(matchOpportunityIdParamSchema),
    controller.getMatch,
  );

  router.post(
    '/:opportunityId/recompute',
    singleRecomputeLimiter,
    validateParams(matchOpportunityIdParamSchema),
    validateBody(recomputeMatchBodySchema, { defaultEmptyObject: true }),
    controller.recomputeMatch,
  );

  return router;
}
