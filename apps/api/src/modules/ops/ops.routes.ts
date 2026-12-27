import { Router } from 'express';
import {
  RIDER_GEO_KEY,
  riderAliveKey,
  riderRescueKey,
  type DietaryType,
  type OrderStatus,
  type PaymentStatus,
  type RescueOutcome,
  type RescueStatus,
} from '@tomato/shared';
import { query } from '../../config/db';
import { redis } from '../../config/redis';
import { authenticate, requireRole } from '../../middleware/auth';
import { computeCurrentRescuePrice } from '../rescue/rescue.geo';
import { riderLocationCacheKey } from '../riders/location.service';

export const opsRouter = Router();

opsRouter.get(
  '/snapshot',
  authenticate,
  requireRole('admin'),
  async (_req, res) => {
    const [
      doubleAssignRes,
      multiPendingRes,
      capViolationsRes,
      orderCountsRes,
      ridersRes,
      ordersRes,
      pendingOffersRes,
      rescuesRes,
    ] = await Promise.all([
      query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM (
           SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
         ) t`,
      ),
      query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM (
           SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING COUNT(*) > 1
         ) t`,
      ),
      query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM riders
         WHERE active_orders > capacity OR active_orders < 0`,
      ),
      query<{
        total: string;
        placed: string;
        accepted: string;
        ready: string;
        waiting_for_rider: string;
        picked_up: string;
        delivered: string;
        cancelled: string;
      }>(
        `SELECT
           COUNT(*)::text AS total,
           COUNT(*) FILTER (WHERE status = 'PLACED')::text AS placed,
           COUNT(*) FILTER (WHERE status = 'ACCEPTED')::text AS accepted,
           COUNT(*) FILTER (WHERE status = 'READY')::text AS ready,
           COUNT(*) FILTER (WHERE status = 'READY' AND assigned_rider_id IS NULL)::text AS waiting_for_rider,
           COUNT(*) FILTER (WHERE status = 'PICKED_UP')::text AS picked_up,
           COUNT(*) FILTER (WHERE status = 'DELIVERED')::text AS delivered,
           COUNT(*) FILTER (WHERE status = 'CANCELLED')::text AS cancelled
         FROM orders`,
      ),
      query<{
        id: string;
        capacity: number;
        active_orders: number;
        last_lat: number | null;
        last_lng: number | null;
      }>(
        `SELECT id, capacity, active_orders, last_lat, last_lng
         FROM riders
         ORDER BY created_at DESC
         LIMIT 150`,
      ),
      query<{
        id: string;
        status: OrderStatus;
        payment_status: PaymentStatus;
        total: string | number;
        restaurant_id: string;
        restaurant_name: string;
        rest_lat: number;
        rest_lng: number;
        assigned_rider_id: string | null;
        dropoff_lat: number;
        dropoff_lng: number;
        effective_dropoff_lat: number | null;
        effective_dropoff_lng: number | null;
        rescue_outcome: RescueOutcome | null;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT o.id, o.status, o.payment_status, o.total,
                o.restaurant_id, r.name AS restaurant_name,
                r.lat AS rest_lat, r.lng AS rest_lng,
                o.assigned_rider_id, o.dropoff_lat, o.dropoff_lng,
                o.effective_dropoff_lat, o.effective_dropoff_lng,
                o.rescue_outcome, o.created_at, o.updated_at
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         ORDER BY o.created_at DESC
         LIMIT 50`,
      ),
      query<{
        id: string;
        order_id: string;
        rider_id: string;
        attempt: number;
        expires_at: string;
      }>(
        `SELECT id, order_id, rider_id, attempt, expires_at
         FROM offers
         WHERE status = 'PENDING' AND expires_at > NOW()
         ORDER BY expires_at ASC
         LIMIT 100`,
      ),
      query<{
        id: string;
        order_id: string;
        status: RescueStatus;
        original_price: string | number;
        base_rescue_price: string | number;
        min_rescue_price: string | number;
        claimed_price: string | number | null;
        dietary_type: DietaryType;
        origin_lat: number;
        origin_lng: number;
        expires_at: string;
        created_at: string;
      }>(
        `SELECT id, order_id, status, original_price, base_rescue_price,
                min_rescue_price, claimed_price, dietary_type,
                origin_lat, origin_lng, expires_at, created_at
         FROM rescue_listings
         WHERE status = 'RESCUABLE' OR updated_at > NOW() - INTERVAL '30 minutes'
         ORDER BY created_at DESC
         LIMIT 50`,
      ),
    ]);

    const riderIds = ridersRes.rows.map((r) => r.id);
    let aliveValues: Array<string | null> = [];
    let locValues: Array<string | null> = [];
    let rescueValues: Array<string | null> = [];
    let geoPositions: Array<[string, string] | null> = [];

    if (riderIds.length > 0) {
      const [alive, locs, rescues, geos] = await Promise.all([
        redis.mget(...riderIds.map(riderAliveKey)),
        redis.mget(...riderIds.map(riderLocationCacheKey)),
        redis.mget(...riderIds.map(riderRescueKey)),
        redis.geopos(RIDER_GEO_KEY, ...riderIds),
      ]);
      aliveValues = alive;
      locValues = locs;
      rescueValues = rescues;
      geoPositions = geos as Array<[string, string] | null>;
    }

    let onlineCount = 0;
    const riders = ridersRes.rows.map((row, idx) => {
      const online = aliveValues[idx] === '1';
      if (online) onlineCount += 1;

      let lat = row.last_lat;
      let lng = row.last_lng;

      const cachedLocRaw = locValues[idx];
      if (cachedLocRaw) {
        try {
          const parsed = JSON.parse(cachedLocRaw) as { lat: number; lng: number };
          lat = parsed.lat;
          lng = parsed.lng;
        } catch {
          // ignore
        }
      } else if (geoPositions[idx] && geoPositions[idx]![0] && geoPositions[idx]![1]) {
        lng = Number(geoPositions[idx]![0]);
        lat = Number(geoPositions[idx]![1]);
      }

      return {
        id: row.id,
        capacity: row.capacity,
        active_orders: row.active_orders,
        online,
        carrying_rescue: Boolean(rescueValues[idx]),
        lat,
        lng,
      };
    });

    const orders = ordersRes.rows.map((o) => ({
      id: o.id,
      status: o.status,
      payment_status: o.payment_status,
      total: Number(o.total),
      restaurant_id: o.restaurant_id,
      restaurant_name: o.restaurant_name,
      assigned_rider_id: o.assigned_rider_id,
      pickup: { lat: o.rest_lat, lng: o.rest_lng },
      effective_dropoff: {
        lat: o.effective_dropoff_lat ?? o.dropoff_lat,
        lng: o.effective_dropoff_lng ?? o.dropoff_lng,
      },
      rescue_outcome: o.rescue_outcome,
      created_at: o.created_at,
      updated_at: o.updated_at,
    }));

    const nowMs = Date.now();
    const rescues = rescuesRes.rows.map((rl) => {
      const originalPrice = Number(rl.original_price);
      const { currentPrice } = computeCurrentRescuePrice({
        originalPrice,
        baseRescuePrice: Number(rl.base_rescue_price),
        minRescuePrice: Number(rl.min_rescue_price),
        createdAtMs: new Date(rl.created_at).getTime(),
        expiresAtMs: new Date(rl.expires_at).getTime(),
        nowMs,
      });

      return {
        id: rl.id,
        order_id: rl.order_id,
        status: rl.status,
        original_price: originalPrice,
        current_price: currentPrice,
        claimed_price: rl.claimed_price !== null ? Number(rl.claimed_price) : null,
        dietary_type: rl.dietary_type,
        expires_at: rl.expires_at,
        lat: rl.origin_lat,
        lng: rl.origin_lng,
      };
    });

    const oc = orderCountsRes.rows[0]!;
    const activeRescuesCount = rescues.filter((r) => r.status === 'RESCUABLE').length;

    res.status(200).json({
      invariants: {
        double_assignments: Number(doubleAssignRes.rows[0]?.cnt ?? 0),
        multi_pending_orders: Number(multiPendingRes.rows[0]?.cnt ?? 0),
        capacity_violations: Number(capViolationsRes.rows[0]?.cnt ?? 0),
      },
      counts: {
        online_riders: onlineCount,
        total_orders: Number(oc.total),
        placed: Number(oc.placed),
        accepted: Number(oc.accepted),
        ready: Number(oc.ready),
        waiting_for_rider: Number(oc.waiting_for_rider),
        picked_up: Number(oc.picked_up),
        delivered: Number(oc.delivered),
        cancelled: Number(oc.cancelled),
        pending_offers: pendingOffersRes.rows.length,
        active_rescues: activeRescuesCount,
      },
      riders,
      orders,
      pending_offers: pendingOffersRes.rows,
      rescues,
      timestamp: new Date().toISOString(),
    });
  },
);

