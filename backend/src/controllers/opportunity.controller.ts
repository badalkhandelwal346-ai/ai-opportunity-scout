import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  createOpportunityDiscoveryService,
  type OpportunityDiscoveryServiceLike,
} from '../services/opportunity.service.js';
import { UnauthorizedError } from '../utils/appError.js';
import type {
  DiscoverOpportunitiesQuery,
  OpportunityIdParam,
} from '../validators/opportunity.validator.js';

export interface CreateOpportunityControllerOptions {
  db?: PrismaClient;
  opportunityService?: OpportunityDiscoveryServiceLike;
}

function getAuthenticatedUserId(req: Request): string {
  const userId = req.user?.id?.trim();
  if (!userId) {
    throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
  }
  return userId;
}

export function createOpportunityController(
  options: CreateOpportunityControllerOptions = {},
) {
  const db = options.db ?? prisma;
  const service =
    options.opportunityService ?? createOpportunityDiscoveryService(db);

  return {
    listOpportunities: async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const query = (res.locals.validatedQuery ??
          req.query) as DiscoverOpportunitiesQuery;
        const result = await service.listOpportunitiesForUser(userId, query);
        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        next(error);
      }
    },

    getOpportunity: async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const params = (res.locals.validatedParams ??
          req.params) as OpportunityIdParam;
        const result = await service.getOpportunityDetailForUser(
          userId,
          params.opportunityId,
        );
        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        next(error);
      }
    },
  };
}
