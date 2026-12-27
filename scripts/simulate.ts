import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

function loadRootEnv(): void {
  const envPath = path.resolve(__dirname, '../.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadRootEnv();

export interface SimulationConfig {
  baseUrl: string;
  orders: number;
  riders: number;
  capacity: number;
  durationSec: number;
  restaurants: number;
  customers: number;
  ignoreRate: number;
  drainWaitSec: number;
  center: { lat: number; lng: number };
}

export interface SimulationSummary {
  config: SimulationConfig;
  elapsedSec: number;
  ordersCreated: number;
  ordersReady: number;
  ordersAssigned: number;
  ordersDelivered: number;
  ordersFailed: number;
  offersAccepted: number;
  offersIgnored: number;
  doubleAssignmentCount: number;
  capacityViolationCount: number;
  httpErrorBreakdown: Record<string, number>;
  assignmentLatencyMs: {
    samples: number;
    p50: number;
    p95: number;
    max: number;
  };
}

interface SimRider {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  headingDeg: number;
  activeOrders: Map<
    string,
    {
      orderId: string;
      status: 'READY' | 'PICKED_UP';
      pickupAtMs: number;
      deliverAtMs: number;
      restCoords: { lat: number; lng: number };
      dropoffCoords: { lat: number; lng: number };
    }
  >;
}

interface SimOrder {
  id: string;
  customerToken: string;
  restaurantId: string;
  restaurantToken: string;
  restCoords: { lat: number; lng: number };
  dropoffCoords: { lat: number; lng: number };
  readyAtMs: number;
  assignedAtMs?: number;
  deliveredAtMs?: number;
  assignedRiderIds: Set<string>;
}

export function parseSimArgs(argv: string[]): SimulationConfig {
  const isStress = argv.includes('--stress');
  let baseUrl = process.env.BASE_URL ?? 'http://localhost:3001';
  let orders = isStress ? 300 : 200;
  let riders = 100;
  let capacity = 2;
  let durationSec = 120;
  let restaurants = 15;
  let customers = 50;
  let ignoreRate = 0.05;
  let drainWaitSec = 40;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === '--base-url' && next) {
      baseUrl = next;
      i += 1;
    } else if (arg === '--orders' && next) {
      orders = Number(next);
      i += 1;
    } else if (arg === '--riders' && next) {
      riders = Number(next);
      i += 1;
    } else if (arg === '--capacity' && next) {
      capacity = Number(next);
      i += 1;
    } else if (arg === '--duration-sec' && next) {
      durationSec = Number(next);
      i += 1;
    } else if (arg === '--restaurants' && next) {
      restaurants = Number(next);
      i += 1;
    } else if (arg === '--customers' && next) {
      customers = Number(next);
      i += 1;
    } else if (arg === '--ignore-rate' && next) {
      ignoreRate = Number(next);
      i += 1;
    } else if (arg === '--drain-wait-sec' && next) {
      drainWaitSec = Number(next);
      i += 1;
    }
  }

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    orders,
    riders,
    capacity,
    durationSec,
    restaurants,
    customers,
    ignoreRate,
    drainWaitSec,
    center: { lat: 12.9716, lng: 77.5946 },
  };
}

function moveTowards(
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
  stepDeg = 0.00045,
): { lat: number; lng: number } {
  const dLat = to.lat - from.lat;
  const dLng = to.lng - from.lng;
  const dist = Math.hypot(dLat, dLng);
  if (dist <= stepDeg || dist === 0) {
    return { lat: to.lat, lng: to.lng };
  }
  return {
    lat: Number((from.lat + (dLat / dist) * stepDeg).toFixed(6)),
    lng: Number((from.lng + (dLng / dist) * stepDeg).toFixed(6)),
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]!);
}

function signWebhook(secret: string, rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function runBatched<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx]!;
      idx += 1;
      await fn(current);
    }
  });
  await Promise.all(workers);
}

export async function runSimulation(config: SimulationConfig): Promise<SimulationSummary> {
  const startMs = Date.now();
  const webhookSecret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const httpErrors: Record<string, number> = {};

  const trackHttpStatus = (status: number, ignoreExpected409 = false) => {
    if (status >= 200 && status < 300) return;
    if (ignoreExpected409 && status === 409) return;
    const key = String(status);
    httpErrors[key] = (httpErrors[key] ?? 0) + 1;
  };

  // 1. Seed riders, restaurants, customers via /api/eval/actors
  const seedRes = await fetch(`${config.baseUrl}/api/eval/actors`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: config.riders,
      restaurants: config.restaurants,
      customers: config.customers,
      near: config.center,
      rider_capacity: config.capacity,
    }),
  });
  if (!seedRes.ok) {
    throw new Error(`POST /api/eval/actors failed: ${seedRes.status} ${await seedRes.text()}`);
  }
  const seeded = (await seedRes.json()) as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  const simRiders: SimRider[] = seeded.riders.map((r, i) => ({
    id: r.id,
    token: r.token,
    capacity: r.capacity,
    lat: config.center.lat + ((i % 10) - 5) * 0.0012,
    lng: config.center.lng + (Math.floor(i / 10) - 5) * 0.0012,
    headingDeg: (i * 36) % 360,
    activeOrders: new Map(),
  }));

  const simRestaurants = seeded.restaurants.map((r, i) => ({
    id: r.id,
    token: r.token,
    coords: {
      lat: config.center.lat + Math.sin(i * 1.1) * 0.01,
      lng: config.center.lng + Math.cos(i * 1.1) * 0.01,
    },
  }));

  const simCustomers = seeded.customers.map((c, i) => ({
    id: c.id,
    token: c.token,
    dropoff: {
      lat: config.center.lat + Math.cos(i * 0.7) * 0.014,
      lng: config.center.lng + Math.sin(i * 0.7) * 0.014,
    },
  }));

  const ordersById = new Map<string, SimOrder>();
  const ignoredOfferIds = new Set<string>();
  const latencies: number[] = [];

  let ordersCreated = 0;
  let ordersReady = 0;
  let ordersFailed = 0;
  let offersAccepted = 0;
  let offersIgnored = 0;
  let doubleAssignmentCount = 0;
  let capacityViolationCount = 0;
  let running = true;

  // 2. 5-second rider GPS ping loop
  const locationLoop = (async () => {
    while (running) {
      await runBatched(simRiders, 25, async (rider) => {
        const firstActive = rider.activeOrders.values().next().value;
        if (firstActive) {
          const target =
            firstActive.status === 'READY'
              ? firstActive.restCoords
              : firstActive.dropoffCoords;
          const next = moveTowards({ lat: rider.lat, lng: rider.lng }, target, 0.0008);
          rider.lat = next.lat;
          rider.lng = next.lng;
        } else {
          rider.headingDeg = (rider.headingDeg + 20) % 360;
          const rad = (rider.headingDeg * Math.PI) / 180;
          rider.lat = Number((rider.lat + Math.sin(rad) * 0.0003).toFixed(6));
          rider.lng = Number((rider.lng + Math.cos(rad) * 0.0003).toFixed(6));
        }

        try {
          const res = await fetch(`${config.baseUrl}/api/riders/${rider.id}/location`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${rider.token}`,
            },
            body: JSON.stringify({
              lat: rider.lat,
              lng: rider.lng,
              heading: rider.headingDeg,
              speed_kmh: 28,
            }),
          });
          trackHttpStatus(res.status);
        } catch {
          httpErrors.network = (httpErrors.network ?? 0) + 1;
        }
      });
      for (let tick = 0; tick < 10 && running; tick += 1) {
        await sleep(500);
      }
    }
  })();

  // 3. Rider offer poll + delivery completion loop (~350ms cadence)
  const riderWorkerLoop = (async () => {
    const legMs = Math.max(800, Math.min(2500, Math.round((config.durationSec * 1000) / 30)));
    while (running) {
      const now = Date.now();
      await runBatched(simRiders, 25, async (rider) => {
        // Advance active orders (READY -> PICKED_UP -> DELIVERED) to free capacity
        for (const active of [...rider.activeOrders.values()]) {
          if (active.status === 'READY' && now >= active.pickupAtMs) {
            const puRes = await fetch(`${config.baseUrl}/api/orders/${active.orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'PICKED_UP' }),
            });
            trackHttpStatus(puRes.status);
            if (puRes.ok) {
              active.status = 'PICKED_UP';
            }
          } else if (active.status === 'PICKED_UP' && now >= active.deliverAtMs) {
            const delRes = await fetch(`${config.baseUrl}/api/orders/${active.orderId}/status`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${rider.token}`,
              },
              body: JSON.stringify({ status: 'DELIVERED' }),
            });
            trackHttpStatus(delRes.status);
            if (delRes.ok) {
              rider.activeOrders.delete(active.orderId);
              const tracked = ordersById.get(active.orderId);
              if (tracked) tracked.deliveredAtMs = Date.now();
            }
          }
        }

        if (rider.activeOrders.size >= rider.capacity) return;

        // Poll offers
        const offersRes = await fetch(`${config.baseUrl}/api/riders/${rider.id}/offers`, {
          headers: { authorization: `Bearer ${rider.token}` },
        });
        if (!offersRes.ok) {
          trackHttpStatus(offersRes.status);
          return;
        }
        const offersJson = (await offersRes.json()) as {
          offers: Array<{ offer_id: string; order_id: string; attempt?: number }>;
        };

        for (const offer of offersJson.offers) {
          if (rider.activeOrders.size >= rider.capacity) break;
          if (ignoredOfferIds.has(offer.offer_id)) continue;

          // Intentionally ignore a small percentage of attempt-1 offers to exercise re-dispatch
          if ((offer.attempt ?? 1) === 1 && Math.random() < config.ignoreRate) {
            ignoredOfferIds.add(offer.offer_id);
            offersIgnored += 1;
            continue;
          }

          const accRes = await fetch(
            `${config.baseUrl}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${rider.token}` },
            },
          );
          if (accRes.status === 200) {
            const accJson = (await accRes.json()) as {
              active_orders: number;
              capacity: number;
            };
            if (accJson.active_orders > accJson.capacity) {
              capacityViolationCount += 1;
            }
            offersAccepted += 1;

            const ord = ordersById.get(offer.order_id);
            if (ord) {
              ord.assignedRiderIds.add(rider.id);
              if (ord.assignedRiderIds.size > 1) {
                doubleAssignmentCount += 1;
              }
              if (!ord.assignedAtMs) {
                ord.assignedAtMs = Date.now();
                latencies.push(Math.max(0, ord.assignedAtMs - ord.readyAtMs));
              }
              rider.activeOrders.set(ord.id, {
                orderId: ord.id,
                status: 'READY',
                pickupAtMs: Date.now() + legMs,
                deliverAtMs: Date.now() + legMs * 2,
                restCoords: ord.restCoords,
                dropoffCoords: ord.dropoffCoords,
              });
            }
          } else {
            trackHttpStatus(accRes.status, true);
          }
        }
      });

      await sleep(350);
    }
  })();

  // 4. Order injection paced across durationSec
  const intervalMs = Math.max(20, Math.floor((config.durationSec * 1000) / config.orders));
  const createOrderIndices = Array.from({ length: config.orders }, (_, i) => i);

  await runBatched(createOrderIndices, 12, async (idx) => {
    const targetOffsetMs = idx * intervalMs;
    const waitMs = startMs + targetOffsetMs - Date.now();
    if (waitMs > 0) await sleep(waitMs);

    const cust = simCustomers[idx % simCustomers.length]!;
    const rest = simRestaurants[idx % simRestaurants.length]!;

    try {
      const createRes = await fetch(`${config.baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': `sim-${startMs}-${idx}`,
        },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: `Sim Bowl ${idx}`, quantity: 1, price: 220 }],
          dropoff: cust.dropoff,
          dietary_type: idx % 2 === 0 ? 'VEG' : 'NON_VEG',
        }),
      });
      if (!createRes.ok) {
        trackHttpStatus(createRes.status);
        ordersFailed += 1;
        return;
      }
      const order = (await createRes.json()) as { id: string };
      ordersCreated += 1;

      const rawWh = JSON.stringify({
        id: `evt_sim_${startMs}_${idx}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 220 },
      });
      const whRes = await fetch(`${config.baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Signature': signWebhook(webhookSecret, rawWh),
        },
        body: rawWh,
      });
      if (!whRes.ok) {
        trackHttpStatus(whRes.status);
        ordersFailed += 1;
        return;
      }

      const accRes = await fetch(`${config.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      if (!accRes.ok) {
        trackHttpStatus(accRes.status);
        ordersFailed += 1;
        return;
      }

      const rdyRes = await fetch(`${config.baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
      if (!rdyRes.ok) {
        trackHttpStatus(rdyRes.status);
        ordersFailed += 1;
        return;
      }

      ordersReady += 1;
      ordersById.set(order.id, {
        id: order.id,
        customerToken: cust.token,
        restaurantId: rest.id,
        restaurantToken: rest.token,
        restCoords: rest.coords,
        dropoffCoords: cust.dropoff,
        readyAtMs: Date.now(),
        assignedRiderIds: new Set(),
      });
    } catch {
      httpErrors.network = (httpErrors.network ?? 0) + 1;
      ordersFailed += 1;
    }
  });

  // 5. Drain active orders up to drainWaitSec
  const drainDeadline = Date.now() + config.drainWaitSec * 1000;
  while (Date.now() < drainDeadline) {
    const deliveredNow = [...ordersById.values()].filter((o) => o.deliveredAtMs).length;
    if (deliveredNow >= ordersReady) break;
    await sleep(500);
  }

  running = false;
  await Promise.allSettled([locationLoop, riderWorkerLoop]);

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const ordersAssigned = [...ordersById.values()].filter((o) => o.assignedAtMs).length;
  const ordersDelivered = [...ordersById.values()].filter((o) => o.deliveredAtMs).length;

  return {
    config,
    elapsedSec: Number(((Date.now() - startMs) / 1000).toFixed(2)),
    ordersCreated,
    ordersReady,
    ordersAssigned,
    ordersDelivered,
    ordersFailed,
    offersAccepted,
    offersIgnored,
    doubleAssignmentCount,
    capacityViolationCount,
    httpErrorBreakdown: httpErrors,
    assignmentLatencyMs: {
      samples: sortedLatencies.length,
      p50: percentile(sortedLatencies, 50),
      p95: percentile(sortedLatencies, 95),
      max: sortedLatencies[sortedLatencies.length - 1] ?? 0,
    },
  };
}

if (require.main === module) {
  const cfg = parseSimArgs(process.argv.slice(2));
  console.log(
    `Starting Tomato Live simulation: ${cfg.orders} orders, ${cfg.riders} riders (cap=${cfg.capacity}), ${cfg.durationSec}s -> ${cfg.baseUrl}`,
  );
  runSimulation(cfg)
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.doubleAssignmentCount > 0 || summary.capacityViolationCount > 0) {
        process.exit(1);
      }
      if ((summary.httpErrorBreakdown['429'] ?? 0) > 0) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('Simulation failed:', err);
      process.exit(1);
    });
}
