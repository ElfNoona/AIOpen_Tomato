import { Router } from 'express';
import {
  AppError,
  DEFAULT_RIDER_SPEED_KMH,
  ERROR_CODES,
  UuidParamSchema,
  estimateEtaMinutes,
  estimateEtaSeconds,
  haversineDistanceMeters,
  orderTrackChannel,
  type OrderStatus,
  type OrderTrackEvent,
  type RescueOutcome,
  type RescueStatus,
} from '@tomato/shared';
import { query } from '../../config/db';
import { createSubscriber } from '../../config/redis';
import { authenticate } from '../../middleware/auth';
import { validateParams } from '../../middleware/validate';
import { logger } from '../../utils/logger';
import { getRiderLastLocation, resolveOrderTrackingTarget } from '../riders/location.service';

export const trackingRouter = Router();

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;

interface TrackableOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  dropoff_lat: number;
  dropoff_lng: number;
  effective_dropoff_lat: number | null;
  effective_dropoff_lng: number | null;
  rescue_claimed_by: string | null;
  rescue_outcome: RescueOutcome | null;
  rest_lat: number;
  rest_lng: number;
}

trackingRouter.get(
  '/:id/track',
  authenticate,
  validateParams(UuidParamSchema),
  async (req, res) => {
    const { id: orderId } = req.validatedParams as { id: string };
    const user = req.user!;

    const orderRes = await query<TrackableOrderRow>(
      `SELECT o.id, o.customer_id, o.restaurant_id, o.assigned_rider_id, o.status,
              o.dropoff_lat, o.dropoff_lng, o.effective_dropoff_lat, o.effective_dropoff_lng,
              o.rescue_claimed_by, o.rescue_outcome,
              r.lat AS rest_lat, r.lng AS rest_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const isAdmin = user.role === 'admin';
    const isOwningRestaurant =
      user.role === 'restaurant' &&
      (user.restaurantId === order.restaurant_id || user.id === order.restaurant_id);
    const isAssignedRider = user.role === 'rider' && order.assigned_rider_id === user.id;
    const isRescueClaimant =
      user.role === 'customer' &&
      Boolean(order.rescue_claimed_by) &&
      order.rescue_claimed_by === user.id;
    const isOriginalCustomer = user.role === 'customer' && order.customer_id === user.id;

    // Original customer is blocked with 403 once claimed via Food Rescue
    if (isOriginalCustomer && order.rescue_claimed_by && order.rescue_claimed_by !== user.id) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Live tracking is restricted to the claiming customer after Food Rescue',
      );
    }

    if (
      !isAdmin &&
      !isOwningRestaurant &&
      !isAssignedRider &&
      !isRescueClaimant &&
      !isOriginalCustomer
    ) {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Not authorized to track this order');
    }

    const rescueRes = await query<{ id: string; status: RescueStatus }>(
      'SELECT id, status FROM rescue_listings WHERE order_id = $1',
      [order.id],
    );
    const rescueRow = rescueRes.rows[0];

    const dropoff = {
      lat: order.effective_dropoff_lat ?? order.dropoff_lat,
      lng: order.effective_dropoff_lng ?? order.dropoff_lng,
    };
    const etaTarget = resolveOrderTrackingTarget({
      status: order.status,
      dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
      effectiveDropoff:
        order.effective_dropoff_lat !== null && order.effective_dropoff_lng !== null
          ? { lat: order.effective_dropoff_lat, lng: order.effective_dropoff_lng }
          : null,
      pickup: { lat: order.rest_lat, lng: order.rest_lng },
    });

    const sub = createSubscriber();
    const channel = orderTrackChannel(order.id);
    let closed = false;
    let snapshotSent = false;
    const pendingMessages: string[] = [];

    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      sub.removeAllListeners('message');
      void sub
        .unsubscribe(channel)
        .catch(() => {})
        .finally(() => {
          void sub.quit().catch(() => {});
        });
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    req.socket?.on('close', cleanup);

    sub.on('message', (msgChannel, payload) => {
      if (closed || res.writableEnded || msgChannel !== channel) return;
      if (!snapshotSent) {
        pendingMessages.push(payload);
        return;
      }
      res.write(`data: ${payload}\n\n`);
    });

    try {
      // Subscribe BEFORE writing SNAPSHOT so no Pub/Sub events are missed between snapshot & subscribe
      await sub.subscribe(channel);
    } catch (err) {
      logger.error({ err, orderId: order.id }, 'Failed to subscribe Redis channel for SSE');
      cleanup();
      if (!res.writableEnded) res.end();
      return;
    }

    if (req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    const riderLoc = order.assigned_rider_id
      ? await getRiderLastLocation(order.assigned_rider_id)
      : null;

    const speedKmh =
      riderLoc?.speed_kmh && riderLoc.speed_kmh > 0
        ? riderLoc.speed_kmh
        : DEFAULT_RIDER_SPEED_KMH;

    const distanceMeters = riderLoc
      ? Math.round(haversineDistanceMeters({ lat: riderLoc.lat, lng: riderLoc.lng }, etaTarget))
      : null;
    const etaSeconds = riderLoc
      ? estimateEtaSeconds({ lat: riderLoc.lat, lng: riderLoc.lng }, etaTarget, speedKmh)
      : null;
    const etaMinutes = riderLoc
      ? estimateEtaMinutes({ lat: riderLoc.lat, lng: riderLoc.lng }, etaTarget, speedKmh)
      : null;

    if (closed || res.writableEnded) {
      cleanup();
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.status(200);
    res.flushHeaders();

    const snapshot: OrderTrackEvent = {
      type: 'SNAPSHOT',
      order_id: order.id,
      status: order.status,
      rider_id: order.assigned_rider_id,
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            ...(riderLoc.heading !== undefined ? { heading: riderLoc.heading } : {}),
            ...(riderLoc.speed_kmh !== undefined ? { speed_kmh: riderLoc.speed_kmh } : {}),
          }
        : null,
      dropoff,
      distance_meters: distanceMeters,
      eta_seconds: etaSeconds,
      eta_minutes: etaMinutes,
      rescue: rescueRow
        ? {
            listing_id: rescueRow.id,
            status: rescueRow.status,
            outcome: order.rescue_outcome,
          }
        : null,
      timestamp: new Date().toISOString(),
    };

    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    snapshotSent = true;
    for (const msg of pendingMessages) {
      if (!closed && !res.writableEnded) {
        res.write(`data: ${msg}\n\n`);
      }
    }
    pendingMessages.length = 0;
  },
);

