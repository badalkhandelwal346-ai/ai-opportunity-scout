import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, NotFoundError } from '../utils/appError.js';

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError('Requested endpoint was not found.', 'ROUTE_NOT_FOUND'));
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    const errorPayload: {
      code: string;
      message: string;
      details?: unknown;
    } = {
      code: err.code,
      message: err.message,
    };

    if (err.details !== undefined) {
      errorPayload.details = err.details;
    }

    res.status(err.statusCode).json({
      success: false,
      error: errorPayload,
    });
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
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

  // Log only safe error metadata; never log request bodies, uploaded files, or secrets
  if (process.env.NODE_ENV !== 'test') {
    const errorName = err instanceof Error ? err.name : 'UnknownError';
    console.error(`[server-error] Unexpected ${errorName}`);
  }

  res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected internal server error occurred.',
    },
  });
}
