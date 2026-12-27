import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

const { mockGenerateContent } = vi.hoisted(() => ({
  mockGenerateContent: vi.fn(),
}));

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  return {
    ...actual,
    GoogleGenAI: vi.fn().mockImplementation(() => ({
      models: {
        generateContent: mockGenerateContent,
      },
    })),
  };
});

import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import {
  CleanupTracker,
  ensureTestInfraReady,
  seedTestActors,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Phase 5 Integration — AI Support Auth, Validation & Deterministic Fallback', () => {
  const tracker = new CleanupTracker();
  const originalGeminiKey = env.GEMINI_API_KEY;

  beforeAll(async () => {
    await ensureTestInfraReady();
  });

  afterEach(async () => {
    (env as { GEMINI_API_KEY: string }).GEMINI_API_KEY = originalGeminiKey;
    mockGenerateContent.mockReset();
    await tracker.cleanup();
  });

  afterAll(async () => {
    await teardownTestInfra();
  });

  it('enforces auth, validation, 404, and cross-customer IDOR protection without calling LLM', async () => {
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const custA = actors.customers[0]!;
    const custB = actors.customers[1]!;
    const rest = actors.restaurants[0]!;

    const ordRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${custA.token}`)
      .set('Idempotency-Key', `sup-auth-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Idli', quantity: 1, price: 80 }],
        dropoff: { lat: 12.98, lng: 77.6 },
      });
    const orderId = ordRes.body.id as string;
    tracker.orderIds.add(orderId);

    // Unauthenticated -> 401
    expect((await request(testApp).post('/api/support/ask').send({ question: 'hi' })).status).toBe(401);

    // Empty question -> 400; malformed order_id -> 400; missing order_id -> 404
    expect(
      (
        await request(testApp)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${custA.token}`)
          .send({ question: '   ' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(testApp)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${custA.token}`)
          .send({ order_id: 'not-a-uuid', question: 'where?' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(testApp)
          .post('/api/support/ask')
          .set('Authorization', `Bearer ${custA.token}`)
          .send({ order_id: crypto.randomUUID(), question: 'where?' })
      ).status,
    ).toBe(404);

    // Cross-customer IDOR -> 403 and zero LLM calls
    (env as { GEMINI_API_KEY: string }).GEMINI_API_KEY = 'fake-test-key';
    const idorRes = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${custB.token}`)
      .send({ order_id: orderId, question: 'Where is this order?' });
    expect(idorRes.status).toBe(403);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  it('supports deterministic fallback across all delay classifications and omitted order_id', async () => {
    (env as { GEMINI_API_KEY: string }).GEMINI_API_KEY = '';
    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 2 });
    const cust = actors.customers[0]!;
    const claimant = actors.customers[1]!;
    const rest = actors.restaurants[0]!;
    const rider = actors.riders[0]!;

    const ordRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `sup-fb-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 250 }],
        dropoff: { lat: 12.98, lng: 77.6 },
      });
    const orderId = ordRes.body.id as string;
    tracker.orderIds.add(orderId);

    // 1. PAYMENT_PENDING (also tests omitted order_id -> list_my_recent_orders)
    const rPay = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ question: 'Why is my order pending?' });
    expect(rPay.status).toBe(200);
    expect(rPay.body.mode).toBe('deterministic_fallback');
    expect(rPay.body.order_id).toBe(orderId);
    expect(rPay.body.order_status).toBe('PLACED');
    expect(rPay.body.delay_reason).toBe('PAYMENT_PENDING');
    expect(rPay.body.tool_calls_made).toContain('list_my_recent_orders');

    // 2. KITCHEN_PREP_DELAY (ACCEPTED 20 mins ago)
    await pool.query(
      `UPDATE orders SET payment_status = 'PAID', paid_at = NOW() - INTERVAL '25 minutes',
       status = 'ACCEPTED', accepted_at = NOW() - INTERVAL '20 minutes' WHERE id = $1`,
      [orderId],
    );
    const rKitchen = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Why is it late?' });
    expect(rKitchen.status).toBe(200);
    expect(rKitchen.body.delay_reason).toBe('KITCHEN_PREP_DELAY');

    // 3. WAITING_FOR_RIDER (READY unassigned)
    await pool.query(
      `UPDATE orders SET status = 'READY', ready_at = NOW() - INTERVAL '4 minutes' WHERE id = $1`,
      [orderId],
    );
    const rRider = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Where is the rider?' });
    expect(rRider.status).toBe(200);
    expect(rRider.body.delay_reason).toBe('WAITING_FOR_RIDER');

    // 4. TRAFFIC_OR_DISTANCE (PICKED_UP 25 mins ago)
    await pool.query(
      `UPDATE orders SET status = 'PICKED_UP', assigned_rider_id = $2,
       picked_up_at = NOW() - INTERVAL '25 minutes' WHERE id = $1`,
      [orderId, rider.id],
    );
    const rTraffic = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Why is it taking so long?' });
    expect(rTraffic.status).toBe(200);
    expect(rTraffic.body.delay_reason).toBe('TRAFFIC_OR_DISTANCE');

    // 5. Claimed-rescue ownership: claimant can query order, original customer gets redacted details
    await pool.query(
      `UPDATE orders SET rescue_claimed_by = $2, rescue_outcome = 'CLAIMED',
       effective_dropoff_lat = 12.965, effective_dropoff_lng = 77.585 WHERE id = $1`,
      [orderId, claimant.id],
    );
    const claimantAsk = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${claimant.token}`)
      .send({ order_id: orderId, question: 'Where is my rescue parcel?' });
    expect(claimantAsk.status).toBe(200);
    expect(claimantAsk.body.order_id).toBe(orderId);

    // 6. NO_DELAY (DELIVERED) & CANCELLED
    await pool.query(`UPDATE orders SET status = 'DELIVERED' WHERE id = $1`, [orderId]);
    const rDelivered = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Status?' });
    expect(rDelivered.body.delay_reason).toBe('NO_DELAY');

    await pool.query(`UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Closed' WHERE id = $1`, [
      orderId,
    ]);
    const rCancelled = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Status?' });
    expect(rCancelled.body.delay_reason).toBe('CANCELLED');
  });

  it('falls back cleanly to deterministic_fallback when Gemini returns 429 rate-limit error', async () => {
    (env as { GEMINI_API_KEY: string }).GEMINI_API_KEY = 'fake-key-for-429-test';
    mockGenerateContent.mockRejectedValueOnce(
      Object.assign(new Error('429 RESOURCE_EXHAUSTED'), { status: 429 }),
    );

    const actors = await seedTestActors(tracker, { riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0]!;
    const rest = actors.restaurants[0]!;

    const ordRes = await request(testApp)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', `sup-429-${Date.now()}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Poha', quantity: 1, price: 60 }],
        dropoff: { lat: 12.98, lng: 77.6 },
      });
    const orderId = ordRes.body.id as string;
    tracker.orderIds.add(orderId);

    const res = await request(testApp)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: orderId, question: 'Where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe('deterministic_fallback');
    expect(res.body.order_id).toBe(orderId);
    expect(res.body.delay_reason).toBe('PAYMENT_PENDING');
    expect(res.body.tool_calls_made.length).toBeGreaterThanOrEqual(1);
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
  });
});

