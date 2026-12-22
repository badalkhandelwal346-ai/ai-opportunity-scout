import { AppError, ServiceUnavailableError } from '../utils/appError.js';

export interface ShutdownConfig {
  shutdownTimeoutMs: number;
  forceExitTimeoutMs: number;
}

export interface ResolveShutdownConfigOptions {
  shutdownTimeoutMs?: number;
  forceExitTimeoutMs?: number;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
export const DEFAULT_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS = 20_000;
export const MIN_SHUTDOWN_TIMEOUT_MS = 1_000;
export const MAX_SHUTDOWN_TIMEOUT_MS = 300_000;
export const MAX_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS = 360_000;

function parseBoundedShutdownInt(
  explicitValue: number | undefined,
  envRaw: string | undefined,
  fieldName: string,
  defaultValue: number,
  minValue: number,
  maxValue: number,
): number {
  let resolved: number;
  if (explicitValue !== undefined) {
    resolved = explicitValue;
  } else if (envRaw !== undefined) {
    const trimmed = envRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid ${fieldName} value "${envRaw}": must be an integer between ${minValue} and ${maxValue}.`,
      );
    }
    resolved = Number.parseInt(trimmed, 10);
  } else {
    resolved = defaultValue;
  }

  if (!Number.isInteger(resolved) || resolved < minValue || resolved > maxValue) {
    throw new Error(
      `${fieldName} must be an integer between ${minValue} and ${maxValue} (received ${String(resolved)}).`,
    );
  }

  return resolved;
}

/**
 * Validates graceful drain and force-exit timeout settings consistently for both
 * the standalone worker and the API server.
 */
export function resolveShutdownConfig(
  options: ResolveShutdownConfigOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): ShutdownConfig {
  const minGraceful = options.shutdownTimeoutMs !== undefined ? 10 : MIN_SHUTDOWN_TIMEOUT_MS;
  const shutdownTimeoutMs = parseBoundedShutdownInt(
    options.shutdownTimeoutMs,
    env.SHUTDOWN_TIMEOUT_MS,
    'SHUTDOWN_TIMEOUT_MS',
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    minGraceful,
    MAX_SHUTDOWN_TIMEOUT_MS,
  );

  const defaultForceExit = Math.max(
    DEFAULT_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
    shutdownTimeoutMs + 5_000,
  );
  const minForce = options.forceExitTimeoutMs !== undefined ? 20 : MIN_SHUTDOWN_TIMEOUT_MS + 1;
  const forceExitTimeoutMs = parseBoundedShutdownInt(
    options.forceExitTimeoutMs,
    env.SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
    'SHUTDOWN_FORCE_EXIT_TIMEOUT_MS',
    defaultForceExit,
    minForce,
    MAX_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
  );

  if (forceExitTimeoutMs <= shutdownTimeoutMs) {
    throw new Error(
      `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS (${forceExitTimeoutMs}) must be strictly greater than SHUTDOWN_TIMEOUT_MS (${shutdownTimeoutMs}).`,
    );
  }

  return {
    shutdownTimeoutMs,
    forceExitTimeoutMs,
  };
}

export class ShutdownAbortedError extends AppError {
  constructor(message = 'Operation aborted because process is shutting down.') {
    super(message, 499, 'SHUTDOWN_ABORTED');
  }
}

export class ShutdownRejectedError extends ServiceUnavailableError {
  constructor(message = 'Service is shutting down and cannot accept new work.') {
    super(message, 'SERVER_SHUTTING_DOWN');
  }
}

export class ShutdownTimeoutError extends Error {
  constructor(message = 'Shutdown phase exceeded deadline.') {
    super(message);
    this.name = 'ShutdownTimeoutError';
  }
}

export type ShutdownPhase = 'intake' | 'drain' | 'timeout-cleanup' | 'disconnect';

export interface ShutdownResult {
  reason: string;
  drained: boolean;
  timedOut: boolean;
  timedOutPhases: ShutdownPhase[];
  failedPhases: ShutdownPhase[];
  remainingOperations: string[];
  disconnectedDatabase: boolean;
  exitCode: number;
}

export interface CreateShutdownCoordinatorOptions {
  name: string;
  shutdownTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  enableForceExitTimer?: boolean;
  onStopAcceptingWork?: () => void | Promise<void>;
  onDrain?: (signal: AbortSignal) => Promise<void>;
  onTimeoutCleanup?: () => void | Promise<void>;
  onDisconnectDatabase?: () => Promise<void>;
  onExit?: (exitCode: number) => void;
  onForceExit?: (exitCode: number) => void;
  logger?: {
    info: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string) => void;
  };
}

export interface SignalTargetLike {
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off?(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  removeListener?(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface ShutdownCoordinator {
  readonly signal: AbortSignal;
  readonly config: ShutdownConfig;
  isShuttingDown(): boolean;
  getActiveCount(): number;
  getActiveOperations(): string[];
  trackOperation<T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
  initiateShutdown(reason: string): Promise<ShutdownResult>;
  attachProcessSignals(target?: SignalTargetLike): () => void;
}

interface BoundedPhaseOutcome {
  completed: boolean;
  timedOut: boolean;
  failed: boolean;
  error?: unknown;
}

async function runBoundedPhase(
  remainingMs: number,
  fn: (() => void | Promise<void>) | undefined,
  onLateError?: (error: unknown) => void,
): Promise<BoundedPhaseOutcome> {
  if (!fn) {
    return { completed: true, timedOut: false, failed: false };
  }
  if (remainingMs <= 0) {
    return { completed: false, timedOut: true, failed: false };
  }

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const workPromise = Promise.resolve()
    .then(() => fn())
    .then(
      () => ({ completed: true, timedOut: false, failed: false }) satisfies BoundedPhaseOutcome,
      (err: unknown) => {
        if (settled) {
          onLateError?.(err);
        }
        if (err instanceof ShutdownTimeoutError) {
          return {
            completed: false,
            timedOut: true,
            failed: false,
            error: err,
          } satisfies BoundedPhaseOutcome;
        }
        return {
          completed: false,
          timedOut: false,
          failed: true,
          error: err,
        } satisfies BoundedPhaseOutcome;
      },
    );

  const timeoutPromise = new Promise<BoundedPhaseOutcome>((resolve) => {
    timer = setTimeout(() => {
      settled = true;
      resolve({ completed: false, timedOut: true, failed: false });
    }, remainingMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  try {
    const outcome = await Promise.race([workPromise, timeoutPromise]);
    settled = true;
    return outcome;
  } finally {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

/**
 * Shared idempotent, bounded shutdown coordinator for both the API server and standalone worker:
 * 1. Deduplicates repeated `SIGINT`/`SIGTERM` or programmatic shutdown triggers.
 * 2. Starts a single shared deadline immediately upon `initiateShutdown()`.
 * 3. Rejects new tracked operations before starting drain.
 * 4. Bounds intake stop, active-operation/custom drain, timeout cleanup, and Prisma disconnect
 *    so hung callbacks can never block process termination indefinitely.
 * 5. Never disconnects Prisma while tracked operations remain active.
 */
export function createShutdownCoordinator(
  options: CreateShutdownConfigInput,
): ShutdownCoordinator {
  const config = resolveShutdownConfig({
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    forceExitTimeoutMs: options.forceExitTimeoutMs,
  });
  const logger = options.logger ?? {
    info: (msg: string) => console.log(msg),
    warn: (msg: string) => console.warn(msg),
    error: (msg: string) => console.error(msg),
  };

  const abortController = new AbortController();
  const activeOps = new Map<symbol, { label: string; promise: Promise<unknown> }>();

  let shuttingDown = false;
  let shutdownPromise: Promise<ShutdownResult> | null = null;

  const waitForActiveOperations = async (): Promise<void> => {
    while (activeOps.size > 0) {
      const batch = Array.from(activeOps.values()).map((entry) =>
        entry.promise.catch(() => undefined),
      );
      await Promise.all(batch);
    }
  };

  const initiateShutdown = (reason: string): Promise<ShutdownResult> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shuttingDown = true;
    const startedAt = Date.now();
    const gracefulDeadlineAt = startedAt + config.shutdownTimeoutMs;
    const getRemainingMs = () => Math.max(0, gracefulDeadlineAt - Date.now());

    logger.info(
      `[${options.name}] Received ${reason}, beginning bounded shutdown (timeoutMs=${config.shutdownTimeoutMs})...`,
    );

    shutdownPromise = (async (): Promise<ShutdownResult> => {
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      if (options.enableForceExitTimer ?? false) {
        forceTimer = setTimeout(() => {
          logger.error(
            `[${options.name}] Forced exit deadline (${config.forceExitTimeoutMs}ms) reached; terminating process.`,
          );
          if (options.onForceExit) {
            options.onForceExit(1);
          } else {
            process.exit(1);
          }
        }, config.forceExitTimeoutMs);
        if (typeof forceTimer.unref === 'function') {
          forceTimer.unref();
        }
      }

      const timedOutPhases: ShutdownPhase[] = [];
      const failedPhases: ShutdownPhase[] = [];

      try {
        // Phase 1: Stop intake (bounded to shared graceful deadline)
        const intakeOutcome = await runBoundedPhase(
          getRemainingMs(),
          options.onStopAcceptingWork,
          (lateErr) => {
            logger.warn(
              `[${options.name}] Late intake stop error after deadline: ${
                lateErr instanceof Error ? lateErr.message : 'Unknown error'
              }`,
            );
          },
        );
        if (intakeOutcome.timedOut) {
          timedOutPhases.push('intake');
          logger.warn(
            `[${options.name}] Stopping intake timed out after ${config.shutdownTimeoutMs}ms.`,
          );
        } else if (intakeOutcome.failed) {
          failedPhases.push('intake');
          logger.warn(
            `[${options.name}] Error while stopping intake: ${
              intakeOutcome.error instanceof Error ? intakeOutcome.error.message : 'Unknown error'
            }`,
          );
        }

        // Always abort cancellable operations even if intake stop failed or timed out.
        if (!abortController.signal.aborted) {
          abortController.abort(new ShutdownAbortedError(`Shutdown triggered (${reason})`));
        }

        // Phase 2: Drain active tracked operations + onDrain against the SAME remaining budget.
        const hasDrainWork = activeOps.size > 0 || Boolean(options.onDrain);
        if (hasDrainWork) {
          const drainOutcome = await runBoundedPhase(
            getRemainingMs(),
            async () => {
              await Promise.all([
                waitForActiveOperations(),
                options.onDrain ? options.onDrain(abortController.signal) : Promise.resolve(),
              ]);
            },
            (lateErr) => {
              logger.warn(
                `[${options.name}] Late drain error after deadline: ${
                  lateErr instanceof Error ? lateErr.message : 'Unknown error'
                }`,
              );
            },
          );
          if (drainOutcome.timedOut) {
            timedOutPhases.push('drain');
          } else if (drainOutcome.failed) {
            failedPhases.push('drain');
            logger.warn(
              `[${options.name}] Drain hook failed: ${
                drainOutcome.error instanceof Error ? drainOutcome.error.message : 'Unknown error'
              }`,
            );
          }
        }

        const remainingOperations = Array.from(activeOps.values()).map((entry) => entry.label);

        // Phase 3: Bounded post-timeout cleanup (when intake or drain exceeded deadline).
        if (timedOutPhases.length > 0) {
          logger.warn(
            `[${options.name}] Shutdown exceeded deadline (${config.shutdownTimeoutMs}ms) in phase(s) [${timedOutPhases.join(', ')}] with ${remainingOperations.length} active operation(s): ${remainingOperations.join(', ') || 'none'}.`,
          );

          if (options.onTimeoutCleanup) {
            const postTimeoutGapMs = Math.max(20, config.forceExitTimeoutMs - config.shutdownTimeoutMs);
            const cleanupBudgetMs = Math.max(
              10,
              Math.min(config.shutdownTimeoutMs, 250, Math.floor(postTimeoutGapMs / 2)),
            );
            const cleanupOutcome = await runBoundedPhase(
              cleanupBudgetMs,
              options.onTimeoutCleanup,
              (lateErr) => {
                logger.warn(
                  `[${options.name}] Late timeout cleanup error: ${
                    lateErr instanceof Error ? lateErr.message : 'Unknown error'
                  }`,
                );
              },
            );
            if (cleanupOutcome.timedOut) {
              timedOutPhases.push('timeout-cleanup');
              logger.warn(
                `[${options.name}] Timeout cleanup exceeded bounded budget (${cleanupBudgetMs}ms).`,
              );
            } else if (cleanupOutcome.failed) {
              failedPhases.push('timeout-cleanup');
              logger.warn(
                `[${options.name}] Timeout cleanup error: ${
                  cleanupOutcome.error instanceof Error
                    ? cleanupOutcome.error.message
                    : 'Unknown error'
                }`,
              );
            }
          }
        }

        // Phase 4: Disconnect Prisma only when zero tracked operations remain, bounded to shared deadline.
        let disconnectedDatabase = false;
        if (options.onDisconnectDatabase && remainingOperations.length === 0) {
          const disconnectOutcome = await runBoundedPhase(
            getRemainingMs(),
            options.onDisconnectDatabase,
            (lateErr) => {
              logger.error(
                `[${options.name}] Late Prisma disconnect error after deadline: ${
                  lateErr instanceof Error ? lateErr.message : 'Unknown error'
                }`,
              );
            },
          );
          if (disconnectOutcome.timedOut) {
            timedOutPhases.push('disconnect');
            logger.error(
              `[${options.name}] Prisma disconnect exceeded remaining shutdown deadline.`,
            );
          } else if (disconnectOutcome.failed) {
            failedPhases.push('disconnect');
            logger.error(
              `[${options.name}] Error disconnecting Prisma client: ${
                disconnectOutcome.error instanceof Error
                  ? disconnectOutcome.error.message
                  : 'Unknown error'
              }`,
            );
          } else {
            disconnectedDatabase = true;
            logger.info(`[${options.name}] Disconnected Prisma client cleanly.`);
          }
        }

        const timedOut = timedOutPhases.length > 0;
        const drained =
          !timedOut && failedPhases.length === 0 && remainingOperations.length === 0;
        const exitCode = drained ? 0 : 1;

        if (drained) {
          logger.info(`[${options.name}] Graceful shutdown complete.`);
        }

        options.onExit?.(exitCode);

        return {
          reason,
          drained,
          timedOut,
          timedOutPhases,
          failedPhases,
          remainingOperations,
          disconnectedDatabase,
          exitCode,
        };
      } finally {
        if (forceTimer) {
          clearTimeout(forceTimer);
          forceTimer = null;
        }
      }
    })();

    return shutdownPromise;
  };

  return {
    signal: abortController.signal,
    config,
    isShuttingDown: () => shuttingDown,
    getActiveCount: () => activeOps.size,
    getActiveOperations: () => Array.from(activeOps.values()).map((entry) => entry.label),
    trackOperation<T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (shuttingDown) {
        return Promise.reject(
          new ShutdownRejectedError(
            `Cannot start "${label}": ${options.name} is shutting down.`,
          ),
        );
      }

      const token = Symbol(label);
      const opPromise = Promise.resolve().then(() => fn(abortController.signal));
      const tracked = opPromise.finally(() => {
        activeOps.delete(token);
      });
      activeOps.set(token, { label, promise: tracked });
      return tracked;
    },
    initiateShutdown,
    attachProcessSignals(target: SignalTargetLike = process) {
      const onSigint = () => {
        void initiateShutdown('SIGINT');
      };
      const onSigterm = () => {
        void initiateShutdown('SIGTERM');
      };
      target.on('SIGINT', onSigint);
      target.on('SIGTERM', onSigterm);

      return () => {
        if (typeof target.off === 'function') {
          target.off('SIGINT', onSigint);
          target.off('SIGTERM', onSigterm);
        } else if (typeof target.removeListener === 'function') {
          target.removeListener('SIGINT', onSigint);
          target.removeListener('SIGTERM', onSigterm);
        }
      };
    },
  };
}

type CreateShutdownConfigInput = CreateShutdownCoordinatorOptions;
