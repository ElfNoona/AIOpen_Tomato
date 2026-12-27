# Tomato Live

Real-time food order dispatch, high-frequency rider tracking, Food Rescue marketplace, and tool-grounded AI support engine engineered for ~50,000 orders/day in a single city. For a deep dive into schemas, locking order, Redis keyspace, and trade-offs, see [ARCHITECTURE.md](./ARCHITECTURE.md).

---

## Architecture Overview

```mermaid
flowchart LR
  Web["Next.js 16 Ops & Demo UI (apps/web)"] -->|HTTP / SSE| API["Express 5 API (apps/api)"]
  Riders["Riders (5s GPS Pings)"] -->|POST /location| API
  Webhooks["Payment Gateway"] -->|Raw-Body HMAC| API

  API -->|"PIPELINE (GEOADD + SETEX + PUBLISH)"| Redis["Redis 7 (noeviction)"]
  API -->|"Locked TX (orders -> offers -> riders)"| PG["PostgreSQL 16"]
  API -->|Async Enqueue on READY| BullMQ["BullMQ 6 Queue"]
  BullMQ --> Worker["Dispatch & Rescue Worker"]
  Worker -->|FOR UPDATE + Offer 30s| PG
  Worker -->|"30s Timeout / Rescue Expire"| BullMQ
  Redis -->|"Pub/Sub Fanout"| SSE["SSE /track & /rescue/stream"]
  API -->|"Server-Scoped Tools"| Gemini["Gemini 3.5 Flash-Lite (+ Fallback)"]
```

- **Single-Deployable Backend (`apps/api`):** Express 5 HTTP API running an in-process BullMQ 6 worker when `RUN_WORKER=true`, with a dedicated [apps/api/src/worker.ts](./apps/api/src/worker.ts) entrypoint for horizontal worker scaling.
- **Plain-English Web App (`apps/web`):** Next.js 16 + Tailwind v4 + OpenStreetMap Leaflet UI featuring a live **Manager Map** (`/`), **Food Rescue Storefront** (`/rescue`), **Busy Hour Rush Demo** (`/simulator`), **Order Tracker** (`/track/[orderId]`), and a bottom-right **Help Chat** floating action button — written in simple, jargon-free English for everyday users.

---

## Feature Status & Verification

| Area | Status | Notes / Verified Evidence |
| :--- | :--- | :--- |
| **M1** Auth, Validation & Errors | Complete | JWT RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod v4 schemas, uniform `{ error: { code, message, details? } }` |
| **M2** State Machine & Idempotency | Complete | Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancel rules); parallel stampede-safe `Idempotency-Key` |
| **M3** 5s Rider GPS Telemetry | Complete | Zero-DB Redis `PIPELINE` updates `riders:geo` + 60s `rider:alive:<id>` TTL + multi-order Pub/Sub fanout |
| **M4** Async Dispatch & Locking | Complete | BullMQ 6 async dispatch, fixed `orders → offers → riders` row locks, 30s timeout re-offers, partial unique indexes |
| **M5** Live SSE Tracking | Complete | `/api/orders/:id/track` immediate snapshot, live rider coords, updating Haversine ETA, 15s keepalive heartbeats |
| **M6** Raw-Body HMAC Webhooks | Complete | Pre-JSON `express.raw`, timing-safe SHA-256 + `±300s` replay guard, idempotent `payment_events`, `402` gate on `ACCEPTED` |
| **M7** Grounded AI Support | Complete | Native `@google/genai` (`gemini-3.5-flash-lite`), server-closure `req.user` tools, deterministic fallback on unset/`429` |
| **Bonus** Isolated Food Rescue | Complete | Perishable block (`422`), 3 km `rescue:geo`, `250m` anti-misuse buffer, atomic claim, post-claim privacy, `rescue-expire` job |
| **Ops UI & OpenAPI `/docs`** | Complete | Live Command Center, Food Rescue, Rush Demo, Order Tracker + bottom-right FAB chat, Swagger UI at `/docs` |
| **Automated Test Suites** | Passing | **69/69** default tests passing (**34** unit + **35** Postgres/Redis integration) + **5/5** gated live Gemini tests (`RUN_LIVE_AI_TESTS=true`) |
| **Load & Eval Benchmarks** | Passing | `npm run eval`: **9/9 PASS**; `200 orders / 100 riders`: **200/200** delivered, `0` double assigns, `0` cap violations, `p50=297ms`; `--stress (300/100)`: `0` double assigns, `0` cap violations, `0` HTTP errors |

---

## Test Logins & Live Demo

- **Live Web App (Vercel):** https://tomato-live-web.vercel.app
- **Live API (Railway):** https://api-production-62b5a26e.up.railway.app
- **Interactive API Docs:** https://api-production-62b5a26e.up.railway.app/docs/
- **Manager / Ops Login:** Email `admin@tomato.live` · Password `admin123456` *(seeded automatically at boot by `ensureDemoAdmin()` in `apps/api/src/modules/auth/auth.service.ts` for walkthrough demo access).*
- **Self-Serve Customer / Restaurant / Rider Accounts:**
  - Use `POST /api/auth/register` (roles: `customer`, `restaurant`, `rider`), **or**
  - Seed batches instantaneously via `POST /api/eval/actors` (`ENABLE_EVAL_HOOKS=true`), **or**
  - Use `/rescue` (*Create Sample Meal*) and `/simulator` (*Start Delivery Rush*) in the web UI, which mint ephemeral test actors automatically with zero login required.

---

## Core Invariants & Engineering Design

1. **Zero Double Assignment (`orders → offers → riders`):**
   - Every transaction touching dispatch, accept, timeout, or cancellation acquires PostgreSQL `FOR UPDATE` row locks in strict order (`orders → offers → riders`, or `orders → rescue_listings → riders` for Food Rescue), backed by partial unique indexes `uq_offers_one_accepted_per_order` and `uq_offers_one_pending_per_order`, plus `CHECK (active_orders >= 0 AND active_orders <= capacity)`.
2. **30-Second Offer Timeout Race Safety:**
   - When `acceptOffer` runs concurrently with the BullMQ `offer-timeout` worker, both acquire `orders → offers` (`FOR UPDATE`). Only one can transition `PENDING → ACCEPTED` or `EXPIRED`; attempt-scoped job IDs (`dispatch:<orderId>:<attempt>`) trigger clean re-offers without duplicate dispatch. Full-capacity `409` accepts immediately re-dispatch without waiting 30s.
3. **Zero-DB High-Frequency Rider Pings (5s):**
   - `POST /api/riders/:id/location` writes **zero rows** to Postgres. One Redis `PIPELINE` updates `riders:geo` (`GEOADD`), refreshes `rider:alive:<id>` (`EX 60` offline detection), reads active `rider:orders:<id>` & `rider:rescue:<id>`, refreshes `rescue:geo` if carrying a rescue parcel, and publishes live Haversine ETA updates to every active `order:track:<id>` SSE channel.
4. **Raw-Body HMAC Payment Gating (M6):**
   - `express.raw({ type: 'application/json' })` is mounted on `POST /api/payments/webhook` before global `express.json()`. Verifies constant-time `HMAC-SHA256("<t>.<rawBody>")` + `±300s` replay protection + `payment_events` idempotency, gating `PLACED → ACCEPTED` on `payment_status === 'PAID'` (`402 PAYMENT_REQUIRED`).
5. **Isolated Bonus Module — Food Rescue (`modules/rescue/`):**
   - Zero rescue logic touches the M2 state machine (`PICKED_UP → CANCELLED` strictly returns `409 ILLEGAL_TRANSITION`).
   - Enforces perishable blocking (`422 ITEM_NOT_RESCUABLE`), `3 km` `rescue:geo` search, `250m` original-customer & dropoff anti-misuse buffer, linear time-decay pricing, atomic conditional claim (`WHERE status = 'RESCUABLE' AND expires_at > NOW()`), post-claim privacy redaction for the original customer, and delayed BullMQ `rescue-expire` capacity release.
6. **Tool-Grounded AI Support (`POST /api/support/ask`):**
   - Uses `@google/genai` (`gemini-3.5-flash-lite`) with server-closure `req.user` binding (no LLM-supplied `user_id`), read-only Postgres/Redis tools, deterministic delay classification (`NO_DELAY`, `PAYMENT_PENDING`, `KITCHEN_PREP_DELAY`, `WAITING_FOR_RIDER`, `TRAFFIC_OR_DISTANCE`, `CANCELLED`), and automatic deterministic fallback on missing key / `429`.

---

## API & SSE Contract

Interactive OpenAPI 3.0 docs are served at **`/docs`** (and `/docs/openapi.json`).

| Area | Endpoints |
| :--- | :--- |
| Health & Eval | `GET /health`, `POST /api/eval/actors` *(gated by `ENABLE_EVAL_HOOKS=true`)* |
| Auth | `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` |
| Orders (M2) | `POST /api/orders` *(`Idempotency-Key`)*, `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/status` |
| Payments (M6) | `POST /api/payments/webhook` *(`X-Signature` raw HMAC)*, `POST /api/demo/orders/:id/pay` *(eval-gated)* |
| Riders & Dispatch (M3/M4) | `POST /api/riders/:id/location`, `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` |
| Live Tracking & Support (M5/M7) | `GET /api/orders/:id/track` *(SSE)*, `POST /api/support/ask` |
| Food Rescue (Bonus) | `POST /api/orders/:id/rescue`, `GET /api/rescue/nearby`, `POST /api/rescue/:id/claim`, `GET /api/rescue/stream` *(SSE)* |
| Ops Dashboard | `GET /api/ops/snapshot` *(admin only)* |

---

## Environment Variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | `development`, `test`, or `production` |
| `PORT` | `3001` | API listen port (injected automatically by Railway) |
| `LOG_LEVEL` | `info` | Pino log level |
| `CORS_ORIGIN` | `*` | Comma-separated allowed browser origins (e.g. Vercel URL) |
| `DATABASE_URL` | `postgresql://tomato:tomato@localhost:5432/tomato` | PostgreSQL 16 connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis 7 (`maxmemory-policy noeviction`) connection string |
| `JWT_SECRET` | dev fallback *(min 8 chars)* | **Set a strong 32+ char secret in production** |
| `JWT_EXPIRES_IN` | `7d` | JWT expiry duration |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Raw-body HMAC webhook secret |
| `RUN_WORKER` | `true` | Runs BullMQ worker in-process alongside API |
| `ENABLE_EVAL_HOOKS` | `false` | Enables `/api/eval/actors` and `/api/demo/orders/:id/pay` |
| `OFFER_TIMEOUT_MS` | `30000` | Dispatch offer timeout window (30s) |
| `RESCUE_TTL_MS` | `300000` | Food Rescue parcel listing expiry (5 min) |
| `GEMINI_API_KEY` | `""` | Google AI Studio key (falls back deterministically if unset/`429`) |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model ID for support tool-calling |
| `NEXT_PUBLIC_API_URL` | `http://localhost:3001` | Public backend base URL baked into `apps/web` at build time |

---

## Local Setup, Tests & Benchmarks

```bash
# 1. Start Postgres 16 + Redis 7 (noeviction)
docker compose up -d --wait

# 2. Install & build shared/API/web
npm ci && npm run build

# 3. Run unit + integration tests (69 tests; excludes live Gemini quota tests by default)
npm test

# 4. Boot API + Web locally
npm run dev:api   # API + BullMQ worker on :3001
npm run dev:web   # Next.js frontend on :3000

# 5. Automated evaluator verification & load simulator
npm run eval -- --base-url http://localhost:3001 --skip-ai
npm run sim -- --base-url http://localhost:3001 --orders 200 --riders 100 --duration-sec 120
npm run sim -- --base-url http://localhost:3001 --stress
```

---

## AI Usage Log

Built in phase-gated increments by Arijit (architecture, code review, manual QA, live deployment oversight) with Antigravity / Gemini Hydrogen as implementation agent:

- **Where AI accelerated delivery:** Workspace boilerplate, Zod v4 schemas, SQL migration scaffolding, Vitest suites (including parallel race tests), OpenAPI 3.0 YAML specification, and overhauling `apps/web` to match a consumer-friendly Figma light theme in plain English with a floating bottom-right help chatbot.
- **Where human review & testing caught bugs or adjusted architecture:**
  - **Express 5 compatibility:** Eliminated `req.query` mutation by validating into `req.validatedQuery` and guarding bodyless `POST`s (`req.body === undefined`).
  - **BullMQ 6 + Redis + Zod v4 constraints:** Installed `ioredis` explicitly, enforced Redis `maxmemory-policy noeviction` for queue durability, and paired Zod v4 schemas cleanly across `@tomato/shared` and `@tomato/api`.
  - **Gemini 3.5 Flash-Lite API compatibility:** Removed deprecated `temperature` and `thinking_budget` parameters rejected by `gemini-3.5-flash-lite`, preserving multi-turn tool signatures cleanly.
  - **Payment retry bug (`payments.service.ts`):** Fixed duplicate/retry webhook handling so an earlier failed payment record never overwrote a valid `payment_event_id`.
  - **Silent rider eviction (`dispatch.worker.ts`):** Added lazy `ZREM` cleanup on `riders:geo` whenever `rider:alive:<id>` TTL expires so dead riders don't pollute nearest-rider scans.
  - **SSE subscribe-before-snapshot race (`tracking.routes.ts`) & graceful shutdown (`server.ts`):** Reordered Redis Pub/Sub `subscribe()` before writing the initial `SNAPSHOT`, added `server.closeAllConnections()` so open SSE sockets don't hang `SIGTERM`, and added `?token=` query redaction in Pino HTTP logs.
  - **Single-IP load burst bypass (`rateLimit.ts`):** Bypassed `/health`, `/api/eval/*`, and `/api/payments/webhook` and isolated auth rate limits so 100-rider / 300-order burst simulations incur zero false `429` rejections.
  - **Production UI QA:** Switched Leaflet basemaps from CARTO (which required API keys/referrers in production) to standard OpenStreetMap raster tiles, stripped markdown formatting into plain text in chat bubbles, unified queued `READY` orders in the **Waiting for Rider** counter, and fixed cancelled order ETA fallback (`—`).
