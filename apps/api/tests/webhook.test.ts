import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import {
  CleanupTracker,
  buildSignedWebhook,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Payment Webhook & Demo Pay integration', () => {
  const tracker = new CleanupTracker();

  beforeAll(async () => {
    await ensureTestInfraReady();
  });

  afterEach(async () => {
    await tracker.cleanup();
  });

  afterAll(async () => {
    await teardownTestInfra();
  });

  async function createUnpaidOrder() {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;

    const res = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `wh-${Date.now()}-${Math.random()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Masala Dosa', quantity: 1, price: 150 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      });
    expect(res.status).toBe(201);
    tracker.orderIds.add(res.body.id);
    return { order: res.body, cust, rest };
  }

  it('verifies exact raw-body pretty-printed JSON bytes without advancing orders.status past PLACED', async () => {
    const { order } = await createUnpaidOrder();
    const eventId = `evt_raw_${crypto.randomUUID()}`;
    tracker.eventIds.add(eventId);

    // Pretty-printed non-alphabetical JSON wire string
    const prettyRawBody = `{\n  "type":   "payment.succeeded",\n  "id": "${eventId}",\n  "data": {\n    "amount": 150,\n    "order_id": "${order.id}"\n  }\n}\n`;
    const { signatureHeader } = buildSignedWebhook(prettyRawBody);

    const res = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signatureHeader)
      .send(prettyRawBody);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      received: true,
      idempotent: false,
      event_id: eventId,
      order_id: order.id,
      payment_status: 'PAID',
    });

    const dbOrder = await pool.query<{
      status: string;
      payment_status: string;
      paid_at: string | null;
      payment_event_id: string | null;
    }>(
      'SELECT status, payment_status, paid_at, payment_event_id FROM orders WHERE id = $1',
      [order.id],
    );
    expect(dbOrder.rows[0]?.status).toBe('PLACED');
    expect(dbOrder.rows[0]?.payment_status).toBe('PAID');
    expect(dbOrder.rows[0]?.paid_at).toBeTruthy();
    expect(dbOrder.rows[0]?.payment_event_id).toBe(eventId);
  });

  it('rejects forged, wrong-length, missing, malformed, and stale/future replay signatures without mutating DB', async () => {
    const { order } = await createUnpaidOrder();
    const eventId = `evt_bad_${crypto.randomUUID()}`;
    const body = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 150 },
    });
    const now = Math.floor(Date.now() / 1000);

    // Missing header
    expect(
      (
        await request(testApp)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .send(body)
      ).status,
    ).toBe(401);

    // Malformed header
    expect(
      (
        await request(testApp)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', 'garbage')
          .send(body)
      ).status,
    ).toBe(401);

    // Wrong-length signature
    expect(
      (
        await request(testApp)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', `t=${now},v1=deadbeef`)
          .send(body)
      ).status,
    ).toBe(401);

    // Forged signature (wrong secret)
    const forged = buildSignedWebhook(body, { secret: 'wrong_secret', timestamp: now });
    const forgedRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', forged.signatureHeader)
      .send(body);
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error.code).toBe('INVALID_SIGNATURE');

    // Stale (-400s) and future (+400s) replays
    const stale = buildSignedWebhook(body, { timestamp: now - 400 });
    const staleRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', stale.signatureHeader)
      .send(body);
    expect(staleRes.status).toBe(401);
    expect(staleRes.body.error.code).toBe('REPLAY_DETECTED');

    const future = buildSignedWebhook(body, { timestamp: now + 400 });
    const futureRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', future.signatureHeader)
      .send(body);
    expect(futureRes.status).toBe(401);
    expect(futureRes.body.error.code).toBe('REPLAY_DETECTED');

    // Verify DB untouched
    const dbOrder = await pool.query<{ payment_status: string }>(
      'SELECT payment_status FROM orders WHERE id = $1',
      [order.id],
    );
    expect(dbOrder.rows[0]?.payment_status).toBe('PENDING');
    const evCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) FROM payment_events WHERE event_id = $1',
      [eventId],
    );
    expect(Number(evCount.rows[0]!.count)).toBe(0);
  });

  it('handles 5-way concurrent identical webhook replay cleanly with 1 payment_events row', async () => {
    const { order } = await createUnpaidOrder();
    const eventId = `evt_conc_${crypto.randomUUID()}`;
    tracker.eventIds.add(eventId);
    const body = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 150 },
    });
    const { signatureHeader } = buildSignedWebhook(body);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(testApp)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signatureHeader)
          .send(body),
      ),
    );

    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body.payment_status).toBe('PAID');
    }
    expect(results.filter((r) => r.body.idempotent === false)).toHaveLength(1);
    expect(results.filter((r) => r.body.idempotent === true)).toHaveLength(4);

    const evCount = await pool.query<{ count: string }>(
      'SELECT COUNT(*) FROM payment_events WHERE event_id = $1',
      [eventId],
    );
    expect(Number(evCount.rows[0]!.count)).toBe(1);
  });

  it('verifies webhook edge cases: new event on PAID order, amount mismatch, payment.failed, non-existent order, and cancelled order', async () => {
    const { order, cust } = await createUnpaidOrder();

    // 1. payment.failed on PENDING order sets payment_status = FAILED
    const failId = `evt_fail_${crypto.randomUUID()}`;
    tracker.eventIds.add(failId);
    const failBody = JSON.stringify({
      id: failId,
      type: 'payment.failed',
      data: { order_id: order.id, amount: 150 },
    });
    const failRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', buildSignedWebhook(failBody).signatureHeader)
      .send(failBody);
    expect(failRes.status).toBe(200);
    expect(failRes.body.payment_status).toBe('FAILED');

    // 2. Subsequent payment.succeeded with mismatched amount currently succeeds & records event (paid_at/payment_event_id set)
    const pay1Id = `evt_pay1_${crypto.randomUUID()}`;
    tracker.eventIds.add(pay1Id);
    const pay1Body = JSON.stringify({
      id: pay1Id,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 99 },
    });
    const pay1Res = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', buildSignedWebhook(pay1Body).signatureHeader)
      .send(pay1Body);
    expect(pay1Res.status).toBe(200);
    expect(pay1Res.body.payment_status).toBe('PAID');

    // 3. New event.id on an already-PAID order returns 200 and preserves original payment_event_id
    const pay2Id = `evt_pay2_${crypto.randomUUID()}`;
    tracker.eventIds.add(pay2Id);
    const pay2Body = JSON.stringify({
      id: pay2Id,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 150 },
    });
    const pay2Res = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', buildSignedWebhook(pay2Body).signatureHeader)
      .send(pay2Body);
    expect(pay2Res.status).toBe(200);
    expect(pay2Res.body.payment_status).toBe('PAID');

    const afterOrder = await pool.query<{ payment_event_id: string }>(
      'SELECT payment_event_id FROM orders WHERE id = $1',
      [order.id],
    );
    expect(afterOrder.rows[0]?.payment_event_id).toBe(pay1Id);

    // 4. Non-existent order_id -> 404 NOT_FOUND
    const missingBody = JSON.stringify({
      id: `evt_missing_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: crypto.randomUUID(), amount: 100 },
    });
    const missingRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', buildSignedWebhook(missingBody).signatureHeader)
      .send(missingBody);
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.error.code).toBe('NOT_FOUND');

    // 5. Already-CANCELLED order -> webhook records payment_status = PAID while order stays CANCELLED
    const { order: orderC, cust: custC } = await createUnpaidOrder();
    await request(testApp)
      .post(`/api/orders/${orderC.id}/status`)
      .set('Authorization', `Bearer ${custC.token}`)
      .send({ status: 'CANCELLED' });

    const cancelPayId = `evt_cancel_${crypto.randomUUID()}`;
    tracker.eventIds.add(cancelPayId);
    const cancelPayBody = JSON.stringify({
      id: cancelPayId,
      type: 'payment.succeeded',
      data: { order_id: orderC.id, amount: 150 },
    });
    const cancelPayRes = await request(testApp)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', buildSignedWebhook(cancelPayBody).signatureHeader)
      .send(cancelPayBody);
    expect(cancelPayRes.status).toBe(200);
    expect(cancelPayRes.body.payment_status).toBe('PAID');

    const cancelledRow = await pool.query<{ status: string; payment_status: string }>(
      'SELECT status, payment_status FROM orders WHERE id = $1',
      [orderC.id],
    );
    expect(cancelledRow.rows[0]?.status).toBe('CANCELLED');
    expect(cancelledRow.rows[0]?.payment_status).toBe('PAID');

    // Avoid unused variable warning on cust
    expect(cust.id).toBeTruthy();
  });

  it('POST /api/demo/orders/:id/pay marks order PAID when ENABLE_EVAL_HOOKS=true and rejects with 403 when false', async () => {
    const { order } = await createUnpaidOrder();
    const prevEval = env.ENABLE_EVAL_HOOKS;
    try {
      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = false;
      const disabled = await request(testApp).post(`/api/demo/orders/${order.id}/pay`);
      expect(disabled.status).toBe(403);
      expect(disabled.body.error.code).toBe('EVAL_DISABLED');

      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = true;
      const paid = await request(testApp).post(`/api/demo/orders/${order.id}/pay`);
      expect(paid.status).toBe(200);
      expect(paid.body.payment_status).toBe('PAID');
      tracker.eventIds.add(paid.body.event_id);
    } finally {
      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = prevEval;
    }
  });
});

