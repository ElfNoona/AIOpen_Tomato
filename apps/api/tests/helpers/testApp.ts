import crypto from 'node:crypto';
import request from 'supertest';
import { RESCUE_GEO_KEY, RIDER_GEO_KEY, riderAliveKey, riderOrdersKey } from '@tomato/shared';
import { createApp } from '../../src/app';
import { closeDb, pool } from '../../src/config/db';
import { env } from '../../src/config/env';
import { closeRedisConnections, redis } from '../../src/config/redis';
import { runMigrations } from '../../src/db/migrate';

export const testApp = createApp();

export interface SeededActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export class CleanupTracker {
  public readonly userIds = new Set<string>();
  public readonly orderIds = new Set<string>();
  public readonly riderIds = new Set<string>();
  public readonly eventIds = new Set<string>();

  trackActors(actors: SeededActors): void {
    for (const r of actors.riders) {
      this.userIds.add(r.id);
      this.riderIds.add(r.id);
    }
    for (const rest of actors.restaurants) {
      this.userIds.add(rest.id);
    }
    for (const cust of actors.customers) {
      this.userIds.add(cust.id);
    }
  }

  async cleanup(): Promise<void> {
    const orderList = [...this.orderIds];
    const userList = [...this.userIds];
    const riderList = [...this.riderIds];
    const eventList = [...this.eventIds];

    if (eventList.length > 0) {
      await pool.query('DELETE FROM payment_events WHERE event_id = ANY($1::text[])', [eventList]);
    }
    if (orderList.length > 0) {
      const rescueRes = await pool.query<{ id: string }>(
        'SELECT id FROM rescue_listings WHERE order_id = ANY($1::uuid[])',
        [orderList],
      );
      if (rescueRes.rowCount && rescueRes.rowCount > 0) {
        await redis.zrem(RESCUE_GEO_KEY, ...rescueRes.rows.map((r) => r.id));
      }
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [orderList]);
    }
    if (userList.length > 0) {
      // Cascades to restaurants, riders, idempotency_keys, offers
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userList]);
    }

    if (riderList.length > 0 || orderList.length > 0) {
      const pipeline = redis.pipeline();
      if (riderList.length > 0) {
        pipeline.zrem(RIDER_GEO_KEY, ...riderList);
        for (const rId of riderList) {
          pipeline.del(
            riderAliveKey(rId),
            riderOrdersKey(rId),
            `rider:loc:${rId}`,
            `rider:rescue:${rId}`,
          );
        }
      }
      for (const oId of orderList) {
        pipeline.del(`order:meta:${oId}`);
      }
      await pipeline.exec();
    }

    this.orderIds.clear();
    this.userIds.clear();
    this.riderIds.clear();
    this.eventIds.clear();
  }
}

export async function ensureTestInfraReady(): Promise<void> {
  await runMigrations();
}

export async function teardownTestInfra(): Promise<void> {
  await Promise.allSettled([closeRedisConnections(), closeDb()]);
}

export async function seedTestActors(
  tracker: CleanupTracker,
  opts: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  } = {},
): Promise<SeededActors> {
  const prevEval = env.ENABLE_EVAL_HOOKS;
  (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = true;
  try {
    const res = await request(testApp)
      .post('/api/eval/actors')
      .send({
        riders: opts.riders ?? 1,
        restaurants: opts.restaurants ?? 1,
        customers: opts.customers ?? 1,
        near: opts.near ?? { lat: 12.9716, lng: 77.5946 },
        rider_capacity: opts.rider_capacity ?? 2,
      });
    if (res.status !== 201) {
      throw new Error(`Failed to seed actors: ${res.status} ${JSON.stringify(res.body)}`);
    }
    const actors = res.body as SeededActors;
    tracker.trackActors(actors);
    return actors;
  } finally {
    (env as { ENABLE_EVAL_HOOKS: boolean }).ENABLE_EVAL_HOOKS = prevEval;
  }
}

export function buildSignedWebhook(
  rawBody: string,
  opts: { secret?: string; timestamp?: number } = {},
): { signatureHeader: string; timestamp: number } {
  const timestamp = opts.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = opts.secret ?? env.WEBHOOK_SECRET;
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return {
    signatureHeader: `t=${timestamp},v1=${v1}`,
    timestamp,
  };
}

