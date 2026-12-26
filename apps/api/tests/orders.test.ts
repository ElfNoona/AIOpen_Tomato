import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { riderOrdersKey } from '@tomato/shared';
import { pool } from '../src/config/db';
import { redis } from '../src/config/redis';
import { registerOrderReadyHook } from '../src/modules/orders/orders.service';
import { signJwt } from '../src/utils/crypto';
import {
  CleanupTracker,
  buildSignedWebhook,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Orders, Idempotency & Cancellation integration', () => {
  const tracker = new CleanupTracker();

  beforeAll(async () => {
    await ensureTestInfraReady();
  });

  afterEach(async () => {
    registerOrderReadyHook(async () => {});
    await tracker.cleanup();
  });

  afterAll(async () => {
    await teardownTestInfra();
  });

  it('POST /api/orders enforces Idempotency-Key, computes total from item prices or fallback, and records history', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;

    // Missing Idempotency-Key -> 400
    const missing = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Dosa', quantity: 2, price: 80 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('VALIDATION_ERROR');

    // Computed from item prices (ignores mismatched fallback total)
    const res1 = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `k1-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [
          { name: 'Dosa', quantity: 2, price: 80 },
          { name: 'Filter Coffee', quantity: 1, price: 40 },
        ],
        total: 999,
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    expect(res1.status).toBe(201);
    tracker.orderIds.add(res1.body.id);
    expect(res1.body.status).toBe('PLACED');
    expect(res1.body.total).toBe(200);

    // Fallback to body.total when items lack prices
    const res2 = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `k2-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Combo Meal', quantity: 1 }],
        total: 349.5,
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    expect(res2.status).toBe(201);
    tracker.orderIds.add(res2.body.id);
    expect(res2.body.total).toBe(349.5);

    const hist = await pool.query<{ to_status: string }>(
      'SELECT to_status FROM order_status_history WHERE order_id = $1',
      [res1.body.id],
    );
    expect(hist.rows.map((r) => r.to_status)).toEqual(['PLACED']);
  });

  it('handles idempotency replay, key conflict, 10-way parallel stampede, and cross-customer isolation', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const sharedKey = `stampede-${Date.now()}`;

    const payloadA = {
      restaurant_id: rest.id,
      items: [{ name: 'Thali', quantity: 1, price: 220 }],
      dropoff: { lat: 12.975, lng: 77.598 },
      dietary_type: 'VEG',
    };
    const payloadAShuffled = {
      dietary_type: 'VEG',
      dropoff: { lng: 77.598, lat: 12.975 },
      items: [{ price: 220, quantity: 1, name: 'Thali' }],
      restaurant_id: rest.id,
    };

    // 10 parallel requests with identical Idempotency-Key
    const parallelResponses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        request(testApp)
          .post('/api/orders')
          .set('Authorization', `Bearer ${custA.token}`)
          .set('Idempotency-Key', sharedKey)
          .send(idx % 2 === 0 ? payloadA : payloadAShuffled),
      ),
    );

    const firstId = parallelResponses[0]!.body.id;
    tracker.orderIds.add(firstId);
    for (const r of parallelResponses) {
      expect(r.status).toBe(201);
      expect(r.body.id).toBe(firstId);
      expect(r.body.total).toBe(220);
    }

    const orderCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) FROM orders WHERE id = $1',
      [firstId],
    );
    expect(Number(orderCount.rows[0]!.count)).toBe(1);

    const histCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) FROM order_status_history WHERE order_id = $1',
      [firstId],
    );
    expect(Number(histCount.rows[0]!.count)).toBe(1);

    // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', sharedKey)
      .send({ ...payloadA, items: [{ name: 'Biryani', quantity: 1, price: 300 }] });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // Same key used by Customer B creates a distinct order
    const custBOrder = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custB.token}`)
      .set('Idempotency-Key', sharedKey)
      .send(payloadA);
    expect(custBOrder.status).toBe(201);
    tracker.orderIds.add(custBOrder.body.id);
    expect(custBOrder.body.id).not.toBe(firstId);
  });

  it('enforces order visibility authorization, UUID validation, and 404s', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 2, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const restA = actors.restaurants[0]!;
    const restB = actors.restaurants[1]!;

    const created = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', `vis-${Date.now()}`)
      .send({
        restaurant_id: restA.id,
        items: [{ name: 'Idli', quantity: 2, price: 60 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    const orderId = created.body.id;
    tracker.orderIds.add(orderId);

    // Cross-customer & cross-restaurant blocked with 403
    expect(
      (await request(testApp).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${custB.token}`)).status,
    ).toBe(403);
    expect(
      (await request(testApp).get(`/api/orders/${orderId}`).set('Authorization', `Bearer ${restB.token}`)).status,
    ).toBe(403);

    // Malformed UUID -> 400, missing UUID -> 404
    expect(
      (await request(testApp).get('/api/orders/not-a-uuid').set('Authorization', `Bearer ${custA.token}`)).status,
    ).toBe(400);
    expect(
      (await request(testApp).get(`/api/orders/${crypto.randomUUID()}`).set('Authorization', `Bearer ${custA.token}`)).status,
    ).toBe(404);

    // Admin can view any order
    const adminToken = signJwt({
      sub: crypto.randomUUID(),
      role: 'admin',
      email: 'ops@tomato.live',
      name: 'Ops Admin',
    });
    const adminGet = await request(testApp)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminGet.status).toBe(200);
    expect(adminGet.body.id).toBe(orderId);

    // List orders returns role-scoped orders
    const custAList = await request(testApp)
      .get('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`);
    expect(custAList.status).toBe(200);
    expect(custAList.body.orders.some((o: { id: string }) => o.id === orderId)).toBe(true);

    const custBList = await request(testApp)
      .get('/api/orders')
      .set('Authorization', `Bearer ${custB.token}`);
    expect(custBList.status).toBe(200);
    expect(custBList.body.orders.some((o: { id: string }) => o.id === orderId)).toBe(false);
  });

  it('enforces M6 payment gate (even for admin), invokes ready hook post-commit only on READY, and handles assigned-rider READY->CANCELLED + EXPIRED_WRITEOFF guard', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;
    const adminToken = signJwt({
      sub: crypto.randomUUID(),
      role: 'admin',
      email: 'ops@tomato.live',
      name: 'Ops Admin',
    });

    const readyHookSpy = vi.fn(async () => {});
    registerOrderReadyHook(readyHookSpy);

    const created = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `flow-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 280 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    const orderId = created.body.id;
    tracker.orderIds.add(orderId);

    // Even admin gets 402 PAYMENT_REQUIRED before payment
    const adminAcceptUnpaid = await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'ACCEPTED' });
    expect(adminAcceptUnpaid.status).toBe(402);
    expect(adminAcceptUnpaid.body.error.code).toBe('PAYMENT_REQUIRED');
    expect(readyHookSpy).not.toHaveBeenCalled();

    // Pay via webhook
    const whId = `evt_${crypto.randomUUID()}`;
    tracker.eventIds.add(whId);
    const whBody = JSON.stringify({
      id: whId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 280 },
    });
    const { signatureHeader } = buildSignedWebhook(whBody);
    const whRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signatureHeader)
      .send(whBody);
    expect(whRes.status).toBe(200);

    // Illegal jump PLACED -> READY does NOT trigger readyHookSpy
    const badJump = await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    expect(badJump.status).toBe(409);
    expect(readyHookSpy).not.toHaveBeenCalled();

    // PLACED -> ACCEPTED -> READY
    expect(
      (
        await request(testApp)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${rest.token}`)
          .send({ status: 'ACCEPTED' })
      ).status,
    ).toBe(200);
    expect(readyHookSpy).not.toHaveBeenCalled();

    expect(
      (
        await request(testApp)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${rest.token}`)
          .send({ status: 'READY' })
      ).status,
    ).toBe(200);
    expect(readyHookSpy).toHaveBeenCalledTimes(1);
    expect(readyHookSpy).toHaveBeenCalledWith(orderId);

    // Simulate assigned rider + PENDING offer + Redis rider:orders:<riderId> before READY -> CANCELLED
    await pool.query('UPDATE orders SET assigned_rider_id = $2 WHERE id = $1', [orderId, rider.id]);
    await pool.query('UPDATE riders SET active_orders = 1 WHERE id = $1', [rider.id]);
    await pool.query(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')`,
      [orderId, rider.id],
    );
    await redis.sadd(riderOrdersKey(rider.id), orderId);

    const cancelRes = await request(testApp)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ status: 'CANCELLED', reason: 'Too late' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe('CANCELLED');
    expect(cancelRes.body.assigned_rider_id).toBeNull();
    expect(cancelRes.body.cancellation_fee_applied).toBe(true);

    const offerRow = await pool.query<{ status: string }>(
      'SELECT status FROM offers WHERE order_id = $1',
      [orderId],
    );
    expect(offerRow.rows[0]?.status).toBe('EXPIRED');

    const riderRow = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderRow.rows[0]?.active_orders).toBe(0);
    expect(await redis.sismember(riderOrdersKey(rider.id), orderId)).toBe(0);

    // Test EXPIRED_WRITEOFF guard on PICKED_UP -> DELIVERED (active_orders already 0 stays 0)
    const order2Res = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `writeoff-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Pulao', quantity: 1, price: 180 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    const order2Id = order2Res.body.id;
    tracker.orderIds.add(order2Id);

    await pool.query(
      `UPDATE orders
       SET status = 'PICKED_UP', assigned_rider_id = $2, rescue_outcome = 'EXPIRED_WRITEOFF'
       WHERE id = $1`,
      [order2Id, rider.id],
    );
    const delivRes = await request(testApp)
      .post(`/api/orders/${order2Id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    expect(delivRes.status).toBe(200);
    expect(delivRes.body.status).toBe('DELIVERED');

    const riderAfterDeliv = await pool.query<{ active_orders: number }>(
      'SELECT active_orders FROM riders WHERE id = $1',
      [rider.id],
    );
    expect(riderAfterDeliv.rows[0]?.active_orders).toBe(0);
  });

  it('DB constraints block rider capacity overflow and duplicate PENDING or ACCEPTED offers', async () => {
    const actors = await seedTestActors(tracker, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      rider_capacity: 2,
    });
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;
    const rider1 = actors.riders[0]!;
    const rider2 = actors.riders[1]!;

    // Capacity constraint: active_orders > capacity fails
    await expect(
      pool.query('UPDATE riders SET active_orders = 3 WHERE id = $1', [rider1.id]),
    ).rejects.toMatchObject({ code: '23514' });

    const orderRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `db-idx-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Roll', quantity: 1, price: 120 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    const orderId = orderRes.body.id;
    tracker.orderIds.add(orderId);

    // Partial unique index: only one PENDING offer per order
    await pool.query(
      `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
       VALUES ($1, $2, 1, 'PENDING', NOW() + INTERVAL '30 seconds')`,
      [orderId, rider1.id],
    );
    await expect(
      pool.query(
        `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
         VALUES ($1, $2, 2, 'PENDING', NOW() + INTERVAL '30 seconds')`,
        [orderId, rider2.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // Partial unique index: only one ACCEPTED offer per order
    await pool.query(`UPDATE offers SET status = 'ACCEPTED' WHERE order_id = $1`, [orderId]);
    await expect(
      pool.query(
        `INSERT INTO offers (order_id, rider_id, attempt, status, expires_at)
         VALUES ($1, $2, 2, 'ACCEPTED', NOW() + INTERVAL '30 seconds')`,
        [orderId, rider2.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});

