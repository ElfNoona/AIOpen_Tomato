import { describe, expect, it } from 'vitest';
import { AppError, ORDER_STATUSES, type OrderStatus, type UserRole } from '@tomato/shared';
import {
  assertActorCanTransition,
  assertLegalOrderTransition,
  computeCancellationFlags,
  isLegalOrderTransition,
  type TransitionOrderContext,
} from '../src/modules/orders/stateMachine';

describe('orders/stateMachine — exhaustive transitions', () => {
  const expectedAllowed = new Set<string>([
    'PLACED->ACCEPTED',
    'PLACED->CANCELLED',
    'ACCEPTED->READY',
    'ACCEPTED->CANCELLED',
    'READY->PICKED_UP',
    'READY->CANCELLED',
    'PICKED_UP->DELIVERED',
  ]);

  it('enforces the exact 36-pair state transition matrix', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const key = `${from}->${to}`;
        const shouldAllow = expectedAllowed.has(key);
        expect(isLegalOrderTransition(from, to), key).toBe(shouldAllow);

        if (shouldAllow) {
          expect(() => assertLegalOrderTransition(from, to), key).not.toThrow();
        } else {
          let thrown: unknown;
          try {
            assertLegalOrderTransition(from, to);
          } catch (err) {
            thrown = err;
          }
          expect(thrown, `Expected ${key} to throw AppError`).toBeInstanceOf(AppError);
          const appErr = thrown as AppError;
          expect(appErr.statusCode).toBe(409);
          expect(appErr.code).toBe('ILLEGAL_TRANSITION');
        }
      }
    }
  });

  it('explicitly rejects PICKED_UP -> CANCELLED and DELIVERED -> CANCELLED with 409 ILLEGAL_TRANSITION', () => {
    for (const from of ['PICKED_UP', 'DELIVERED'] as OrderStatus[]) {
      expect(() => assertLegalOrderTransition(from, 'CANCELLED')).toThrowError(AppError);
      try {
        assertLegalOrderTransition(from, 'CANCELLED');
      } catch (err) {
        expect((err as AppError).statusCode).toBe(409);
        expect((err as AppError).code).toBe('ILLEGAL_TRANSITION');
      }
    }
  });
});

describe('orders/stateMachine — role authorization & cancellation flags', () => {
  const baseOrder: TransitionOrderContext = {
    status: 'PLACED',
    customer_id: 'cust-1',
    restaurant_id: 'rest-1',
    assigned_rider_id: 'rider-1',
    payment_status: 'PAID',
  };

  const actors: Record<string, { id: string; role: UserRole; restaurantId?: string }> = {
    owningCustomer: { id: 'cust-1', role: 'customer' },
    otherCustomer: { id: 'cust-2', role: 'customer' },
    owningRestaurant: { id: 'rest-1', role: 'restaurant', restaurantId: 'rest-1' },
    otherRestaurant: { id: 'rest-2', role: 'restaurant', restaurantId: 'rest-2' },
    assignedRider: { id: 'rider-1', role: 'rider' },
    otherRider: { id: 'rider-2', role: 'rider' },
    admin: { id: 'admin-1', role: 'admin' },
  };

  it('enforces ACCEPTED / READY permissions', () => {
    for (const target of ['ACCEPTED', 'READY'] as OrderStatus[]) {
      expect(() => assertActorCanTransition(baseOrder, target, actors.owningRestaurant!)).not.toThrow();
      expect(() => assertActorCanTransition(baseOrder, target, actors.admin!)).not.toThrow();

      for (const denied of [
        actors.otherRestaurant!,
        actors.owningCustomer!,
        actors.assignedRider!,
      ]) {
        expect(() => assertActorCanTransition(baseOrder, target, denied)).toThrowError(AppError);
        try {
          assertActorCanTransition(baseOrder, target, denied);
        } catch (err) {
          expect((err as AppError).statusCode).toBe(403);
        }
      }
    }
  });

  it('enforces PICKED_UP / DELIVERED permissions', () => {
    for (const target of ['PICKED_UP', 'DELIVERED'] as OrderStatus[]) {
      expect(() => assertActorCanTransition(baseOrder, target, actors.assignedRider!)).not.toThrow();
      expect(() => assertActorCanTransition(baseOrder, target, actors.admin!)).not.toThrow();

      for (const denied of [
        actors.otherRider!,
        actors.owningCustomer!,
        actors.owningRestaurant!,
      ]) {
        expect(() => assertActorCanTransition(baseOrder, target, denied)).toThrowError(AppError);
        try {
          assertActorCanTransition(baseOrder, target, denied);
        } catch (err) {
          expect((err as AppError).statusCode).toBe(403);
        }
      }
    }
  });

  it('enforces CANCELLED permissions and prevents riders from cancelling', () => {
    expect(() => assertActorCanTransition(baseOrder, 'CANCELLED', actors.owningCustomer!)).not.toThrow();
    expect(() => assertActorCanTransition(baseOrder, 'CANCELLED', actors.owningRestaurant!)).not.toThrow();
    expect(() => assertActorCanTransition(baseOrder, 'CANCELLED', actors.admin!)).not.toThrow();

    for (const denied of [
      actors.otherCustomer!,
      actors.otherRestaurant!,
      actors.assignedRider!,
      actors.otherRider!,
    ]) {
      expect(() => assertActorCanTransition(baseOrder, 'CANCELLED', denied)).toThrowError(AppError);
      try {
        assertActorCanTransition(baseOrder, 'CANCELLED', denied);
      } catch (err) {
        expect((err as AppError).statusCode).toBe(403);
      }
    }
  });

  it('admin still cannot perform illegal state transitions', () => {
    expect(() => assertActorCanTransition(baseOrder, 'DELIVERED', actors.admin!)).not.toThrow();
    try {
      assertLegalOrderTransition('PLACED', 'DELIVERED');
      expect.unreachable('Should have thrown 409');
    } catch (err) {
      expect((err as AppError).statusCode).toBe(409);
      expect((err as AppError).code).toBe('ILLEGAL_TRANSITION');
    }
  });

  it('computes cancellation_fee_applied and payment_refund_required accurately', () => {
    expect(
      computeCancellationFlags({ ...baseOrder, status: 'PLACED' }, actors.owningCustomer!),
    ).toEqual({ cancellationFeeApplied: false, paymentRefundRequired: false });

    expect(
      computeCancellationFlags({ ...baseOrder, status: 'ACCEPTED' }, actors.owningCustomer!),
    ).toEqual({ cancellationFeeApplied: true, paymentRefundRequired: false });

    expect(
      computeCancellationFlags({ ...baseOrder, status: 'READY' }, actors.owningCustomer!),
    ).toEqual({ cancellationFeeApplied: true, paymentRefundRequired: false });

    expect(
      computeCancellationFlags(
        { ...baseOrder, status: 'ACCEPTED', payment_status: 'PAID' },
        actors.owningRestaurant!,
      ),
    ).toEqual({ cancellationFeeApplied: false, paymentRefundRequired: true });

    expect(
      computeCancellationFlags(
        { ...baseOrder, status: 'READY', payment_status: 'PENDING' },
        actors.admin!,
      ),
    ).toEqual({ cancellationFeeApplied: false, paymentRefundRequired: false });
  });
});

