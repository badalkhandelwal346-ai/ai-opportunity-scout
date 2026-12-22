import type { Request, Response } from 'express';
import { getDefaultServiceLogger, type StructuredLogger } from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { ShutdownCoordinator } from '../config/shutdownCoordinator.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  createSourceIngestionOrchestrator,
  type SourceIngestionOrchestrator,
  sourceIngestionOrchestrator as defaultOrchestrator,
} from '../ingestion/orchestrator.js';
import * as defaultObservabilityService from '../services/ingestionObservability.service.js';
import * as defaultRunService from '../services/ingestionRun.service.js';
import { ServiceUnavailableError } from '../utils/appError.js';
import type {
  ListSourceIngestionRunsQuery,
  RecoverSourceIngestionInput,
  RetrySourceIngestionInput,
  SourceHealthOverviewQuery,
  SourceHealthQuery,
  SourceIdParam,
  SourceRecoveryQuery,
  SourceRunIdParams,
  StaleRunsQuery,
} from '../validators/opportunity.validator.js';

export interface IngestionObservabilityServiceLike {
  getSourceHealth: typeof defaultObservabilityService.getSourceHealth;
  listSourcesHealthOverview: typeof defaultObservabilityService.listSourcesHealthOverview;
  detectStaleIngestionRuns: typeof defaultObservabilityService.detectStaleIngestionRuns;
  retrySourceIngestion: typeof defaultObservabilityService.retrySourceIngestion;
  inspectSourceRecoveryEligibility?: typeof defaultObservabilityService.inspectSourceRecoveryEligibility;
  recoverAbandonedSourceExecution?: typeof defaultObservabilityService.recoverAbandonedSourceExecution;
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
  shutdownCoordinator?: ShutdownCoordinator;
  logger?: StructuredLogger;
}

export function createIngestionAdminController(
  options: CreateIngestionAdminControllerOptions = {},
) {
  const db = options.db ?? defaultPrisma;
  const logger = options.logger ?? getDefaultServiceLogger('ai-opportunity-scout-api');
  const observabilityService = options.observabilityService ?? defaultObservabilityService;
  const runService = options.runService ?? defaultRunService;
  const shutdownCoordinator = options.shutdownCoordinator;
  const orchestrator =
    options.orchestrator ??
    (options.db
      ? createSourceIngestionOrchestrator({ db, logger })
      : defaultOrchestrator);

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
      if (shutdownCoordinator?.isShuttingDown()) {
        throw new ServiceUnavailableError(
          'Server is shutting down and cannot accept new ingestion retry operations.',
          'SERVER_SHUTTING_DOWN',
        );
      }

      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const body = req.body as RetrySourceIngestionInput;

      const executeRetry = (signal?: AbortSignal) =>
        observabilityService.retrySourceIngestion(sourceId, body, {
          db,
          orchestrator,
          logger,
          ...(signal ? { signal } : {}),
        });

      const result = shutdownCoordinator
        ? await shutdownCoordinator.trackOperation(`admin-retry:${sourceId}`, (signal) =>
            executeRetry(signal),
          )
        : await executeRetry();

      res.status(200).json({
        success: true,
        data: result,
      });
    },

    async inspectSourceRecovery(_req: Request, res: Response): Promise<void> {
      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const query = res.locals.validatedQuery as SourceRecoveryQuery;
      const inspectFn =
        observabilityService.inspectSourceRecoveryEligibility ??
        defaultObservabilityService.inspectSourceRecoveryEligibility;
      const result = await inspectFn(sourceId, query, db);
      res.status(200).json({
        success: true,
        data: result,
      });
    },

    async recoverSource(req: Request, res: Response): Promise<void> {
      const { sourceId } = res.locals.validatedParams as SourceIdParam;
      const body = req.body as RecoverSourceIngestionInput;
      const recoverFn =
        observabilityService.recoverAbandonedSourceExecution ??
        defaultObservabilityService.recoverAbandonedSourceExecution;
      const recoveredBy = req.user?.id ? `admin:${req.user.id}` : 'admin';
      const result = await recoverFn(sourceId, body, {
        db,
        recoveredBy,
        logger,
      });
      res.status(200).json({
        success: true,
        data: result,
      });
    },
  };
}
