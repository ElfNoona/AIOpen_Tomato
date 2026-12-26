import type { NextFunction, Request, Response } from 'express';
import { type ZodType } from 'zod';
import { AppError, ERROR_CODES } from '@tomato/shared';

function formatZodIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }) {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

export function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const body = req.body === undefined ? {} : req.body;
    const result = schema.safeParse(body);
    if (!result.success) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Request body validation failed',
        formatZodIssues(result.error),
      );
    }
    req.body = result.data;
    next();
  };
}

export function validateQuery<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Query parameter validation failed',
        formatZodIssues(result.error),
      );
    }
    // Express 5 req.query is read-only/getter; never mutate it
    req.validatedQuery = result.data;
    next();
  };
}

export function validateParams<T>(schema: ZodType<T>) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.params);
    if (!result.success) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Path parameter validation failed',
        formatZodIssues(result.error),
      );
    }
    req.validatedParams = result.data;
    next();
  };
}

