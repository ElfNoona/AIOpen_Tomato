import type { NextFunction, Request, Response } from 'express';
import { AppError, ERROR_CODES, type UserRole } from '@tomato/shared';
import { verifyJwt } from '../utils/crypto';

export interface AuthenticatedUser {
  id: string;
  role: UserRole;
  email: string;
  name: string;
  restaurantId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      validatedQuery?: unknown;
      validatedParams?: unknown;
    }
  }
}

function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) return token;
  }

  // Fallback for browser EventSource SSE connections that cannot set Authorization headers
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }

  return null;
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Missing authentication token');
  }

  try {
    const payload = verifyJwt(token);
    req.user = {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      name: payload.name,
      restaurantId: payload.restaurantId,
    };
    next();
  } catch {
    throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Invalid or expired token');
  }
}

export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractToken(req);
  if (!token) {
    next();
    return;
  }

  try {
    const payload = verifyJwt(token);
    req.user = {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      name: payload.name,
      restaurantId: payload.restaurantId,
    };
  } catch {
    // Ignore invalid optional tokens
  }
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      throw new AppError(401, ERROR_CODES.UNAUTHORIZED, 'Authentication required');
    }
    if (!allowedRoles.includes(req.user.role)) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        `Role '${req.user.role}' is not authorized for this action`,
      );
    }
    next();
  };
}

