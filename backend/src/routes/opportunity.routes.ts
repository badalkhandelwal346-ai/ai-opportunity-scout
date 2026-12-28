import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { createOpportunityController } from '../controllers/opportunity.controller.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { createRequireAuth } from '../middleware/auth.middleware.js';
import {
  validateParams,
  validateQuery,
} from '../middleware/validate.middleware.js';
import type { OpportunityDiscoveryServiceLike } from '../services/opportunity.service.js';
import {
  discoverOpportunitiesQuerySchema,
  opportunityIdParamSchema,
} from '../validators/opportunity.validator.js';

export interface CreateOpportunityRouterOptions {
  db?: PrismaClient;
  opportunityService?: OpportunityDiscoveryServiceLike;
  jwtSecret?: string;
  cookieName?: string;
  readRateLimiter?: RequestHandler;
}

export function createOpportunityReadRateLimiter(maxRequests = 180): RequestHandler {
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
          message: 'Too many opportunity requests. Please try again later.',
        },
      });
    },
  });
}

export function createOpportunityRouter(
  options: CreateOpportunityRouterOptions = {},
): Router {
  const router = Router();
  const requireAuthMiddleware = createRequireAuth({
    jwtSecret: options.jwtSecret,
    cookieName: options.cookieName,
  });
  const controller = createOpportunityController({
    db: options.db,
    opportunityService: options.opportunityService,
  });
  const readLimiter = options.readRateLimiter ?? createOpportunityReadRateLimiter();

  router.use(requireAuthMiddleware);

  router.get(
    '/',
    readLimiter,
    validateQuery(discoverOpportunitiesQuerySchema),
    controller.listOpportunities,
  );
  router.get(
    '/:opportunityId',
    readLimiter,
    validateParams(opportunityIdParamSchema),
    controller.getOpportunity,
  );

  return router;
}
