-- GODS PERPS AI V1.0 — Safe Forward Migration (002_v1_risk_consistency.sql)
-- Non-destructive, idempotent alignment of existing PostgreSQL deployments to V1.0 safety defaults.
-- NEVER drops tables, truncates data, or deletes historical trading/audit records.

-- 1. Add missing V1.0 risk configuration columns (safe on existing tables)
ALTER TABLE risk_configurations
  ADD COLUMN IF NOT EXISTS risk_per_trade_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.25,
  ADD COLUMN IF NOT EXISTS max_aggregate_open_risk_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.50,
  ADD COLUMN IF NOT EXISTS maintenance_margin_ratio NUMERIC(6, 5) NOT NULL DEFAULT 0.005,
  ADD COLUMN IF NOT EXISTS default_stop_loss_pct NUMERIC(6, 2) NOT NULL DEFAULT 2.0,
  ADD COLUMN IF NOT EXISTS default_take_profit_pct NUMERIC(6, 2) NOT NULL DEFAULT 4.0,
  ADD COLUMN IF NOT EXISTS daily_spending_limit_usd NUMERIC(20, 4) NOT NULL DEFAULT 25000,
  ADD COLUMN IF NOT EXISTS require_smart_money_confirmation BOOLEAN NOT NULL DEFAULT FALSE;

-- 2. Synchronize column defaults with V1.0 application defaults
ALTER TABLE risk_configurations
  ALTER COLUMN risk_per_trade_pct SET DEFAULT 0.25,
  ALTER COLUMN max_aggregate_open_risk_pct SET DEFAULT 0.50,
  ALTER COLUMN maintenance_margin_ratio SET DEFAULT 0.005,
  ALTER COLUMN default_leverage SET DEFAULT 2,
  ALTER COLUMN max_leverage_cap SET DEFAULT 5,
  ALTER COLUMN max_account_drawdown_pct SET DEFAULT 5,
  ALTER COLUMN max_daily_loss_pct SET DEFAULT 1.5,
  ALTER COLUMN max_position_exposure_pct SET DEFAULT 10,
  ALTER COLUMN max_open_positions SET DEFAULT 1,
  ALTER COLUMN max_consecutive_losses SET DEFAULT 2,
  ALTER COLUMN min_confidence_score SET DEFAULT 75,
  ALTER COLUMN min_liquidation_distance_pct SET DEFAULT 15,
  ALTER COLUMN max_slippage_bps SET DEFAULT 20,
  ALTER COLUMN reinvest_realized_profit_pct SET DEFAULT 0,
  ALTER COLUMN experimental_x250_enabled SET DEFAULT FALSE,
  ALTER COLUMN default_stop_loss_pct SET DEFAULT 2.0,
  ALTER COLUMN default_take_profit_pct SET DEFAULT 4.0,
  ALTER COLUMN daily_spending_limit_usd SET DEFAULT 25000,
  ALTER COLUMN require_smart_money_confirmation SET DEFAULT FALSE;

-- 3. Safely clamp unsafe existing risk_configurations rows without destroying records
UPDATE risk_configurations
SET
  experimental_x250_enabled = FALSE,
  max_leverage_cap = LEAST(GREATEST(max_leverage_cap, 1), 5),
  default_leverage = LEAST(GREATEST(default_leverage, 1), LEAST(GREATEST(max_leverage_cap, 1), 5)),
  risk_per_trade_pct = LEAST(GREATEST(risk_per_trade_pct, 0.05), 1.0),
  max_aggregate_open_risk_pct = LEAST(GREATEST(max_aggregate_open_risk_pct, LEAST(GREATEST(risk_per_trade_pct, 0.05), 1.0)), 2.0),
  maintenance_margin_ratio = LEAST(GREATEST(maintenance_margin_ratio, 0.001), 0.05),
  min_liquidation_distance_pct = GREATEST(min_liquidation_distance_pct, 15),
  max_slippage_bps = LEAST(GREATEST(max_slippage_bps, 1), 20),
  updated_at = NOW()
WHERE
  experimental_x250_enabled IS DISTINCT FROM FALSE
  OR max_leverage_cap < 1 OR max_leverage_cap > 5
  OR default_leverage < 1 OR default_leverage > 5
  OR default_leverage > max_leverage_cap
  OR risk_per_trade_pct <= 0 OR risk_per_trade_pct > 1.0
  OR max_aggregate_open_risk_pct <= 0 OR max_aggregate_open_risk_pct > 2.0
  OR maintenance_margin_ratio <= 0 OR maintenance_margin_ratio > 0.05
  OR min_liquidation_distance_pct < 15
  OR max_slippage_bps <= 0 OR max_slippage_bps > 20;

-- 4. Keep MAINNET locked (never alters PAPER or DEVNET historical trading rows)
UPDATE network_configurations
SET execution_enabled = FALSE, mainnet_lock = TRUE, updated_at = NOW()
WHERE network = 'MAINNET' AND (execution_enabled = TRUE OR mainnet_lock IS DISTINCT FROM TRUE);

-- 5. Enforce universal 1x-5x leverage & V1.0 safety CHECK constraints idempotently.
-- Historical tables use NOT VALID so existing production records are preserved while
-- every new INSERT/UPDATE is strictly enforced by PostgreSQL.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_x250_disabled'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_x250_disabled CHECK (experimental_x250_enabled = FALSE);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_max_leverage_5x'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_max_leverage_5x CHECK (max_leverage_cap >= 1 AND max_leverage_cap <= 5);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_default_leverage_5x'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_default_leverage_5x CHECK (default_leverage >= 1 AND default_leverage <= 5 AND default_leverage <= max_leverage_cap);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_min_liq_15'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_min_liq_15 CHECK (min_liquidation_distance_pct >= 15);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_max_slippage_20'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_max_slippage_20 CHECK (max_slippage_bps > 0 AND max_slippage_bps <= 20);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_positions_leverage_1_5'
  ) THEN
    ALTER TABLE positions
      ADD CONSTRAINT chk_positions_leverage_1_5 CHECK (leverage >= 1 AND leverage <= 5) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_orders_requested_leverage_1_5'
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT chk_orders_requested_leverage_1_5 CHECK (requested_leverage IS NULL OR (requested_leverage >= 1 AND requested_leverage <= 5)) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_decisions_recommended_leverage_1_5'
  ) THEN
    ALTER TABLE trading_decisions
      ADD CONSTRAINT chk_decisions_recommended_leverage_1_5 CHECK (recommended_leverage >= 1 AND recommended_leverage <= 5) NOT VALID;
  END IF;
END
$$;
