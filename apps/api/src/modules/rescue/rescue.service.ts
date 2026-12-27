import {
  AppError,
  DEFAULT_RIDER_SPEED_KMH,
  ERROR_CODES,
  RESCUE_EXCLUSION_BUFFER_METERS,
  RESCUE_SEARCH_RADIUS_KM,
  RESCUE_STREAM_CHANNEL,
  estimateEtaMinutes,
  estimateEtaSeconds,
  haversineDistanceMeters,
  orderTrackChannel,
  riderOrdersKey,
  riderRescueKey,
  type ClaimRescueInput,
  type DietaryType,
  type NearbyRescueQueryInput,
  type OrderItemInput,
  type OrderStatus,
  type OrderTrackEvent,
  type RescueStatus,
  type RescueStreamEvent,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { redis } from '../../config/redis';
import type { AuthenticatedUser } from '../../middleware/auth';
import { logger } from '../../utils/logger';
import {
  enqueueRescueExpire,
  type RescueExpireJobData,
} from '../dispatch/dispatch.queue';
import {
  cacheOrderMeta,
  getRiderLastLocation,
  orderMetaCacheKey,
} from '../riders/location.service';
import {
  addRescueToGeo,
  computeCurrentRescuePrice,
  computeRescuePriceBounds,
  computeRescueSettlement,
  findNearbyRescueIds,
  findPerishableItem,
  removeRescueFromGeo,
} from './rescue.geo';

export interface RescueListingRow {
  id: string;
  order_id: string;
  restaurant_id: string;
  rider_id: string;
  original_customer_id: string;
  status: RescueStatus;
  dietary_type: DietaryType;
  items: OrderItemInput[];
  original_price: string | number;
  base_rescue_price: string | number;
  min_rescue_price: string | number;
  claimed_price: string | number | null;
  claimed_by: string | null;
  claimed_dropoff_lat: number | null;
  claimed_dropoff_lng: number | null;
  original_dropoff_lat: number;
  original_dropoff_lng: number;
  origin_lat: number;
  origin_lng: number;
  original_customer_refund: string | number | null;
  restaurant_bonus: string | number | null;
  rider_full_trip_payout: string | number | null;
  expires_at: string;
  claimed_at: string | null;
  created_at: string;
  updated_at: string;
  restaurant_name?: string;
}

export interface PublicRescueListingDto {
  id: string;
  order_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: RescueStatus;
  dietary_type: DietaryType;
  items: OrderItemInput[];
  original_price: number;
  current_price: number;
  discount_percent: number;
  distance_meters?: number;
  lat: number;
  lng: number;
  remaining_ttl_seconds: number;
  expires_at: string;
  created_at: string;
}

export interface ClaimRescueResult {
  listing_id: string;
  order_id: string;
  status: 'CLAIMED';
  order_status: OrderStatus;
  claimed_price: number;
  dropoff: { lat: number; lng: number };
  original_customer_refund: number;
  restaurant_bonus: number;
  rider_full_trip_payout: number;
  claimed_at: string;
}

function summarizeItems(items: OrderItemInput[]): string {
  return items
    .map((item) => {
      const qty = item.quantity ?? item.qty ?? 1;
      const name = item.name ?? item.title ?? 'Item';
      return `${qty}x ${name}`;
    })
    .join(', ');
}

function toPublicRescueDto(
  row: RescueListingRow,
  opts: { distanceMeters?: number; geoLat?: number; geoLng?: number } = {},
): PublicRescueListingDto {
  const originalPrice = Number(row.original_price);
  const baseRescuePrice = Number(row.base_rescue_price);
  const minRescuePrice = Number(row.min_rescue_price);
  const createdMs = new Date(row.created_at).getTime();
  const expiresMs = new Date(row.expires_at).getTime();
  const nowMs = Date.now();

  const { currentPrice, discountPercent } = computeCurrentRescuePrice({
    originalPrice,
    baseRescuePrice,
    minRescuePrice,
    createdAtMs: createdMs,
    expiresAtMs: expiresMs,
    nowMs,
  });

  return {
    id: row.id,
    order_id: row.order_id,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name ?? 'Partner Kitchen',
    status: row.status,
    dietary_type: row.dietary_type,
    items: row.items,
    original_price: originalPrice,
    current_price: currentPrice,
    discount_percent: discountPercent,
    ...(opts.distanceMeters !== undefined ? { distance_meters: opts.distanceMeters } : {}),
    lat: opts.geoLat ?? row.origin_lat,
    lng: opts.geoLng ?? row.origin_lng,
    remaining_ttl_seconds: Math.max(0, Math.ceil((expiresMs - nowMs) / 1000)),
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

export async function triggerFoodRescue(
  orderId: string,
  user: AuthenticatedUser,
): Promise<PublicRescueListingDto> {
  // Pre-fetch rider ID and live Redis location outside Postgres lock
  const preOrder = await query<{ assigned_rider_id: string | null }>(
    'SELECT assigned_rider_id FROM orders WHERE id = $1',
    [orderId],
  );
  const liveRiderLoc = preOrder.rows[0]?.assigned_rider_id
    ? await getRiderLastLocation(preOrder.rows[0].assigned_rider_id)
    : null;

  const created = await withTransaction(async (client) => {
    // Strict lock order: orders -> rescue_listings
    const orderRes = await client.query<{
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
      rest_lat: number;
      rest_lng: number;
      restaurant_name: string;
      food_rescue_enabled: boolean;
    }>(
      `SELECT o.*, r.lat AS rest_lat, r.lng AS rest_lng,
              r.name AS restaurant_name, r.food_rescue_enabled
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const isAdmin = user.role === 'admin';
    const isOwningCustomer = user.role === 'customer' && order.customer_id === user.id;
    const isAssignedRider = user.role === 'rider' && order.assigned_rider_id === user.id;
    if (!isAdmin && !isOwningCustomer && !isAssignedRider) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only the owning customer, assigned rider, or admin can list this order for Food Rescue',
      );
    }

    if (order.status !== 'PICKED_UP') {
      throw new AppError(
        409,
        ERROR_CODES.ILLEGAL_TRANSITION,
        `Food Rescue is only available for PICKED_UP orders (current status: ${order.status})`,
      );
    }

    if (order.food_rescue_enabled === false) {
      throw new AppError(
        422,
        ERROR_CODES.ITEM_NOT_RESCUABLE,
        'This restaurant has opted out of Food Rescue',
      );
    }

    if (!order.assigned_rider_id) {
      throw new AppError(409, ERROR_CODES.CONFLICT, 'Order has no assigned rider');
    }

    const existingRescue = await client.query<{ id: string }>(
      'SELECT id FROM rescue_listings WHERE order_id = $1 FOR UPDATE',
      [order.id],
    );
    if (existingRescue.rowCount && existingRescue.rowCount > 0) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'A Food Rescue listing already exists for this order',
      );
    }

    const perishableMatch = findPerishableItem(order.items);
    if (perishableMatch) {
      throw new AppError(
        422,
        ERROR_CODES.ITEM_NOT_RESCUABLE,
        `Order contains perishable item "${perishableMatch}" and cannot be rescued`,
        { item: perishableMatch },
      );
    }

    const originalPrice = Number(order.total);
    const { baseRescuePrice, minRescuePrice } = computeRescuePriceBounds(originalPrice);
    const originLat = liveRiderLoc?.lat ?? order.rest_lat;
    const originLng = liveRiderLoc?.lng ?? order.rest_lng;

    const insertRes = await client.query<RescueListingRow>(
      `INSERT INTO rescue_listings (
         order_id, restaurant_id, rider_id, original_customer_id, status,
         dietary_type, items, original_price, base_rescue_price, min_rescue_price,
         original_dropoff_lat, original_dropoff_lng, origin_lat, origin_lng, expires_at
       )
       VALUES (
         $1, $2, $3, $4, 'RESCUABLE',
         $5, $6::jsonb, $7, $8, $9,
         $10, $11, $12, $13, NOW() + ($14::numeric * INTERVAL '1 millisecond')
       )
       RETURNING *`,
      [
        order.id,
        order.restaurant_id,
        order.assigned_rider_id,
        order.customer_id,
        order.dietary_type,
        JSON.stringify(order.items),
        originalPrice,
        baseRescuePrice,
        minRescuePrice,
        order.dropoff_lat,
        order.dropoff_lng,
        originLat,
        originLng,
        env.RESCUE_TTL_MS,
      ],
    );

    const row = insertRes.rows[0]!;
    row.restaurant_name = order.restaurant_name;
    return row;
  });

  const dto = toPublicRescueDto(created);

  // Post-commit Redis GEO + rider rescue pointer + delayed BullMQ expiry + SSE Pub/Sub
  const ttlSec = Math.max(60, Math.ceil(env.RESCUE_TTL_MS / 1000) + 60);
  await Promise.all([
    redis.set(riderRescueKey(created.rider_id), created.id, 'EX', ttlSec),
    addRescueToGeo(created.id, { lat: created.origin_lat, lng: created.origin_lng }),
    enqueueRescueExpire({ listingId: created.id, orderId: created.order_id }, env.RESCUE_TTL_MS),
  ]);

  const rescueEvent: RescueStreamEvent = {
    type: 'RESCUE_LISTED',
    listing_id: created.id,
    order_id: created.order_id,
    status: 'RESCUABLE',
    restaurant_name: dto.restaurant_name,
    dietary_type: dto.dietary_type,
    items_summary: summarizeItems(dto.items),
    original_price: dto.original_price,
    current_price: dto.current_price,
    discount_percent: dto.discount_percent,
    lat: dto.lat,
    lng: dto.lng,
    expires_at: dto.expires_at,
    timestamp: new Date().toISOString(),
  };

  const trackEvent: OrderTrackEvent = {
    type: 'RESCUE_TRIGGERED',
    order_id: created.order_id,
    status: 'PICKED_UP',
    rider_id: created.rider_id,
    rescue: {
      listing_id: created.id,
      status: 'RESCUABLE',
      outcome: null,
    },
    timestamp: new Date().toISOString(),
  };

  await Promise.allSettled([
    redis.publish(RESCUE_STREAM_CHANNEL, JSON.stringify(rescueEvent)),
    redis.publish(orderTrackChannel(created.order_id), JSON.stringify(trackEvent)),
  ]);

  return dto;
}

export async function listNearbyRescues(
  user: AuthenticatedUser,
  input: NearbyRescueQueryInput,
): Promise<PublicRescueListingDto[]> {
  const radiusKm = input.radius_km ?? RESCUE_SEARCH_RADIUS_KM;
  const geoMatches = await findNearbyRescueIds({ lat: input.lat, lng: input.lng }, radiusKm);
  if (geoMatches.length === 0) {
    return [];
  }

  const distanceMap = new Map(geoMatches.map((m) => [m.id, m.distanceMeters]));
  const ids = geoMatches.map((m) => m.id);

  const res = await query<RescueListingRow>(
    `SELECT rl.*, r.name AS restaurant_name
     FROM rescue_listings rl
     JOIN restaurants r ON r.id = rl.restaurant_id
     WHERE rl.id = ANY($1::uuid[])
       AND rl.status = 'RESCUABLE'
       AND rl.expires_at > NOW()`,
    [ids],
  );

  const results: PublicRescueListingDto[] = [];
  for (const row of res.rows) {
    if (user.role === 'customer' && row.original_customer_id === user.id) {
      continue;
    }

    const distFromOriginalDropoff = haversineDistanceMeters(
      { lat: input.lat, lng: input.lng },
      { lat: row.original_dropoff_lat, lng: row.original_dropoff_lng },
    );
    if (user.role === 'customer' && distFromOriginalDropoff < RESCUE_EXCLUSION_BUFFER_METERS) {
      continue;
    }

    if (input.dietary === 'VEG' && row.dietary_type !== 'VEG') {
      continue;
    }
    if (input.dietary === 'NON_VEG' && row.dietary_type !== 'NON_VEG') {
      continue;
    }

    results.push(
      toPublicRescueDto(row, {
        distanceMeters: distanceMap.get(row.id),
      }),
    );
  }

  results.sort((a, b) => (a.distance_meters ?? 1e9) - (b.distance_meters ?? 1e9));
  return results;
}

export async function listActiveRescuesSnapshot(
  user?: AuthenticatedUser,
  filters?: { lat?: number; lng?: number; dietary?: DietaryType },
): Promise<PublicRescueListingDto[]> {
  const res = await query<RescueListingRow>(
    `SELECT rl.*, r.name AS restaurant_name
     FROM rescue_listings rl
     JOIN restaurants r ON r.id = rl.restaurant_id
     WHERE rl.status = 'RESCUABLE' AND rl.expires_at > NOW()
     ORDER BY rl.created_at DESC
     LIMIT 50`,
  );

  const out: PublicRescueListingDto[] = [];
  for (const row of res.rows) {
    if (user?.role === 'customer' && row.original_customer_id === user.id) {
      continue;
    }
    if (filters?.dietary === 'VEG' && row.dietary_type !== 'VEG') {
      continue;
    }
    if (filters?.dietary === 'NON_VEG' && row.dietary_type !== 'NON_VEG') {
      continue;
    }

    let distanceMeters: number | undefined;
    if (filters?.lat !== undefined && filters?.lng !== undefined) {
      const distFromOriginal = haversineDistanceMeters(
        { lat: filters.lat, lng: filters.lng },
        { lat: row.original_dropoff_lat, lng: row.original_dropoff_lng },
      );
      if (user?.role === 'customer' && distFromOriginal < RESCUE_EXCLUSION_BUFFER_METERS) {
        continue;
      }
      distanceMeters = Math.round(
        haversineDistanceMeters(
          { lat: filters.lat, lng: filters.lng },
          { lat: row.origin_lat, lng: row.origin_lng },
        ),
      );
      if (distanceMeters > RESCUE_SEARCH_RADIUS_KM * 1000) {
        continue;
      }
    }

    out.push(toPublicRescueDto(row, { distanceMeters }));
  }

  return out;
}

export async function claimRescueListing(
  listingId: string,
  user: AuthenticatedUser,
  input: ClaimRescueInput,
): Promise<ClaimRescueResult> {
  // Non-locking lookup to find order_id for fixed lock order (orders -> rescue_listings)
  const preLookup = await query<{ order_id: string }>(
    'SELECT order_id FROM rescue_listings WHERE id = $1',
    [listingId],
  );
  const preRow = preLookup.rows[0];
  if (!preRow) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Food Rescue listing not found');
  }

  const claimed = await withTransaction(async (client) => {
    const orderRes = await client.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
    }>('SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      preRow.order_id,
    ]);
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const listingRes = await client.query<RescueListingRow>(
      'SELECT * FROM rescue_listings WHERE id = $1 FOR UPDATE',
      [listingId],
    );
    const listing = listingRes.rows[0];
    if (!listing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Food Rescue listing not found');
    }

    if (user.role === 'customer' && user.id === listing.original_customer_id) {
      throw new AppError(
        403,
        ERROR_CODES.RESCUE_SELF_CLAIM_BLOCKED,
        'Original customer cannot claim their own Food Rescue parcel',
      );
    }

    const distFromOriginalDropoff = haversineDistanceMeters(input.dropoff, {
      lat: listing.original_dropoff_lat,
      lng: listing.original_dropoff_lng,
    });
    if (user.role === 'customer' && distFromOriginalDropoff < RESCUE_EXCLUSION_BUFFER_METERS) {
      throw new AppError(
        422,
        ERROR_CODES.RESCUE_PROXIMITY_BLOCKED,
        'Claim drop-off cannot be within 250m of the original delivery location',
        { distance_meters: Math.round(distFromOriginalDropoff) },
      );
    }

    if (order.status !== 'PICKED_UP') {
      throw new AppError(
        409,
        ERROR_CODES.RESCUE_NOT_AVAILABLE,
        'Order is no longer in PICKED_UP status for Food Rescue',
      );
    }

    const originalPrice = Number(listing.original_price);
    const { currentPrice } = computeCurrentRescuePrice({
      originalPrice,
      baseRescuePrice: Number(listing.base_rescue_price),
      minRescuePrice: Number(listing.min_rescue_price),
      createdAtMs: new Date(listing.created_at).getTime(),
      expiresAtMs: new Date(listing.expires_at).getTime(),
    });
    const settlement = computeRescueSettlement(originalPrice, currentPrice);

    const atomicUpdate = await client.query<RescueListingRow>(
      `UPDATE rescue_listings
       SET status = 'CLAIMED',
           claimed_by = $1,
           claimed_price = $2,
           claimed_dropoff_lat = $3,
           claimed_dropoff_lng = $4,
           original_customer_refund = $5,
           restaurant_bonus = $6,
           rider_full_trip_payout = $7,
           claimed_at = NOW(),
           updated_at = NOW()
       WHERE id = $8
         AND status = 'RESCUABLE'
         AND expires_at > NOW()
       RETURNING *`,
      [
        user.id,
        currentPrice,
        input.dropoff.lat,
        input.dropoff.lng,
        settlement.original_customer_refund,
        settlement.restaurant_bonus,
        settlement.rider_full_trip_payout,
        listingId,
      ],
    );

    if (!atomicUpdate.rowCount || atomicUpdate.rowCount === 0) {
      throw new AppError(
        409,
        ERROR_CODES.RESCUE_NOT_AVAILABLE,
        'Food Rescue listing has already been claimed or expired',
      );
    }

    // Reroute drop-off while preserving core orders.status = 'PICKED_UP'
    await client.query(
      `UPDATE orders
       SET effective_dropoff_lat = $2,
           effective_dropoff_lng = $3,
           rescue_claimed_by = $4,
           rescue_outcome = 'CLAIMED',
           updated_at = NOW()
       WHERE id = $1`,
      [order.id, input.dropoff.lat, input.dropoff.lng, user.id],
    );

    return {
      listing: atomicUpdate.rows[0]!,
      orderStatus: order.status,
      settlement,
    };
  });

  const { listing } = claimed;

  // Post-commit Redis GEO cleanup, rider rescue pointer clear, dropoff meta refresh & SSE fanout
  await Promise.allSettled([
    removeRescueFromGeo(listing.id),
    redis.del(riderRescueKey(listing.rider_id)),
    cacheOrderMeta({
      order_id: listing.order_id,
      status: claimed.orderStatus,
      dropoff: input.dropoff,
    }),
  ]);

  const riderLoc = await getRiderLastLocation(listing.rider_id);
  const speedKmh =
    riderLoc?.speed_kmh && riderLoc.speed_kmh > 0
      ? riderLoc.speed_kmh
      : DEFAULT_RIDER_SPEED_KMH;
  const distanceMeters = riderLoc
    ? Math.round(haversineDistanceMeters({ lat: riderLoc.lat, lng: riderLoc.lng }, input.dropoff))
    : null;
  const etaSeconds = riderLoc
    ? estimateEtaSeconds({ lat: riderLoc.lat, lng: riderLoc.lng }, input.dropoff, speedKmh)
    : null;
  const etaMinutes = riderLoc
    ? estimateEtaMinutes({ lat: riderLoc.lat, lng: riderLoc.lng }, input.dropoff, speedKmh)
    : null;

  const rescueEvent: RescueStreamEvent = {
    type: 'RESCUE_CLAIMED',
    listing_id: listing.id,
    order_id: listing.order_id,
    status: 'CLAIMED',
    current_price: Number(listing.claimed_price),
    original_price: Number(listing.original_price),
    timestamp: new Date().toISOString(),
  };

  const trackEvent: OrderTrackEvent = {
    type: 'RESCUE_CLAIMED',
    order_id: listing.order_id,
    status: claimed.orderStatus,
    rider_id: listing.rider_id,
    rider_location: riderLoc
      ? {
          lat: riderLoc.lat,
          lng: riderLoc.lng,
          ...(riderLoc.heading !== undefined ? { heading: riderLoc.heading } : {}),
          ...(riderLoc.speed_kmh !== undefined ? { speed_kmh: riderLoc.speed_kmh } : {}),
        }
      : null,
    dropoff: input.dropoff,
    distance_meters: distanceMeters,
    eta_seconds: etaSeconds,
    eta_minutes: etaMinutes,
    rescue: {
      listing_id: listing.id,
      status: 'CLAIMED',
      outcome: 'CLAIMED',
    },
    timestamp: new Date().toISOString(),
  };

  await Promise.allSettled([
    redis.publish(RESCUE_STREAM_CHANNEL, JSON.stringify(rescueEvent)),
    redis.publish(orderTrackChannel(listing.order_id), JSON.stringify(trackEvent)),
  ]);

  return {
    listing_id: listing.id,
    order_id: listing.order_id,
    status: 'CLAIMED',
    order_status: claimed.orderStatus,
    claimed_price: Number(listing.claimed_price),
    dropoff: input.dropoff,
    original_customer_refund: claimed.settlement.original_customer_refund,
    restaurant_bonus: claimed.settlement.restaurant_bonus,
    rider_full_trip_payout: claimed.settlement.rider_full_trip_payout,
    claimed_at: listing.claimed_at!,
  };
}

export async function processRescueExpire(
  data: RescueExpireJobData,
): Promise<{ action: 'EXPIRED' | 'SKIPPED' | 'NOT_EXPIRED_YET' }> {
  const { listingId, orderId } = data;

  const outcome = await withTransaction(async (client) => {
    // Fixed lock order: orders -> rescue_listings -> riders
    const orderRes = await client.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
    }>('SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      orderId,
    ]);
    const order = orderRes.rows[0];
    if (!order) {
      return { action: 'SKIPPED' as const, riderId: null as string | null };
    }

    const listingRes = await client.query<RescueListingRow>(
      'SELECT * FROM rescue_listings WHERE id = $1 FOR UPDATE',
      [listingId],
    );
    const listing = listingRes.rows[0];
    if (!listing || listing.status !== 'RESCUABLE') {
      return { action: 'SKIPPED' as const, riderId: null as string | null };
    }

    if (new Date(listing.expires_at).getTime() > Date.now()) {
      return { action: 'NOT_EXPIRED_YET' as const, riderId: null as string | null };
    }

    await client.query(
      `UPDATE rescue_listings
       SET status = 'EXPIRED', updated_at = NOW()
       WHERE id = $1`,
      [listingId],
    );

    // Mark order writeoff without altering M2 orders.status
    await client.query(
      `UPDATE orders
       SET rescue_outcome = 'EXPIRED_WRITEOFF', updated_at = NOW()
       WHERE id = $1`,
      [order.id],
    );

    if (order.assigned_rider_id) {
      await client.query('SELECT id FROM riders WHERE id = $1 FOR UPDATE', [
        order.assigned_rider_id,
      ]);
      await client.query(
        `UPDATE riders
         SET active_orders = GREATEST(0, active_orders - 1), updated_at = NOW()
         WHERE id = $1`,
        [order.assigned_rider_id],
      );
    }

    return {
      action: 'EXPIRED' as const,
      riderId: order.assigned_rider_id ?? listing.rider_id,
      orderStatus: order.status,
    };
  });

  if (outcome.action !== 'EXPIRED') {
    return { action: outcome.action };
  }

  // Post-commit cleanup of Redis GEO, rider rescue/order sets, and SSE notifications
  await Promise.allSettled([
    removeRescueFromGeo(listingId),
    outcome.riderId ? redis.del(riderRescueKey(outcome.riderId)) : Promise.resolve(),
    outcome.riderId ? redis.srem(riderOrdersKey(outcome.riderId), orderId) : Promise.resolve(),
    redis.del(orderMetaCacheKey(orderId)),
  ]);

  const rescueEvent: RescueStreamEvent = {
    type: 'RESCUE_EXPIRED',
    listing_id: listingId,
    order_id: orderId,
    status: 'EXPIRED',
    timestamp: new Date().toISOString(),
  };

  const trackEvent: OrderTrackEvent = {
    type: 'RESCUE_EXPIRED',
    order_id: orderId,
    status: outcome.orderStatus,
    rider_id: outcome.riderId,
    rescue: {
      listing_id: listingId,
      status: 'EXPIRED',
      outcome: 'EXPIRED_WRITEOFF',
    },
    timestamp: new Date().toISOString(),
  };

  await Promise.allSettled([
    redis.publish(RESCUE_STREAM_CHANNEL, JSON.stringify(rescueEvent)),
    redis.publish(orderTrackChannel(orderId), JSON.stringify(trackEvent)),
  ]);

  logger.info({ listingId, orderId }, 'Food Rescue listing expired and capacity released');
  return { action: 'EXPIRED' };
}

