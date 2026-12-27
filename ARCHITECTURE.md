# Tomato Live — System Architecture

> High-throughput order dispatch, 5-second rider telemetry, isolated Food Rescue marketplace, and tool-grounded AI support backend designed for ~50,000 orders/day in a single metro area.

---

## 1. System Architecture Diagram

```mermaid
flowchart LR
  subgraph Client["Vercel (apps/web — Next.js 16 + Tailwind v4 + OpenStreetMap)"]
    UI["Manager Map (/), Food Rescue (/rescue), Rush Demo (/simulator), Order Tracker (/track/[id])"]
    Chat["Bottom-Right Help Chat (SupportChatWidget)"]
  end

  subgraph Backend["Railway (apps/api — Express 5 Modular Monolith)"]
    API["HTTP & SSE Gateway (app.ts / server.ts)"]
    Webhook["Raw-Body HMAC Verifier (/api/payments/webhook)"]
    Worker["In-Process BullMQ 6 Worker (RUN_WORKER=true)\n(Standalone scalable via src/worker.ts)"]
    Support["M7 AI Support Service\n(Server-Scoped Tools + Fallback)"]
  end

  subgraph Data["Private Railway Network"]
    PG["PostgreSQL 16\n(Row Locks & Partial Unique Indexes)"]
    Redis["Redis 7 (noeviction)\n(GEO + TTLs + Sets + Pub/Sub + BullMQ)"]
  end

  Gemini["Gemini 3.5 Flash-Lite (@google/genai)"]

  UI -->|"REST + Idempotency-Key + Bearer JWT"| API
  UI <-->|"SSE: /api/orders/:id/track & /api/rescue/stream"| API
  Chat -->|"POST /api/support/ask"| API
  Webhook -->|"Raw-body HMAC-SHA256 + replay guard"| PG

  API -->|"5s GPS: Single Redis PIPELINE (Zero DB writes)"| Redis
  API -->|"Locked TX (orders -> offers -> riders)"| PG
  API -->|"Async Enqueue on READY"| Redis
  Redis <-->|"dispatch-order / offer-timeout / rescue-expire"| Worker
  Worker -->|"FOR UPDATE tx + Offer 30s"| PG
  Redis -->|"Pub/Sub: order:track:* & rescue:stream"| API
  Support -->|"Read-only DB + Redis lookups"| PG
  Support -->|"Read-only live rider ETA"| Redis
  Support <-->|"Function calls (no user_id args)"| Gemini
```

---

## 2. Codebase Module Layout

- **`packages/shared` (`@tomato/shared`):** Compiled TypeScript contracts shared by backend and frontend:
  - `enums.ts`: `OrderStatus`, `ALLOWED_ORDER_TRANSITIONS`, `PaymentStatus`, `OfferStatus`, `RescueStatus`, `DelayClassification`, `UserRole`.
  - `errors.ts`: `AppError`, `ERROR_CODES`, `formatApiError`.
  - `schemas.ts`: Zod v4 request/query validation schemas.
  - `events.ts`: Namespaced Redis key builders, Pub/Sub channel builders, and SSE event payloads.
  - `geo.ts`: Haversine distance, ETA calculation (`DEFAULT_RIDER_SPEED_KMH = 24`), and deterministic coordinate scattering.
- **`apps/api` (`@tomato/api`):**
  - `config/`: Zod-validated `env.ts`, `pg` transaction helper (`withTransaction` in `db.ts`), and 3 role-separated Redis clients in `redis.ts` (`redis` fast-fail API, `bullConnection` with `maxRetriesPerRequest: null`, `createSubscriber()` for SSE).
  - `middleware/`: JWT `authenticate`/`requireRole` (`auth.ts`), Express 5-safe `validateBody`/`validateQuery` (`validate.ts`), burst-safe `rateLimit.ts`, and uniform `errorHandler.ts`.
  - `modules/`: `auth/`, `eval/`, `orders/` (M2 + `stateMachine.ts`), `payments/` (M6 raw-body HMAC + replay protection), `riders/` (5s hot path + atomic accept), `dispatch/` (BullMQ 6 queue & worker), `tracking/` (SSE), `support/` (M7 Gemini + deterministic fallback), `rescue/` (isolated Bonus module), `ops/` (`GET /api/ops/snapshot`).
- **`apps/web` (`@tomato/web`):** Next.js 16 App Router UI styled with clean light-mode Figma tokens and plain-English copy, consuming `@tomato/shared` and OpenStreetMap raster tiles via dynamic SSR-disabled `LiveMap.tsx`.

---

## 3. Data Model

### PostgreSQL 16 Schema (`001_core.sql` & `002_food_rescue.sql`)

```mermaid
erDiagram
  users ||--o| restaurants : "owns (owner_user_id)"
  users ||--o| riders : "profile (id = users.id)"
  users ||--o{ orders : "places (customer_id)"
  restaurants ||--o{ orders : "fulfills"
  riders ||--o{ orders : "assigned_rider_id"
  orders ||--o{ order_status_history : "audits"
  orders ||--o{ offers : "dispatches"
  riders ||--o{ offers : "receives"
  orders ||--o| rescue_listings : "isolated food rescue"
  orders ||--o{ payment_events : "idempotent webhooks"
  users ||--o{ idempotency_keys : "POST /api/orders replay"
```

| Table | Key Columns | Constraints & Indexes |
| :--- | :--- | :--- |
| **`users`** | `id`, `email` (unique), `password_hash`, `name`, `role`, `default_lat/lng` | `role IN ('customer', 'restaurant', 'rider', 'admin')` |
| **`restaurants`** | `id`, `owner_user_id` (unique FK → `users`), `name`, `lat`, `lng`, `food_rescue_enabled` | `UNIQUE(owner_user_id)` |
| **`riders`** | `id` (PK/FK → `users`), `capacity` (default `2`), `active_orders` (default `0`), `last_lat/lng`, `last_seen_at` | `CHECK (capacity >= 1)`, `CHECK (active_orders >= 0)`, `CONSTRAINT chk_rider_capacity CHECK (active_orders <= capacity)` |
| **`orders`** | `id`, `customer_id`, `restaurant_id`, `assigned_rider_id`, `status`, `items` (`JSONB`), `total`, `dietary_type`, `dropoff_lat/lng`, `payment_status`, `paid_at`, `payment_event_id`, `cancellation_fee_applied`, `payment_refund_required`, `effective_dropoff_lat/lng` *(002)*, `rescue_claimed_by` *(002)*, `rescue_outcome` *(002)* | `status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')`, `payment_status IN ('PENDING','PAID','REFUNDED','FAILED')`, `rescue_outcome IN ('CLAIMED','EXPIRED_WRITEOFF')`, indexes on `(customer_id, created_at DESC)`, `(restaurant_id, status)`, `(assigned_rider_id, status)`, `(status)` |
| **`order_status_history`** | `id`, `order_id`, `from_status`, `to_status`, `actor_id`, `actor_role`, `reason`, `created_at` | `idx_order_status_history_order(order_id, created_at ASC)` |
| **`offers`** | `id`, `order_id`, `rider_id`, `attempt`, `status`, `expires_at`, `responded_at` | `status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED')`, **`uq_offers_one_accepted_per_order`** (`UNIQUE(order_id) WHERE status = 'ACCEPTED'`), **`uq_offers_one_pending_per_order`** (`UNIQUE(order_id) WHERE status = 'PENDING'`), `idx_offers_rider_pending(rider_id, status, expires_at)` |
| **`idempotency_keys`** | `user_id`, `endpoint`, `idempotency_key`, `request_hash`, `response_status`, `response_body` | `PRIMARY KEY (user_id, endpoint, idempotency_key)` |
| **`payment_events`** | `event_id` (`PK`), `event_type`, `order_id`, `amount`, `payload` (`JSONB`), `processed_at` | Guarantees webhook idempotency & replay deduplication |
| **`rescue_listings`** *(002)* | `id`, `order_id` (`UNIQUE`), `restaurant_id`, `rider_id`, `original_customer_id`, `status`, `dietary_type`, `items`, `original_price`, `base_rescue_price`, `min_rescue_price`, `claimed_price`, `claimed_by`, `claimed_dropoff_lat/lng`, `original_dropoff_lat/lng`, `origin_lat/lng`, `original_customer_refund`, `restaurant_bonus`, `rider_full_trip_payout`, `expires_at` | `status IN ('RESCUABLE','CLAIMED','EXPIRED')`, `idx_rescue_listings_status_expires(status, expires_at)` |

### Redis Keyspace, TTLs & Pub/Sub Channels

| Pattern | Type / TTL | Purpose |
| :--- | :--- | :--- |
| `riders:geo` | GEO ZSET | Live coordinates of online riders; silent riders are lazily removed with `ZREM` on dispatch scan |
| `rider:alive:<riderId>` | String (`EX 60`) | Presence heartbeat set on every 5s GPS ping; missing key means rider is offline (>60s silence) |
| `rider:loc:<riderId>` | JSON String (`EX 120`) | Latest `{ lat, lng, heading, speed_kmh, updated_at }` for fast snapshot & ETA hydration |
| `rider:orders:<riderId>` | SET | Active `READY` / `PICKED_UP` order IDs carried by rider (enables 1-ping multi-order SSE fanout) |
| `rider:rescue:<riderId>` | String | Active `RESCUABLE` listing ID carried by rider (updated onto `rescue:geo` on every 5s ping) |
| `order:meta:<orderId>` | JSON String (`EX 86400`) | Cached `{ order_id, status, pickup, dropoff }` so 5s GPS pings compute ETA without hitting Postgres |
| `order:track:<orderId>` | Pub/Sub Channel | Live `OrderTrackEvent` updates pushed to `GET /api/orders/:id/track` SSE streams |
| `rescue:geo` | GEO ZSET | Live location of moving `RESCUABLE` parcels for 3 km `GEOSEARCH` queries |
| `rescue:stream` | Pub/Sub Channel | Real-time `RESCUE_LISTED`, `RESCUE_CLAIMED`, `RESCUE_EXPIRED` events for `/api/rescue/stream` |
| `bull:tomato-dispatch:*` | BullMQ 6 Queue | Attempt-scoped dispatch (`dispatch:${orderId}:${attempt}`), 30s timeouts (`offer-timeout-${offerId}-${attempt}`), and Food Rescue expiry (`rescue-expire-${listingId}`) |

---

## 4. Key Engineering Trade-Offs

1. **Redis-only 5s rider GPS pings vs. Postgres writes:** Writing 100+ riders × 5s pings to Postgres causes heavy WAL churn and row lock contention on `riders` during dispatch. Keeping `POST /api/riders/:id/location` zero-DB (one Redis `PIPELINE`: `GEOADD` + `SET EX 60` + `SET EX 120` + `SMEMBERS` + `MGET order:meta:*` + `PUBLISH`) decouples location ingestion completely from transactional dispatch and scales horizontally. Trade-off: Postgres `riders.last_lat/lng` is not updated per ping, so snapshots and tracking read Redis first.
2. **Fixed lock ordering (`orders → offers → riders`) + partial unique indexes vs. optimistic-only retries:** Optimistic retries fail unpredictably under parallel bursts (100 riders / 300 orders) and risk deadlocks when `acceptOffer`, `offer-timeout`, dispatch, and cancellation touch the same tables in different orders. Acquiring `FOR UPDATE` locks in one fixed order (`orders → offers → riders`, or `orders → rescue_listings → riders`) guarantees zero deadlocks, while `uq_offers_one_accepted_per_order`, `uq_offers_one_pending_per_order`, and `chk_rider_capacity` act as unbreakable DB-level safety nets.
3. **BullMQ 6 attempt-scoped jobs + Redis `noeviction`:** BullMQ silently deduplicates identical static `jobId`s (`dispatch:${orderId}`), which would drop re-offers after a 30s timeout or full-capacity `409`. Using attempt-scoped IDs (`dispatch:${orderId}:${attempt}`) plus idempotent lock checks in every processor ensures re-dispatch fires reliably while duplicate deliveries no-op cleanly. Redis runs with `maxmemory-policy noeviction` so BullMQ state and lock keys are never silently evicted.
4. **Decoupling payment webhooks from `PLACED → ACCEPTED`:** Returning `200` on `POST /api/payments/webhook` updates `payment_status = 'PAID'` after verifying raw-body HMAC signatures (`express.raw` mounted before `express.json`) and recording `payment_events(event_id)` for idempotency—without bypassing restaurant confirmation. `orders.service.ts` gates `PLACED → ACCEPTED` on `payment_status === 'PAID'` (`402 PAYMENT_REQUIRED`).
5. **Isolated Food Rescue vs. touching M2's state machine:** Mixing discounted parcel resale into M2 transitions risks breaking strict M2 cancellation invariants (`PICKED_UP → CANCELLED` must return `409 ILLEGAL_TRANSITION`). Food Rescue lives cleanly inside `modules/rescue/`, `002_food_rescue.sql`, and `rescue:geo`. Anti-misuse blocks both the original `customer_id` and any claim/search coordinates within `250m` of the original dropoff, and guards `DELIVERED` transitions against double-decrementing `active_orders` after `EXPIRED_WRITEOFF`.
6. **Server-closure tool binding + deterministic AI fallback (`M7`):** Exposing `user_id` as an LLM tool parameter invites prompt-injection IDOR leaks. All read-only tools close over `req.user` directly from verified JWT claims; delay classification runs in deterministic TypeScript (`classifyOrderDelayDeterministic`), and empty keys or Gemini `429` errors fall back cleanly to the exact same tool outputs (`mode: "deterministic_fallback"`).
7. **Modular monolith (`RUN_WORKER=true`) with clean `worker.ts` separation:** Running the BullMQ worker inside the Express process simplifies single-container deployment and evaluation while all HTTP handlers strictly enqueue jobs (`dispatch.queue.ts`) without dispatching synchronously. High-load deployments simply set `RUN_WORKER=false` on API replicas and scale `node apps/api/dist/worker.js` pods independently.

### Known Limitations & 10× Scale Path
- **Single-city Redis GEO key:** Currently `riders:geo` and `rescue:geo` live on one Redis instance. At 10× city scale or multi-city traffic, shard GEO sets by geohash/city cell (`riders:geo:<city>:<cell>`) while keeping Redis `noeviction` per shard.
- **Demo/eval pricing flexibility:** `POST /api/orders` computes totals from item prices when present and accepts `body.total` fallback for headless eval payloads without catalog items; a full consumer rollout should validate totals strictly against a `menu_items` catalog table.
- **Horizontal SSE fanout & worker isolation:** Scaling beyond 1 API instance works cleanly because SSE subscribes via Redis Pub/Sub (`createSubscriber()`), and moving `RUN_WORKER=false` onto dedicated `worker.ts` pods isolates CPU/DB dispatch bursts from low-latency GPS ingestion.

