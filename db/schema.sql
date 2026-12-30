CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  short TEXT NOT NULL CHECK (length(short) BETWEEN 1 AND 3),
  category TEXT NOT NULL DEFAULT 'Electronics & gadgets',
  color TEXT NOT NULL DEFAULT 'green',
  whatsapp_phone TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE stores ADD COLUMN IF NOT EXISTS whatsapp_phone TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS stores_whatsapp_phone_unique ON stores (whatsapp_phone) WHERE whatsapp_phone <> '';

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'customer', 'rider')),
  store_id TEXT REFERENCES stores(id) ON DELETE RESTRICT,
  full_name TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  password_reset_required BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((role = 'customer' AND store_id IS NOT NULL) OR role <> 'customer')
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users (lower(email));
CREATE INDEX IF NOT EXISTS users_store_id_idx ON users (store_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_reset_required BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS store_ride_credit_accounts (
  store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS store_ride_credit_events (
  id UUID PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL CHECK (amount <> 0),
  reason TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS store_ride_credit_events_store_idx ON store_ride_credit_events (store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY,
  user_id UUID UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  initials TEXT NOT NULL,
  phone TEXT NOT NULL,
  bike_registration TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT 'Location unavailable',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS riders_phone_unique ON riders (regexp_replace(phone, '[^0-9]', '', 'g'));

CREATE TABLE IF NOT EXISTS service_areas (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 80),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE service_areas ADD COLUMN IF NOT EXISTS fee_small INTEGER NOT NULL DEFAULT 1800 CHECK (fee_small >= 0);
ALTER TABLE service_areas ADD COLUMN IF NOT EXISTS fee_medium INTEGER NOT NULL DEFAULT 2500 CHECK (fee_medium >= 0);
ALTER TABLE service_areas ADD COLUMN IF NOT EXISTS fee_large INTEGER NOT NULL DEFAULT 3400 CHECK (fee_large >= 0);

CREATE TABLE IF NOT EXISTS subscription_plans (
  ride_count INTEGER PRIMARY KEY CHECK (ride_count IN (50, 100, 200)),
  price INTEGER NOT NULL CHECK (price >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO subscription_plans (ride_count, price) VALUES (50, 120000), (100, 220000), (200, 300000)
ON CONFLICT (ride_count) DO NOTHING;

CREATE TABLE IF NOT EXISTS store_ride_subscriptions (
  id UUID PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  ride_count INTEGER NOT NULL CHECK (ride_count IN (50, 100, 200)),
  rides_remaining INTEGER NOT NULL CHECK (rides_remaining BETWEEN 0 AND ride_count),
  amount_paid INTEGER NOT NULL CHECK (amount_paid >= 0),
  payment_reference TEXT NOT NULL UNIQUE,
  source TEXT NOT NULL DEFAULT 'purchase' CHECK (source IN ('purchase', 'admin')),
  assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  assignment_reason TEXT,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE store_ride_subscriptions ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'purchase';
ALTER TABLE store_ride_subscriptions ADD COLUMN IF NOT EXISTS assigned_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE store_ride_subscriptions ADD COLUMN IF NOT EXISTS assignment_reason TEXT;
ALTER TABLE store_ride_subscriptions DROP CONSTRAINT IF EXISTS store_ride_subscriptions_source_check;
ALTER TABLE store_ride_subscriptions ADD CONSTRAINT store_ride_subscriptions_source_check CHECK (source IN ('purchase', 'admin'));

CREATE INDEX IF NOT EXISTS store_ride_subscriptions_current_idx
  ON store_ride_subscriptions (store_id, expires_at DESC);

CREATE TABLE IF NOT EXISTS subscription_payments (
  reference TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  ride_count INTEGER NOT NULL CHECK (ride_count IN (50, 100, 200)),
  amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
  status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'success', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS service_areas_name_unique ON service_areas (lower(name));

INSERT INTO service_areas (id, name) VALUES
  ('00000000-0000-4000-8000-000000000001', 'Surulere'),
  ('00000000-0000-4000-8000-000000000002', 'Yaba'),
  ('00000000-0000-4000-8000-000000000003', 'Ikeja'),
  ('00000000-0000-4000-8000-000000000004', 'Lekki'),
  ('00000000-0000-4000-8000-000000000005', 'Victoria Island')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS service_area_run_schedules (
  service_area_id UUID NOT NULL REFERENCES service_areas(id) ON DELETE CASCADE,
  weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  departure_time TIME NOT NULL,
  rider_id UUID REFERENCES riders(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (service_area_id, weekday, departure_time)
);

CREATE INDEX IF NOT EXISTS service_area_run_schedules_rider_idx
  ON service_area_run_schedules (rider_id, weekday, departure_time);

INSERT INTO service_area_run_schedules (service_area_id, weekday, departure_time)
SELECT area.id, day.weekday, departure.departure_time
FROM service_areas area
CROSS JOIN generate_series(0, 6) AS day(weekday)
CROSS JOIN (VALUES ('11:00'::time), ('14:00'::time), ('17:00'::time)) AS departure(departure_time)
ON CONFLICT (service_area_id, weekday, departure_time) DO NOTHING;

CREATE SEQUENCE IF NOT EXISTS tracking_seq START WITH 2048;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  service_date DATE NOT NULL,
  zone TEXT NOT NULL,
  departure_time TIME NOT NULL,
  rider_id UUID REFERENCES riders(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Assigned', 'In progress', 'Completed')),
  duration_minutes INTEGER NOT NULL DEFAULT 150 CHECK (duration_minutes BETWEEN 30 AND 720),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (service_date, zone, departure_time)
);

ALTER TABLE runs ADD COLUMN IF NOT EXISTS rider_assignment_source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_rider_assignment_source_check;
ALTER TABLE runs ADD CONSTRAINT runs_rider_assignment_source_check
  CHECK (rider_assignment_source IN ('manual', 'weekly', 'date'));

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_zone_check;

CREATE INDEX IF NOT EXISTS runs_rider_date_idx ON runs (rider_id, service_date);

CREATE TABLE IF NOT EXISTS rider_locations (
  rider_id UUID PRIMARY KEY REFERENCES riders(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_meters DOUBLE PRECISION CHECK (accuracy_meters >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rider_locations_run_updated_idx ON rider_locations (run_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS deliveries (
  tracking_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  recipient TEXT NOT NULL CHECK (length(trim(recipient)) BETWEEN 2 AND 120),
  phone TEXT NOT NULL,
  pickup_address TEXT NOT NULL DEFAULT '',
  pickup_method TEXT NOT NULL CHECK (pickup_method IN ('Rider pickup', 'Self drop-off')),
  address TEXT NOT NULL,
  item TEXT NOT NULL CHECK (length(trim(item)) BETWEEN 1 AND 180),
  size TEXT NOT NULL CHECK (size IN ('Small', 'Medium', 'Large')),
  fee INTEGER NOT NULL CHECK (fee >= 0),
  status TEXT NOT NULL CHECK (status IN ('Scheduled', 'Awaiting pickup', 'Awaiting hub drop-off', 'At dispatch hub', 'Rider assigned', 'Picked up', 'In transit', 'Delivered', 'Cancelled')),
  closed_at TIMESTAMPTZ,
  close_reason TEXT,
  payment_status TEXT NOT NULL DEFAULT 'Pending' CHECK (payment_status IN ('Pending', 'Paid')),
  payer TEXT NOT NULL CHECK (payer IN ('business', 'recipient')),
  created_via TEXT NOT NULL DEFAULT 'app',
  recipient_payment_collected BOOLEAN NOT NULL DEFAULT false,
  rider_id UUID REFERENCES riders(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS recipient_payment_collected BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS created_via TEXT NOT NULL DEFAULT 'app';
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_attempts SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_sends SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_sent_at TIMESTAMPTZ;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_verified_at TIMESTAMPTZ;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_override_reason TEXT;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pin_override_by UUID REFERENCES users(id);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES store_ride_subscriptions(id);

CREATE INDEX IF NOT EXISTS deliveries_run_id_idx ON deliveries (run_id);
CREATE INDEX IF NOT EXISTS deliveries_store_created_idx ON deliveries (store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS deliveries_rider_status_idx ON deliveries (rider_id, status);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS ride_credit_used BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS close_reason TEXT;
ALTER TABLE deliveries DROP CONSTRAINT IF EXISTS deliveries_status_check;
ALTER TABLE deliveries ADD CONSTRAINT deliveries_status_check CHECK (status IN ('Scheduled', 'Awaiting pickup', 'Awaiting hub drop-off', 'At dispatch hub', 'Rider assigned', 'Picked up', 'In transit', 'Delivered', 'Cancelled'));

CREATE TABLE IF NOT EXISTS payment_transactions (
  reference TEXT PRIMARY KEY,
  tracking_id TEXT NOT NULL REFERENCES deliveries(tracking_id) ON DELETE RESTRICT,
  amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
  status TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'success', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS payment_transactions_tracking_idx ON payment_transactions (tracking_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS whatsapp_sessions (
  wa_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  draft JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS whatsapp_incoming_messages (
  message_id TEXT PRIMARY KEY,
  wa_id TEXT NOT NULL,
  response_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
