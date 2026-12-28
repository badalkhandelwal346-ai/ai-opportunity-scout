import type { NextFunction, Request, Response } from 'express';
import { ProviderBudgetCoordinator } from '../ai/providerBudgetCoordinator.js';
import { prisma } from '../config/prisma.js';
import type { ShutdownCoordinator } from '../config/shutdownCoordinator.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  createMatchService,
  type MatchServiceLike,
} from '../services/match.service.js';
import { UnauthorizedError } from '../utils/appError.js';
import type {
  ListMatchesQuery,
  MatchOpportunityIdParam,
  RecomputeBatchMatchesBody,
  RecomputeMatchBody,
} from '../validators/match.validator.js';

export interface CreateMatchControllerOptions {
  db?: PrismaClient;
  matchService?: MatchServiceLike;
  providerBudgetCoordinator?: ProviderBudgetCoordinator | null;
  shutdownCoordinator?: ShutdownCoordinator;
}

function getAuthenticatedUserId(req: Request): string {
  const userId = req.user?.id?.trim();
  if (!userId) {
    throw new UnauthorizedError('Authentication is required.', 'UNAUTHORIZED');
  }
  return userId;
}

export function createMatchController(options: CreateMatchControllerOptions = {}) {
  const db = options.db ?? prisma;
  const service =
    options.matchService ??
    createMatchService(db, {
      providerBudgetCoordinator:
        options.providerBudgetCoordinator !== undefined
          ? options.providerBudgetCoordinator
          : new ProviderBudgetCoordinator(db),
    });
  const shutdownCoordinator = options.shutdownCoordinator;

  return {
    getStatus: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const status = await service.getUserMatchingStatus(userId);
        res.status(200).json({
          success: true,
          data: status,
        });
      } catch (error) {
        next(error);
      }
    },

    listMatches: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const query = (res.locals.validatedQuery ?? req.query) as ListMatchesQuery;
        const result = await service.listUserMatches(userId, query);
        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        next(error);
      }
    },

    getMatch: async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const params = (res.locals.validatedParams ?? req.params) as MatchOpportunityIdParam;
        const match = await service.getUserMatchForOpportunity(userId, params.opportunityId);
        res.status(200).json({
          success: true,
          data: match,
        });
      } catch (error) {
        next(error);
      }
    },

    recomputeMatch: async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const params = (res.locals.validatedParams ?? req.params) as MatchOpportunityIdParam;
        const body = req.body as RecomputeMatchBody;

        const runRecompute = (signal?: AbortSignal) =>
          service.recomputeUserMatchForOpportunity(userId, params.opportunityId, {
            ...body,
            signal,
          });

        const result = shutdownCoordinator
          ? await shutdownCoordinator.trackOperation(
              `matches.recompute:${params.opportunityId}`,
              (signal) => runRecompute(signal),
            )
          : await runRecompute();

        res.status(200).json({
          success: true,
          data: result,
        });
      } catch (error) {
        next(error);
      }
    },

    recomputeBatch: async (
      req: Request,
      res: Response,
      next: NextFunction,
    ): Promise<void> => {
      try {
        const userId = getAuthenticatedUserId(req);
        const body = req.body as RecomputeBatchMatchesBody;

        const runBatch = (signal?: AbortSignal) =>
          service.recomputeDueMatchesForUser(userId, {
            ...body,
            signal,
          });

        const result = shutdownCoordinator
          ? await shutdownCoordinator.trackOperation('matches.recompute_batch', (signal) =>
              runBatch(signal),
            )
          : await runBatch();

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
