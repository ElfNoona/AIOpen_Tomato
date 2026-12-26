export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  ILLEGAL_TRANSITION: 'ILLEGAL_TRANSITION',
  PAYMENT_REQUIRED: 'PAYMENT_REQUIRED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  OFFER_EXPIRED: 'OFFER_EXPIRED',
  OFFER_ALREADY_RESOLVED: 'OFFER_ALREADY_RESOLVED',
  NO_RIDERS_AVAILABLE: 'NO_RIDERS_AVAILABLE',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  REPLAY_DETECTED: 'REPLAY_DETECTED',
  ITEM_NOT_RESCUABLE: 'ITEM_NOT_RESCUABLE',
  RESCUE_NOT_AVAILABLE: 'RESCUE_NOT_AVAILABLE',
  RESCUE_SELF_CLAIM_BLOCKED: 'RESCUE_SELF_CLAIM_BLOCKED',
  RESCUE_PROXIMITY_BLOCKED: 'RESCUE_PROXIMITY_BLOCKED',
  EVAL_DISABLED: 'EVAL_DISABLED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface ApiErrorBody {
  code: ErrorCode | string;
  message: string;
  details?: unknown;
}

export interface ApiErrorResponse {
  error: ApiErrorBody;
}

export function formatApiError(
  code: ErrorCode | string,
  message: string,
  details?: unknown,
): ApiErrorResponse {
  const error: ApiErrorBody = { code, message };
  if (details !== undefined) {
    error.details = details;
  }
  return { error };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode | string;
  public readonly details?: unknown;

  constructor(
    statusCode: number,
    code: ErrorCode | string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toJSON(): ApiErrorResponse {
    return formatApiError(this.code, this.message, this.details);
  }
}

