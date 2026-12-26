import {
  ALLOWED_ORDER_TRANSITIONS,
  AppError,
  ERROR_CODES,
  type OrderStatus,
  type UserRole,
} from '@tomato/shared';

export interface TransitionOrderContext {
  status: OrderStatus;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  payment_status: string;
}

export interface TransitionActor {
  id: string;
  role: UserRole;
  restaurantId?: string;
}

export interface CancellationFlags {
  cancellationFeeApplied: boolean;
  paymentRefundRequired: boolean;
}

export function isLegalOrderTransition(from: OrderStatus, to: OrderStatus): boolean {
  const allowed = ALLOWED_ORDER_TRANSITIONS[from];
  return allowed.includes(to);
}

export function assertLegalOrderTransition(from: OrderStatus, to: OrderStatus): void {
  if (!isLegalOrderTransition(from, to)) {
    throw new AppError(
      409,
      ERROR_CODES.ILLEGAL_TRANSITION,
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed: ALLOWED_ORDER_TRANSITIONS[from] },
    );
  }
}

export function assertActorCanTransition(
  order: TransitionOrderContext,
  targetStatus: OrderStatus,
  actor: TransitionActor,
): void {
  if (actor.role === 'admin') {
    return;
  }

  const isOwningRestaurant =
    actor.role === 'restaurant' &&
    (actor.restaurantId === order.restaurant_id || actor.id === order.restaurant_id);
  const isOwningCustomer = actor.role === 'customer' && actor.id === order.customer_id;
  const isAssignedRider = actor.role === 'rider' && actor.id === order.assigned_rider_id;

  if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
    if (!isOwningRestaurant) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        `Only the owning restaurant or admin can transition an order to ${targetStatus}`,
      );
    }
    return;
  }

  if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
    if (!isAssignedRider) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        `Only the assigned rider or admin can transition an order to ${targetStatus}`,
      );
    }
    return;
  }

  if (targetStatus === 'CANCELLED') {
    if (actor.role === 'rider') {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Riders cannot cancel orders');
    }
    if (!isOwningCustomer && !isOwningRestaurant) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only the owning customer, owning restaurant, or admin can cancel this order',
      );
    }
    return;
  }

  throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Unauthorized order transition');
}

export function computeCancellationFlags(
  order: TransitionOrderContext,
  actor: TransitionActor,
): CancellationFlags {
  const cancellationFeeApplied =
    actor.role === 'customer' && (order.status === 'ACCEPTED' || order.status === 'READY');

  const paymentRefundRequired =
    (actor.role === 'restaurant' || actor.role === 'admin') && order.payment_status === 'PAID';

  return {
    cancellationFeeApplied,
    paymentRefundRequired,
  };
}

