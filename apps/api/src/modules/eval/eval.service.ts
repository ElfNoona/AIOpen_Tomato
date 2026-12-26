import crypto from 'node:crypto';
import {
  RIDER_ALIVE_TTL_SECONDS,
  RIDER_GEO_KEY,
  offsetCoordinates,
  riderAliveKey,
  type EvalActorsInput,
} from '@tomato/shared';
import { withTransaction } from '../../config/db';
import { redis } from '../../config/redis';
import { hashPassword, signJwt } from '../../utils/crypto';

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

export async function seedEvalActors(input: EvalActorsInput): Promise<EvalActorsResponse> {
  const batchId = crypto.randomUUID().slice(0, 8);
  const passwordHash = await hashPassword('eval-pass-123', 4);

  const ridersOut: EvalActorsResponse['riders'] = [];
  const restaurantsOut: EvalActorsResponse['restaurants'] = [];
  const customersOut: EvalActorsResponse['customers'] = [];

  const riderRecords: Array<{
    id: string;
    email: string;
    name: string;
    lat: number;
    lng: number;
    capacity: number;
  }> = [];

  const restaurantRecords: Array<{
    id: string;
    email: string;
    name: string;
    lat: number;
    lng: number;
  }> = [];

  const customerRecords: Array<{
    id: string;
    email: string;
    name: string;
    lat: number;
    lng: number;
  }> = [];

  for (let i = 0; i < input.riders; i += 1) {
    const id = crypto.randomUUID();
    const coords = offsetCoordinates(
      input.near,
      80 + ((i * 97) % 720),
      (i * 137.5) % 360,
    );
    riderRecords.push({
      id,
      email: `eval-rider-${batchId}-${i}@tomato.eval`,
      name: `Eval Rider ${i + 1}`,
      lat: coords.lat,
      lng: coords.lng,
      capacity: input.rider_capacity,
    });
  }

  for (let i = 0; i < input.restaurants; i += 1) {
    const id = crypto.randomUUID();
    // Deterministic scatter between 500m and 2000m around `near`
    const coords = offsetCoordinates(
      input.near,
      500 + ((i * 211) % 1500),
      (i * 137.5 + 45) % 360,
    );
    restaurantRecords.push({
      id,
      email: `eval-rest-${batchId}-${i}@tomato.eval`,
      name: `Eval Kitchen ${i + 1}`,
      lat: coords.lat,
      lng: coords.lng,
    });
  }

  for (let i = 0; i < input.customers; i += 1) {
    const id = crypto.randomUUID();
    // Deterministic default dropoff scatter between 500m and 2000m around `near`
    const coords = offsetCoordinates(
      input.near,
      500 + ((i * 173) % 1500),
      (i * 137.5 + 180) % 360,
    );
    customerRecords.push({
      id,
      email: `eval-cust-${batchId}-${i}@tomato.eval`,
      name: `Eval Customer ${i + 1}`,
      lat: coords.lat,
      lng: coords.lng,
    });
  }

  await withTransaction(async (client) => {
    if (riderRecords.length > 0) {
      const userValues: unknown[] = [];
      const userPlaceholders = riderRecords
        .map((r, idx) => {
          const base = idx * 6;
          userValues.push(r.id, r.email, passwordHash, r.name, r.lat, r.lng);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, 'rider', $${base + 5}, $${base + 6})`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
         VALUES ${userPlaceholders}`,
        userValues,
      );

      const riderValues: unknown[] = [];
      const riderPlaceholders = riderRecords
        .map((r, idx) => {
          const base = idx * 4;
          riderValues.push(r.id, r.capacity, r.lat, r.lng);
          return `($${base + 1}, $${base + 2}, 0, $${base + 3}, $${base + 4}, NOW())`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO riders (id, capacity, active_orders, last_lat, last_lng, last_seen_at)
         VALUES ${riderPlaceholders}`,
        riderValues,
      );
    }

    if (restaurantRecords.length > 0) {
      const userValues: unknown[] = [];
      const userPlaceholders = restaurantRecords
        .map((r, idx) => {
          const base = idx * 6;
          userValues.push(r.id, r.email, passwordHash, r.name, r.lat, r.lng);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, 'restaurant', $${base + 5}, $${base + 6})`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
         VALUES ${userPlaceholders}`,
        userValues,
      );

      const restValues: unknown[] = [];
      const restPlaceholders = restaurantRecords
        .map((r, idx) => {
          const base = idx * 4;
          restValues.push(r.id, r.name, r.lat, r.lng);
          return `($${base + 1}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, TRUE)`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, food_rescue_enabled)
         VALUES ${restPlaceholders}`,
        restValues,
      );
    }

    if (customerRecords.length > 0) {
      const userValues: unknown[] = [];
      const userPlaceholders = customerRecords
        .map((c, idx) => {
          const base = idx * 6;
          userValues.push(c.id, c.email, passwordHash, c.name, c.lat, c.lng);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, 'customer', $${base + 5}, $${base + 6})`;
        })
        .join(', ');

      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role, default_lat, default_lng)
         VALUES ${userPlaceholders}`,
        userValues,
      );
    }
  });

  // Immediately bring all seeded riders online in Redis GEO + 60s alive TTL
  if (riderRecords.length > 0) {
    const pipeline = redis.pipeline();
    const geoArgs: Array<string | number> = [];
    for (const r of riderRecords) {
      geoArgs.push(r.lng, r.lat, r.id);
      pipeline.set(riderAliveKey(r.id), '1', 'EX', RIDER_ALIVE_TTL_SECONDS);
    }
    pipeline.geoadd(RIDER_GEO_KEY, ...geoArgs);
    await pipeline.exec();
  }

  for (const r of riderRecords) {
    ridersOut.push({
      id: r.id,
      capacity: r.capacity,
      token: signJwt({
        sub: r.id,
        role: 'rider',
        email: r.email,
        name: r.name,
      }),
    });
  }

  for (const r of restaurantRecords) {
    restaurantsOut.push({
      id: r.id,
      token: signJwt({
        sub: r.id,
        role: 'restaurant',
        email: r.email,
        name: r.name,
        restaurantId: r.id,
      }),
    });
  }

  for (const c of customerRecords) {
    customersOut.push({
      id: c.id,
      token: signJwt({
        sub: c.id,
        role: 'customer',
        email: c.email,
        name: c.name,
      }),
    });
  }

  return {
    riders: ridersOut,
    restaurants: restaurantsOut,
    customers: customersOut,
  };
}

