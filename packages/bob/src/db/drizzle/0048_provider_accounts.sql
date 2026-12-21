-- Provider accounts (2026-12-20 plan, Phase 2): account history, quota from
-- the proxy host's poller, latency, the server-side caller, daily rollups.
--
-- Additive only: two new tables, new columns with defaults, and a wider CHECK
-- on budget_usage_ledger.source. No row is rewritten and no column dropped.
-- Like 0038, no column holds an API key, an email, a client address or a token.

-- One row per thing that happened to a proxy account: a status change, a
-- cooldown starting or clearing, a token refresh or refresh failure, a sign-in
-- needed or done, enabling or disabling, and every control action with the user
-- who took it. Transitions are written by the ws-gateway when a heartbeat
-- differs from the account's last recorded state, so a repeat heartbeat writes
-- nothing. actor is null when the proxy did it; before/after hold only the
-- fields that changed.
CREATE TABLE budget_account_events (
  id bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL,
  host_id text NOT NULL,
  account_id text,
  auth_index text,
  provider text NOT NULL,
  kind text NOT NULL,
  actor text,
  before jsonb,
  after jsonb,
  detail text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX budget_account_events_account_idx
  ON budget_account_events (workspace_id, auth_index, occurred_at DESC);
CREATE INDEX budget_account_events_recent_idx
  ON budget_account_events (workspace_id, occurred_at DESC);

-- The account's last observed transition state (status, cooldowns, refresh,
-- sign-in), the baseline the next heartbeat is compared with. NULL on rows
-- written before this migration: their first heartbeat sets it without an event.
ALTER TABLE budget_accounts ADD COLUMN IF NOT EXISTS state jsonb;

-- Where a meter reading came from: a response's rate-limit headers, or the
-- proxy host's quota poller (every 5 minutes, idle accounts included).
ALTER TABLE budget_meter_samples
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'header'
  CHECK (source IN ('header', 'poller'));
CREATE INDEX IF NOT EXISTS budget_meter_samples_auth_idx
  ON budget_meter_samples (workspace_id, auth_index, observed_at DESC);

-- Latency per ledger row: the sum of request latencies (ms), and a count per
-- fixed bucket (bounds in @bob/ws LATENCY_BUCKET_BOUNDS_MS; the last bucket is
-- open-ended). Running totals, merged with greatest() like the other counters.
ALTER TABLE budget_usage_ledger
  ADD COLUMN IF NOT EXISTS latency_ms_sum bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS latency_histogram integer[] NOT NULL DEFAULT '{}';

-- A third caller: Bob's server-side inference (its own proxy key), next to
-- Bob agent runs and everyone else's interactive use. Widens the CHECK only.
ALTER TABLE budget_usage_ledger DROP CONSTRAINT IF EXISTS budget_usage_ledger_source_check;
ALTER TABLE budget_usage_ledger
  ADD CONSTRAINT budget_usage_ledger_source_check CHECK (source IN ('bob', 'interactive', 'server'));

-- Hourly ledger rows older than 90 days roll up here, one row per UTC day,
-- then the hourly rows are deleted. Daily rows are kept for good.
CREATE TABLE budget_usage_daily (
  workspace_id uuid NOT NULL,
  host_id text NOT NULL,
  day date NOT NULL,
  auth_index text NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  source text NOT NULL CHECK (source IN ('bob', 'interactive', 'server')),
  requests integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  reasoning_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_creation_tokens bigint NOT NULL DEFAULT 0,
  total_tokens bigint NOT NULL DEFAULT 0,
  latency_ms_sum bigint NOT NULL DEFAULT 0,
  latency_histogram integer[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, host_id, day, auth_index, model, source)
);
CREATE INDEX budget_usage_daily_day_idx ON budget_usage_daily (workspace_id, day DESC);
