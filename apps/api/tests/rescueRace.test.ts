import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  RESCUE_GEO_KEY,
  RESCUE_STREAM_CHANNEL,
  offsetCoordinates,
  riderOrdersKey,
  riderRescueKey,
} from '@tomato/shared';
import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import { redis } from '../src/config/redis';
import { closeDispatchQueue } from '../src/modules/dispatch/dispatch.queue';
import { closeDispatchWorker, startDispatchWorker } from '../src/modules/dispatch/dispatch.worker';
import {
  claimRescueListing,
  processRescueExpire,
} from '../src/modules/rescue/rescue.service';
import {
  CleanupTracker,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

async function readSseMatch(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buffer: string },
  predicate: (evt: Record<string, unknown>) => boolean,
  timeoutMs = 4000,
): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const idx = state.buffer.indexOf('\n\n');
    if (idx !== -1) {
      const block = state.buffer.slice(0, idx);
      state.buffer = state.buffer.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (line.startsWith('data: ')) {
          const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
          if (predicate(parsed)) return parsed;
        }
      }
      continue;
    }
    const remaining = Math.max(50, deadline - Date.now());
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value?: Uint8Array; done: boolean }>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out reading rescue SSE event')), remaining),
      ),
    ]);
    if (done) break;
    if (value) state.buffer += decoder.decode(value, { stream: true });
  }
  throw new Error('Rescue SSE predicate did not match');
}

describe('Phase 7 — Food Rescue Isolation, Anti-Misuse, Races & Privacy', () => {
  const tracker = new CleanupTracker();
  const prevRescueTtlMs = env.RESCUE_TTL_MS;
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await ensureTestInfraReady();
    startDispatchWorker();
    server = testApp.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    (env as { RESCUE_TTL_MS: number }).RESCUE_TTL_MS = prevRescueTtlMs;
    await tracker.cleanup();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await Promise.allSettled([closeDispatchWorker(), closeDispatchQueue()]);
    await teardownTestInfra();
  });

  async function seedPickedUpOrder(opts: {
    custToken: string;
    restId: string;
    restToken: string;
    riderId: string;
    riderToken: string;
    items?: Array<Record<string, unknown>>;
    dietary?: 'VEG' | 'NON_VEG';
    dropoff?: { lat: number; lng: number };
  }) {
    const createRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${opts.custToken}`)
      .set('Idempotency-Key', `rescue-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: opts.restId,
        items: opts.items ?? [{ name: 'Paneer Tikka Bowl', quantity: 1, price: 300 }],
        dropoff: opts.dropoff ?? { lat: 12.9716, lng: 77.5946 },
        dietary_type: opts.dietary ?? 'VEG',
      });
    expect(createRes.status).toBe(201);
    const orderId = createRes.body.id as string;
    tracker.orderIds.add(orderId);

    const pay = await request(testApp).post(`/api/demo/orders/${orderId}/pay`);
    tracker.eventIds.add(pay.body.event_id);

    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${opts.restToken}`)
      .send({ status: 'ACCEPTED' });
    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${opts.restToken}`)
      .send({ status: 'READY' });

    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [orderId, opts.riderId],
    );
    await request(testApp)
      .post(`/api/riders/${opts.riderId}/offers/${offerInsert.rows[0]!.id}/accept`)
      .set('Authorization', `Bearer ${opts.riderToken}`);

    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${opts.riderToken}`)
      .send({ status: 'PICKED_UP' });

    return orderId;
  }

  it('enforces eligibility, perishable blocks, restaurant opt-out, and preserves M2 409 PICKED_UP->CANCELLED', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    // 1. Perishable flag & keyword blocks (422 ITEM_NOT_RESCUABLE)
    const perishableCases = [
      [{ name: 'Fruit Salad', quantity: 1, price: 150, perishable: true }],
      [{ name: 'Belgian Chocolate Ice Cream', quantity: 1, price: 200 }],
      [{ name: 'Mango Milkshake', quantity: 1, price: 140 }],
      [{ name: 'Iced Cold Coffee', quantity: 1, price: 160 }],
      [{ name: 'Malai Kulfi', quantity: 2, price: 100 }],
    ];

    for (const items of perishableCases) {
      const oid = await seedPickedUpOrder({
        custToken: custA.token,
        restId: rest.id,
        restToken: rest.token,
        riderId: rider.id,
        riderToken: rider.token,
        items,
      });
      const res = await request(testApp)
        .post(`/api/orders/${oid}/rescue`)
        .set('Authorization', `Bearer ${custA.token}`);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('ITEM_NOT_RESCUABLE');

      // Free rider capacity for next case
      await request(testApp)
        .post(`/api/orders/${oid}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'DELIVERED' });
    }

    // 2. Non-PICKED_UP order rejected (409)
    const placedRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', `not-pu-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 240 }],
        dropoff: { lat: 12.9716, lng: 77.5946 },
      });
    tracker.orderIds.add(placedRes.body.id);
    const nonPickedRes = await request(testApp)
      .post(`/api/orders/${placedRes.body.id}/rescue`)
      .set('Authorization', `Bearer ${custA.token}`);
    expect(nonPickedRes.status).toBe(409);

    // 3. Restaurant opt-out rejected (422)
    const optOutOrderId = await seedPickedUpOrder({
      custToken: custA.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
    });
    await pool.query('UPDATE restaurants SET food_rescue_enabled = FALSE WHERE id = $1', [rest.id]);
    const optOutRes = await request(testApp)
      .post(`/api/orders/${optOutOrderId}/rescue`)
      .set('Authorization', `Bearer ${custA.token}`);
    expect(optOutRes.status).toBe(422);
    await pool.query('UPDATE restaurants SET food_rescue_enabled = TRUE WHERE id = $1', [rest.id]);

    // 4. Unrelated customer gets 403
    const unauthRes = await request(testApp)
      .post(`/api/orders/${optOutOrderId}/rescue`)
      .set('Authorization', `Bearer ${custB.token}`);
    expect(unauthRes.status).toBe(403);

    // 5. Core M2 PICKED_UP -> CANCELLED still returns 409 ILLEGAL_TRANSITION
    const cancelRes = await request(testApp)
      .post(`/api/orders/${optOutOrderId}/status`)
      .set('Authorization', `Bearer ${custA.token}`)
      .send({ status: 'CANCELLED' });
    expect(cancelRes.status).toBe(409);
    expect(cancelRes.body.error.code).toBe('ILLEGAL_TRANSITION');
  });

  it('enforces anti-misuse (self-claim, 250m buffer), dietary=VEG filter, and live moving-rider rescue:geo sync', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const origCust = actors.customers[0]!;
    const nearbyCust = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const origDropoff = { lat: 12.9716, lng: 77.5946 };
    const riderStart = offsetCoordinates(origDropoff, 800, 90);

    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send(riderStart);

    const orderId = await seedPickedUpOrder({
      custToken: origCust.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
      items: [{ name: 'Chicken Biryani', quantity: 1, price: 320 }],
      dietary: 'NON_VEG',
      dropoff: origDropoff,
    });

    const listRes = await request(testApp)
      .post(`/api/orders/${orderId}/rescue`)
      .set('Authorization', `Bearer ${origCust.token}`);
    expect(listRes.status).toBe(201);
    const listingId = listRes.body.id as string;

    // Original customer cannot see own listing in /nearby or claim it (403)
    const selfNearby = await request(testApp)
      .get(`/api/rescue/nearby?lat=${riderStart.lat}&lng=${riderStart.lng}`)
      .set('Authorization', `Bearer ${origCust.token}`);
    expect(selfNearby.status).toBe(200);
    expect(selfNearby.body.listings).toHaveLength(0);

    const safeDropoff = offsetCoordinates(origDropoff, 600, 180);
    const selfClaim = await request(testApp)
      .post(`/api/rescue/${listingId}/claim`)
      .set('Authorization', `Bearer ${origCust.token}`)
      .send({ dropoff: safeDropoff });
    expect(selfClaim.status).toBe(403);
    expect(selfClaim.body.error.code).toBe('RESCUE_SELF_CLAIM_BLOCKED');

    // Different customer inside 250m of original dropoff is hidden in /nearby and blocked on /claim
    const inside250m = offsetCoordinates(origDropoff, 120, 0);
    const nearbyBlocked = await request(testApp)
      .get(`/api/rescue/nearby?lat=${inside250m.lat}&lng=${inside250m.lng}`)
      .set('Authorization', `Bearer ${nearbyCust.token}`);
    expect(nearbyBlocked.body.listings).toHaveLength(0);

    const claimBlocked = await request(testApp)
      .post(`/api/rescue/${listingId}/claim`)
      .set('Authorization', `Bearer ${nearbyCust.token}`)
      .send({ dropoff: inside250m });
    expect(claimBlocked.status).toBe(422);
    expect(claimBlocked.body.error.code).toBe('RESCUE_PROXIMITY_BLOCKED');

    // dietary=VEG excludes NON_VEG listing; omitting dietary (or NON_VEG) shows it
    const vegQuery = await request(testApp)
      .get(`/api/rescue/nearby?lat=${safeDropoff.lat}&lng=${safeDropoff.lng}&dietary=VEG`)
      .set('Authorization', `Bearer ${nearbyCust.token}`);
    expect(vegQuery.body.listings).toHaveLength(0);

    const allQuery = await request(testApp)
      .get(`/api/rescue/nearby?lat=${safeDropoff.lat}&lng=${safeDropoff.lng}`)
      .set('Authorization', `Bearer ${nearbyCust.token}`);
    expect(allQuery.body.listings).toHaveLength(1);
    expect(allQuery.body.listings[0].id).toBe(listingId);

    // Live moving rider updates rescue:geo: move rider 5 km away -> falls outside 3 km /nearby
    const farAway = offsetCoordinates(safeDropoff, 5000, 45);
    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send(farAway);

    const afterMoveOut = await request(testApp)
      .get(`/api/rescue/nearby?lat=${safeDropoff.lat}&lng=${safeDropoff.lng}`)
      .set('Authorization', `Bearer ${nearbyCust.token}`);
    expect(afterMoveOut.body.listings).toHaveLength(0);

    // Move rider back near safeDropoff -> reappears in /nearby
    const closeBy = offsetCoordinates(safeDropoff, 400, 45);
    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send(closeBy);

    const afterMoveIn = await request(testApp)
      .get(`/api/rescue/nearby?lat=${safeDropoff.lat}&lng=${safeDropoff.lng}`)
      .set('Authorization', `Bearer ${nearbyCust.token}`);
    expect(afterMoveIn.body.listings).toHaveLength(1);
  });

  it('allows strictly 1 winner in 10-way parallel claim race and enforces post-claim privacy', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 11 });
    const origCust = actors.customers[0]!;
    const racers = actors.customers.slice(1);
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const origDropoff = { lat: 12.9716, lng: 77.5946 };
    const claimDropoff = offsetCoordinates(origDropoff, 900, 120);

    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.973, lng: 77.596, speed_kmh: 24 });

    const orderId = await seedPickedUpOrder({
      custToken: origCust.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
      items: [{ name: 'Masala Dosa Platter', quantity: 2, price: 200 }],
      dropoff: origDropoff,
    });

    const listRes = await request(testApp)
      .post(`/api/orders/${orderId}/rescue`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(listRes.status).toBe(201);
    const listingId = listRes.body.id as string;

    // 10 parallel claims
    const raceResults = await Promise.all(
      racers.map((c) =>
        request(testApp)
          .post(`/api/rescue/${listingId}/claim`)
          .set('Authorization', `Bearer ${c.token}`)
          .send({ dropoff: claimDropoff }),
      ),
    );

    const winners = raceResults.filter((r) => r.status === 200);
    const losers = raceResults.filter((r) => r.status === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);

    const winnerBody = winners[0]!.body;
    expect(winnerBody.status).toBe('CLAIMED');
    expect(winnerBody.order_status).toBe('PICKED_UP');
    expect(winnerBody.claimed_price).toBeGreaterThan(0);
    expect(winnerBody.original_customer_refund).toBeGreaterThan(0);
    expect(winnerBody.restaurant_bonus).toBeGreaterThan(0);
    expect(winnerBody.rider_full_trip_payout).toBeGreaterThan(0);

    // Redis rescue:geo cleared, rider:rescue cleared, order:meta updated to claimant dropoff
    expect(await redis.zscore(RESCUE_GEO_KEY, listingId)).toBeNull();
    expect(await redis.get(riderRescueKey(rider.id))).toBeNull();
    const meta = JSON.parse((await redis.get(`order:meta:${orderId}`))!) as {
      dropoff: { lat: number; lng: number };
    };
    expect(meta.dropoff).toEqual(claimDropoff);

    // Core orders.status stays PICKED_UP
    const dbOrd = await pool.query<{ status: string; rescue_claimed_by: string }>(
      'SELECT status, rescue_claimed_by FROM orders WHERE id = $1',
      [orderId],
    );
    expect(dbOrd.rows[0]?.status).toBe('PICKED_UP');
    const claimantId = dbOrd.rows[0]!.rescue_claimed_by;
    const claimantToken = racers.find((r) => r.id === claimantId)!.token;

    // Post-claim privacy: original customer gets redacted summary and 403 on /track
    const origOrderView = await request(testApp)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${origCust.token}`);
    expect(origOrderView.status).toBe(200);
    expect(origOrderView.body.redacted).toBe(true);
    expect(origOrderView.body.dropoff).toBeUndefined();
    expect(origOrderView.body.rescue_claimed_by).toBeUndefined();

    const origTrack = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${origCust.token}`);
    expect(origTrack.status).toBe(403);

    // Claiming customer sees full details + new dropoff on /orders/:id and /track
    const claimOrderView = await request(testApp)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${claimantToken}`);
    expect(claimOrderView.status).toBe(200);
    expect(claimOrderView.body.dropoff).toEqual(claimDropoff);

    const ac = new AbortController();
    const claimTrack = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${claimantToken}`, {
      signal: ac.signal,
    });
    expect(claimTrack.status).toBe(200);
    const snap = await readSseMatch(
      claimTrack.body!.getReader(),
      { buffer: '' },
      (e) => e.type === 'SNAPSHOT',
    );
    expect(snap.dropoff).toEqual(claimDropoff);
    expect(snap.eta_seconds).toBeGreaterThan(0);
    ac.abort();
  });

  it('serializes claimRescueListing vs processRescueExpire race and releases rider capacity on unclaimed expiry', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const origCust = actors.customers[0]!;
    const claimant = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const origDropoff = { lat: 12.9716, lng: 77.5946 };
    const claimDropoff = offsetCoordinates(origDropoff, 700, 90);

    // Case A: Claim vs Expiry race
    const order1Id = await seedPickedUpOrder({
      custToken: origCust.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
      dropoff: origDropoff,
    });
    const list1 = await request(testApp)
      .post(`/api/orders/${order1Id}/rescue`)
      .set('Authorization', `Bearer ${origCust.token}`);
    const listing1Id = list1.body.id as string;

    // Backdate slightly so expiry is eligible in race
    await pool.query(
      "UPDATE rescue_listings SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
      [listing1Id],
    );

    await Promise.allSettled([
      claimRescueListing(
        listing1Id,
        { id: claimant.id, role: 'customer', email: 'c@e.com', name: 'C' },
        { dropoff: claimDropoff },
      ),
      processRescueExpire({ listingId: listing1Id, orderId: order1Id }),
    ]);

    const rl1 = await pool.query<{ status: string }>(
      'SELECT status FROM rescue_listings WHERE id = $1',
      [listing1Id],
    );
    expect(['CLAIMED', 'EXPIRED']).toContain(rl1.rows[0]?.status);

    // Free rider for Case B
    if (rl1.rows[0]?.status === 'CLAIMED') {
      await request(testApp)
        .post(`/api/orders/${order1Id}/status`)
        .set('Authorization', `Bearer ${rider.token}`)
        .send({ status: 'DELIVERED' });
    }

    // Case B: Unclaimed expiry via BullMQ delayed job releases capacity & cleans Redis, then DELIVERED keeps 0
    (env as { RESCUE_TTL_MS: number }).RESCUE_TTL_MS = 350;
    const order2Id = await seedPickedUpOrder({
      custToken: origCust.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
      dropoff: origDropoff,
    });
    const list2 = await request(testApp)
      .post(`/api/orders/${order2Id}/rescue`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(list2.status).toBe(201);
    const listing2Id = list2.body.id as string;

    // Wait for BullMQ rescue-expire worker
    let expired = false;
    for (let i = 0; i < 30; i += 1) {
      const check = await pool.query<{ status: string }>(
        'SELECT status FROM rescue_listings WHERE id = $1',
        [listing2Id],
      );
      if (check.rows[0]?.status === 'EXPIRED') {
        expired = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(expired).toBe(true);

    const ord2 = await pool.query<{ rescue_outcome: string }>(
      'SELECT rescue_outcome FROM orders WHERE id = $1',
      [order2Id],
    );
    expect(ord2.rows[0]?.rescue_outcome).toBe('EXPIRED_WRITEOFF');

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(0);
    expect(await redis.zscore(RESCUE_GEO_KEY, listing2Id)).toBeNull();
    expect(await redis.get(riderRescueKey(rider.id))).toBeNull();
    expect(await redis.sismember(riderOrdersKey(rider.id), order2Id)).toBe(0);
    expect(await redis.get(`order:meta:${order2Id}`)).toBeNull();

    // Subsequent DELIVERED transition must keep active_orders at 0 (no underflow)
    const delivAfter = await request(testApp)
      .post(`/api/orders/${order2Id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    expect(delivAfter.status).toBe(200);
    const riderAfterDeliv = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderAfterDeliv.rows[0]?.active_orders).toBe(0);
  });

  it('streams RESCUE_LISTED & RESCUE_CLAIMED on /api/rescue/stream and cleans up Redis subscriber on disconnect', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const origCust = actors.customers[0]!;
    const claimant = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const origDropoff = { lat: 12.9716, lng: 77.5946 };
    const claimDropoff = offsetCoordinates(origDropoff, 700, 60);

    const orderId = await seedPickedUpOrder({
      custToken: origCust.token,
      restId: rest.id,
      restToken: rest.token,
      riderId: rider.id,
      riderToken: rider.token,
      dropoff: origDropoff,
    });

    const ac = new AbortController();
    const streamRes = await fetch(
      `${baseUrl}/api/rescue/stream?dietary=VEG&token=${claimant.token}`,
      { signal: ac.signal },
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = streamRes.body!.getReader();
    const state = { buffer: '' };

    const snap = await readSseMatch(reader, state, (e) => e.type === 'SNAPSHOT');
    expect(Array.isArray(snap.listings)).toBe(true);

    const listRes = await request(testApp)
      .post(`/api/orders/${orderId}/rescue`)
      .set('Authorization', `Bearer ${origCust.token}`);
    expect(listRes.status).toBe(201);
    const listingId = listRes.body.id as string;

    const listedEvt = await readSseMatch(
      reader,
      state,
      (e) => e.type === 'RESCUE_LISTED' && e.listing_id === listingId,
    );
    expect(listedEvt.status).toBe('RESCUABLE');

    const claimRes = await request(testApp)
      .post(`/api/rescue/${listingId}/claim`)
      .set('Authorization', `Bearer ${claimant.token}`)
      .send({ dropoff: claimDropoff });
    expect(claimRes.status).toBe(200);

    const claimedEvt = await readSseMatch(
      reader,
      state,
      (e) => e.type === 'RESCUE_CLAIMED' && e.listing_id === listingId,
    );
    expect(claimedEvt.status).toBe('CLAIMED');

    ac.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const numSub = await redis.pubsub('NUMSUB', RESCUE_STREAM_CHANNEL);
    expect(Number(numSub[1])).toBe(0);
  });
});
