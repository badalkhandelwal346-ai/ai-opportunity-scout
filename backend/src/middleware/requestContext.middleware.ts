import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  defaultApiLogger,
  runWithRequestContext,
  type StructuredLogger,
} from '../config/logger.js';
import { defaultMetrics, type MetricsRecorder } from '../config/metrics.js';

export const REQUEST_ID_HEADER = 'x-request-id';
export const RESPONSE_REQUEST_ID_HEADER = 'X-Request-Id';
export const MAX_REQUEST_ID_LENGTH = 128;

const SAFE_REQUEST_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Accepts an incoming request ID strictly if it is a single non-empty ASCII token within
 * length and character bounds; otherwise returns null so a fresh UUID is generated.
 */
export function parseValidIncomingRequestId(rawHeader: unknown): string | null {
  if (typeof rawHeader !== 'string') {
    return null;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_REQUEST_ID_LENGTH) {
    return null;
  }
  if (!SAFE_REQUEST_ID_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export interface CreateRequestContextMiddlewareOptions {
  logger?: StructuredLogger;
  metrics?: MetricsRecorder;
}

/**
 * Assigns a validated/generated request correlation ID per request, binds it to AsyncLocalStorage,
 * echoes `X-Request-Id`, and emits one structured completion log on response finish.
 */
export function createRequestContextMiddleware(
  options: CreateRequestContextMiddlewareOptions = {},
): RequestHandler {
  const logger = options.logger ?? defaultApiLogger;
  const metrics = options.metrics ?? defaultMetrics;

  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = parseValidIncomingRequestId(req.headers[REQUEST_ID_HEADER]);
    const requestId = incoming ?? randomUUID();
    const startNs = process.hrtime.bigint();

    req.requestId = requestId;
    res.locals.requestId = requestId;
    res.setHeader(RESPONSE_REQUEST_ID_HEADER, requestId);

    runWithRequestContext({ requestId }, () => {
      res.once('finish', () => {
        const durationMs =
          Math.round((Number(process.hrtime.bigint() - startNs) / 1_000_000) * 100) / 100;
        const statusCode = res.statusCode;
        metrics.recordHttpRequest(statusCode, durationMs);

        // Log path without query string to avoid leaking tokens/parameters in access logs.
        const pathOnly = req.path || '/';
        const meta = {
          requestId,
          method: req.method,
          path: pathOnly,
          statusCode,
          durationMs,
        };

        if (statusCode >= 500) {
          logger.error('http.request.completed', meta);
        } else if (statusCode >= 400) {
          logger.warn('http.request.completed', meta);
        } else {
          logger.info('http.request.completed', meta);
        }
      });

      next();
    });
  };
}
