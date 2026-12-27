import {
  AppError,
  ERROR_CODES,
  orderTrackChannel,
  riderOrdersKey,
  type CreateOrderInput,
  type DietaryType,
  type OrderItemInput,
  type OrderStatus,
  type OrderTrackEvent,
  type PaymentStatus,
  type RescueOutcome,
  type UpdateOrderStatusInput,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { redis } from '../../config/redis';
import type { AuthenticatedUser } from '../../middleware/auth';
import { hashRequestPayload } from '../../utils/crypto';
import { logger } from '../../utils/logger';
import { cacheOrderMeta, orderMetaCacheKey } from '../riders/location.service';
import {
  assertActorCanTransition,
  assertLegalOrderTransition,
  computeCancellationFlags,
} from './stateMachine';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  items: OrderItemInput[];
  total: string | number;
  dietary_type: DietaryType;
  dropoff_lat: number;
  dropoff_lng: number;
  payment_status: PaymentStatus;
  paid_at: string | null;
  payment_event_id: string | null;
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
  effective_dropoff_lat?: number | null;
  effective_dropoff_lng?: number | null;
  rescue_claimed_by?: string | null;
  rescue_outcome?: RescueOutcome | null;
}

export interface OrderHistoryRow {
  id: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus;
  actor_id: string | null;
  actor_role: string | null;
  reason: string | null;
  created_at: string;
}

export interface OrderDto {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  items: OrderItemInput[];
  total: number;
  dietary_type: DietaryType;
  dropoff: { lat: number; lng: number };
  payment_status: PaymentStatus;
  paid_at: string | null;
  payment_event_id: string | null;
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
  history?: OrderHistoryRow[];
}

export type OrderReadyHook = (orderId: string) => Promise<void>;

let onOrderReadyHook: OrderReadyHook | null = null;

/**
 * Registers the async dispatch trigger (wired by Phase 4 BullMQ dispatch queue).
 */
export function registerOrderReadyHook(hook: OrderReadyHook): void {
  onOrderReadyHook = hook;
}

export function serializeOrder(row: OrderRow, history?: OrderHistoryRow[]): OrderDto {
  const lat = row.effective_dropoff_lat ?? row.dropoff_lat;
  const lng = row.effective_dropoff_lng ?? row.dropoff_lng;
  const dto: OrderDto = {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    status: row.status,
    items: row.items,
    total: Number(row.total),
    dietary_type: row.dietary_type,
    dropoff: { lat, lng },
    payment_status: row.payment_status,
    paid_at: row.paid_at,
    payment_event_id: row.payment_event_id,
    cancellation_fee_applied: row.cancellation_fee_applied,
    payment_refund_required: row.payment_refund_required,
    cancel_reason: row.cancel_reason,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (history) {
    dto.history = history;
  }
  return dto;
}

function computeOrderTotal(items: OrderItemInput[], fallbackTotal?: number): number {
  let hasAnyPrice = false;
  let computedSum = 0;

  for (const item of items) {
    const unitPrice = item.price ?? item.unit_price;
    const qty = item.quantity ?? item.qty ?? 1;
    if (typeof unitPrice === 'number' && Number.isFinite(unitPrice)) {
      hasAnyPrice = true;
      computedSum += unitPrice * qty;
    }
  }

  if (hasAnyPrice) {
    return Math.round(computedSum * 100) / 100;
  }

  if (typeof fallbackTotal === 'number' && Number.isFinite(fallbackTotal)) {
    return Math.round(fallbackTotal * 100) / 100;
  }

  throw new AppError(
    400,
    ERROR_CODES.VALIDATION_ERROR,
    'Order total is required when items do not include prices',
  );
}

export async function createOrder(
  user: AuthenticatedUser,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ status: number; body: OrderDto }> {
  const endpoint = '/api/orders';
  const requestHash = hashRequestPayload(input);
  const total = computeOrderTotal(input.items, input.total);

  return withTransaction(async (client) => {
    // Serialize concurrent requests sharing the same (user, endpoint, idempotency_key)
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `${user.id}:${endpoint}:${idempotencyKey}`,
    ]);

    const existingIdem = await client.query<{
      request_hash: string;
      response_status: number;
      response_body: OrderDto;
    }>(
      `SELECT request_hash, response_status, response_body
       FROM idempotency_keys
       WHERE user_id = $1 AND endpoint = $2 AND idempotency_key = $3`,
      [user.id, endpoint, idempotencyKey],
    );

    if (existingIdem.rowCount && existingIdem.rowCount > 0) {
      const record = existingIdem.rows[0]!;
      if (record.request_hash !== requestHash) {
        throw new AppError(
          409,
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return {
        status: record.response_status,
        body: record.response_body,
      };
    }

    const restCheck = await client.query<{ id: string }>(
      'SELECT id FROM restaurants WHERE id = $1',
      [input.restaurant_id],
    );
    if (!restCheck.rowCount || restCheck.rowCount === 0) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Restaurant not found');
    }

    const orderRes = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, items, total, dietary_type, dropoff_lat, dropoff_lng, payment_status
       )
       VALUES ($1, $2, 'PLACED', $3::jsonb, $4, $5, $6, $7, 'PENDING')
       RETURNING *`,
      [
        user.id,
        input.restaurant_id,
        JSON.stringify(input.items),
        total,
        input.dietary_type,
        input.dropoff.lat,
        input.dropoff.lng,
      ],
    );

    const orderRow = orderRes.rows[0]!;

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role)
       VALUES ($1, NULL, 'PLACED', $2, $3)`,
      [orderRow.id, user.id, user.role],
    );

    const dto = serializeOrder(orderRow);

    await client.query(
      `INSERT INTO idempotency_keys (idempotency_key, user_id, endpoint, request_hash, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [idempotencyKey, user.id, endpoint, requestHash, 201, JSON.stringify(dto)],
    );

    return { status: 201, body: dto };
  });
}

export async function getOrderById(orderId: string, user: AuthenticatedUser): Promise<OrderDto | Record<string, unknown>> {
  const res = await query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = res.rows[0];
  if (!order) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
  }

  const isAdmin = user.role === 'admin';
  const isOriginalCustomer = user.role === 'customer' && order.customer_id === user.id;
  const isOwningRestaurant =
    user.role === 'restaurant' &&
    (user.restaurantId === order.restaurant_id || user.id === order.restaurant_id);
  const isAssignedRider = user.role === 'rider' && order.assigned_rider_id === user.id;
  const isRescueClaimant =
    user.role === 'customer' && Boolean(order.rescue_claimed_by) && order.rescue_claimed_by === user.id;

  if (!isAdmin && !isOriginalCustomer && !isOwningRestaurant && !isAssignedRider && !isRescueClaimant) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Not authorized to view this order');
  }

  const historyRes = await query<OrderHistoryRow>(
    `SELECT id, from_status, to_status, actor_id, actor_role, reason, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId],
  );

  // If Food Rescue claimed this parcel, the original customer sees a redacted summary (no new dropoff/route)
  if (isOriginalCustomer && order.rescue_claimed_by && order.rescue_claimed_by !== user.id) {
    const totalNum = Number(order.total);
    return {
      id: order.id,
      customer_id: order.customer_id,
      restaurant_id: order.restaurant_id,
      status: order.status,
      total: totalNum,
      payment_status: order.payment_status,
      rescue_outcome: order.rescue_outcome ?? 'CLAIMED',
      estimated_refund: Math.round(totalNum * 0.5 * 100) / 100,
      redacted: true,
      message: 'This parcel was claimed via Food Rescue. Dropoff details are restricted to the claiming customer.',
      created_at: order.created_at,
      updated_at: order.updated_at,
    };
  }

  return serializeOrder(order, historyRes.rows);
}

export async function listOrdersForUser(
  user: AuthenticatedUser,
  statusFilter?: OrderStatus,
  limit = 100,
): Promise<OrderDto[]> {
  const safeLimit = Math.min(Math.max(1, limit), 200);
  const params: unknown[] = [];
  const clauses: string[] = [];

  if (user.role === 'customer') {
    params.push(user.id);
    clauses.push(`(customer_id = $${params.length} OR rescue_claimed_by = $${params.length})`);
  } else if (user.role === 'restaurant') {
    params.push(user.restaurantId ?? user.id);
    clauses.push(`restaurant_id = $${params.length}`);
  } else if (user.role === 'rider') {
    params.push(user.id);
    clauses.push(`assigned_rider_id = $${params.length}`);
  }

  if (statusFilter) {
    params.push(statusFilter);
    clauses.push(`status = $${params.length}`);
  }

  params.push(safeLimit);
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await query<OrderRow>(
    `SELECT * FROM orders ${whereClause} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );

  return res.rows.map((row) => serializeOrder(row));
}

export async function updateOrderStatus(
  orderId: string,
  user: AuthenticatedUser,
  input: UpdateOrderStatusInput,
): Promise<OrderDto> {
  const targetStatus = input.status;
  let clearedRiderId: string | null = null;
  let activeRiderIdForSet: string | null = null;

  const updated = await withTransaction(async (client) => {
    // Fixed lock order: orders -> offers -> riders
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    assertActorCanTransition(order, targetStatus, user);
    assertLegalOrderTransition(order.status, targetStatus);

    // M6 payment gating: PLACED -> ACCEPTED requires payment_status === 'PAID'
    if (order.status === 'PLACED' && targetStatus === 'ACCEPTED' && order.payment_status !== 'PAID') {
      throw new AppError(
        402,
        ERROR_CODES.PAYMENT_REQUIRED,
        'Order payment must succeed before restaurant acceptance',
        { order_id: order.id, payment_status: order.payment_status },
      );
    }

    let nextAssignedRiderId = order.assigned_rider_id;
    let cancellationFeeApplied = order.cancellation_fee_applied;
    let paymentRefundRequired = order.payment_refund_required;
    let cancelReason = order.cancel_reason;

    if (targetStatus === 'CANCELLED') {
      const flags = computeCancellationFlags(order, user);
      cancellationFeeApplied = flags.cancellationFeeApplied;
      paymentRefundRequired = flags.paymentRefundRequired;
      cancelReason = input.reason ?? cancelReason;

      // Lock any PENDING offers on this order in deterministic ID order and expire them
      const pendingOffers = await client.query<{ id: string }>(
        `SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING' ORDER BY id FOR UPDATE`,
        [order.id],
      );
      if (pendingOffers.rowCount && pendingOffers.rowCount > 0) {
        await client.query(
          `UPDATE offers
           SET status = 'EXPIRED', responded_at = NOW()
           WHERE id = ANY($1::uuid[])`,
          [pendingOffers.rows.map((o) => o.id)],
        );
      }

      if (order.assigned_rider_id) {
        await client.query(
          'SELECT id FROM riders WHERE id = $1 FOR UPDATE',
          [order.assigned_rider_id],
        );
        await client.query(
          `UPDATE riders
           SET active_orders = GREATEST(0, active_orders - 1), updated_at = NOW()
           WHERE id = $1`,
          [order.assigned_rider_id],
        );
        clearedRiderId = order.assigned_rider_id;
        nextAssignedRiderId = null;
      }
    } else if (targetStatus === 'DELIVERED') {
      if (order.assigned_rider_id) {
        // Avoid double-decrement if Food Rescue expiry already decremented capacity
        if (order.rescue_outcome !== 'EXPIRED_WRITEOFF') {
          await client.query(
            'SELECT id FROM riders WHERE id = $1 FOR UPDATE',
            [order.assigned_rider_id],
          );
          await client.query(
            `UPDATE riders
             SET active_orders = GREATEST(0, active_orders - 1), updated_at = NOW()
             WHERE id = $1`,
            [order.assigned_rider_id],
          );
        }
        clearedRiderId = order.assigned_rider_id;
      }
    } else if (targetStatus === 'PICKED_UP' && order.assigned_rider_id) {
      activeRiderIdForSet = order.assigned_rider_id;
    }

    const updatedRes = await client.query<OrderRow>(
      `UPDATE orders
       SET status = $2::text,
           assigned_rider_id = $3,
           cancellation_fee_applied = $4,
           payment_refund_required = $5,
           cancel_reason = $6,
           accepted_at = CASE WHEN $2::text = 'ACCEPTED' THEN COALESCE(accepted_at, NOW()) ELSE accepted_at END,
           ready_at = CASE WHEN $2::text = 'READY' THEN COALESCE(ready_at, NOW()) ELSE ready_at END,
           picked_up_at = CASE WHEN $2::text = 'PICKED_UP' THEN COALESCE(picked_up_at, NOW()) ELSE picked_up_at END,
           delivered_at = CASE WHEN $2::text = 'DELIVERED' THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
           cancelled_at = CASE WHEN $2::text = 'CANCELLED' THEN COALESCE(cancelled_at, NOW()) ELSE cancelled_at END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        order.id,
        targetStatus,
        nextAssignedRiderId,
        cancellationFeeApplied,
        paymentRefundRequired,
        cancelReason,
      ],
    );

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [order.id, order.status, targetStatus, user.id, user.role, input.reason ?? null],
    );

    return serializeOrder(updatedRes.rows[0]!);
  });

  // Post-commit Redis cleanup / tracking update
  try {
    if (clearedRiderId) {
      await redis.srem(riderOrdersKey(clearedRiderId), updated.id);
      await redis.del(orderMetaCacheKey(updated.id));
    } else if (activeRiderIdForSet) {
      await redis.sadd(riderOrdersKey(activeRiderIdForSet), updated.id);
      await cacheOrderMeta({
        order_id: updated.id,
        status: updated.status,
        dropoff: updated.dropoff,
      });
    }

    const trackEvent: OrderTrackEvent = {
      type: updated.status === 'CANCELLED' ? 'ORDER_CANCELLED' : 'STATUS_CHANGED',
      order_id: updated.id,
      status: updated.status,
      rider_id: updated.assigned_rider_id,
      dropoff: updated.dropoff,
      timestamp: new Date().toISOString(),
    };
    await redis.publish(orderTrackChannel(updated.id), JSON.stringify(trackEvent));
  } catch (err) {
    logger.warn({ err, orderId: updated.id }, 'Post-commit Redis sync warning on status update');
  }

  // Trigger async BullMQ dispatch when order reaches READY (never dispatch inside HTTP)
  if (updated.status === 'READY' && onOrderReadyHook) {
    await onOrderReadyHook(updated.id);
  }

  return updated;
}

