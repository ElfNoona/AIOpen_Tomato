import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import {
  RIDER_GEO_KEY,
  haversineDistanceMeters,
  riderAliveKey,
} from '@tomato/shared';
import { pool } from '../src/config/db';
import { env } from '../src/config/env';
import { redis } from '../src/config/redis';
import { ensureDemoAdmin } from '../src/modules/auth/auth.service';
import { signJwt } from '../src/utils/crypto';
import {
  CleanupTracker,
  ensureTestInfraReady,
  teardownTestInfra,
  testApp,
} from './helpers/testApp';

describe('Auth & Eval Hooks integration', () => {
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

  it('POST /api/auth/register creates restaurant & rider mappings and rejects duplicate email with 409', async () => {
    const restEmail = `rest-${Date.now()}-${Math.random().toString(36).slice(2)}@test.live`;
    const restRes = await request(testApp).post('/api/auth/register').send({
      email: restEmail,
      password: 'password123',
      name: 'Test Kitchen',
      role: 'restaurant',
      lat: 12.9716,
      lng: 77.5946,
    });
    expect(restRes.status).toBe(201);
    expect(restRes.body.token).toBeTruthy();
    expect(restRes.body.user.restaurant_id).toBe(restRes.body.user.id);
    tracker.userIds.add(restRes.body.user.id);

    const restRow = await pool.query<{ id: string; owner_user_id: string }>(
      'SELECT id, owner_user_id FROM restaurants WHERE id = $1',
      [restRes.body.user.id],
    );
    expect(restRow.rows[0]).toEqual({
      id: restRes.body.user.id,
      owner_user_id: restRes.body.user.id,
    });

    // Duplicate email -> 409
    const dupRes = await request(testApp).post('/api/auth/register').send({
      email: restEmail.toUpperCase(),
      password: 'password123',
      name: 'Dup Kitchen',
      role: 'restaurant',
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('CONFLICT');

    // Rider registration
    const riderEmail = `rider-${Date.now()}-${Math.random().toString(36).slice(2)}@test.live`;
    const riderRes = await request(testApp).post('/api/auth/register').send({
      email: riderEmail,
      password: 'password123',
      name: 'Test Rider',
      role: 'rider',
      capacity: 3,
      lat: 12.972,
      lng: 77.595,
    });
    expect(riderRes.status).toBe(201);
    expect(riderRes.body.user.capacity).toBe(3);
    tracker.userIds.add(riderRes.body.user.id);
    tracker.riderIds.add(riderRes.body.user.id);

    const riderRow = await pool.query<{ id: string; capacity: number; active_orders: number }>(
      'SELECT id, capacity, active_orders FROM riders WHERE id = $1',
      [riderRes.body.user.id],
    );
    expect(riderRow.rows[0]).toEqual({
      id: riderRes.body.user.id,
      capacity: 3,
      active_orders: 0,
    });
  });

  it('POST /api/auth/login and GET /api/auth/me authenticate Bearer & ?token= and reject bad credentials/tokens', async () => {
    const email = `cust-${Date.now()}-${Math.random().toString(36).slice(2)}@test.live`;
    const reg = await request(testApp).post('/api/auth/register').send({
      email,
      password: 'secret-password',
      name: 'Customer One',
      role: 'customer',
    });
    expect(reg.status).toBe(201);
    tracker.userIds.add(reg.body.user.id);

    const loginOk = await request(testApp).post('/api/auth/login').send({
      email,
      password: 'secret-password',
    });
    expect(loginOk.status).toBe(200);
    expect(loginOk.body.user.id).toBe(reg.body.user.id);

    const loginBad = await request(testApp).post('/api/auth/login').send({
      email,
      password: 'wrong-password',
    });
    expect(loginBad.status).toBe(401);
    expect(loginBad.body.error.code).toBe('UNAUTHORIZED');

    // Bearer header
    const meBearer = await request(testApp)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${loginOk.body.token}`);
    expect(meBearer.status).toBe(200);
    expect(meBearer.body.user.email).toBe(email);

    // ?token= query param (for browser EventSource SSE)
    const meQuery = await request(testApp).get(`/api/auth/me?token=${loginOk.body.token}`);
    expect(meQuery.status).toBe(200);
    expect(meQuery.body.user.id).toBe(reg.body.user.id);

    // Missing & tampered tokens -> 401
    expect((await request(testApp).get('/api/auth/me')).status).toBe(401);
    expect(
      (await request(testApp).get('/api/auth/me').set('Authorization', 'Bearer bad.jwt.token')).status,
    ).toBe(401);
  });

  it('POST /api/eval/actors seeds scattered restaurants, Redis GEO riders with ~60s TTL, and gates on ENABLE_EVAL_HOOKS', async () => {
    const prevEval = env.ENABLE_EVAL_HOOKS;
    try {
      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = false;
      const disabledRes = await request(testApp).post('/api/eval/actors').send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      });
      expect(disabledRes.status).toBe(403);
      expect(disabledRes.body.error.code).toBe('EVAL_DISABLED');

      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = true;
      const near = { lat: 12.9716, lng: 77.5946 };
      const res = await request(testApp).post('/api/eval/actors').send({
        riders: 3,
        restaurants: 4,
        customers: 2,
        near,
        rider_capacity: 2,
      });
      expect(res.status).toBe(201);
      tracker.trackActors(res.body);

      expect(res.body.riders).toHaveLength(3);
      expect(res.body.restaurants).toHaveLength(4);
      expect(res.body.customers).toHaveLength(2);
      for (const r of res.body.riders) {
        expect(r).toHaveProperty('id');
        expect(r).toHaveProperty('token');
        expect(r.capacity).toBe(2);

        const pos = await redis.geopos(RIDER_GEO_KEY, r.id);
        expect(pos[0]).toBeTruthy();
        const ttl = await redis.ttl(riderAliveKey(r.id));
        expect(ttl).toBeGreaterThan(50);
        expect(ttl).toBeLessThanOrEqual(60);
      }

      const restRows = await pool.query<{ id: string; lat: number; lng: number }>(
        'SELECT id, lat, lng FROM restaurants WHERE id = ANY($1::uuid[])',
        [res.body.restaurants.map((r: { id: string }) => r.id)],
      );
      expect(restRows.rows).toHaveLength(4);
      for (const rest of restRows.rows) {
        const dist = haversineDistanceMeters(near, { lat: rest.lat, lng: rest.lng });
        expect(dist).toBeGreaterThanOrEqual(490);
        expect(dist).toBeLessThanOrEqual(2010);
      }
    } finally {
      (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = prevEval;
    }
  });

  it('ensureDemoAdmin() is idempotent when invoked repeatedly', async () => {
    await ensureDemoAdmin();
    await ensureDemoAdmin();
    const res = await pool.query<{ id: string; role: string }>(
      "SELECT id, role FROM users WHERE email = 'admin@tomato.live'",
    );
    expect(res.rowCount).toBe(1);
    expect(res.rows[0]?.role).toBe('admin');
  });

  it('GET /api/ops/snapshot enforces admin RBAC (401/403) and returns valid invariants & lists', async () => {
    expect((await request(testApp).get('/api/ops/snapshot')).status).toBe(401);

    const actors = await request(testApp).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    tracker.trackActors(actors.body);

    const nonAdmin = await request(testApp)
      .get('/api/ops/snapshot')
      .set('Authorization', `Bearer ${actors.body.customers[0].token}`);
    expect(nonAdmin.status).toBe(403);

    const adminToken = signJwt({
      sub: '00000000-0000-4000-8000-000000000001',
      role: 'admin',
      email: 'admin@tomato.live',
      name: 'Ops Admin',
    });
    const okRes = await request(testApp)
      .get('/api/ops/snapshot')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.invariants).toEqual({
      double_assignments: 0,
      multi_pending_orders: 0,
      capacity_violations: 0,
    });
    expect(okRes.body.counts.online_riders).toBeGreaterThanOrEqual(1);
    expect(typeof okRes.body.counts.waiting_for_rider).toBe('number');
    expect(Array.isArray(okRes.body.riders)).toBe(true);
    expect(Array.isArray(okRes.body.orders)).toBe(true);
    expect(Array.isArray(okRes.body.pending_offers)).toBe(true);
    expect(Array.isArray(okRes.body.rescues)).toBe(true);
  });
});

