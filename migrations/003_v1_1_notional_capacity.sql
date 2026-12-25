-- GODS PERPS AI V1.1 — Safe Forward Migration (003_v1_1_notional_capacity.sql)
-- Non-destructive addition of configurable $5,000 target/max notional capacity
-- and automated trailing stop / break-even / partial take-profit parameters.

ALTER TABLE risk_configurations
  ADD COLUMN IF NOT EXISTS target_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000,
  ADD COLUMN IF NOT EXISTS max_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000,
  ADD COLUMN IF NOT EXISTS trailing_stop_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS trailing_stop_atr_mult NUMERIC(6, 2) NOT NULL DEFAULT 1.25,
  ADD COLUMN IF NOT EXISTS break_even_trigger_r NUMERIC(6, 2) NOT NULL DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS partial_take_profit_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS partial_take_profit_fraction NUMERIC(5, 2) NOT NULL DEFAULT 0.50,
  ADD COLUMN IF NOT EXISTS partial_take_profit_r NUMERIC(6, 2) NOT NULL DEFAULT 1.2;

ALTER TABLE risk_configurations
  ALTER COLUMN target_notional_usd SET DEFAULT 5000,
  ALTER COLUMN max_notional_usd SET DEFAULT 5000;

UPDATE risk_configurations
SET
  max_notional_usd = LEAST(GREATEST(max_notional_usd, 50), 5000),
  target_notional_usd = LEAST(GREATEST(target_notional_usd, 50), LEAST(GREATEST(max_notional_usd, 50), 5000)),
  updated_at = NOW()
WHERE
  max_notional_usd < 50 OR max_notional_usd > 5000
  OR target_notional_usd < 50 OR target_notional_usd > max_notional_usd;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_risk_cfg_notional_ceiling_5000'
  ) THEN
    ALTER TABLE risk_configurations
      ADD CONSTRAINT chk_risk_cfg_notional_ceiling_5000
      CHECK (max_notional_usd >= 50 AND max_notional_usd <= 5000 AND target_notional_usd >= 50 AND target_notional_usd <= max_notional_usd);
  END IF;
END
$$;
