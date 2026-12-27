import { describe, expect, it } from 'vitest';
import {
  resolveOrderTrackingTarget,
} from '../src/modules/riders/location.service';
import {
  SUPPORT_FUNCTION_DECLARATIONS,
  formatDeterministicAnswer,
} from '../src/modules/support/support.service';
import {
  classifyOrderDelayDeterministic,
  type OrderDetailsToolOutput,
  type OrderTimelineToolOutput,
} from '../src/modules/support/support.tools';

describe('Phase 5 Unit — classifyOrderDelayDeterministic', () => {
  const now = new Date('2026-12-27T12:00:00.000Z').getTime();

  function makeOrder(overrides: Record<string, unknown> = {}) {
    return {
      id: '11111111-1111-4111-8111-111111111111',
      customer_id: 'cust-1',
      restaurant_id: 'rest-1',
      restaurant_name: 'Spice Route',
      assigned_rider_id: null,
      status: 'PLACED' as const,
      items: [{ name: 'Dosa', quantity: 1, price: 100 }],
      total: 100,
      dietary_type: 'VEG' as const,
      dropoff_lat: 12.98,
      dropoff_lng: 77.6,
      effective_dropoff_lat: null,
      effective_dropoff_lng: null,
      rescue_claimed_by: null,
      rescue_outcome: null,
      payment_status: 'PAID' as const,
      paid_at: '2026-12-27T11:58:00.000Z',
      cancellation_fee_applied: false,
      payment_refund_required: false,
      cancel_reason: null,
      accepted_at: null,
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      created_at: '2026-12-27T11:58:00.000Z',
      updated_at: '2026-12-27T11:58:00.000Z',
      ...overrides,
    };
  }

  it('classifies CANCELLED and DELIVERED accurately', () => {
    const cancelled = classifyOrderDelayDeterministic(
      makeOrder({ status: 'CANCELLED', cancel_reason: 'Out of stock' }),
      null,
      null,
      0,
      now,
    );
    expect(cancelled.delay_reason).toBe('CANCELLED');
    expect(cancelled.explanation).toContain('Out of stock');

    const delivered = classifyOrderDelayDeterministic(
      makeOrder({ status: 'DELIVERED' }),
      0,
      0,
      1,
      now,
    );
    expect(delivered.delay_reason).toBe('NO_DELAY');
    expect(delivered.eta_minutes).toBe(0);
  });

  it('classifies PAYMENT_PENDING vs paid PLACED boundaries', () => {
    const unpaid = classifyOrderDelayDeterministic(
      makeOrder({ status: 'PLACED', payment_status: 'PENDING', paid_at: null }),
      null,
      null,
      0,
      now,
    );
    expect(unpaid.delay_reason).toBe('PAYMENT_PENDING');

    // Paid 4m59s ago -> NO_DELAY
    const paidRecent = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'PLACED',
        payment_status: 'PAID',
        paid_at: new Date(now - 4 * 60_000 - 59_000).toISOString(),
      }),
      null,
      null,
      0,
      now,
    );
    expect(paidRecent.delay_reason).toBe('NO_DELAY');

    // Paid 5m01s ago -> KITCHEN_PREP_DELAY
    const paidStale = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'PLACED',
        payment_status: 'PAID',
        paid_at: new Date(now - 5 * 60_000 - 1_000).toISOString(),
      }),
      null,
      null,
      0,
      now,
    );
    expect(paidStale.delay_reason).toBe('KITCHEN_PREP_DELAY');
  });

  it('classifies ACCEPTED KITCHEN_PREP_DELAY around the 15-minute threshold', () => {
    const justBelow = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'ACCEPTED',
        accepted_at: new Date(now - 14 * 60_000 - 59_000).toISOString(),
      }),
      null,
      null,
      0,
      now,
    );
    expect(justBelow.delay_reason).toBe('NO_DELAY');

    const atThreshold = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'ACCEPTED',
        accepted_at: new Date(now - 15 * 60_000).toISOString(),
      }),
      null,
      null,
      0,
      now,
    );
    expect(atThreshold.delay_reason).toBe('KITCHEN_PREP_DELAY');
  });

  it('classifies READY WAITING_FOR_RIDER (unassigned or assigned >5m) with offer count', () => {
    const unassigned = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'READY',
        assigned_rider_id: null,
        ready_at: new Date(now - 3 * 60_000).toISOString(),
      }),
      null,
      null,
      2,
      now,
    );
    expect(unassigned.delay_reason).toBe('WAITING_FOR_RIDER');
    expect(unassigned.offer_attempts).toBe(2);
    expect(unassigned.explanation).toContain('2 offer attempt');

    const assignedFresh = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'READY',
        assigned_rider_id: 'rider-1',
        ready_at: new Date(now - 4 * 60_000).toISOString(),
      }),
      1.2,
      3,
      1,
      now,
    );
    expect(assignedFresh.delay_reason).toBe('NO_DELAY');

    const assignedDelayed = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'READY',
        assigned_rider_id: 'rider-1',
        ready_at: new Date(now - 5 * 60_000 - 1_000).toISOString(),
      }),
      1.2,
      3,
      1,
      now,
    );
    expect(assignedDelayed.delay_reason).toBe('WAITING_FOR_RIDER');
  });

  it('classifies PICKED_UP TRAFFIC_OR_DISTANCE around 20-minute and 3-km thresholds', () => {
    const normal = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'PICKED_UP',
        assigned_rider_id: 'rider-1',
        picked_up_at: new Date(now - 10 * 60_000).toISOString(),
      }),
      1.5,
      4,
      1,
      now,
    );
    expect(normal.delay_reason).toBe('NO_DELAY');

    const farDistance = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'PICKED_UP',
        assigned_rider_id: 'rider-1',
        picked_up_at: new Date(now - 5 * 60_000).toISOString(),
      }),
      3.5,
      9,
      1,
      now,
    );
    expect(farDistance.delay_reason).toBe('TRAFFIC_OR_DISTANCE');

    const longTransit = classifyOrderDelayDeterministic(
      makeOrder({
        status: 'PICKED_UP',
        assigned_rider_id: 'rider-1',
        picked_up_at: new Date(now - 20 * 60_000).toISOString(),
      }),
      1.1,
      3,
      1,
      now,
    );
    expect(longTransit.delay_reason).toBe('TRAFFIC_OR_DISTANCE');
  });
});

describe('Phase 5 Unit — tool security, fallback formatting & tracking target resolution', () => {
  it('never exposes user_id, customer_id, or role in Gemini FunctionDeclarations', () => {
    expect(SUPPORT_FUNCTION_DECLARATIONS.length).toBe(4);
    for (const decl of SUPPORT_FUNCTION_DECLARATIONS) {
      const propNames = Object.keys(decl.parameters?.properties ?? {});
      expect(propNames).not.toContain('user_id');
      expect(propNames).not.toContain('customer_id');
      expect(propNames).not.toContain('role');
      expect(propNames).not.toContain('rider_id');
    }
  });

  it('formats deterministic fallback answers across every delay_reason without undefined/NaN placeholders', () => {
    const reasons = [
      'NO_DELAY',
      'PAYMENT_PENDING',
      'WAITING_FOR_RIDER',
      'KITCHEN_PREP_DELAY',
      'TRAFFIC_OR_DISTANCE',
      'CANCELLED',
    ] as const;

    const details: OrderDetailsToolOutput = {
      found: true,
      order_id: 'ord-123',
      status: 'READY',
      payment_status: 'PAID',
      restaurant_name: 'Bengaluru Bites',
      total: 420,
      eta_minutes: 6,
      distance_meters: 2400,
    };
    const timeline: OrderTimelineToolOutput = {
      found: true,
      order_id: 'ord-123',
      status_history: [],
      dispatch_offers: [
        {
          attempt: 1,
          status: 'EXPIRED',
          created_at: '2026-12-27T12:00:00Z',
          expires_at: '2026-12-27T12:00:30Z',
          responded_at: '2026-12-27T12:00:30Z',
        },
      ],
    };

    for (const reason of reasons) {
      const text = formatDeterministicAnswer(details, timeline, {
        found: true,
        order_id: 'ord-123',
        order_status: 'READY',
        delay_reason: reason,
        explanation: `Classified as ${reason}.`,
        elapsed_minutes: 8,
        offer_attempts: 1,
        eta_minutes: 6,
      });
      expect(text).toContain('ord-123');
      expect(text).toContain('READY');
      expect(text).toContain(reason);
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('[object Object]');
    }
  });

  it('resolves pickup target when READY and effective Food Rescue dropoff when PICKED_UP', () => {
    const pickup = { lat: 12.971, lng: 77.591 };
    const origDropoff = { lat: 12.981, lng: 77.601 };
    const rescueDropoff = { lat: 12.965, lng: 77.585 };

    expect(
      resolveOrderTrackingTarget({
        status: 'READY',
        pickup,
        dropoff: origDropoff,
        effectiveDropoff: rescueDropoff,
      }),
    ).toEqual(pickup);

    expect(
      resolveOrderTrackingTarget({
        status: 'PICKED_UP',
        pickup,
        dropoff: origDropoff,
        effectiveDropoff: null,
      }),
    ).toEqual(origDropoff);

    expect(
      resolveOrderTrackingTarget({
        status: 'PICKED_UP',
        pickup,
        dropoff: origDropoff,
        effectiveDropoff: rescueDropoff,
      }),
    ).toEqual(rescueDropoff);
  });
});

