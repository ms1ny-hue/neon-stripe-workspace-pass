BEGIN;
CREATE TABLE IF NOT EXISTS pass_orders (
  id uuid PRIMARY KEY,
  organization_id text NOT NULL,
  workspace_key text NOT NULL,
  stripe_price_id text NOT NULL,
  expected_cents integer NOT NULL CHECK (expected_cents > 0),
  currency text NOT NULL CHECK (currency = 'usd'),
  stripe_session_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, workspace_key)
);
CREATE TABLE IF NOT EXISTS webhook_receipts (
  stripe_event_id text PRIMARY KEY,
  stripe_session_id text NOT NULL,
  event_type text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('checking', 'not_paid', 'mismatch', 'granted', 'already_granted')),
  order_id uuid NOT NULL REFERENCES pass_orders(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workspace_grants (
  order_id uuid PRIMARY KEY REFERENCES pass_orders(id),
  organization_id text NOT NULL,
  workspace_key text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, workspace_key)
);
-- A transactional outbox makes one downstream job available per new grant.
-- No external worker is included. An eventual worker must deduplicate by order_id.
CREATE TABLE IF NOT EXISTS provision_outbox (
  order_id uuid PRIMARY KEY REFERENCES workspace_grants(order_id),
  organization_id text NOT NULL,
  workspace_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
