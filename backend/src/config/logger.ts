import { AsyncLocalStorage } from 'node:async_hooks';
import {
  redactSensitiveText,
  sanitizeLogMeta,
} from '../utils/redaction.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogLevelSetting = LogLevel | 'silent';
export type LogFormat = 'json' | 'pretty';

export interface RequestContext {
  requestId: string;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return requestContextStorage.run(context, fn);
}

export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  service: string;
  environment: string;
  message: string;
  requestId?: string;
  [key: string]: unknown;
}

export interface StructuredLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): StructuredLogger;
}

export type LoggerSink = (level: LogLevel, line: string, record: LogRecord) => void;

export interface CreateStructuredLoggerOptions {
  service: string;
  environment?: string;
  level?: LogLevelSetting;
  format?: LogFormat;
  defaultMeta?: Record<string, unknown>;
  sink?: LoggerSink;
  now?: () => Date;
}

const LEVEL_WEIGHT: Record<LogLevelSetting, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const RESERVED_FIELDS = new Set([
  'timestamp',
  'level',
  'service',
  'environment',
  'message',
  '__proto__',
  'constructor',
  'prototype',
]);

function isValidLogLevelSetting(value: string | undefined): value is LogLevelSetting {
  return Boolean(value && Object.hasOwn(LEVEL_WEIGHT, value));
}

function resolveDefaultLogLevel(environment: string): LogLevelSetting {
  const raw = process.env.LOG_LEVEL?.trim().toLowerCase();
  if (isValidLogLevelSetting(raw)) {
    return raw;
  }
  return environment === 'test' ? 'silent' : 'info';
}

function defaultSink(level: LogLevel, line: string): void {
  if (level === 'error') {
    process.stderr.write(`${line}\n`);
  } else if (level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function formatPrettyLine(record: LogRecord): string {
  const { timestamp, level, service, message, requestId, environment: _env, ...rest } = record;
  const reqPart = requestId ? ` [req=${requestId}]` : '';
  const metaKeys = Object.keys(rest);
  const metaPart = metaKeys.length > 0 ? ` ${JSON.stringify(rest)}` : '';
  return `[${timestamp}] ${level.toUpperCase()} (${service})${reqPart} ${message}${metaPart}`;
}

export function createStructuredLogger(
  options: CreateStructuredLoggerOptions,
): StructuredLogger {
  const environment = options.environment ?? process.env.NODE_ENV ?? 'development';
  const configuredLevel = isValidLogLevelSetting(options.level)
    ? options.level
    : resolveDefaultLogLevel(environment);
  const format: LogFormat =
    options.format ?? (environment === 'production' ? 'json' : 'pretty');
  const sink = options.sink ?? defaultSink;
  const nowFn = options.now ?? (() => new Date());
  const baseBindings = sanitizeLogMeta(options.defaultMeta);

  const buildLogger = (bindings: Record<string, unknown>): StructuredLogger => {
    const emit = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
      if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[configuredLevel]) {
        return;
      }

      try {
        const sanitizedMeta = sanitizeLogMeta(meta);
        const contextRequestId = getCurrentRequestId();
        const safeExtra: Record<string, unknown> = {};

        for (const [key, val] of Object.entries({ ...bindings, ...sanitizedMeta })) {
          if (!RESERVED_FIELDS.has(key) && val !== undefined) {
            safeExtra[key] = val;
          }
        }

        const record: LogRecord = {
          timestamp: nowFn().toISOString(),
          level,
          service: options.service,
          environment,
          message: redactSensitiveText(message, 500),
          ...(contextRequestId && safeExtra.requestId === undefined
            ? { requestId: contextRequestId }
            : {}),
          ...safeExtra,
        };

        const line = format === 'json' ? JSON.stringify(record) : formatPrettyLine(record);
        sink(level, line, record);
      } catch {
        // Logging failures must never disrupt API handling or ingestion workers.
      }
    };

    return {
      debug: (message, meta) => emit('debug', message, meta),
      info: (message, meta) => emit('info', message, meta),
      warn: (message, meta) => emit('warn', message, meta),
      error: (message, meta) => emit('error', message, meta),
      child(extraBindings: Record<string, unknown>) {
        return buildLogger({
          ...bindings,
          ...sanitizeLogMeta(extraBindings),
        });
      },
    };
  };

  return buildLogger(baseBindings);
}

/**
 * Shared no-throw fallback logger factory when an explicit logger is omitted.
 */
export function getDefaultServiceLogger(service: string): StructuredLogger {
  return createStructuredLogger({ service });
}

export const defaultApiLogger = createStructuredLogger({
  service: 'ai-opportunity-scout-api',
});

export const defaultWorkerLogger = createStructuredLogger({
  service: 'ai-opportunity-scout-worker',
});
