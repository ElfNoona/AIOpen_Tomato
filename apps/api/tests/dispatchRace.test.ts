import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { riderOrdersKey } from '@tomato/shared';
import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import { redis } from '../src/config/redis';
import { closeDispatchQueue, enqueueOrderDispatch } from '../src/modules/dispatch/dispatch.queue';
import {
  closeDispatchWorker,
  processDispatchOrder,
  processOfferTimeout,
  startDispatchWorker,
} from '../src/modules/dispatch/dispatch.worker';
import { registerOrderReadyHook } from '../src/modules/orders/orders.service';
import { acceptOffer } from '../src/modules/riders/offers.service';
import {
  CleanupTracker,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Phase 4 G1 — Dispatch Concurrency & Race Suite', () => {
  const tracker = new CleanupTracker();
  const prevOfferTimeoutMs = env.OFFER_TIMEOUT_MS;

  beforeAll(async () => {
    await ensureTestInfraReady();
    registerOrderReadyHook(async (orderId) => {
      await enqueueOrderDispatch(orderId, 1);
    });
    startDispatchWorker();
  });

  afterEach(async () => {
    (env as { OFFER_TIMEOUT_MS: number }).OFFER_TIMEOUT_MS = prevOfferTimeoutMs;
    await tracker.cleanup();
  });

  afterAll(async () => {
    registerOrderReadyHook(async () => {});
    await Promise.allSettled([closeDispatchWorker(), closeDispatchQueue()]);
    await teardownTestInfra();
  });

  async function createReadyOrderDirect(
    custId: string,
    restId: string,
  ): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, items, total, dietary_type,
         dropoff_lat, dropoff_lng, payment_status, paid_at, accepted_at, ready_at
       )
       VALUES ($1, $2, 'READY', '[{"name":"Thali","quantity":1,"price":200}]'::jsonb, 200, 'VEG',
               12.98, 77.605, 'PAID', NOW(), NOW(), NOW())
       RETURNING id`,
      [custId, restId],
    );
    const orderId = res.rows[0]!.id;
    tracker.orderIds.add(orderId);
    return orderId;
  }

  it('allows exactly 1 winner out of 8 parallel duplicate accept calls', async () => {
    const actors = await seedTestActors(tracker, {
      riders: 1,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const rider = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const orderId = await createReadyOrderDirect(cust.id, rest.id);
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [orderId, rider.id],
    );
    const offerId = offerInsert.rows[0]!.id;

    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(testApp)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`),
      ),
    );

    const winners = responses.filter((r) => r.status === 200);
    const losers = responses.filter((r) => r.status === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);

    const orderRow = await pool.query<{ assigned_rider_id: string | null }>(
      'SELECT assigned_rider_id FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]?.assigned_rider_id).toBe(rider.id);

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(1);
  });

  it('rejects late accept past 30s timeout with 409 OFFER_EXPIRED without assigning rider', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const orderId = await createReadyOrderDirect(cust.id, rest.id);
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() - INTERVAL '2 seconds')
       RETURNING id`,
      [orderId, rider.id],
    );
    const offerId = offerInsert.rows[0]!.id;

    const res = await request(testApp)
      .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');

    const orderRow = await pool.query<{ assigned_rider_id: string | null }>(
      'SELECT assigned_rider_id FROM orders WHERE id = $1',
      [orderId],
    );
    expect(orderRow.rows[0]?.assigned_rider_id).toBeNull();

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(0);
  });

  it('serializes acceptOffer vs processOfferTimeout race via orders -> offers -> riders lock', async () => {
    const actors = await seedTestActors(tracker, { riders: 2, restaurants: 1, customers: 1 });
    const rider1 = actors.riders[0]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const orderId = await createReadyOrderDirect(cust.id, rest.id);
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '5 seconds')
       RETURNING id`,
      [orderId, rider1.id],
    );
    const offerId = offerInsert.rows[0]!.id;

    const [acceptSettled, timeoutSettled] = await Promise.allSettled([
      acceptOffer(rider1.id, offerId),
      processOfferTimeout({ offerId, orderId, attempt: 1 }),
    ]);

    const offerRow = await pool.query<{ status: string }>(
      'SELECT status FROM offers WHERE id = $1',
      [offerId],
    );
    const orderRow = await pool.query<{ assigned_rider_id: string | null }>(
      'SELECT assigned_rider_id FROM orders WHERE id = $1',
      [orderId],
    );

    if (acceptSettled.status === 'fulfilled') {
      expect(offerRow.rows[0]?.status).toBe('ACCEPTED');
      expect(orderRow.rows[0]?.assigned_rider_id).toBe(rider1.id);
      if (timeoutSettled.status === 'fulfilled') {
        expect(timeoutSettled.value.action).toBe('SKIPPED');
      }
    } else {
      expect(offerRow.rows[0]?.status).toBe('EXPIRED');
      expect(orderRow.rows[0]?.assigned_rider_id).toBeNull();
    }

    const acceptedOffers = await pool.query<{ count: string }>(
      "SELECT COUNT(*) FROM offers WHERE order_id = $1 AND status = 'ACCEPTED'",
      [orderId],
    );
    expect(Number(acceptedOffers.rows[0]!.count)).toBeLessThanOrEqual(1);
  });

  it('rejects capacity-full accept with 409 CAPACITY_EXCEEDED and immediately triggers re-dispatch to Rider B', async () => {
    const actors = await seedTestActors(tracker, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const riderA = actors.riders[0]!;
    const riderB = actors.riders[1]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const order1Id = await createReadyOrderDirect(cust.id, rest.id);
    const order2Id = await createReadyOrderDirect(cust.id, rest.id);

    const offer1Res = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [order1Id, riderA.id],
    );
    const offer2Res = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [order2Id, riderA.id],
    );

    const acc1 = await request(testApp)
      .post(`/api/riders/${riderA.id}/offers/${offer1Res.rows[0]!.id}/accept`)
      .set('Authorization', `Bearer ${riderA.token}`);
    expect(acc1.status).toBe(200);

    // Rider A tries to accept Order 2 while at capacity 1/1 -> 409 + immediate re-dispatch
    const acc2 = await request(testApp)
      .post(`/api/riders/${riderA.id}/offers/${offer2Res.rows[0]!.id}/accept`)
      .set('Authorization', `Bearer ${riderA.token}`);
    expect(acc2.status).toBe(409);
    expect(acc2.body.error.code).toBe('CAPACITY_EXCEEDED');

    const riderARow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [riderA.id],
    );
    expect(riderARow.rows[0]?.active_orders).toBe(1);

    // Wait <2s (far shorter than 30s!) for Rider B to receive re-dispatched offer on Order 2
    let riderBOfferId = '';
    for (let i = 0; i < 25; i += 1) {
      const bOffers = await request(testApp)
        .get(`/api/riders/${riderB.id}/offers`)
        .set('Authorization', `Bearer ${riderB.token}`);
      const match = bOffers.body.offers.find(
        (o: { order_id: string }) => o.order_id === order2Id,
      );
      if (match) {
        riderBOfferId = match.offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(riderBOfferId).toBeTruthy();
  });

  it('maintains zero double assignment and zero capacity violations across 20 riders x 40 concurrent READY orders', async () => {
    const actors = await seedTestActors(tracker, {
      riders: 20,
      restaurants: 4,
      customers: 10,
      rider_capacity: 2,
    });

    const orderIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const cust = actors.customers[i % actors.customers.length]!;
      const rest = actors.restaurants[i % actors.restaurants.length]!;
      const orderId = await createReadyOrderDirect(cust.id, rest.id);
      orderIds.push(orderId);
    }

    // Dispatch all 40 orders concurrently
    await Promise.all(
      orderIds.map((orderId) => processDispatchOrder({ orderId, attempt: 1 })),
    );

    // Simulate all 20 riders polling & accepting offers concurrently
    for (let round = 0; round < 4; round += 1) {
      await Promise.all(
        actors.riders.map(async (rider) => {
          const offersRes = await request(testApp)
            .get(`/api/riders/${rider.id}/offers`)
            .set('Authorization', `Bearer ${rider.token}`);
          const offers = offersRes.body.offers as Array<{ offer_id: string; order_id: string }>;
          for (const offer of offers) {
            await request(testApp)
              .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
              .set('Authorization', `Bearer ${rider.token}`);
          }
        }),
      );
      await new Promise((r) => setTimeout(r, 150));
    }

    // Assert strict SQL invariants across all 40 orders and 20 riders
    const riderIds = actors.riders.map((r) => r.id);

    const multiPending = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM (
         SELECT order_id FROM offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
         GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
      [orderIds],
    );
    expect(Number(multiPending.rows[0]!.count)).toBe(0);

    const multiAccepted = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM (
         SELECT order_id FROM offers
         WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
         GROUP BY order_id HAVING COUNT(*) > 1
       ) t`,
      [orderIds],
    );
    expect(Number(multiAccepted.rows[0]!.count)).toBe(0);

    const capViolations = await pool.query<{ count: string }>(
      `SELECT COUNT(*) FROM riders
       WHERE id = ANY($1::uuid[]) AND (active_orders > capacity OR active_orders < 0)`,
      [riderIds],
    );
    expect(Number(capViolations.rows[0]!.count)).toBe(0);

    // Every accepted order matches assigned_rider_id and appears in Redis rider:orders:<riderId>
    const assignedOrders = await pool.query<{ id: string; assigned_rider_id: string }>(
      `SELECT id, assigned_rider_id FROM orders
       WHERE id = ANY($1::uuid[]) AND assigned_rider_id IS NOT NULL`,
      [orderIds],
    );
    expect(assignedOrders.rows.length).toBeGreaterThan(0);

    for (const row of assignedOrders.rows) {
      expect(await redis.sismember(riderOrdersKey(row.assigned_rider_id), row.id)).toBe(1);
    }

    // Total active_orders across the 20 riders matches total assigned orders
    const sumRes = await pool.query<{ total_active: string }>(
      'SELECT COALESCE(SUM(active_orders), 0) AS total_active FROM riders WHERE id = ANY($1::uuid[])',
      [riderIds],
    );
    expect(Number(sumRes.rows[0]!.total_active)).toBe(assignedOrders.rows.length);
  });
});

