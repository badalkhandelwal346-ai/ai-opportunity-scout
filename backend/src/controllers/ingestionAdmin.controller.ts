import type { Request, Response } from 'express';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  createSourceIngestionOrchestrator,
  type SourceIngestionOrchestrator,
  sourceIngestionOrchestrator as defaultOrchestrator,
} from '../ingestion/orchestrator.js';
import * as defaultObservabilityService from '../services/ingestionObservability.service.js';
import * as defaultRunService from '../services/ingestionRun.service.js';
import type {
  ListSourceIngestionRunsQuery,
  RetrySourceIngestionInput,
  SourceHealthOverviewQuery,
  SourceHealthQuery,
  SourceIdParam,
  SourceRunIdParams,
  StaleRunsQuery,
} from '../validators/opportunity.validator.js';

export interface IngestionObservabilityServiceLike {
  getSourceHealth: typeof defaultObservabilityService.getSourceHealth;
  listSourcesHealthOverview: typeof defaultObservabilityService.listSourcesHealthOverview;
  detectStaleIngestionRuns: typeof defaultObservabilityService.detectStaleIngestionRuns;
  retrySourceIngestion: typeof defaultObservabilityService.retrySourceIngestion;
}

export interface IngestionRunServiceLike {
  listSourceIngestionRuns: typeof defaultRunService.listSourceIngestionRuns;
  getSourceIngestionRunById: typeof defaultRunService.getSourceIngestionRunById;
}

export interface CreateIngestionAdminControllerOptions {
  db?: PrismaClient;
  observabilityService?: IngestionObservabilityServiceLike;
  runService?: IngestionRunServiceLike;
  orchestrator?: SourceIngestionOrchestrator;
}

export function createIngestionAdminController(
  options: CreateIngestionAdminControllerOptions = {},
) {
  const db = options.db ?? defaultPrisma;
  const observabilityService = options.observabilityService ?? defaultObservabilityService;
  const runService = options.runService ?? defaultRunService;
  const orchestrator =
    options.orchestrator ??
    (options.db ? createSourceIngestionOrchestrator({ db }) : defaultOrchestrator);

  return {
    async listSourcesHealth(_req: Request, res: Response): Promise<void> {
      const query = res.locals.validatedQuery as SourceHealthOverviewQuery;
      const overview = await observabilityService.listSourcesHealthOverview(query, db);
      res.status(200).json({
        success: true,
        data: overview,
      });
    },

    async getSourceHealth(_req: Request, res: Response): Promise<void> {
      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const query = res.locals.validatedQuery as SourceHealthQuery;
      const health = await observabilityService.getSourceHealth(sourceId, query, db);
      res.status(200).json({
        success: true,
        data: health,
      });
    },

    async listSourceRuns(_req: Request, res: Response): Promise<void> {
      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const query = res.locals.validatedQuery as ListSourceIngestionRunsQuery;
      const runsPage = await runService.listSourceIngestionRuns(sourceId, query, db);
      res.status(200).json({
        success: true,
        data: runsPage,
      });
    },

    async getSourceRun(_req: Request, res: Response): Promise<void> {
      const { sourceId, runId } = res.locals.validatedParams as SourceRunIdParams;
      const run = await runService.getSourceIngestionRunById(sourceId, runId, db);
      res.status(200).json({
        success: true,
        data: run,
      });
    },

    async listStaleRuns(_req: Request, res: Response): Promise<void> {
      const query = res.locals.validatedQuery as StaleRunsQuery;
      const staleReport = await observabilityService.detectStaleIngestionRuns(query, db);
      res.status(200).json({
        success: true,
        data: staleReport,
      });
    },

    async retrySource(req: Request, res: Response): Promise<void> {
      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const body = req.body as RetrySourceIngestionInput;
      const result = await observabilityService.retrySourceIngestion(sourceId, body, {
        db,
        orchestrator,
      });
      res.status(200).json({
        success: true,
        data: result,
      });
    },
  };
}
