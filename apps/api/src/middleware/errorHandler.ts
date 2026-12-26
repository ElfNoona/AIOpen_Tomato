import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError, ERROR_CODES, formatApiError } from '@tomato/shared';
import { logger } from '../utils/logger';

export function notFoundHandler(req: Request, res: Response): void {
  res
    .status(404)
    .json(formatApiError(ERROR_CODES.NOT_FOUND, `Route ${req.method} ${req.originalUrl} not found`));
}

interface PgLikeError {
  code?: string;
  constraint?: string;
  detail?: string;
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      logger.error({ err, path: req.originalUrl }, 'AppError 5xx');
    }
    res.status(err.statusCode).json(err.toJSON());
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json(
      formatApiError(
        ERROR_CODES.VALIDATION_ERROR,
        'Validation failed',
        err.issues.map((issue) => ({
          path: issue.path.map(String).join('.'),
          message: issue.message,
        })),
      ),
    );
    return;
  }

  if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
    res.status(400).json(formatApiError(ERROR_CODES.VALIDATION_ERROR, 'Malformed JSON request body'));
    return;
  }

  const pgErr = err as PgLikeError;
  if (pgErr && typeof pgErr.code === 'string') {
    if (pgErr.code === '23505') {
      res.status(409).json(formatApiError(ERROR_CODES.CONFLICT, 'Resource conflict'));
      return;
    }
    if (pgErr.code === '23514' && pgErr.constraint === 'chk_rider_capacity') {
      res.status(409).json(
        formatApiError(ERROR_CODES.CAPACITY_EXCEEDED, 'Rider active order capacity exceeded'),
      );
      return;
    }
    if (pgErr.code === '22P02') {
      res.status(400).json(formatApiError(ERROR_CODES.VALIDATION_ERROR, 'Invalid identifier format'));
      return;
    }
  }

  logger.error({ err, method: req.method, path: req.originalUrl }, 'Unhandled API error');
  res
    .status(500)
    .json(formatApiError(ERROR_CODES.INTERNAL_ERROR, 'An unexpected internal error occurred'));
}

