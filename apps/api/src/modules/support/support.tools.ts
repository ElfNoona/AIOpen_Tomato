import {
  AppError,
  DEFAULT_RIDER_SPEED_KMH,
  ERROR_CODES,
  estimateEtaMinutes,
  estimateEtaSeconds,
  haversineDistanceKm,
  haversineDistanceMeters,
  type DelayClassification,
  type DietaryType,
  type OrderStatus,
  type PaymentStatus,
  type RescueOutcome,
} from '@tomato/shared';
import { query } from '../../config/db';
import type { AuthenticatedUser } from '../../middleware/auth';
import { getRiderLastLocation } from '../riders/location.service';

interface SupportOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  restaurant_name: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  items: unknown;
  total: string | number;
  dietary_type: DietaryType;
  dropoff_lat: number;
  dropoff_lng: number;
  effective_dropoff_lat: number | null;
  effective_dropoff_lng: number | null;
  rescue_claimed_by: string | null;
  rescue_outcome: RescueOutcome | null;
  payment_status: PaymentStatus;
  paid_at: string | null;
  cancellation_fee_applied: boolean;
  payment_refund_required: boolean;
  cancel_reason: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderDetailsToolOutput {
  found: boolean;
  order_id: string | null;
  status?: OrderStatus;
  payment_status?: PaymentStatus;
  restaurant_name?: string;
  total?: number;
  dietary_type?: DietaryType;
  items?: unknown;
  assigned_rider_id?: string | null;
  rider_location?: { lat: number; lng: number; updated_at: string } | null;
  distance_meters?: number | null;
  eta_seconds?: number | null;
  eta_minutes?: number | null;
  created_at?: string;
  accepted_at?: string | null;
  ready_at?: string | null;
  picked_up_at?: string | null;
  delivered_at?: string | null;
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  rescue_outcome?: RescueOutcome | null;
  redacted?: boolean;
}

export interface OrderTimelineToolOutput {
  found: boolean;
  order_id: string | null;
  status_history: Array<{
    from_status: string | null;
    to_status: string;
    actor_role: string | null;
    reason: string | null;
    created_at: string;
  }>;
  dispatch_offers: Array<{
    attempt: number;
    status: string;
    created_at: string;
    expires_at: string;
    responded_at: string | null;
  }>;
}

export interface RecentOrdersToolOutput {
  orders: Array<{
    order_id: string;
    status: OrderStatus;
    payment_status: PaymentStatus;
    restaurant_name: string;
    total: number;
    created_at: string;
  }>;
}

export interface ClassifyDelayToolOutput {
  found: boolean;
  order_id: string | null;
  order_status?: OrderStatus;
  delay_reason: DelayClassification;
  explanation: string;
  elapsed_minutes: number | null;
  offer_attempts: number;
  eta_minutes: number | null;
}

async function resolveScopedOrder(
  user: AuthenticatedUser,
  orderId?: string,
): Promise<SupportOrderRow | null> {
  if (orderId) {
    const res = await query<SupportOrderRow>(
      `SELECT o.*, r.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    const row = res.rows[0];
    if (!row) {
      return null;
    }
    if (
      user.role === 'customer' &&
      row.customer_id !== user.id &&
      row.rescue_claimed_by !== user.id
    ) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Not authorized to inspect this order');
    }
    return row;
  }

  if (user.role === 'customer') {
    const res = await query<SupportOrderRow>(
      `SELECT o.*, r.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.customer_id = $1 OR o.rescue_claimed_by = $1
       ORDER BY o.created_at DESC
       LIMIT 1`,
      [user.id],
    );
    return res.rows[0] ?? null;
  }

  const res = await query<SupportOrderRow>(
    `SELECT o.*, r.name AS restaurant_name
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     ORDER BY o.created_at DESC
     LIMIT 1`,
  );
  return res.rows[0] ?? null;
}

export async function assertSupportOrderAccess(
  user: AuthenticatedUser,
  orderId?: string,
): Promise<void> {
  if (!orderId) return;
  const res = await query<{
    id: string;
    customer_id: string;
    rescue_claimed_by: string | null;
  }>('SELECT id, customer_id, rescue_claimed_by FROM orders WHERE id = $1', [orderId]);
  const row = res.rows[0];
  if (!row) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
  }
  if (
    user.role === 'customer' &&
    row.customer_id !== user.id &&
    row.rescue_claimed_by !== user.id
  ) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Not authorized to ask about this order');
  }
}

export function classifyOrderDelayDeterministic(
  order: SupportOrderRow,
  riderDistanceKm: number | null,
  etaMinutes: number | null,
  offerAttempts: number,
  nowMs: number = Date.now(),
): ClassifyDelayToolOutput {
  const createdMs = new Date(order.created_at).getTime();
  const elapsedMinutes = Math.max(0, Math.round((nowMs - createdMs) / 60_000));

  if (order.status === 'CANCELLED') {
    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'CANCELLED',
      explanation: order.cancel_reason
        ? `Order was cancelled (${order.cancel_reason}).`
        : 'Order was cancelled.',
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: null,
    };
  }

  if (order.status === 'DELIVERED') {
    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'NO_DELAY',
      explanation: 'Order has already been delivered.',
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: 0,
    };
  }

  if (order.status === 'PLACED') {
    if (order.payment_status !== 'PAID') {
      return {
        found: true,
        order_id: order.id,
        order_status: order.status,
        delay_reason: 'PAYMENT_PENDING',
        explanation: `Payment is currently ${order.payment_status}; restaurant acceptance is waiting on payment confirmation.`,
        elapsed_minutes: elapsedMinutes,
        offer_attempts: offerAttempts,
        eta_minutes: null,
      };
    }

    const paidBaseMs = order.paid_at ? new Date(order.paid_at).getTime() : createdMs;
    const waitingAcceptMins = Math.max(0, (nowMs - paidBaseMs) / 60_000);
    if (waitingAcceptMins >= 5) {
      return {
        found: true,
        order_id: order.id,
        order_status: order.status,
        delay_reason: 'KITCHEN_PREP_DELAY',
        explanation: `Payment succeeded ${Math.round(waitingAcceptMins)} minutes ago, awaiting restaurant acceptance.`,
        elapsed_minutes: elapsedMinutes,
        offer_attempts: offerAttempts,
        eta_minutes: null,
      };
    }

    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'NO_DELAY',
      explanation: 'Payment succeeded; order is awaiting initial restaurant confirmation.',
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: null,
    };
  }

  if (order.status === 'ACCEPTED') {
    const acceptedMs = order.accepted_at ? new Date(order.accepted_at).getTime() : createdMs;
    const prepMins = Math.max(0, (nowMs - acceptedMs) / 60_000);
    if (prepMins >= 15) {
      return {
        found: true,
        order_id: order.id,
        order_status: order.status,
        delay_reason: 'KITCHEN_PREP_DELAY',
        explanation: `Kitchen has been preparing the order for ${Math.round(prepMins)} minutes.`,
        elapsed_minutes: elapsedMinutes,
        offer_attempts: offerAttempts,
        eta_minutes: null,
      };
    }
    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'NO_DELAY',
      explanation: `Kitchen is preparing your order (${Math.round(prepMins)} min elapsed).`,
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: null,
    };
  }

  if (order.status === 'READY') {
    if (!order.assigned_rider_id) {
      return {
        found: true,
        order_id: order.id,
        order_status: order.status,
        delay_reason: 'WAITING_FOR_RIDER',
        explanation: `Order is ready at ${order.restaurant_name} and dispatch is assigning a rider (${offerAttempts} offer attempt(s)).`,
        elapsed_minutes: elapsedMinutes,
        offer_attempts: offerAttempts,
        eta_minutes: etaMinutes,
      };
    }
    const readyMs = order.ready_at ? new Date(order.ready_at).getTime() : createdMs;
    const readyWaitMins = Math.max(0, (nowMs - readyMs) / 60_000);
    if (readyWaitMins >= 5) {
      return {
        found: true,
        order_id: order.id,
        order_status: order.status,
        delay_reason: 'WAITING_FOR_RIDER',
        explanation: `Rider is assigned and heading to the restaurant for pickup (${Math.round(readyWaitMins)} min since ready).`,
        elapsed_minutes: elapsedMinutes,
        offer_attempts: offerAttempts,
        eta_minutes: etaMinutes,
      };
    }
    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'NO_DELAY',
      explanation: 'Food is ready and a rider is assigned for pickup.',
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: etaMinutes,
    };
  }

  // PICKED_UP
  const pickedMs = order.picked_up_at ? new Date(order.picked_up_at).getTime() : createdMs;
  const transitMins = Math.max(0, (nowMs - pickedMs) / 60_000);
  if (transitMins >= 20 || (riderDistanceKm !== null && riderDistanceKm > 3)) {
    return {
      found: true,
      order_id: order.id,
      order_status: order.status,
      delay_reason: 'TRAFFIC_OR_DISTANCE',
      explanation:
        riderDistanceKm !== null
          ? `Rider is en route (${riderDistanceKm.toFixed(2)} km remaining, ~${etaMinutes ?? '?'} min ETA).`
          : `Order has been in transit for ${Math.round(transitMins)} minutes.`,
      elapsed_minutes: elapsedMinutes,
      offer_attempts: offerAttempts,
      eta_minutes: etaMinutes,
    };
  }

  return {
    found: true,
    order_id: order.id,
    order_status: order.status,
    delay_reason: 'NO_DELAY',
    explanation:
      etaMinutes !== null
        ? `Rider is on the way (~${etaMinutes} min ETA).`
        : 'Rider has picked up the order and is on the way.',
    elapsed_minutes: elapsedMinutes,
    offer_attempts: offerAttempts,
    eta_minutes: etaMinutes,
  };
}

export function createSupportTools(user: AuthenticatedUser) {
  return {
    async get_order_details(args: { order_id?: string }): Promise<OrderDetailsToolOutput> {
      const order = await resolveScopedOrder(user, args.order_id);
      if (!order) {
        return { found: false, order_id: args.order_id ?? null };
      }

      const isRedactedOriginal =
        user.role === 'customer' &&
        order.customer_id === user.id &&
        Boolean(order.rescue_claimed_by) &&
        order.rescue_claimed_by !== user.id;

      if (isRedactedOriginal) {
        return {
          found: true,
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          restaurant_name: order.restaurant_name,
          total: Number(order.total),
          dietary_type: order.dietary_type,
          rescue_outcome: order.rescue_outcome,
          redacted: true,
          created_at: order.created_at,
        };
      }

      const dropoff = {
        lat: order.effective_dropoff_lat ?? order.dropoff_lat,
        lng: order.effective_dropoff_lng ?? order.dropoff_lng,
      };
      const riderLoc = order.assigned_rider_id
        ? await getRiderLastLocation(order.assigned_rider_id)
        : null;
      const speedKmh =
        riderLoc?.speed_kmh && riderLoc.speed_kmh > 0
          ? riderLoc.speed_kmh
          : DEFAULT_RIDER_SPEED_KMH;

      const distanceMeters = riderLoc
        ? Math.round(haversineDistanceMeters({ lat: riderLoc.lat, lng: riderLoc.lng }, dropoff))
        : null;
      const etaSeconds = riderLoc
        ? estimateEtaSeconds({ lat: riderLoc.lat, lng: riderLoc.lng }, dropoff, speedKmh)
        : null;
      const etaMinutes = riderLoc
        ? estimateEtaMinutes({ lat: riderLoc.lat, lng: riderLoc.lng }, dropoff, speedKmh)
        : null;

      return {
        found: true,
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        restaurant_name: order.restaurant_name,
        total: Number(order.total),
        dietary_type: order.dietary_type,
        items: order.items,
        assigned_rider_id: order.assigned_rider_id,
        rider_location: riderLoc
          ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.updated_at }
          : null,
        distance_meters: distanceMeters,
        eta_seconds: etaSeconds,
        eta_minutes: etaMinutes,
        created_at: order.created_at,
        accepted_at: order.accepted_at,
        ready_at: order.ready_at,
        picked_up_at: order.picked_up_at,
        delivered_at: order.delivered_at,
        cancelled_at: order.cancelled_at,
        cancel_reason: order.cancel_reason,
        rescue_outcome: order.rescue_outcome,
      };
    },

    async get_order_timeline(args: { order_id?: string }): Promise<OrderTimelineToolOutput> {
      const order = await resolveScopedOrder(user, args.order_id);
      if (!order) {
        return {
          found: false,
          order_id: args.order_id ?? null,
          status_history: [],
          dispatch_offers: [],
        };
      }

      const [histRes, offersRes] = await Promise.all([
        query<{
          from_status: string | null;
          to_status: string;
          actor_role: string | null;
          reason: string | null;
          created_at: string;
        }>(
          `SELECT from_status, to_status, actor_role, reason, created_at
           FROM order_status_history
           WHERE order_id = $1
           ORDER BY created_at ASC`,
          [order.id],
        ),
        query<{
          attempt: number;
          status: string;
          created_at: string;
          expires_at: string;
          responded_at: string | null;
        }>(
          `SELECT attempt, status, created_at, expires_at, responded_at
           FROM offers
           WHERE order_id = $1
           ORDER BY attempt ASC, created_at ASC`,
          [order.id],
        ),
      ]);

      return {
        found: true,
        order_id: order.id,
        status_history: histRes.rows,
        dispatch_offers: offersRes.rows,
      };
    },

    async list_my_recent_orders(): Promise<RecentOrdersToolOutput> {
      const res =
        user.role === 'customer'
          ? await query<{
              id: string;
              status: OrderStatus;
              payment_status: PaymentStatus;
              restaurant_name: string;
              total: string | number;
              created_at: string;
            }>(
              `SELECT o.id, o.status, o.payment_status, r.name AS restaurant_name, o.total, o.created_at
               FROM orders o
               JOIN restaurants r ON r.id = o.restaurant_id
               WHERE o.customer_id = $1 OR o.rescue_claimed_by = $1
               ORDER BY o.created_at DESC
               LIMIT 5`,
              [user.id],
            )
          : await query<{
              id: string;
              status: OrderStatus;
              payment_status: PaymentStatus;
              restaurant_name: string;
              total: string | number;
              created_at: string;
            }>(
              `SELECT o.id, o.status, o.payment_status, r.name AS restaurant_name, o.total, o.created_at
               FROM orders o
               JOIN restaurants r ON r.id = o.restaurant_id
               ORDER BY o.created_at DESC
               LIMIT 5`,
            );

      return {
        orders: res.rows.map((r) => ({
          order_id: r.id,
          status: r.status,
          payment_status: r.payment_status,
          restaurant_name: r.restaurant_name,
          total: Number(r.total),
          created_at: r.created_at,
        })),
      };
    },

    async classify_delay(args: { order_id?: string }): Promise<ClassifyDelayToolOutput> {
      const order = await resolveScopedOrder(user, args.order_id);
      if (!order) {
        return {
          found: false,
          order_id: args.order_id ?? null,
          delay_reason: 'NO_DELAY',
          explanation: 'No matching order found.',
          elapsed_minutes: null,
          offer_attempts: 0,
          eta_minutes: null,
        };
      }

      const [offerCountRes, riderLoc] = await Promise.all([
        query<{ cnt: string }>('SELECT COUNT(*) AS cnt FROM offers WHERE order_id = $1', [
          order.id,
        ]),
        order.assigned_rider_id
          ? getRiderLastLocation(order.assigned_rider_id)
          : Promise.resolve(null),
      ]);

      const dropoff = {
        lat: order.effective_dropoff_lat ?? order.dropoff_lat,
        lng: order.effective_dropoff_lng ?? order.dropoff_lng,
      };
      const speedKmh =
        riderLoc?.speed_kmh && riderLoc.speed_kmh > 0
          ? riderLoc.speed_kmh
          : DEFAULT_RIDER_SPEED_KMH;
      const distanceKm = riderLoc
        ? haversineDistanceKm({ lat: riderLoc.lat, lng: riderLoc.lng }, dropoff)
        : null;
      const etaMinutes = riderLoc
        ? estimateEtaMinutes({ lat: riderLoc.lat, lng: riderLoc.lng }, dropoff, speedKmh)
        : null;

      return classifyOrderDelayDeterministic(
        order,
        distanceKm,
        etaMinutes,
        Number(offerCountRes.rows[0]?.cnt ?? 0),
      );
    },
  };
}

