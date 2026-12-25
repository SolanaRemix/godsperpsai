-- GODS PERPS AI V1.0 — Production PostgreSQL Schema Migration (001_init.sql)
-- Covers all 21 required trading, risk, ledger, RBAC, audit, and recovery tables.
-- Network-isolated records (PAPER / DEVNET / MAINNET) with immutable SHA-256 audit chain.

CREATE TABLE IF NOT EXISTS roles (
  name TEXT PRIMARY KEY CHECK (name IN ('OWNER', 'ADMIN', 'OPERATOR', 'READ_ONLY')),
  description TEXT NOT NULL,
  permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO roles (name, description, permissions) VALUES
  ('OWNER', 'Full authority including mainnet sign-off, user management, and signer rotation', '["*"]'::jsonb),
  ('ADMIN', 'Configure risk, alerts, network switches, and kill switch resets', '["config:write","risk:write","alerts:write","network:switch","killswitch:reset","trade:execute","audit:export","read"]'::jsonb),
  ('OPERATOR', 'Operate paper/devnet trading, run AI analysis, backtests, and engage kill switch', '["trade:execute","ai:analyze","backtest:run","killswitch:activate","read"]'::jsonb),
  ('READ_ONLY', 'View dashboards, positions, market data, and audit status', '["read"]'::jsonb)
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL REFERENCES roles(name),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS network_configurations (
  network TEXT PRIMARY KEY CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  rpc_endpoint_masked TEXT NOT NULL,
  program_id TEXT NOT NULL,
  program_executable BOOLEAN,
  execution_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mainnet_lock BOOLEAN NOT NULL DEFAULT TRUE CHECK (network <> 'MAINNET' OR mainnet_lock = TRUE),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO network_configurations (network, rpc_endpoint_masked, program_id, execution_enabled, mainnet_lock) VALUES
  ('PAPER', 'Simulated Local Ledger', 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu', TRUE, TRUE),
  ('DEVNET', 'https://api.devnet.solana.com', 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu', FALSE, TRUE),
  ('MAINNET', 'https://api.mainnet-beta.solana.com', 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu', FALSE, TRUE)
ON CONFLICT (network) DO NOTHING;

CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  purpose TEXT NOT NULL CHECK (purpose IN ('TRADING_ISOLATED', 'TREASURY_READONLY')),
  pubkey TEXT NOT NULL,
  kms_key_ref TEXT,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  daily_spending_limit_usd NUMERIC(20, 4) NOT NULL DEFAULT 25000,
  daily_tx_limit INTEGER NOT NULL DEFAULT 25,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (network, pubkey)
);

CREATE TABLE IF NOT EXISTS trading_accounts (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  wallet_id TEXT REFERENCES wallets(id),
  initial_capital_usd NUMERIC(20, 4) NOT NULL,
  available_collateral_usd NUMERIC(20, 4) NOT NULL,
  locked_collateral_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  realized_profit_total_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  realized_profit_today_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  realized_profit_day_key DATE NOT NULL,
  unrealized_pnl_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  total_fees_paid_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  peak_equity_usd NUMERIC(20, 4) NOT NULL,
  current_drawdown_pct NUMERIC(8, 4) NOT NULL DEFAULT 0,
  consecutive_losses INTEGER NOT NULL DEFAULT 0,
  cooldown_until TIMESTAMPTZ,
  daily_notional_used_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  daily_tx_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (network)
);

CREATE TABLE IF NOT EXISTS trading_strategies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  direction_mode TEXT NOT NULL CHECK (direction_mode IN ('LONG', 'SHORT', 'BOTH')),
  selected_assets JSONB NOT NULL,
  use_gemini_analysis BOOLEAN NOT NULL DEFAULT TRUE,
  active_status TEXT NOT NULL CHECK (active_status IN ('RUNNING', 'PAUSED', 'STOPPED')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS risk_configurations (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  target_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000 CHECK (target_notional_usd >= 50 AND target_notional_usd <= 5000),
  max_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000 CHECK (max_notional_usd >= 50 AND max_notional_usd <= 5000),
  risk_per_trade_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.25 CHECK (risk_per_trade_pct > 0 AND risk_per_trade_pct <= 1.0),
  max_aggregate_open_risk_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.50 CHECK (max_aggregate_open_risk_pct > 0 AND max_aggregate_open_risk_pct <= 2.0),
  maintenance_margin_ratio NUMERIC(6, 5) NOT NULL DEFAULT 0.005 CHECK (maintenance_margin_ratio > 0 AND maintenance_margin_ratio < 1),
  max_account_drawdown_pct NUMERIC(6, 2) NOT NULL DEFAULT 5 CHECK (max_account_drawdown_pct > 0 AND max_account_drawdown_pct <= 80),
  max_daily_loss_pct NUMERIC(6, 2) NOT NULL DEFAULT 1.5 CHECK (max_daily_loss_pct > 0 AND max_daily_loss_pct <= 50),
  max_position_exposure_pct NUMERIC(6, 2) NOT NULL DEFAULT 10 CHECK (max_position_exposure_pct > 0 AND max_position_exposure_pct <= 100),
  max_open_positions INTEGER NOT NULL DEFAULT 1 CHECK (max_open_positions >= 1 AND max_open_positions <= 3),
  max_consecutive_losses INTEGER NOT NULL DEFAULT 2 CHECK (max_consecutive_losses >= 1 AND max_consecutive_losses <= 10),
  cooldown_minutes_after_loss INTEGER NOT NULL DEFAULT 15 CHECK (cooldown_minutes_after_loss >= 0),
  cooldown_minutes_after_close INTEGER NOT NULL DEFAULT 2 CHECK (cooldown_minutes_after_close >= 0),
  default_leverage NUMERIC(6, 2) NOT NULL DEFAULT 2 CHECK (default_leverage >= 1 AND default_leverage <= 5),
  max_leverage_cap NUMERIC(6, 2) NOT NULL DEFAULT 5 CHECK (max_leverage_cap >= 1 AND max_leverage_cap <= 5),
  experimental_x250_enabled BOOLEAN NOT NULL DEFAULT FALSE CHECK (experimental_x250_enabled = FALSE),
  min_confidence_score NUMERIC(5, 2) NOT NULL DEFAULT 75 CHECK (min_confidence_score >= 30 AND min_confidence_score <= 95),
  min_liquidation_distance_pct NUMERIC(6, 2) NOT NULL DEFAULT 15 CHECK (min_liquidation_distance_pct >= 15),
  max_slippage_bps INTEGER NOT NULL DEFAULT 20 CHECK (max_slippage_bps > 0 AND max_slippage_bps <= 20),
  max_price_stale_ms INTEGER NOT NULL DEFAULT 120000 CHECK (max_price_stale_ms > 0),
  reinvest_realized_profit_pct NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (reinvest_realized_profit_pct >= 0 AND reinvest_realized_profit_pct <= 100),
  default_stop_loss_pct NUMERIC(6, 2) NOT NULL DEFAULT 2.0 CHECK (default_stop_loss_pct > 0),
  default_take_profit_pct NUMERIC(6, 2) NOT NULL DEFAULT 4.0 CHECK (default_take_profit_pct > 0),
  daily_spending_limit_usd NUMERIC(20, 4) NOT NULL DEFAULT 25000 CHECK (daily_spending_limit_usd > 0),
  require_smart_money_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  trailing_stop_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  trailing_stop_atr_mult NUMERIC(6, 2) NOT NULL DEFAULT 1.25 CHECK (trailing_stop_atr_mult >= 0.5 AND trailing_stop_atr_mult <= 4.0),
  break_even_trigger_r NUMERIC(6, 2) NOT NULL DEFAULT 1.0 CHECK (break_even_trigger_r >= 0.5 AND break_even_trigger_r <= 3.0),
  partial_take_profit_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  partial_take_profit_fraction NUMERIC(5, 2) NOT NULL DEFAULT 0.50 CHECK (partial_take_profit_fraction >= 0.10 AND partial_take_profit_fraction <= 0.75),
  partial_take_profit_r NUMERIC(6, 2) NOT NULL DEFAULT 1.2 CHECK (partial_take_profit_r >= 0.7 AND partial_take_profit_r <= 4.0),
  kill_switch_active BOOLEAN NOT NULL DEFAULT FALSE,
  kill_switch_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (network),
  CHECK (default_leverage <= max_leverage_cap),
  CHECK (target_notional_usd <= max_notional_usd)
);

CREATE TABLE IF NOT EXISTS market_snapshots (
  id BIGSERIAL PRIMARY KEY,
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  price NUMERIC(24, 8) NOT NULL,
  jupiter_price NUMERIC(24, 8),
  analytical_price NUMERIC(24, 8),
  price_divergence_pct NUMERIC(8, 4),
  borrow_rate_hourly_bps NUMERIC(10, 4),
  funding_rate_hourly_bps NUMERIC(10, 4),
  pool_liquidity_long_usd NUMERIC(24, 2),
  pool_liquidity_short_usd NUMERIC(24, 2),
  source TEXT NOT NULL,
  indicators JSONB NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_asset_ts ON market_snapshots (asset, captured_at DESC);

CREATE TABLE IF NOT EXISTS trading_decisions (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  action TEXT NOT NULL CHECK (action IN ('LONG', 'SHORT', 'HOLD', 'CLOSE')),
  confidence NUMERIC(5, 2) NOT NULL,
  engine_source TEXT NOT NULL,
  ai_model TEXT,
  deterministic_score NUMERIC(6, 2) NOT NULL,
  recommended_leverage NUMERIC(6, 2) NOT NULL CHECK (recommended_leverage >= 1 AND recommended_leverage <= 5),
  entry_price NUMERIC(24, 8) NOT NULL,
  stop_loss_price NUMERIC(24, 8),
  take_profit_price NUMERIC(24, 8),
  risk_approved BOOLEAN NOT NULL,
  risk_rejection_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  scope TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  idempotency_key TEXT UNIQUE NOT NULL REFERENCES idempotency_keys(key),
  decision_id TEXT,
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSING', 'CLOSED')),
  entry_price NUMERIC(24, 8) NOT NULL,
  mark_price NUMERIC(24, 8) NOT NULL,
  size_usd NUMERIC(24, 4) NOT NULL CHECK (size_usd > 0),
  collateral_usd NUMERIC(24, 4) NOT NULL CHECK (collateral_usd > 0),
  leverage NUMERIC(6, 2) NOT NULL CHECK (leverage >= 1 AND leverage <= 5),
  liquidation_price NUMERIC(24, 8) NOT NULL,
  stop_loss_price NUMERIC(24, 8) NOT NULL,
  take_profit_price NUMERIC(24, 8) NOT NULL,
  open_fee_usd NUMERIC(20, 6) NOT NULL DEFAULT 0,
  accumulated_borrow_fee_usd NUMERIC(20, 6) NOT NULL DEFAULT 0,
  unrealized_pnl_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  realized_pnl_usd NUMERIC(20, 4),
  position_pda TEXT NOT NULL,
  open_tx_signature TEXT,
  close_tx_signature TEXT,
  on_chain_verified BOOLEAN NOT NULL DEFAULT FALSE,
  lifecycle_state TEXT NOT NULL,
  close_reason TEXT,
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_positions_network_status ON positions (network, status);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  position_id TEXT REFERENCES positions(id),
  idempotency_key TEXT UNIQUE NOT NULL REFERENCES idempotency_keys(key),
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  order_type TEXT NOT NULL CHECK (order_type IN ('OPEN', 'INCREASE', 'DECREASE', 'CLOSE', 'TP', 'SL')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SIMULATED', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'CANCELLED', 'BLOCKED')),
  requested_size_usd NUMERIC(24, 4) NOT NULL,
  requested_leverage NUMERIC(6, 2) CHECK (requested_leverage IS NULL OR (requested_leverage >= 1 AND requested_leverage <= 5)),
  max_slippage_bps INTEGER,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS position_requests (
  id TEXT PRIMARY KEY,
  position_id TEXT NOT NULL REFERENCES positions(id),
  network TEXT NOT NULL REFERENCES network_configurations(network),
  request_type TEXT NOT NULL CHECK (request_type IN ('OPEN', 'INCREASE', 'DECREASE', 'CLOSE', 'TP', 'SL', 'CANCEL_TPSL')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SIMULATED', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'CANCELLED', 'BLOCKED')),
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  size_usd_delta NUMERIC(24, 4) NOT NULL,
  trigger_price_usd NUMERIC(24, 8),
  position_request_pubkey TEXT,
  tx_signature TEXT,
  idempotency_key TEXT UNIQUE NOT NULL,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transaction_records (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  order_id TEXT REFERENCES orders(id),
  position_id TEXT REFERENCES positions(id),
  signature TEXT,
  commitment TEXT NOT NULL DEFAULT 'finalized',
  simulation_ok BOOLEAN,
  simulation_logs JSONB,
  program_ids JSONB,
  status TEXT NOT NULL CHECK (status IN ('SIMULATED', 'SUBMITTED', 'CONFIRMED', 'FINALIZED', 'FAILED', 'BLOCKED')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS realized_pnl (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  position_id TEXT NOT NULL REFERENCES positions(id),
  asset TEXT NOT NULL,
  side TEXT NOT NULL,
  exit_price NUMERIC(24, 8) NOT NULL,
  gross_pnl_usd NUMERIC(24, 4) NOT NULL,
  total_fees_usd NUMERIC(20, 6) NOT NULL,
  net_pnl_usd NUMERIC(24, 4) NOT NULL,
  verified_on_chain BOOLEAN NOT NULL DEFAULT FALSE,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS capital_ledger (
  id BIGSERIAL PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  entry_type TEXT NOT NULL CHECK (entry_type IN ('DEPOSIT', 'LOCK', 'RELEASE', 'FEE', 'REALIZED_PNL', 'RESET')),
  amount_usd NUMERIC(24, 4) NOT NULL,
  balance_after_usd NUMERIC(24, 4) NOT NULL,
  reference_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS compounding_history (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  position_id TEXT NOT NULL REFERENCES positions(id),
  realized_pnl_usd NUMERIC(24, 4) NOT NULL CHECK (realized_pnl_usd > 0),
  reinvest_pct NUMERIC(5, 2) NOT NULL,
  reinvested_usd NUMERIC(24, 4) NOT NULL,
  reserved_usd NUMERIC(24, 4) NOT NULL,
  capital_before_usd NUMERIC(24, 4) NOT NULL,
  capital_after_usd NUMERIC(24, 4) NOT NULL,
  verified_realized_only BOOLEAN NOT NULL DEFAULT TRUE CHECK (verified_realized_only = TRUE),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq BIGINT PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  network TEXT REFERENCES network_configurations(network),
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  asset TEXT,
  message TEXT NOT NULL,
  data JSONB,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent accidental deletion or modification of immutable audit chain entries
CREATE OR REPLACE FUNCTION prevent_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events table is append-only; mutations are prohibited';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_events_immutable ON audit_events;
CREATE TRIGGER trg_audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('DISCORD', 'TELEGRAM')),
  event_key TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SENT', 'FAILED', 'SKIPPED')),
  http_status INTEGER,
  latency_ms INTEGER,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  network TEXT NOT NULL REFERENCES network_configurations(network),
  lifecycle_state TEXT NOT NULL,
  tick_count BIGINT NOT NULL,
  restart_count INTEGER NOT NULL DEFAULT 0,
  rpc_healthy BOOLEAN NOT NULL DEFAULT FALSE,
  rpc_latency_ms INTEGER,
  last_error TEXT,
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS release_gates (
  id INTEGER PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PLANNED', 'IMPLEMENTED', 'INTEGRATED', 'TESTED', 'VERIFIED', 'BLOCKED')),
  evidence TEXT NOT NULL,
  verified_at TIMESTAMPTZ,
  blocks_mainnet BOOLEAN NOT NULL DEFAULT TRUE
);
