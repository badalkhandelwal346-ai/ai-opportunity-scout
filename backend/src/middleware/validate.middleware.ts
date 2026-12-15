import type { NextFunction, Request, Response } from 'express';
import type { ZodType } from 'zod';
import { BadRequestError } from '../utils/appError.js';

export interface ValidateBodyOptions {
  defaultEmptyObject?: boolean;
}

export function validateBody<T>(
  schema: ZodType<T>,
  options: ValidateBodyOptions = {},
) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const rawBody =
      options.defaultEmptyObject && req.body === undefined ? {} : req.body;
    const parsed = schema.safeParse(rawBody);
    if (!parsed.success) {
      next(
        new BadRequestError(
          'Request validation failed.',
          'VALIDATION_ERROR',
          parsed.error.flatten(),
        ),
      );
      return;
    }
    req.body = parsed.data;
    next();
  };
}

export function validateQuery<T>(schema: ZodType<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      next(
        new BadRequestError(
          'Query parameter validation failed.',
          'VALIDATION_ERROR',
          parsed.error.flatten(),
        ),
      );
      return;
    }
    res.locals.validatedQuery = parsed.data;
    next();
  };
}

export function validateParams<T>(schema: ZodType<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.params);
    if (!parsed.success) {
      next(
        new BadRequestError(
          'Path parameter validation failed.',
          'VALIDATION_ERROR',
          parsed.error.flatten(),
        ),
      );
      return;
    }
    res.locals.validatedParams = parsed.data;
    next();
  };
}
