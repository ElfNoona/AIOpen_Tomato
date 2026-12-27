import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  RIDER_GEO_KEY,
  orderTrackChannel,
  riderAliveKey,
  riderOrdersKey,
} from '@tomato/shared';
import * as dbModule from '../src/config/db';
import { env } from '../src/config/env';
import { createSubscriber, redis } from '../src/config/redis';
import { closeDispatchQueue, enqueueOrderDispatch } from '../src/modules/dispatch/dispatch.queue';
import {
  closeDispatchWorker,
  processDispatchOrder,
  startDispatchWorker,
} from '../src/modules/dispatch/dispatch.worker';
import { registerOrderReadyHook } from '../src/modules/orders/orders.service';
import { cacheOrderMeta } from '../src/modules/riders/location.service';
import {
  CleanupTracker,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Phase 4 Integration — Rider Locations & Async Dispatch Offers', () => {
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

  async function createReadyOrder(custToken: string, restId: string, restToken: string) {
    const ordRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custToken}`)
      .set('Idempotency-Key', `loc-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: restId,
        items: [{ name: 'Bisi Bele Bath', quantity: 1, price: 140 }],
        dropoff: { lat: 12.982, lng: 77.606 },
      });
    expect(ordRes.status).toBe(201);
    const orderId = ordRes.body.id as string;
    tracker.orderIds.add(orderId);

    const payRes = await request(testApp).post(`/api/demo/orders/${orderId}/pay`);
    expect(payRes.status).toBe(200);
    tracker.eventIds.add(payRes.body.event_id);

    expect(
      (
        await request(testApp)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restToken}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(200);

    const readyRes = await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restToken}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);
    return readyRes.body;
  }

  it('ingests 5s rider location in Redis GEO + 60s TTL with zero Postgres writes, and blocks spoofing/bad coords', async () => {
    const actors = await seedTestActors(tracker, { riders: 2, restaurants: 1, customers: 1 });
    const rider1 = actors.riders[0]!;
    const rider2 = actors.riders[1]!;

    // Invalid coordinates -> 400
    expect(
      (
        await request(testApp)
          .post(`/api/riders/${rider1.id}/location`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ lat: 99, lng: 77.59 })
      ).status,
    ).toBe(400);

    // Wrong rider -> 403
    expect(
      (
        await request(testApp)
          .post(`/api/riders/${rider2.id}/location`)
          .set('Authorization', `Bearer ${rider1.token}`)
          .send({ lat: 12.97, lng: 77.59 })
      ).status,
    ).toBe(403);

    // Confirm zero Postgres queries on location ping
    const poolQuerySpy = vi.spyOn(dbModule.pool, 'query');
    const querySpy = vi.spyOn(dbModule, 'query');

    const res = await request(testApp)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: 12.9742, lng: 77.5988, heading: 90, speed_kmh: 28 });

    expect(res.status).toBe(200);
    expect(res.body.online_ttl_seconds).toBe(60);
    expect(poolQuerySpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
    poolQuerySpy.mockRestore();
    querySpy.mockRestore();

    const pos = await redis.geopos(RIDER_GEO_KEY, rider1.id);
    expect(Number(pos[0]?.[1])).toBeCloseTo(12.9742, 3);
    expect(Number(pos[0]?.[0])).toBeCloseTo(77.5988, 3);

    const ttl = await redis.ttl(riderAliveKey(rider1.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('fans out a single location ping across multiple active orders in rider:orders:<riderId>', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const rider = actors.riders[0]!;
    const order1Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const order2Id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

    await redis.sadd(riderOrdersKey(rider.id), order1Id, order2Id);
    await cacheOrderMeta({
      order_id: order1Id,
      status: 'PICKED_UP',
      dropoff: { lat: 12.98, lng: 77.605 },
    });
    await cacheOrderMeta({
      order_id: order2Id,
      status: 'PICKED_UP',
      dropoff: { lat: 12.985, lng: 77.61 },
    });

    const sub = createSubscriber();
    const received = new Map<string, Record<string, unknown>>();
    await sub.subscribe(orderTrackChannel(order1Id), orderTrackChannel(order2Id));
    sub.on('message', (chan, payload) => {
      received.set(chan, JSON.parse(payload) as Record<string, unknown>);
    });

    try {
      const ping = await request(testApp)
        .post(`/api/riders/${rider.id}/location`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ lat: 12.975, lng: 77.6, speed_kmh: 24 });
      expect(ping.status).toBe(200);
      expect(ping.body.fanned_out_orders).toBe(2);

      await new Promise((r) => setTimeout(r, 150));
      expect(received.has(orderTrackChannel(order1Id))).toBe(true);
      expect(received.has(orderTrackChannel(order2Id))).toBe(true);
      expect(received.get(orderTrackChannel(order1Id))?.eta_seconds).toBeGreaterThan(0);
      expect(received.get(orderTrackChannel(order2Id))?.eta_seconds).toBeGreaterThan(0);
    } finally {
      await sub.unsubscribe();
      await sub.quit();
      await redis.del(`order:meta:${order1Id}`, `order:meta:${order2Id}`);
    }
  });

  it('skips offline silent riders (>60s TTL expired), lazily removes them from riders:geo, and offers farther online rider', async () => {
    const actors = await seedTestActors(tracker, { riders: 2, restaurants: 1, customers: 1 });
    const silentRider = actors.riders[0]!;
    const onlineRider = actors.riders[1]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    const restRow = await dbModule.pool.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [rest.id],
    );
    const { lat, lng } = restRow.rows[0]!;

    // Place silentRider closer to restaurant, then delete its alive key (simulating >60s offline)
    await redis.geoadd(RIDER_GEO_KEY, lng + 0.0001, lat + 0.0001, silentRider.id);
    await redis.del(riderAliveKey(silentRider.id));

    // Place onlineRider slightly farther and keep alive
    await request(testApp)
      .post(`/api/riders/${onlineRider.id}/location`)
      .set('Authorization', `Bearer ${onlineRider.token}`)
      .send({ lat: lat + 0.01, lng: lng + 0.01 });

    const readyOrder = await createReadyOrder(cust.token, rest.id, rest.token);
    expect(readyOrder.assigned_rider_id).toBeNull();

    // Wait for BullMQ worker to dispatch offer to onlineRider
    let offer: { offer_id: string; order_id: string } | undefined;
    for (let i = 0; i < 30; i += 1) {
      const offersRes = await request(testApp)
        .get(`/api/riders/${onlineRider.id}/offers`)
        .set('Authorization', `Bearer ${onlineRider.token}`);
      expect(offersRes.status).toBe(200);
      offer = offersRes.body.offers.find(
        (o: { order_id: string }) => o.order_id === readyOrder.id,
      );
      if (offer) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(offer).toBeDefined();

    // Silent rider must have 0 offers and be lazily removed from riders:geo
    const silentOffers = await request(testApp)
      .get(`/api/riders/${silentRider.id}/offers`)
      .set('Authorization', `Bearer ${silentRider.token}`);
    expect(silentOffers.body.offers).toHaveLength(0);

    const zscore = await redis.zscore(RIDER_GEO_KEY, silentRider.id);
    expect(zscore).toBeNull();
  });

  it('enforces GET /api/riders/:id/offers filtering, 403 ownership, attempt-scoped re-offers, idempotency, and no-rider resilience', async () => {
    (env as { OFFER_TIMEOUT_MS: number }).OFFER_TIMEOUT_MS = 450;
    const actors = await seedTestActors(tracker, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 1,
    });
    const rider1 = actors.riders[0]!;
    const rider2 = actors.riders[1]!;
    const rest = actors.restaurants[0]!;
    const cust = actors.customers[0]!;

    // Wrong rider accessing GET /offers -> 403
    expect(
      (
        await request(testApp)
          .get(`/api/riders/${rider2.id}/offers`)
          .set('Authorization', `Bearer ${rider1.token}`)
      ).status,
    ).toBe(403);

    const restRow = await dbModule.pool.query<{ lat: number; lng: number }>(
      'SELECT lat, lng FROM restaurants WHERE id = $1',
      [rest.id],
    );
    const { lat, lng } = restRow.rows[0]!;

    // Rider 1 closest, Rider 2 second closest
    await request(testApp)
      .post(`/api/riders/${rider1.id}/location`)
      .set('Authorization', `Bearer ${rider1.token}`)
      .send({ lat: lat + 0.0002, lng: lng + 0.0002 });
    await request(testApp)
      .post(`/api/riders/${rider2.id}/location`)
      .set('Authorization', `Bearer ${rider2.token}`)
      .send({ lat: lat + 0.005, lng: lng + 0.005 });

    const readyOrder = await createReadyOrder(cust.token, rest.id, rest.token);
    expect(readyOrder.assigned_rider_id).toBeNull();

    // Rider 1 gets attempt 1 offer
    let firstOfferId = '';
    for (let i = 0; i < 25; i += 1) {
      const r1Offers = await request(testApp)
        .get(`/api/riders/${rider1.id}/offers`)
        .set('Authorization', `Bearer ${rider1.token}`);
      if (r1Offers.body.offers.length > 0) {
        firstOfferId = r1Offers.body.offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(firstOfferId).toBeTruthy();

    // Wait for 450ms timeout -> Rider 2 should receive attempt 2 offer (not deduplicated!)
    let secondOfferId = '';
    for (let i = 0; i < 30; i += 1) {
      const r2Offers = await request(testApp)
        .get(`/api/riders/${rider2.id}/offers`)
        .set('Authorization', `Bearer ${rider2.token}`);
      if (r2Offers.body.offers.length > 0) {
        secondOfferId = r2Offers.body.offers[0].offer_id;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(secondOfferId).toBeTruthy();

    // Rider 1's expired offer no longer shows in GET /offers
    const r1AfterTimeout = await request(testApp)
      .get(`/api/riders/${rider1.id}/offers`)
      .set('Authorization', `Bearer ${rider1.token}`);
    expect(r1AfterTimeout.body.offers).toHaveLength(0);

    // Rider 2 accepts attempt 2 -> accepted offer disappears from GET /offers
    const acc = await request(testApp)
      .post(`/api/riders/${rider2.id}/offers/${secondOfferId}/accept`)
      .set('Authorization', `Bearer ${rider2.token}`);
    expect(acc.status).toBe(200);
    const r2AfterAccept = await request(testApp)
      .get(`/api/riders/${rider2.id}/offers`)
      .set('Authorization', `Bearer ${rider2.token}`);
    expect(r2AfterAccept.body.offers).toHaveLength(0);

    // Verify order:meta:<orderId> tracks READY (with pickup) right after accept
    const metaReadyRaw = await redis.get(`order:meta:${readyOrder.id}`);
    expect(metaReadyRaw).toBeTruthy();
    const metaReady = JSON.parse(metaReadyRaw!) as { status: string; pickup?: unknown };
    expect(metaReady.status).toBe('READY');
    expect(metaReady.pickup).toBeTruthy();

    // Invoking processDispatchOrder again for already-assigned order is a safe no-op
    const dupDispatch = await processDispatchOrder({ orderId: readyOrder.id, attempt: 99 });
    expect(dupDispatch.action).toBe('SKIPPED');

    // No eligible riders scenario: take Rider 1 offline and Rider 2 is at capacity (1/1)
    await redis.del(riderAliveKey(rider1.id));
    const readyOrder2 = await createReadyOrder(cust.token, rest.id, rest.token);
    await new Promise((r) => setTimeout(r, 250));
    const ord2Row = await dbModule.pool.query<{ status: string; assigned_rider_id: string | null }>(
      'SELECT status, assigned_rider_id FROM orders WHERE id = $1',
      [readyOrder2.id],
    );
    expect(ord2Row.rows[0]?.status).toBe('READY');
    expect(ord2Row.rows[0]?.assigned_rider_id).toBeNull();

    // Transition readyOrder READY -> PICKED_UP -> DELIVERED and verify order:meta refresh + cleanup
    await request(testApp)
      .post(`/api/orders/${readyOrder.id}/status`)
      .set('Authorization', `Bearer ${rider2.token}`)
      .send({ status: 'PICKED_UP' });
    const metaPickedRaw = await redis.get(`order:meta:${readyOrder.id}`);
    expect(JSON.parse(metaPickedRaw!).status).toBe('PICKED_UP');

    await request(testApp)
      .post(`/api/orders/${readyOrder.id}/status`)
      .set('Authorization', `Bearer ${rider2.token}`)
      .send({ status: 'DELIVERED' });
    expect(await redis.get(`order:meta:${readyOrder.id}`)).toBeNull();
  });
});

