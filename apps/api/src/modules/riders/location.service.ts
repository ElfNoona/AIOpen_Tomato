import {
  DEFAULT_RIDER_SPEED_KMH,
  RESCUE_GEO_KEY,
  RIDER_ALIVE_TTL_SECONDS,
  RIDER_GEO_KEY,
  estimateEtaMinutes,
  estimateEtaSeconds,
  haversineDistanceMeters,
  orderTrackChannel,
  riderAliveKey,
  riderOrdersKey,
  riderRescueKey,
  type OrderStatus,
  type OrderTrackEvent,
  type RiderLocationInput,
} from '@tomato/shared';
import { query } from '../../config/db';
import { redis } from '../../config/redis';
import { logger } from '../../utils/logger';

export interface CachedOrderMeta {
  order_id: string;
  status: OrderStatus;
  dropoff: { lat: number; lng: number };
  pickup?: { lat: number; lng: number };
}

export function resolveOrderTrackingTarget(params: {
  status: OrderStatus;
  dropoff: { lat: number; lng: number };
  effectiveDropoff?: { lat: number; lng: number } | null;
  pickup?: { lat: number; lng: number } | null;
}): { lat: number; lng: number } {
  if (params.status === 'READY' && params.pickup) {
    return params.pickup;
  }
  return params.effectiveDropoff ?? params.dropoff;
}

export interface StoredRiderLocation {
  lat: number;
  lng: number;
  heading?: number;
  speed_kmh?: number;
  updated_at: string;
}

export function riderLocationCacheKey(riderId: string): string {
  return `rider:loc:${riderId}`;
}

export function orderMetaCacheKey(orderId: string): string {
  return `order:meta:${orderId}`;
}

export async function cacheOrderMeta(meta: CachedOrderMeta): Promise<void> {
  await redis.set(orderMetaCacheKey(meta.order_id), JSON.stringify(meta), 'EX', 86_400);
}

export async function getRiderLastLocation(
  riderId: string,
): Promise<StoredRiderLocation | null> {
  const cached = await redis.get(riderLocationCacheKey(riderId));
  if (cached) {
    try {
      return JSON.parse(cached) as StoredRiderLocation;
    } catch {
      // fallback to GEO
    }
  }

  const pos = await redis.geopos(RIDER_GEO_KEY, riderId);
  if (pos[0] && pos[0][0] !== null && pos[0][1] !== null) {
    return {
      lng: Number(pos[0][0]),
      lat: Number(pos[0][1]),
      updated_at: new Date().toISOString(),
    };
  }
  return null;
}

export async function isRiderOnline(riderId: string): Promise<boolean> {
  const exists = await redis.exists(riderAliveKey(riderId));
  return exists === 1;
}

/**
 * Reconciles active rider order sets and order dropoff metadata in Redis on boot.
 */
export async function reconcileRiderRedisState(): Promise<{
  reconciledOrders: number;
  reconciledRescues: number;
}> {
  const activeOrders = await query<{
    id: string;
    assigned_rider_id: string;
    status: OrderStatus;
    dropoff_lat: number;
    dropoff_lng: number;
    effective_dropoff_lat: number | null;
    effective_dropoff_lng: number | null;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.assigned_rider_id, o.status, o.dropoff_lat, o.dropoff_lng,
            o.effective_dropoff_lat, o.effective_dropoff_lng,
            r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.assigned_rider_id IS NOT NULL
       AND o.status IN ('READY', 'PICKED_UP')
       AND (o.rescue_outcome IS NULL OR o.rescue_outcome != 'EXPIRED_WRITEOFF')`,
  );

  const activeRescues = await query<{
    id: string;
    rider_id: string;
  }>(
    `SELECT id, rider_id
     FROM rescue_listings
     WHERE status = 'RESCUABLE' AND expires_at > NOW()`,
  );

  // Clear existing rider:orders:* and rider:rescue:* keys for known riders before repopulating
  const allRiderIdsRes = await query<{ id: string }>('SELECT id FROM riders');
  const pipeline = redis.pipeline();

  for (const r of allRiderIdsRes.rows) {
    pipeline.del(riderOrdersKey(r.id));
    pipeline.del(riderRescueKey(r.id));
  }

  for (const row of activeOrders.rows) {
    const meta: CachedOrderMeta = {
      order_id: row.id,
      status: row.status,
      dropoff: {
        lat: row.effective_dropoff_lat ?? row.dropoff_lat,
        lng: row.effective_dropoff_lng ?? row.dropoff_lng,
      },
      pickup: {
        lat: row.rest_lat,
        lng: row.rest_lng,
      },
    };
    pipeline.sadd(riderOrdersKey(row.assigned_rider_id), row.id);
    pipeline.set(orderMetaCacheKey(row.id), JSON.stringify(meta), 'EX', 86_400);
  }

  for (const rescue of activeRescues.rows) {
    pipeline.set(riderRescueKey(rescue.rider_id), rescue.id, 'EX', 3600);
  }

  await pipeline.exec();

  logger.info(
    {
      reconciledOrders: activeOrders.rows.length,
      reconciledRescues: activeRescues.rows.length,
    },
    'Reconciled Redis rider order and rescue state from Postgres',
  );

  return {
    reconciledOrders: activeOrders.rows.length,
    reconciledRescues: activeRescues.rows.length,
  };
}

/**
 * Zero-DB 5-second rider location ingestion hot path.
 * Uses Redis PIPELINE for GEOADD, 60s TTL heartbeat, active-order fanout, and rescue GEO sync.
 */
export async function ingestRiderLocation(
  riderId: string,
  input: RiderLocationInput,
): Promise<{
  rider_id: string;
  lat: number;
  lng: number;
  online_ttl_seconds: number;
  fanned_out_orders: number;
}> {
  const nowIso = new Date().toISOString();
  const locationSnapshot: StoredRiderLocation = {
    lat: input.lat,
    lng: input.lng,
    ...(input.heading !== undefined ? { heading: input.heading } : {}),
    ...(input.speed_kmh !== undefined ? { speed_kmh: input.speed_kmh } : {}),
    updated_at: nowIso,
  };

  // Pipeline 1: Update GEO, 60s alive key, location snapshot, and read active order/rescue memberships
  const readPipeline = redis.pipeline();
  readPipeline.geoadd(RIDER_GEO_KEY, input.lng, input.lat, riderId);
  readPipeline.set(riderAliveKey(riderId), '1', 'EX', RIDER_ALIVE_TTL_SECONDS);
  readPipeline.set(riderLocationCacheKey(riderId), JSON.stringify(locationSnapshot), 'EX', 120);
  readPipeline.smembers(riderOrdersKey(riderId));
  readPipeline.get(riderRescueKey(riderId));

  const readResults = await readPipeline.exec();
  const activeOrderIds = (readResults?.[3]?.[1] as string[] | undefined) ?? [];
  const activeRescueListingId = (readResults?.[4]?.[1] as string | null | undefined) ?? null;

  if (activeOrderIds.length === 0 && !activeRescueListingId) {
    return {
      rider_id: riderId,
      lat: input.lat,
      lng: input.lng,
      online_ttl_seconds: RIDER_ALIVE_TTL_SECONDS,
      fanned_out_orders: 0,
    };
  }

  // Fetch cached dropoff metadata for all active orders in one roundtrip (still zero-DB!)
  const metaMap = new Map<string, CachedOrderMeta>();
  if (activeOrderIds.length > 0) {
    const metaKeys = activeOrderIds.map(orderMetaCacheKey);
    const metaRawValues = await redis.mget(...metaKeys);
    for (let i = 0; i < activeOrderIds.length; i += 1) {
      const raw = metaRawValues[i];
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as CachedOrderMeta;
          metaMap.set(activeOrderIds[i]!, parsed);
        } catch {
          // ignore malformed cache entry
        }
      }
    }
  }

  // Pipeline 2: Fan out SSE location + updating Haversine ETA to every active order + update rescue:geo
  const fanoutPipeline = redis.pipeline();
  const speedKmh =
    input.speed_kmh && input.speed_kmh > 0 ? input.speed_kmh : DEFAULT_RIDER_SPEED_KMH;

  for (const orderId of activeOrderIds) {
    const meta = metaMap.get(orderId);
    const dropoff = meta?.dropoff ?? null;
    const target = meta
      ? resolveOrderTrackingTarget({
          status: meta.status,
          dropoff: meta.dropoff,
          pickup: meta.pickup,
        })
      : null;
    const distanceMeters = target
      ? Math.round(haversineDistanceMeters({ lat: input.lat, lng: input.lng }, target))
      : null;
    const etaSeconds = target
      ? estimateEtaSeconds({ lat: input.lat, lng: input.lng }, target, speedKmh)
      : null;
    const etaMinutes = target
      ? estimateEtaMinutes({ lat: input.lat, lng: input.lng }, target, speedKmh)
      : null;

    const event: OrderTrackEvent = {
      type: 'RIDER_LOCATION',
      order_id: orderId,
      status: meta?.status ?? 'PICKED_UP',
      rider_id: riderId,
      rider_location: {
        lat: input.lat,
        lng: input.lng,
        ...(input.heading !== undefined ? { heading: input.heading } : {}),
        ...(input.speed_kmh !== undefined ? { speed_kmh: input.speed_kmh } : {}),
      },
      dropoff,
      distance_meters: distanceMeters,
      eta_seconds: etaSeconds,
      eta_minutes: etaMinutes,
      timestamp: nowIso,
    };

    fanoutPipeline.publish(orderTrackChannel(orderId), JSON.stringify(event));
  }

  if (activeRescueListingId) {
    fanoutPipeline.geoadd(RESCUE_GEO_KEY, input.lng, input.lat, activeRescueListingId);
  }

  await fanoutPipeline.exec();

  return {
    rider_id: riderId,
    lat: input.lat,
    lng: input.lng,
    online_ttl_seconds: RIDER_ALIVE_TTL_SECONDS,
    fanned_out_orders: activeOrderIds.length,
  };
}

