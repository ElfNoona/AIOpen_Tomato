ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS effective_dropoff_lat DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS effective_dropoff_lng DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS rescue_claimed_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS rescue_outcome TEXT CHECK (rescue_outcome IN ('CLAIMED', 'EXPIRED_WRITEOFF'));

CREATE TABLE IF NOT EXISTS rescue_listings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  restaurant_id UUID NOT NULL REFERENCES restaurants(id),
  rider_id UUID NOT NULL REFERENCES riders(id),
  original_customer_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'RESCUABLE' CHECK (status IN ('RESCUABLE', 'CLAIMED', 'EXPIRED')),
  dietary_type TEXT NOT NULL CHECK (dietary_type IN ('VEG', 'NON_VEG')),
  items JSONB NOT NULL,
  original_price NUMERIC(10, 2) NOT NULL CHECK (original_price >= 0),
  base_rescue_price NUMERIC(10, 2) NOT NULL CHECK (base_rescue_price >= 0),
  min_rescue_price NUMERIC(10, 2) NOT NULL CHECK (min_rescue_price >= 0),
  claimed_price NUMERIC(10, 2),
  claimed_by UUID REFERENCES users(id),
  claimed_dropoff_lat DOUBLE PRECISION,
  claimed_dropoff_lng DOUBLE PRECISION,
  original_dropoff_lat DOUBLE PRECISION NOT NULL,
  original_dropoff_lng DOUBLE PRECISION NOT NULL,
  origin_lat DOUBLE PRECISION NOT NULL,
  origin_lng DOUBLE PRECISION NOT NULL,
  original_customer_refund NUMERIC(10, 2),
  restaurant_bonus NUMERIC(10, 2),
  rider_full_trip_payout NUMERIC(10, 2),
  expires_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rescue_listings_status_expires
  ON rescue_listings(status, expires_at);

