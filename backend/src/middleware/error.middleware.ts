import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { AppError, NotFoundError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError('Requested endpoint was not found.', 'ROUTE_NOT_FOUND'));
}

export interface CreateErrorHandlerOptions {
  logger?: StructuredLogger;
}

export function createErrorHandler(
  options: CreateErrorHandlerOptions = {},
): ErrorRequestHandler {
  const logger = options.logger ?? defaultApiLogger;

  return (
    err: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void => {
    const requestId = req.requestId ?? getCurrentRequestId();

    if (err instanceof AppError) {
      if (err.statusCode >= 500) {
        logger.error('http.request.app_error', {
          requestId,
          method: req.method,
          path: req.path || '/',
          statusCode: err.statusCode,
          errorCode: err.code,
          error: serializeSafeError(err, { includeStack: false }),
        });
      } else {
        logger.debug('http.request.client_error', {
          requestId,
          method: req.method,
          path: req.path || '/',
          statusCode: err.statusCode,
          errorCode: err.code,
        });
      }

      const errorPayload: {
        code: string;
        message: string;
        details?: unknown;
      } = {
        code: err.code,
        message: err.message,
      };

      if (err.details !== undefined && err.statusCode < 500) {
        errorPayload.details = err.details;
      }

      res.status(err.statusCode).json({
        success: false,
        error: errorPayload,
      });
      return;
    }

    if (err instanceof SyntaxError && 'body' in err) {
      logger.debug('http.request.invalid_json', {
        requestId,
        method: req.method,
        path: req.path || '/',
        statusCode: 400,
      });
      res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_JSON',
          message: 'Malformed JSON request body.',
        },
      });
      return;
    }

    if (err instanceof ZodError) {
      logger.debug('http.request.validation_error', {
        requestId,
        method: req.method,
        path: req.path || '/',
        statusCode: 400,
        issueCount: err.issues.length,
      });
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed.',
          details: err.flatten(),
        },
      });
      return;
    }

    logger.error('http.request.unhandled_error', {
      requestId,
      method: req.method,
      path: req.path || '/',
      statusCode: 500,
      error: serializeSafeError(err, { includeStack: true }),
    });

    res.status(500).json({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal server error occurred.',
      },
    });
  };
}

export const errorHandler: ErrorRequestHandler = createErrorHandler();
