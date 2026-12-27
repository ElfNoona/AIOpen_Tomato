import { UnrecoverableError, Worker, type Job } from 'bullmq';
import {
  RIDER_GEO_KEY,
  riderAliveKey,
  type OrderStatus,
} from '@tomato/shared';
import { query, withTransaction } from '../../config/db';
import { env } from '../../config/env';
import { bullConnection, redis } from '../../config/redis';
import { logger } from '../../utils/logger';
import {
  DISPATCH_JOB_NAMES,
  DISPATCH_QUEUE_NAME,
  enqueueOfferTimeout,
  enqueueOrderDispatch,
  type DispatchOrderJobData,
  type OfferTimeoutJobData,
  type RescueExpireJobData,
} from './dispatch.queue';
import { processRescueExpire } from '../rescue/rescue.service';

const MAX_NO_RIDER_RETRIES = 120;
const NO_RIDER_BASE_DELAY_MS = 1500;
const NO_RIDER_BACKOFF_DELAY_MS = 2500;
const GEO_SEARCH_RADIUS_KM = 25;

function noRiderRetryDelayMs(attempt: number): number {
  return attempt <= 20 ? NO_RIDER_BASE_DELAY_MS : NO_RIDER_BACKOFF_DELAY_MS;
}

let dispatchWorkerInstance: Worker | null = null;

interface DispatchOrderResult {
  action: 'OFFER_CREATED' | 'ALREADY_PENDING' | 'SKIPPED' | 'NO_AVAILABLE_RIDER';
  offerId?: string;
  riderId?: string;
}

export async function processDispatchOrder(
  data: DispatchOrderJobData,
): Promise<DispatchOrderResult> {
  const { orderId, attempt } = data;

  const orderLookup = await query<{
    id: string;
    status: OrderStatus;
    assigned_rider_id: string | null;
    rest_lat: number;
    rest_lng: number;
  }>(
    `SELECT o.id, o.status, o.assigned_rider_id, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  const info = orderLookup.rows[0];
  if (!info) {
    throw new UnrecoverableError(`Order ${orderId} does not exist`);
  }
  if (info.status !== 'READY' || info.assigned_rider_id !== null) {
    return { action: 'SKIPPED' };
  }

  // Query Redis GEO for nearest riders sorted by distance ascending
  const geoRaw = (await redis.geosearch(
    RIDER_GEO_KEY,
    'FROMLONLAT',
    info.rest_lng,
    info.rest_lat,
    'BYRADIUS',
    GEO_SEARCH_RADIUS_KM,
    'km',
    'ASC',
    'COUNT',
    100,
  )) as string[];

  if (!geoRaw || geoRaw.length === 0) {
    if (attempt < MAX_NO_RIDER_RETRIES) {
      await enqueueOrderDispatch(orderId, attempt + 1, noRiderRetryDelayMs(attempt));
    }
    return { action: 'NO_AVAILABLE_RIDER' };
  }

  // Filter strictly to riders with an active 60s alive key via pipelined MGET
  const aliveValues = await redis.mget(...geoRaw.map(riderAliveKey));
  const onlineRiderIds: string[] = [];
  const staleOfflineIds: string[] = [];
  for (let i = 0; i < geoRaw.length; i += 1) {
    if (aliveValues[i] === '1') {
      onlineRiderIds.push(geoRaw[i]!);
    } else {
      staleOfflineIds.push(geoRaw[i]!);
    }
  }

  // Lazily evict riders whose 60s alive TTL expired so riders:geo stays compact
  if (staleOfflineIds.length > 0) {
    await redis.zrem(RIDER_GEO_KEY, ...staleOfflineIds);
  }

  if (onlineRiderIds.length === 0) {
    if (attempt < MAX_NO_RIDER_RETRIES) {
      await enqueueOrderDispatch(orderId, attempt + 1, noRiderRetryDelayMs(attempt));
    }
    return { action: 'NO_AVAILABLE_RIDER' };
  }

  const distanceRank = new Map<string, number>();
  onlineRiderIds.forEach((id, idx) => distanceRank.set(id, idx));

  const txResult = await withTransaction(async (client): Promise<DispatchOrderResult> => {
    // Fixed lock order: orders -> offers -> riders
    const lockedOrderRes = await client.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
    }>('SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      orderId,
    ]);
    const lockedOrder = lockedOrderRes.rows[0];
    if (!lockedOrder || lockedOrder.status !== 'READY' || lockedOrder.assigned_rider_id !== null) {
      return { action: 'SKIPPED' };
    }

    const pendingOfferRes = await client.query<{ id: string; expires_at: string }>(
      `SELECT id, expires_at
       FROM offers
       WHERE order_id = $1 AND status = 'PENDING'
       ORDER BY id
       FOR UPDATE`,
      [orderId],
    );

    const existingPending = pendingOfferRes.rows[0];
    if (existingPending) {
      if (new Date(existingPending.expires_at).getTime() > Date.now()) {
        return { action: 'ALREADY_PENDING', offerId: existingPending.id };
      }
      // Clean up stale expired PENDING offer before creating a fresh one
      await client.query(
        `UPDATE offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [existingPending.id],
      );
    }

    const prevOffersRes = await client.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id
       FROM offers
       WHERE order_id = $1 AND status IN ('EXPIRED', 'REJECTED')`,
      [orderId],
    );
    const previouslyTried = new Set(prevOffersRes.rows.map((r) => r.rider_id));

    // Pre-filter eligible riders and their current pending offer load
    const candidateRes = await client.query<{
      id: string;
      capacity: number;
      active_orders: number;
      pending_count: number;
    }>(
      `SELECT r.id, r.capacity, r.active_orders,
              COALESCE(p.pending_count, 0) AS pending_count
       FROM riders r
       LEFT JOIN (
         SELECT rider_id, COUNT(*)::int AS pending_count
         FROM offers
         WHERE status = 'PENDING' AND expires_at > NOW()
         GROUP BY rider_id
       ) p ON p.rider_id = r.id
       WHERE r.id = ANY($1::uuid[])
         AND r.active_orders < r.capacity`,
      [onlineRiderIds],
    );

    if (candidateRes.rows.length === 0) {
      return { action: 'NO_AVAILABLE_RIDER' };
    }

    // Sort candidates strictly by Redis GEO proximity
    const sortedCandidates = [...candidateRes.rows].sort(
      (a, b) => (distanceRank.get(a.id) ?? 1e9) - (distanceRank.get(b.id) ?? 1e9),
    );

    const tier1 = sortedCandidates.filter(
      (c) => !previouslyTried.has(c.id) && c.active_orders + c.pending_count < c.capacity,
    );
    const tier2 = sortedCandidates.filter(
      (c) => previouslyTried.has(c.id) && c.active_orders + c.pending_count < c.capacity,
    );
    const tier3 = sortedCandidates.filter(
      (c) => !previouslyTried.has(c.id) && c.active_orders + c.pending_count >= c.capacity,
    );
    const tier4 = sortedCandidates.filter(
      (c) => previouslyTried.has(c.id) && c.active_orders + c.pending_count >= c.capacity,
    );

    const prioritizedPool =
      tier1.length > 0
        ? tier1
        : tier2.length > 0
          ? tier2
          : tier3.length > 0
            ? tier3
            : tier4;

    // Lock top 3 prioritized candidates in deterministic rider ID order to prevent deadlocks
    const topBatchIds = prioritizedPool
      .slice(0, 3)
      .map((c) => c.id)
      .sort();

    const lockedRidersRes = await client.query<{
      id: string;
      capacity: number;
      active_orders: number;
    }>(
      `SELECT id, capacity, active_orders
       FROM riders
       WHERE id = ANY($1::uuid[]) AND active_orders < capacity
       ORDER BY id
       FOR UPDATE`,
      [topBatchIds],
    );

    if (lockedRidersRes.rows.length === 0) {
      return { action: 'NO_AVAILABLE_RIDER' };
    }

    // Re-check live pending counts under the lock and pick nearest free rider
    const livePendingRes = await client.query<{ rider_id: string; pending_count: number }>(
      `SELECT rider_id, COUNT(*)::int AS pending_count
       FROM offers
       WHERE rider_id = ANY($1::uuid[]) AND status = 'PENDING' AND expires_at > NOW()
       GROUP BY rider_id`,
      [lockedRidersRes.rows.map((r) => r.id)],
    );
    const livePendingMap = new Map(
      livePendingRes.rows.map((r) => [r.rider_id, r.pending_count]),
    );

    const lockedSorted = [...lockedRidersRes.rows].sort(
      (a, b) => (distanceRank.get(a.id) ?? 1e9) - (distanceRank.get(b.id) ?? 1e9),
    );
    const chosenRider =
      lockedSorted.find(
        (r) => r.active_orders + (livePendingMap.get(r.id) ?? 0) < r.capacity,
      ) ?? lockedSorted[0]!;

    const offerInsert = await client.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + ($4::numeric * INTERVAL '1 millisecond'))
       RETURNING id`,
      [orderId, chosenRider.id, attempt, env.OFFER_TIMEOUT_MS],
    );

    return {
      action: 'OFFER_CREATED',
      offerId: offerInsert.rows[0]!.id,
      riderId: chosenRider.id,
    };
  });

  if (txResult.action === 'OFFER_CREATED' && txResult.offerId) {
    await enqueueOfferTimeout({
      offerId: txResult.offerId,
      orderId,
      attempt,
    });
  } else if (txResult.action === 'NO_AVAILABLE_RIDER' && attempt < MAX_NO_RIDER_RETRIES) {
    await enqueueOrderDispatch(orderId, attempt + 1, noRiderRetryDelayMs(attempt));
  }

  return txResult;
}

export async function processOfferTimeout(
  data: OfferTimeoutJobData,
): Promise<{ action: 'EXPIRED_AND_REDISPATCHED' | 'SKIPPED'; nextAttempt?: number }> {
  const { offerId, orderId } = data;

  const outcome = await withTransaction(async (client) => {
    // Fixed lock order: orders -> offers (FOR UPDATE)
    const orderRes = await client.query<{
      id: string;
      status: OrderStatus;
      assigned_rider_id: string | null;
    }>('SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      orderId,
    ]);
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
      return { expired: false as const, attempt: data.attempt };
    }

    const offerRes = await client.query<{
      id: string;
      status: string;
      attempt: number;
    }>('SELECT id, status, attempt FROM offers WHERE id = $1 FOR UPDATE', [offerId]);
    const offer = offerRes.rows[0];
    if (!offer || offer.status !== 'PENDING') {
      return { expired: false as const, attempt: data.attempt };
    }

    await client.query(
      `UPDATE offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1`,
      [offerId],
    );

    return { expired: true as const, attempt: offer.attempt };
  });

  if (!outcome.expired) {
    return { action: 'SKIPPED' };
  }

  const nextAttempt = outcome.attempt + 1;
  await enqueueOrderDispatch(orderId, nextAttempt);
  return { action: 'EXPIRED_AND_REDISPATCHED', nextAttempt };
}

export function startDispatchWorker(): Worker {
  if (dispatchWorkerInstance) {
    return dispatchWorkerInstance;
  }

  dispatchWorkerInstance = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job: Job) => {
      if (job.name === DISPATCH_JOB_NAMES.DISPATCH_ORDER) {
        return processDispatchOrder(job.data as DispatchOrderJobData);
      }
      if (job.name === DISPATCH_JOB_NAMES.OFFER_TIMEOUT) {
        return processOfferTimeout(job.data as OfferTimeoutJobData);
      }
      if (job.name === DISPATCH_JOB_NAMES.RESCUE_EXPIRE) {
        return processRescueExpire(job.data as RescueExpireJobData);
      }
      throw new UnrecoverableError(`Unknown dispatch job name: ${job.name}`);
    },
    {
      connection: bullConnection,
      concurrency: 10,
    },
  );

  dispatchWorkerInstance.on('failed', (job, err) => {
    logger.error(
      { jobId: job?.id, jobName: job?.name, err },
      'Dispatch worker job failed',
    );
  });

  dispatchWorkerInstance.on('error', (err) => {
    logger.error({ err }, 'Dispatch worker error');
  });

  return dispatchWorkerInstance;
}

export async function closeDispatchWorker(): Promise<void> {
  if (dispatchWorkerInstance) {
    await dispatchWorkerInstance.close();
    dispatchWorkerInstance = null;
  }
}

