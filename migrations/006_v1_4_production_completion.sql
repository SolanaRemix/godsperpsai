-- GODS PERPS AI V1.4 — Safe Forward Migration (006_v1_4_production_completion.sql)
-- Strictly additive non-destructive schema evolution; preserves all existing records.
-- Raises maximum permitted target notional ceiling to $10,000 while keeping 1x-5x leverage & X250=FALSE.
-- Adds user email/verification/token-revocation fields and durable 1/4/8/24h automation_sessions table.

-- 1. Extend users table for V1.4 account security & session revocation
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_lower
  ON users (LOWER(email))
  WHERE email IS NOT NULL;

-- 2. Upgrade risk_configurations target/max notional ceiling to $10,000 (keep 1x-5x leverage & X250=FALSE)
ALTER TABLE risk_configurations
  DROP CONSTRAINT IF EXISTS chk_risk_cfg_notional_ceiling_5000,
  DROP CONSTRAINT IF EXISTS chk_risk_notional_bounds,
  DROP CONSTRAINT IF EXISTS chk_risk_target_notional_cap,
  DROP CONSTRAINT IF EXISTS chk_risk_max_notional_cap;

ALTER TABLE risk_configurations
  ALTER COLUMN target_notional_usd SET DEFAULT 10000,
  ALTER COLUMN max_notional_usd SET DEFAULT 10000;

ALTER TABLE risk_configurations
  ADD CONSTRAINT chk_risk_notional_bounds
    CHECK (target_notional_usd >= 50 AND target_notional_usd <= max_notional_usd AND max_notional_usd <= 10000) NOT VALID;

-- 3. Upgrade user_wallets allocated_trading_capital_usd ceiling to $10,000
ALTER TABLE user_wallets
  DROP CONSTRAINT IF EXISTS chk_user_wallets_allocated_cap;

ALTER TABLE user_wallets
  ADD CONSTRAINT chk_user_wallets_allocated_cap
    CHECK (allocated_trading_capital_usd >= 0 AND allocated_trading_capital_usd <= 10000);

-- 4. Durable user-selectable 1h / 4h / 8h / 24h automation sessions
CREATE TABLE IF NOT EXISTS automation_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  duration_hours INTEGER NOT NULL CHECK (duration_hours IN (1, 4, 8, 24)),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'EXPIRED', 'STOPPED')),
  direction_mode TEXT NOT NULL CHECK (direction_mode IN ('LONG', 'SHORT', 'BOTH')),
  expiration_policy TEXT NOT NULL CHECK (expiration_policy IN ('CLOSE_AT_EXPIRATION', 'STOP_NEW_ENTRIES_MANAGE_OPEN')),
  max_notional_usd NUMERIC(20, 4) NOT NULL CHECK (max_notional_usd >= 50 AND max_notional_usd <= 10000),
  max_leverage NUMERIC(6, 2) NOT NULL CHECK (max_leverage >= 1 AND max_leverage <= 5),
  session_pnl_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  trade_count INTEGER NOT NULL DEFAULT 0,
  open_entries_blocked_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_automation_sessions_user_net
  ON automation_sessions (user_id, network, status);

COMMENT ON TABLE automation_sessions IS
  'V1.4 user-selectable 1h/4h/8h/24h automation sessions with explicit expiration policies and $10,000 / 5x hard ceilings.';
