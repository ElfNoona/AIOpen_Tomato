import {
  AppError,
  ERROR_CODES,
  orderTrackChannel,
  riderOrdersKey,
  type OfferStatus,
  type OrderStatus,
  type OrderTrackEvent,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { redis } from '../../config/redis';
import { logger } from '../../utils/logger';
import { enqueueOrderDispatch } from '../dispatch/dispatch.queue';
import { cacheOrderMeta, getRiderLastLocation } from './location.service';

export interface RiderOfferItem {
  offer_id: string;
  order_id: string;
  attempt: number;
  expires_at: string;
}

export interface AcceptOfferResult {
  accepted: boolean;
  offer_id: string;
  order_id: string;
  rider_id: string;
  active_orders: number;
  capacity: number;
}

export async function getPendingOffersForRider(
  riderId: string,
): Promise<RiderOfferItem[]> {
  const res = await query<{
    id: string;
    order_id: string;
    attempt: number;
    expires_at: string;
  }>(
    `SELECT id, order_id, attempt, expires_at
     FROM offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId],
  );

  return res.rows.map((row) => ({
    offer_id: row.id,
    order_id: row.order_id,
    attempt: row.attempt,
    expires_at: row.expires_at,
  }));
}

type AcceptOutcome =
  | {
      kind: 'ACCEPTED';
      result: AcceptOfferResult;
      dropoff: { lat: number; lng: number };
      orderStatus: OrderStatus;
    }
  | {
      kind: 'EXPIRED';
      shouldRedispatch: boolean;
      orderId: string;
      nextAttempt: number;
    }
  | {
      kind: 'CAPACITY_FULL';
      orderId: string;
      nextAttempt: number;
    }
  | {
      kind: 'ALREADY_RESOLVED';
      status: OfferStatus;
    }
  | {
      kind: 'ORDER_UNAVAILABLE';
    };

export async function acceptOffer(
  riderId: string,
  offerId: string,
): Promise<AcceptOfferResult> {
  // Non-locking lookup to obtain order_id, restaurant pickup coords, and ownership before acquiring fixed lock order
  const lookup = await query<{
    order_id: string;
    rider_id: string;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT off.order_id, off.rider_id, r.lat AS rest_lat, r.lng AS rest_lng
     FROM offers off
     JOIN orders o ON o.id = off.order_id
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE off.id = $1`,
    [offerId],
  );
  const offerMeta = lookup.rows[0];
  if (!offerMeta) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Offer not found');
  }
  if (offerMeta.rider_id !== riderId) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Offer does not belong to this rider');
  }

  const outcome = await withTransaction(async (client): Promise<AcceptOutcome> => {
    // Strict lock order: orders -> offers -> riders
    const orderRes = await client.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
      dropoff_lat: number;
      dropoff_lng: number;
      effective_dropoff_lat: number | null;
      effective_dropoff_lng: number | null;
    }>(
      `SELECT id, status, assigned_rider_id, dropoff_lat, dropoff_lng,
              effective_dropoff_lat, effective_dropoff_lng
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [offerMeta.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) {
      return { kind: 'ORDER_UNAVAILABLE' };
    }

    const offerRes = await client.query<{
      id: string;
      status: OfferStatus;
      attempt: number;
      expires_at: string;
    }>(
      'SELECT id, status, attempt, expires_at FROM offers WHERE id = $1 FOR UPDATE',
      [offerId],
    );
    const offer = offerRes.rows[0]!;

    const riderRes = await client.query<{
      id: string;
      capacity: number;
      active_orders: number;
    }>('SELECT id, capacity, active_orders FROM riders WHERE id = $1 FOR UPDATE', [
      riderId,
    ]);
    const rider = riderRes.rows[0];
    if (!rider) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Rider profile not found');
    }

    const isExpiredByTime = new Date(offer.expires_at).getTime() <= Date.now();

    if (offer.status === 'EXPIRED') {
      return {
        kind: 'EXPIRED',
        shouldRedispatch: false,
        orderId: order.id,
        nextAttempt: offer.attempt + 1,
      };
    }

    if (offer.status === 'PENDING' && isExpiredByTime) {
      await client.query(
        `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offer.id],
      );
      return {
        kind: 'EXPIRED',
        shouldRedispatch: order.status === 'READY' && order.assigned_rider_id === null,
        orderId: order.id,
        nextAttempt: offer.attempt + 1,
      };
    }

    if (offer.status !== 'PENDING') {
      return { kind: 'ALREADY_RESOLVED', status: offer.status };
    }

    if (order.status !== 'READY' || order.assigned_rider_id !== null) {
      await client.query(
        `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offer.id],
      );
      return { kind: 'ORDER_UNAVAILABLE' };
    }

    if (rider.active_orders >= rider.capacity) {
      // Mark offer rejected, commit, and immediately re-dispatch instead of waiting 30s
      await client.query(
        `UPDATE offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
        [offer.id],
      );
      return {
        kind: 'CAPACITY_FULL',
        orderId: order.id,
        nextAttempt: offer.attempt + 1,
      };
    }

    await client.query(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offer.id],
    );
    await client.query(
      `UPDATE orders SET assigned_rider_id = $2, updated_at = NOW() WHERE id = $1`,
      [order.id, riderId],
    );
    await client.query(
      `UPDATE riders SET active_orders = active_orders + 1, updated_at = NOW() WHERE id = $1`,
      [riderId],
    );

    return {
      kind: 'ACCEPTED',
      result: {
        accepted: true,
        offer_id: offer.id,
        order_id: order.id,
        rider_id: riderId,
        active_orders: rider.active_orders + 1,
        capacity: rider.capacity,
      },
      dropoff: {
        lat: order.effective_dropoff_lat ?? order.dropoff_lat,
        lng: order.effective_dropoff_lng ?? order.dropoff_lng,
      },
      orderStatus: order.status,
    };
  });

  if (outcome.kind === 'EXPIRED') {
    if (outcome.shouldRedispatch) {
      await enqueueOrderDispatch(outcome.orderId, outcome.nextAttempt);
    }
    throw new AppError(409, ERROR_CODES.OFFER_EXPIRED, 'Dispatch offer has expired');
  }

  if (outcome.kind === 'CAPACITY_FULL') {
    await enqueueOrderDispatch(outcome.orderId, outcome.nextAttempt);
    throw new AppError(
      409,
      ERROR_CODES.CAPACITY_EXCEEDED,
      'Rider active order capacity exceeded; order queued for re-dispatch',
    );
  }

  if (outcome.kind === 'ALREADY_RESOLVED') {
    throw new AppError(
      409,
      ERROR_CODES.OFFER_ALREADY_RESOLVED,
      `Offer is already ${outcome.status}`,
    );
  }

  if (outcome.kind === 'ORDER_UNAVAILABLE') {
    throw new AppError(
      409,
      ERROR_CODES.CONFLICT,
      'Order is no longer available for rider assignment',
    );
  }

  // Post-commit Redis tracking cache + Pub/Sub notification
  try {
    await redis.sadd(riderOrdersKey(riderId), outcome.result.order_id);
    await cacheOrderMeta({
      order_id: outcome.result.order_id,
      status: outcome.orderStatus,
      dropoff: outcome.dropoff,
      pickup: { lat: offerMeta.rest_lat, lng: offerMeta.rest_lng },
    });
    const riderLoc = await getRiderLastLocation(riderId);
    const event: OrderTrackEvent = {
      type: 'RIDER_ASSIGNED',
      order_id: outcome.result.order_id,
      status: outcome.orderStatus,
      rider_id: riderId,
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            ...(riderLoc.heading !== undefined ? { heading: riderLoc.heading } : {}),
            ...(riderLoc.speed_kmh !== undefined ? { speed_kmh: riderLoc.speed_kmh } : {}),
          }
        : null,
      dropoff: outcome.dropoff,
      timestamp: new Date().toISOString(),
    };
    await redis.publish(orderTrackChannel(outcome.result.order_id), JSON.stringify(event));
  } catch (err) {
    logger.warn(
      { err, orderId: outcome.result.order_id, riderId },
      'Post-commit Redis sync warning on offer accept',
    );
  }

  return outcome.result;
}

