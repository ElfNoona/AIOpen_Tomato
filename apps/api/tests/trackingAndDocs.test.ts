import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { orderTrackChannel } from '@tomato/shared';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';
import {
  CleanupTracker,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

async function readSseEvents(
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
    const readPromise = reader.read();
    const timeoutPromise = new Promise<{ value?: Uint8Array; done: boolean }>((_, reject) =>
      setTimeout(() => reject(new Error('Timed out reading SSE event')), remaining),
    );
    const { value, done } = await Promise.race([readPromise, timeoutPromise]);
    if (done) break;
    if (value) state.buffer += decoder.decode(value, { stream: true });
  }
  throw new Error('SSE predicate did not match before stream ended/timed out');
}

describe('Phase 5 Integration — SSE Live Tracking & OpenAPI /docs', () => {
  const tracker = new CleanupTracker();
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await ensureTestInfraReady();
    server = testApp.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await tracker.cleanup();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await teardownTestInfra();
  });

  it('enforces SSE tracking auth matrix and streams snapshot, decreasing ETA updates, status change, and clean disconnect', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const createRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', `sse-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Dosa', quantity: 1, price: 120 }],
        dropoff: { lat: 12.985, lng: 77.61 },
      });
    const orderId = createRes.body.id as string;
    tracker.orderIds.add(orderId);

    const payRes = await request(testApp).post(`/api/demo/orders/${orderId}/pay`);
    tracker.eventIds.add(payRes.body.event_id);

    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    // Assign rider & move to PICKED_UP
    const offerInsert = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [orderId, rider.id],
    );
    await request(testApp)
      .post(`/api/riders/${rider.id}/offers/${offerInsert.rows[0]!.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });

    // Initial rider position ~2 km away
    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9716, lng: 77.5946, speed_kmh: 24 });

    // Auth matrix checks
    expect((await fetch(`${baseUrl}/api/orders/${orderId}/track`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
          headers: { authorization: `Bearer ${custB.token}` },
        })
      ).status,
    ).toBe(403);
    const restTrackRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${rest.token}` },
    });
    expect(restTrackRes.status).toBe(200);
    await restTrackRes.body?.cancel();

    // Connect owning customer via ?token= query param
    const abortController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${custA.token}`, {
      signal: abortController.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');

    const reader = sseRes.body!.getReader();
    const state = { buffer: '' };

    const snapshot = await readSseEvents(reader, state, (e) => e.type === 'SNAPSHOT');
    expect(snapshot.order_id).toBe(orderId);
    expect(snapshot.status).toBe('PICKED_UP');
    expect(snapshot.eta_seconds).toBeGreaterThan(100);

    // Ping 1: rider moves closer
    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.979, lng: 77.603, speed_kmh: 24 });
    const loc1 = await readSseEvents(reader, state, (e) => e.type === 'RIDER_LOCATION');
    expect(loc1.distance_meters).toBeLessThan(snapshot.distance_meters as number);
    expect(loc1.eta_seconds).toBeLessThan(snapshot.eta_seconds as number);

    // Ping 2: rider moves even closer
    await request(testApp)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 12.9835, lng: 77.6085, speed_kmh: 24 });
    const loc2 = await readSseEvents(reader, state, (e) => e.type === 'RIDER_LOCATION');
    expect(loc2.distance_meters).toBeLessThan(loc1.distance_meters as number);
    expect(loc2.eta_seconds).toBeLessThan(loc1.eta_seconds as number);

    // Transition to DELIVERED -> SSE receives STATUS_CHANGED
    await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    const statusEvt = await readSseEvents(
      reader,
      state,
      (e) => e.type === 'STATUS_CHANGED' && e.status === 'DELIVERED',
    );
    expect(statusEvt.status).toBe('DELIVERED');

    // Disconnect and verify Redis Pub/Sub subscriber cleanup
    abortController.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const numSub = await redis.pubsub('NUMSUB', orderTrackChannel(orderId));
    expect(Number(numSub[1])).toBe(0);
  });

  it('enforces Food Rescue privacy guard on /track (original customer 403, claiming customer 200 with effective dropoff)', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const rest = actors.restaurants[0]!;

    const ordRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', `rescue-track-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Pulao', quantity: 1, price: 180 }],
        dropoff: { lat: 12.98, lng: 77.605 },
      });
    const orderId = ordRes.body.id as string;
    tracker.orderIds.add(orderId);

    const overrideLat = 12.968;
    const overrideLng = 77.588;
    await pool.query(
      `UPDATE orders
       SET status = 'PICKED_UP',
           rescue_claimed_by = $2,
           rescue_outcome = 'CLAIMED',
           effective_dropoff_lat = $3,
           effective_dropoff_lng = $4
       WHERE id = $1`,
      [orderId, custB.id, overrideLat, overrideLng],
    );

    const origRes = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${custA.token}`);
    expect(origRes.status).toBe(403);

    const abortController = new AbortController();
    const claimRes = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${custB.token}`, {
      signal: abortController.signal,
    });
    expect(claimRes.status).toBe(200);
    const reader = claimRes.body!.getReader();
    const snapshot = await readSseEvents(reader, { buffer: '' }, (e) => e.type === 'SNAPSHOT');
    expect(snapshot.dropoff).toEqual({ lat: overrideLat, lng: overrideLng });
    abortController.abort();
    await reader.cancel().catch(() => {});
  });

  it('serves Swagger UI at /docs without CSP blockage and documents all required OpenAPI paths', async () => {
    const docsRes = await fetch(`${baseUrl}/docs/`);
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get('content-security-policy')).toBeNull();
    const html = await docsRes.text();
    expect(html).toContain('swagger-ui');

    // Normal API route still carries Helmet security headers
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');

    const specRes = await fetch(`${baseUrl}/docs/openapi.json`);
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as { paths: Record<string, unknown> };
    const requiredPaths = [
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/eval/actors',
      '/api/payments/webhook',
      '/api/support/ask',
    ];
    for (const p of requiredPaths) {
      expect(spec.paths[p], `Missing OpenAPI path ${p}`).toBeDefined();
    }
  });
});

