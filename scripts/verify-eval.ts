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

interface EvalCheckResult {
  step: string;
  passed: boolean;
  latencyMs: number;
  detail: string;
}

function parseArgs(argv: string[]): { baseUrl: string; skipAi: boolean } {
  let baseUrl = process.env.BASE_URL ?? 'http://localhost:3000';
  let skipAi = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length);
    } else if (arg === '--skip-ai') {
      skipAi = true;
    }
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ''), skipAi };
}

function signWebhook(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function readSseMatch(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buffer: string },
  predicate: (evt: Record<string, unknown>) => boolean,
  timeoutMs = 5000,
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
      sleep(remaining).then(() => {
        throw new Error('SSE event read timed out');
      }),
    ]);
    if (done) break;
    if (value) state.buffer += decoder.decode(value, { stream: true });
  }
  throw new Error('SSE predicate did not match before stream closed');
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(msg);
  }
}

async function main(): Promise<void> {
  const { baseUrl, skipAi } = parseArgs(process.argv.slice(2));
  const webhookSecret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const results: EvalCheckResult[] = [];

  async function step(name: string, fn: () => Promise<string>): Promise<void> {
    const t0 = performance.now();
    try {
      const detail = await fn();
      results.push({
        step: name,
        passed: true,
        latencyMs: Math.round(performance.now() - t0),
        detail,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        step: name,
        passed: false,
        latencyMs: Math.round(performance.now() - t0),
        detail: msg,
      });
      throw err;
    }
  }

  let actors: {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  } | null = null;
  let orderId = '';
  let assignedRider: { id: string; token: string; capacity: number } | null = null;

  try {
    await step('GET /health', async () => {
      const res = await fetch(`${baseUrl}/health`);
      assert(res.status === 200, `Expected 200, got ${res.status}`);
      const json = (await res.json()) as { status: string; db: string; redis: string };
      assert(json.status === 'ok' && json.db === 'up' && json.redis === 'up', 'Unhealthy payload');
      return `db=${json.db}, redis=${json.redis}`;
    });

    await step('GET /docs/ & /docs/openapi.json', async () => {
      const docs = await fetch(`${baseUrl}/docs/`);
      assert(docs.status === 200, `Expected /docs/ 200, got ${docs.status}`);
      const spec = await fetch(`${baseUrl}/docs/openapi.json`);
      assert(spec.status === 200, `Expected /docs/openapi.json 200, got ${spec.status}`);
      const specJson = (await spec.json()) as { paths?: Record<string, unknown> };
      assert(specJson.paths?.['/api/orders'], 'Missing /api/orders in OpenAPI spec');
      return 'Swagger UI + OpenAPI 3.0.3 served';
    });

    await step('POST /api/eval/actors', async () => {
      const res = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          riders: 3,
          restaurants: 1,
          customers: 2,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        }),
      });
      assert(res.status === 201, `Expected 201, got ${res.status}`);
      actors = (await res.json()) as typeof actors;
      assert(
        actors &&
          actors.riders.length === 3 &&
          actors.restaurants.length === 1 &&
          actors.customers.length === 2,
        'Unexpected actors array lengths',
      );
      assert(
        typeof actors.riders[0]!.id === 'string' &&
          typeof actors.riders[0]!.token === 'string' &&
          actors.riders[0]!.capacity === 2,
        'Invalid rider actor shape',
      );
      return 'seeded 3 riders, 1 restaurant, 2 customers';
    });

    const cust = actors!.customers[0]!;
    const rest = actors!.restaurants[0]!;

    await step('POST /api/orders + Idempotency-Key replay', async () => {
      const idemKey = `eval-idem-${Date.now()}`;
      const body = {
        restaurant_id: rest.id,
        items: [
          { name: 'Masala Dosa', quantity: 2, price: 110 },
          { name: 'Filter Coffee', quantity: 1, price: 40 },
        ],
        dropoff: { lat: 12.981, lng: 77.606 },
        dietary_type: 'VEG',
      };
      const r1 = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(body),
      });
      assert(r1.status === 201, `Expected 201, got ${r1.status}`);
      const o1 = (await r1.json()) as { id: string; status: string; total: number };
      assert(o1.id && o1.status === 'PLACED' && o1.total === 260, 'Invalid order payload');
      orderId = o1.id;

      const r2 = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cust.token}`,
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(body),
      });
      assert(r2.status === 201, `Expected 201 replay, got ${r2.status}`);
      const o2 = (await r2.json()) as { id: string; status: string; total: number };
      assert(o2.id === o1.id && o2.total === o1.total, 'Idempotent replay returned different order');
      return `order=${orderId.slice(0, 8)} total=260`;
    });

    await step('M6 payment gate + raw-body HMAC webhook', async () => {
      const unpaidAccept = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      assert(unpaidAccept.status === 402, `Expected 402 before payment, got ${unpaidAccept.status}`);

      const rawBody = `{\n  "id": "evt_eval_${Date.now()}",\n  "type": "payment.succeeded",\n  "data": { "order_id": "${orderId}", "amount": 260 }\n}`;

      const forged = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Signature': signWebhook('wrong_secret', rawBody),
        },
        body: rawBody,
      });
      assert(forged.status === 401, `Expected 401 forged webhook, got ${forged.status}`);

      const stale = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Signature': signWebhook(webhookSecret, rawBody, Math.floor(Date.now() / 1000) - 400),
        },
        body: rawBody,
      });
      assert(stale.status === 401, `Expected 401 stale replay, got ${stale.status}`);

      const validSig = signWebhook(webhookSecret, rawBody);
      const valid = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Signature': validSig },
        body: rawBody,
      });
      assert(valid.status === 200, `Expected 200 valid webhook, got ${valid.status}`);
      const validJson = (await valid.json()) as { payment_status: string };
      assert(validJson.payment_status === 'PAID', 'Expected payment_status PAID');

      const dup = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Signature': validSig },
        body: rawBody,
      });
      assert(dup.status === 200, `Expected 200 duplicate webhook, got ${dup.status}`);
      const dupJson = (await dup.json()) as { idempotent: boolean };
      assert(dupJson.idempotent === true, 'Expected idempotent=true on duplicate');
      return '402 gate + forged/stale 401 + raw HMAC 200 + replay 200';
    });

    await step('PLACED -> ACCEPTED -> READY + BullMQ dispatch + accept', async () => {
      const acc = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      });
      assert(acc.status === 200, `Expected 200 ACCEPTED, got ${acc.status}`);

      const rdy = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' }),
      });
      assert(rdy.status === 200, `Expected 200 READY, got ${rdy.status}`);

      let offerId = '';
      for (let attempt = 0; attempt < 35; attempt += 1) {
        for (const r of actors!.riders) {
          const offersRes = await fetch(`${baseUrl}/api/riders/${r.id}/offers`, {
            headers: { authorization: `Bearer ${r.token}` },
          });
          assert(offersRes.status === 200, `GET /offers failed: ${offersRes.status}`);
          const offersJson = (await offersRes.json()) as {
            offers: Array<{ offer_id: string; order_id: string }>;
          };
          const match = offersJson.offers.find((o) => o.order_id === orderId);
          if (match) {
            offerId = match.offer_id;
            assignedRider = r;
            break;
          }
        }
        if (offerId) break;
        await sleep(150);
      }
      assert(offerId && assignedRider, 'No rider received a dispatch offer within timeout');

      const acceptRes = await fetch(
        `${baseUrl}/api/riders/${assignedRider.id}/offers/${offerId}/accept`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${assignedRider.token}` },
        },
      );
      assert(acceptRes.status === 200, `Expected 200 offer accept, got ${acceptRes.status}`);
      return `rider=${assignedRider.id.slice(0, 8)} offer=${offerId.slice(0, 8)}`;
    });

    await step('POST /api/riders/:id/location + SSE /track live ETA', async () => {
      const abortController = new AbortController();
      try {
        const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${cust.token}`, {
          signal: abortController.signal,
        });
        assert(sseRes.status === 200, `Expected 200 SSE, got ${sseRes.status}`);
        const reader = sseRes.body!.getReader();
        const state = { buffer: '' };

        const snapshot = await readSseMatch(reader, state, (e) => e.type === 'SNAPSHOT');
        assert(snapshot.order_id === orderId, 'Snapshot order_id mismatch');

        const pingRes = await fetch(`${baseUrl}/api/riders/${assignedRider!.id}/location`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${assignedRider!.token}`,
          },
          body: JSON.stringify({ lat: 12.976, lng: 77.6, speed_kmh: 24 }),
        });
        assert(pingRes.status === 200, `Expected 200 location ping, got ${pingRes.status}`);

        const locEvt = await readSseMatch(reader, state, (e) => e.type === 'RIDER_LOCATION');
        assert(
          typeof locEvt.eta_seconds === 'number' && typeof locEvt.distance_meters === 'number',
          'Missing live ETA/distance on RIDER_LOCATION SSE event',
        );
        await reader.cancel().catch(() => {});
        return `eta=${locEvt.eta_seconds}s dist=${locEvt.distance_meters}m`;
      } finally {
        abortController.abort();
      }
    });

    await step('PICKED_UP -> DELIVERED + 409 illegal cancellations', async () => {
      const pu = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${assignedRider!.token}`,
        },
        body: JSON.stringify({ status: 'PICKED_UP' }),
      });
      assert(pu.status === 200, `Expected 200 PICKED_UP, got ${pu.status}`);

      const cancelPu = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}` },
        body: JSON.stringify({ status: 'CANCELLED' }),
      });
      assert(cancelPu.status === 409, `Expected 409 PICKED_UP->CANCELLED, got ${cancelPu.status}`);

      const deliv = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${assignedRider!.token}`,
        },
        body: JSON.stringify({ status: 'DELIVERED' }),
      });
      assert(deliv.status === 200, `Expected 200 DELIVERED, got ${deliv.status}`);

      const cancelDeliv = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}` },
        body: JSON.stringify({ status: 'CANCELLED' }),
      });
      assert(
        cancelDeliv.status === 409,
        `Expected 409 DELIVERED->CANCELLED, got ${cancelDeliv.status}`,
      );
      return 'DELIVERED + both illegal cancels blocked (409)';
    });

    if (!skipAi) {
      await step('POST /api/support/ask', async () => {
        const res = await fetch(`${baseUrl}/api/support/ask`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${cust.token}` },
          body: JSON.stringify({ order_id: orderId, question: 'Where is my order?' }),
        });
        assert(res.status === 200, `Expected 200 support/ask, got ${res.status}`);
        const json = (await res.json()) as {
          mode: string;
          order_id: string;
          order_status: string;
          tool_calls_made: string[];
        };
        assert(
          json.order_id === orderId &&
            json.order_status === 'DELIVERED' &&
            json.tool_calls_made.length >= 1,
          'Support answer not grounded in DELIVERED order',
        );
        return `mode=${json.mode} tools=${json.tool_calls_made.join(',')}`;
      });
    } else {
      results.push({
        step: 'POST /api/support/ask',
        passed: true,
        latencyMs: 0,
        detail: 'skipped (--skip-ai)',
      });
    }
  } finally {
    console.log(`\nTomato Live Eval Verification (${baseUrl})\n${'='.repeat(72)}`);
    for (const r of results) {
      const tag = r.passed ? 'PASS' : 'FAIL';
      console.log(`[${tag}] ${r.step.padEnd(46)} ${String(r.latencyMs).padStart(5)}ms  ${r.detail}`);
    }
    console.log('='.repeat(72));
  }

  const failed = results.filter((r) => !r.passed);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Eval verification failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});

