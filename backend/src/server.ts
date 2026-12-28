import type { Express } from 'express';
import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type CreateAppOptions } from './app.js';
import { type AppEnv, getEnv, parseAdminEmails } from './config/env.js';
import { defaultApiLogger, type StructuredLogger } from './config/logger.js';
import {
  defaultMetrics,
  emitMetricsSnapshot,
  type MetricsRecorder,
} from './config/metrics.js';
import { prisma as defaultPrisma } from './config/prisma.js';
import {
  createShutdownCoordinator,
  type ShutdownCoordinator,
  ShutdownRejectedError,
  type SignalTargetLike,
} from './config/shutdownCoordinator.js';
import type { PrismaClient } from './generated/prisma/client.js';
import { serializeSafeError } from './utils/redaction.js';

export interface StartApiServerDeps {
  env?: AppEnv;
  db?: PrismaClient;
  port?: number;
  host?: string;
  signalTarget?: SignalTargetLike;
  enableForceExitTimer?: boolean;
  shutdownTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  onExit?: (exitCode: number) => void;
  onForceExit?: (exitCode: number) => void;
  listenFn?: (app: Express, port: number, host?: string) => Promise<http.Server>;
  appOptions?: Omit<
    CreateAppOptions,
    'db' | 'shutdownCoordinator' | 'frontendUrl' | 'publicBackendUrl' | 'nodeEnv' | 'trustedProxyHops'
  >;
  metrics?: MetricsRecorder;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    child?: (bindings: Record<string, unknown>) => StructuredLogger;
  };
}

export interface StartedApiServer {
  server: http.Server | null;
  port: number | null;
  shutdownCoordinator: ShutdownCoordinator;
  detachSignals: () => void;
}

/**
 * Starts the Express HTTP API server with unified idempotent SIGINT/SIGTERM handling,
 * keep-alive connection closing, active admin-retry tracking, and bounded DB disconnection.
 */
export async function startApiServer(
  deps: StartApiServerDeps = {},
): Promise<StartedApiServer> {
  const env = deps.env ?? getEnv();
  const db = deps.db ?? defaultPrisma;
  const logger = deps.logger ?? defaultApiLogger;
  const metrics = deps.metrics ?? defaultMetrics;

  let httpServer: http.Server | null = null;
  let serverClosePromise: Promise<void> | null = null;
  let dbConnected = false;
  let dbDisconnectPromise: Promise<void> | null = null;
  let metricsTimer: ReturnType<typeof setInterval> | null = null;

  const effectiveShutdownTimeoutMs = deps.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS;
  const effectiveForceExitTimeoutMs =
    deps.forceExitTimeoutMs ?? env.SHUTDOWN_FORCE_EXIT_TIMEOUT_MS;

  const ensureDatabaseDisconnected = async (): Promise<void> => {
    if (!dbConnected) {
      return;
    }
    if (!dbDisconnectPromise) {
      dbDisconnectPromise = Promise.resolve().then(() => db.$disconnect());
    }
    await dbDisconnectPromise;
  };

  const ensureDatabaseDisconnectedBounded = async (): Promise<void> => {
    if (!dbConnected) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        ensureDatabaseDisconnected().catch((err) => {
          logger.error(
            `Error disconnecting late Prisma connection: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`,
          );
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveShutdownTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };

  const requestServerClose = (srv: http.Server): Promise<void> => {
    if (!serverClosePromise) {
      serverClosePromise = new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
    // Close idle keep-alive sockets immediately so idle clients do not block shutdown.
    if (typeof srv.closeIdleConnections === 'function') {
      srv.closeIdleConnections();
    }
    return serverClosePromise;
  };

  const closeLateServerBounded = async (srv: http.Server): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        requestServerClose(srv),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (typeof srv.closeAllConnections === 'function') {
              srv.closeAllConnections();
            }
            resolve();
          }, effectiveShutdownTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };

  const shutdownCoordinator = createShutdownCoordinator({
    name: 'api-server',
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    forceExitTimeoutMs: effectiveForceExitTimeoutMs,
    enableForceExitTimer: deps.enableForceExitTimer ?? true,
    logger,
    onStopAcceptingWork: () => {
      if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
      }
      if (!httpServer) {
        return;
      }
      void requestServerClose(httpServer).catch(() => undefined);
    },
    onDrain: async () => {
      if (httpServer) {
        await requestServerClose(httpServer);
      }
    },
    onTimeoutCleanup: () => {
      // Force-close remaining HTTP sockets only after SHUTDOWN_TIMEOUT_MS expires.
      if (httpServer && typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
    },
    onDisconnectDatabase: async () => {
      emitMetricsSnapshot(logger, 'api', metrics);
      await ensureDatabaseDisconnected();
    },
    onExit: deps.onExit,
    onForceExit: deps.onForceExit,
  });

  // Register SIGINT/SIGTERM before DB check or app.listen so startup races shut down cleanly.
  const detachSignals = shutdownCoordinator.attachProcessSignals(deps.signalTarget ?? process);

  if (shutdownCoordinator.isShuttingDown()) {
    await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
    return {
      server: null,
      port: null,
      shutdownCoordinator,
      detachSignals,
    };
  }

  try {
    await shutdownCoordinator.trackOperation('api-startup-db-check', async () => {
      await db.$queryRaw`SELECT 1`;
      dbConnected = true;
      logger.info('Connected to Neon PostgreSQL database.');
    });
  } catch (err) {
    if (err instanceof ShutdownRejectedError || shutdownCoordinator.isShuttingDown()) {
      await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
      if (shutdownCoordinator.getActiveCount() === 0) {
        await ensureDatabaseDisconnectedBounded();
      }
      return {
        server: null,
        port: null,
        shutdownCoordinator,
        detachSignals,
      };
    }
    throw err;
  }

  if (shutdownCoordinator.isShuttingDown()) {
    await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
    if (shutdownCoordinator.getActiveCount() === 0) {
      await ensureDatabaseDisconnectedBounded();
    }
    return {
      server: null,
      port: null,
      shutdownCoordinator,
      detachSignals,
    };
  }

  const forwardedAppLogger =
    deps.appOptions?.logger ??
    (typeof logger.debug === 'function' && typeof logger.child === 'function'
      ? (logger as StructuredLogger)
      : defaultApiLogger);

  const app = createApp({
    ...deps.appOptions,
    db,
    frontendUrl: env.FRONTEND_URL,
    publicBackendUrl: env.PUBLIC_BACKEND_URL,
    nodeEnv: env.NODE_ENV,
    trustedProxyHops: env.TRUSTED_PROXY_HOPS,
    jwtSecret: deps.appOptions?.jwtSecret ?? env.JWT_SECRET,
    jwtExpiresIn: deps.appOptions?.jwtExpiresIn ?? env.JWT_EXPIRES_IN,
    cookieName: deps.appOptions?.cookieName ?? env.AUTH_COOKIE_NAME,
    adminEmails: deps.appOptions?.adminEmails ?? parseAdminEmails(env.ADMIN_EMAILS),
    readinessTimeoutMs: deps.appOptions?.readinessTimeoutMs ?? env.READY_CHECK_TIMEOUT_MS,
    logger: forwardedAppLogger,
    metrics: deps.appOptions?.metrics ?? metrics,
    shutdownCoordinator,
  });

  if (env.METRICS_LOG_INTERVAL_MS > 0) {
    metricsTimer = setInterval(() => {
      emitMetricsSnapshot(logger, 'api', metrics);
    }, env.METRICS_LOG_INTERVAL_MS);
    if (typeof metricsTimer.unref === 'function') {
      metricsTimer.unref();
    }
  }

  const listenPort = deps.port ?? env.PORT;
  const listenHost = deps.host;

  const performListen = deps.listenFn
    ? () => deps.listenFn!(app, listenPort, listenHost)
    : () =>
        new Promise<http.Server>((resolve, reject) => {
          const srv = listenHost
            ? app.listen(listenPort, listenHost, () => resolve(srv))
            : app.listen(listenPort, () => resolve(srv));
          httpServer = srv;
          srv.once('error', reject);
        });

  try {
    httpServer = await shutdownCoordinator.trackOperation('api-startup-listen', async () => {
      const srv = await performListen();
      httpServer = srv;
      return srv;
    });
  } catch (err) {
    if (err instanceof ShutdownRejectedError || shutdownCoordinator.isShuttingDown()) {
      await shutdownCoordinator.initiateShutdown('STARTUP_LISTEN_ABORTED').catch(() => undefined);
      if (httpServer) {
        await closeLateServerBounded(httpServer);
      }
      if (shutdownCoordinator.getActiveCount() === 0) {
        await ensureDatabaseDisconnectedBounded();
      }
      return {
        server: null,
        port: null,
        shutdownCoordinator,
        detachSignals,
      };
    }
    throw err;
  }

  // Ensure keep-alive sockets opened before or during shutdown close promptly once their active
  // response finishes, rather than holding server.close() open until keepAliveTimeout expires.
  const boundServer = httpServer;
  boundServer.on('request', (_req, res) => {
    if (shutdownCoordinator.isShuttingDown() && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }
    res.once('finish', () => {
      if (
        shutdownCoordinator.isShuttingDown() &&
        typeof boundServer.closeIdleConnections === 'function'
      ) {
        setImmediate(() => {
          boundServer.closeIdleConnections();
        });
      }
    });
  });

  // If shutdown occurred while app.listen() was binding, ensure the bound listener and DB
  // connection are closed even if the cached shutdownPromise finished before listen resolved.
  if (shutdownCoordinator.isShuttingDown()) {
    await shutdownCoordinator.initiateShutdown('STARTUP_LISTEN_ABORTED').catch(() => undefined);
    await closeLateServerBounded(boundServer);
    if (shutdownCoordinator.getActiveCount() === 0) {
      await ensureDatabaseDisconnectedBounded();
    }
    return {
      server: boundServer,
      port: null,
      shutdownCoordinator,
      detachSignals,
    };
  }

  const addr = boundServer.address();
  const resolvedPort =
    addr && typeof addr === 'object' ? addr.port : listenPort;

  logger.info(
    `Backend listening on http://localhost:${resolvedPort} (env=${env.NODE_ENV}, cors=${env.FRONTEND_URL})`,
  );

  return {
    server: boundServer,
    port: resolvedPort,
    shutdownCoordinator,
    detachSignals,
  };
}

function isMainEntrypoint(): boolean {
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  return path.resolve(argvPath) === fileURLToPath(import.meta.url);
}

if (isMainEntrypoint()) {
  startApiServer({
    onExit: (code) => {
      process.exit(code);
    },
    onForceExit: (code) => {
      process.exit(code);
    },
  }).catch(async (error) => {
    defaultApiLogger.error('api.startup.failed', {
      error: serializeSafeError(error, { includeStack: true }),
    });
    await defaultPrisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
}
