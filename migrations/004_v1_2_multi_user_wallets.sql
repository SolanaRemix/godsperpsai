-- GODS PERPS AI V1.2 — Safe Forward Migration (004_v1_2_multi_user_wallets.sql)
-- Non-destructive multi-user embedded Smart Wallet schema with strict per-user tenant isolation.
-- ZERO plaintext private keys or seed phrases are ever stored in PostgreSQL.

-- 1. user_wallets: One isolated embedded MPC/smart wallet per (user_id, network)
CREATE TABLE IF NOT EXISTS user_wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  provider TEXT NOT NULL CHECK (provider IN ('TURNKEY', 'PRIVY', 'PAPER_SIMULATED')),
  provider_sub_org_id TEXT NOT NULL,
  provider_wallet_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  simulated BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'RECOVERING', 'REVOKED')),
  sol_balance NUMERIC(24, 9) NOT NULL DEFAULT 0 CHECK (sol_balance >= 0),
  usdc_balance NUMERIC(24, 6) NOT NULL DEFAULT 0 CHECK (usdc_balance >= 0),
  usdt_balance NUMERIC(24, 6) NOT NULL DEFAULT 0 CHECK (usdt_balance >= 0),
  wbtc_balance NUMERIC(24, 8) NOT NULL DEFAULT 0 CHECK (wbtc_balance >= 0),
  weth_balance NUMERIC(24, 8) NOT NULL DEFAULT 0 CHECK (weth_balance >= 0),
  locked_collateral_usd NUMERIC(20, 4) NOT NULL DEFAULT 0 CHECK (locked_collateral_usd >= 0),
  min_sol_gas_reserve NUMERIC(16, 9) NOT NULL DEFAULT 0.05 CHECK (min_sol_gas_reserve >= 0.01),
  auto_reinvest_profits BOOLEAN NOT NULL DEFAULT FALSE,
  autopilot_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  direction_mode TEXT NOT NULL DEFAULT 'BOTH' CHECK (direction_mode IN ('LONG', 'SHORT', 'BOTH')),
  last_synced_at TIMESTAMPTZ,
  last_sync_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_wallets_user_network UNIQUE (user_id, network),
  CONSTRAINT uq_user_wallets_network_pubkey UNIQUE (network, public_key),
  CONSTRAINT chk_user_wallets_paper_only_sim CHECK (
    (network = 'PAPER' AND simulated = TRUE AND provider = 'PAPER_SIMULATED')
    OR (network IN ('DEVNET', 'MAINNET') AND simulated = FALSE AND provider IN ('TURNKEY', 'PRIVY'))
  )
);
CREATE INDEX IF NOT EXISTS idx_user_wallets_user_id ON user_wallets (user_id);

-- 2. wallet_networks: Per-wallet cluster identity & executable verification record
CREATE TABLE IF NOT EXISTS wallet_networks (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  rpc_endpoint_masked TEXT NOT NULL,
  genesis_hash_verified TEXT,
  jupiter_perps_executable BOOLEAN,
  mainnet_locked BOOLEAN NOT NULL DEFAULT TRUE,
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallet_networks_wallet UNIQUE (wallet_id)
);
CREATE INDEX IF NOT EXISTS idx_wallet_networks_user_id ON wallet_networks (user_id);

-- 3. wallet_permissions: Per-wallet delegated AI signing policy (hard-capped to V1.1 ceilings)
CREATE TABLE IF NOT EXISTS wallet_permissions (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  provider_policy_id TEXT,
  allowed_actions JSONB NOT NULL,
  prohibited_actions JSONB NOT NULL,
  allowed_program_ids JSONB NOT NULL,
  max_leverage NUMERIC(5, 2) NOT NULL DEFAULT 5 CHECK (max_leverage >= 1 AND max_leverage <= 5),
  target_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000 CHECK (target_notional_usd >= 50 AND target_notional_usd <= 5000),
  max_notional_usd NUMERIC(20, 4) NOT NULL DEFAULT 5000 CHECK (max_notional_usd >= 50 AND max_notional_usd <= 5000),
  risk_per_trade_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.25 CHECK (risk_per_trade_pct > 0 AND risk_per_trade_pct <= 1.0),
  max_aggregate_open_risk_pct NUMERIC(6, 4) NOT NULL DEFAULT 0.50 CHECK (max_aggregate_open_risk_pct > 0 AND max_aggregate_open_risk_pct <= 2.0),
  max_daily_loss_pct NUMERIC(6, 3) NOT NULL DEFAULT 1.5 CHECK (max_daily_loss_pct > 0 AND max_daily_loss_pct <= 50),
  max_drawdown_pct NUMERIC(6, 3) NOT NULL DEFAULT 5.0 CHECK (max_drawdown_pct > 0 AND max_drawdown_pct <= 80),
  daily_tx_limit INTEGER NOT NULL DEFAULT 25 CHECK (daily_tx_limit >= 1 AND daily_tx_limit <= 500),
  daily_notional_limit_usd NUMERIC(20, 4) NOT NULL DEFAULT 25000 CHECK (daily_notional_limit_usd >= 100),
  min_sol_gas_reserve NUMERIC(16, 9) NOT NULL DEFAULT 0.05 CHECK (min_sol_gas_reserve >= 0.01),
  auto_reinvest_profits BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallet_permissions_wallet UNIQUE (wallet_id)
);
CREATE INDEX IF NOT EXISTS idx_wallet_permissions_user_id ON wallet_permissions (user_id);

-- 4. wallet_sessions: Time-bounded, revocable delegated Autopilot sessions
CREATE TABLE IF NOT EXISTS wallet_sessions (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  provider_session_ref TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED', 'EXPIRED')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  tx_count_used INTEGER NOT NULL DEFAULT 0 CHECK (tx_count_used >= 0),
  notional_used_usd NUMERIC(20, 4) NOT NULL DEFAULT 0 CHECK (notional_used_usd >= 0),
  day_key TEXT NOT NULL,
  policy_snapshot JSONB NOT NULL,
  CONSTRAINT chk_wallet_sessions_expiry CHECK (expires_at > granted_at)
);
CREATE INDEX IF NOT EXISTS idx_wallet_sessions_wallet_status ON wallet_sessions (wallet_id, status);
CREATE INDEX IF NOT EXISTS idx_wallet_sessions_user_id ON wallet_sessions (user_id);

-- 5. wallet_deposits: Finalized on-chain deposit verification ledger with duplicate protection
CREATE TABLE IF NOT EXISTS wallet_deposits (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  tx_signature TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'USDC', 'USDT', 'WBTC', 'WETH')),
  mint TEXT NOT NULL,
  decimals INTEGER NOT NULL CHECK (decimals >= 0 AND decimals <= 18),
  amount NUMERIC(28, 9) NOT NULL CHECK (amount > 0),
  usd_value_at_credit NUMERIC(20, 4) NOT NULL CHECK (usd_value_at_credit >= 0),
  confirmation_status TEXT NOT NULL CHECK (confirmation_status IN ('FINALIZED', 'PAPER_SIMULATED', 'REJECTED')),
  slot BIGINT,
  from_address TEXT,
  to_address TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallet_deposits_network_sig UNIQUE (network, tx_signature)
);
CREATE INDEX IF NOT EXISTS idx_wallet_deposits_user_wallet ON wallet_deposits (user_id, wallet_id);

-- 6. wallet_withdrawals: User-reauthenticated withdrawal ledger with idempotency protection
CREATE TABLE IF NOT EXISTS wallet_withdrawals (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  recipient_address TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'USDC', 'USDT', 'WBTC', 'WETH')),
  mint TEXT NOT NULL,
  amount NUMERIC(28, 9) NOT NULL CHECK (amount > 0),
  estimated_network_fee_sol NUMERIC(16, 9) NOT NULL DEFAULT 0 CHECK (estimated_network_fee_sol >= 0),
  status TEXT NOT NULL CHECK (status IN ('PREVIEW', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'BLOCKED')),
  tx_signature TEXT,
  error TEXT,
  user_reauthenticated_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallet_withdrawals_user_idem UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_wallet_withdrawals_user_wallet ON wallet_withdrawals (user_id, wallet_id);

-- 7. wallet_transactions: Unified per-user wallet transaction journal
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  tx_type TEXT NOT NULL CHECK (tx_type IN ('DEPOSIT', 'WITHDRAWAL', 'TRADE_OPEN', 'TRADE_CLOSE', 'SWAP', 'TPSL', 'GAS_FEE')),
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'BLOCKED', 'SIMULATED')),
  tx_signature TEXT,
  asset TEXT NOT NULL,
  amount NUMERIC(28, 9) NOT NULL DEFAULT 0,
  usd_value NUMERIC(20, 4) NOT NULL DEFAULT 0,
  network_fee_sol NUMERIC(16, 9) NOT NULL DEFAULT 0 CHECK (network_fee_sol >= 0),
  program_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key TEXT NOT NULL,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_wallet_transactions_wallet_idem UNIQUE (wallet_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_wallet ON wallet_transactions (user_id, wallet_id);

-- 8. wallet_fee_ledger: Append-only transparent fee accounting (zero undisclosed platform fees)
CREATE TABLE IF NOT EXISTS wallet_fee_ledger (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  fee_type TEXT NOT NULL CHECK (fee_type IN ('TRADING_OPEN', 'TRADING_CLOSE', 'BORROW', 'NETWORK_GAS', 'PRIORITY_FEE', 'RENT', 'SWAP_ROUTE')),
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'USDC', 'USDT', 'WBTC', 'WETH')),
  amount NUMERIC(28, 9) NOT NULL CHECK (amount >= 0),
  usd_value NUMERIC(20, 4) NOT NULL CHECK (usd_value >= 0),
  platform_fee_usd NUMERIC(20, 4) NOT NULL DEFAULT 0 CHECK (platform_fee_usd = 0),
  tx_signature TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wallet_fee_ledger_user_wallet ON wallet_fee_ledger (user_id, wallet_id);

-- 9. wallet_profit_ledger: Append-only per-user realized PnL attribution
CREATE TABLE IF NOT EXISTS wallet_profit_ledger (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  position_id TEXT NOT NULL,
  asset TEXT NOT NULL CHECK (asset IN ('SOL', 'BTC', 'ETH')),
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  gross_pnl_usd NUMERIC(20, 4) NOT NULL,
  trading_fees_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  borrow_fees_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  network_fees_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  net_profit_usd NUMERIC(20, 4) NOT NULL,
  reinvested BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wallet_profit_ledger_user_wallet ON wallet_profit_ledger (user_id, wallet_id);

-- 10. wallet_recovery_events: Audited MPC wallet recovery requests
CREATE TABLE IF NOT EXISTS wallet_recovery_events (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  provider TEXT NOT NULL CHECK (provider IN ('TURNKEY', 'PRIVY', 'PAPER_SIMULATED')),
  provider_activity_id TEXT,
  recovery_method TEXT NOT NULL CHECK (recovery_method IN ('TURNKEY_ROOT_QUORUM_EMAIL', 'PRIVY_RECOVERY', 'PAPER_RESET')),
  status TEXT NOT NULL CHECK (status IN ('INITIATED', 'COMPLETED', 'BLOCKED', 'FAILED')),
  reason TEXT NOT NULL,
  sessions_revoked_count INTEGER NOT NULL DEFAULT 0 CHECK (sessions_revoked_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wallet_recovery_events_user_wallet ON wallet_recovery_events (user_id, wallet_id);

-- 11. wallet_audit_events: Append-only SHA-256 hash-chained wallet security & signing log
CREATE TABLE IF NOT EXISTS wallet_audit_events (
  seq BIGINT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  wallet_id TEXT REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('INFO', 'WARN', 'RISK', 'CRITICAL', 'BLOCKED')),
  message TEXT NOT NULL,
  data JSONB,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wallet_audit_events_user ON wallet_audit_events (user_id, created_at DESC);

-- Append-only immutability enforcement for ledgers and wallet audit chain
CREATE OR REPLACE FUNCTION prevent_wallet_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Wallet ledger and audit records are strictly append-only (table: %)', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_wallet_fee_ledger_no_update ON wallet_fee_ledger;
CREATE TRIGGER trg_wallet_fee_ledger_no_update
  BEFORE UPDATE OR DELETE ON wallet_fee_ledger
  FOR EACH ROW EXECUTE FUNCTION prevent_wallet_ledger_mutation();

DROP TRIGGER IF EXISTS trg_wallet_profit_ledger_no_update ON wallet_profit_ledger;
CREATE TRIGGER trg_wallet_profit_ledger_no_update
  BEFORE UPDATE OR DELETE ON wallet_profit_ledger
  FOR EACH ROW EXECUTE FUNCTION prevent_wallet_ledger_mutation();

DROP TRIGGER IF EXISTS trg_wallet_audit_events_no_update ON wallet_audit_events;
CREATE TRIGGER trg_wallet_audit_events_no_update
  BEFORE UPDATE OR DELETE ON wallet_audit_events
  FOR EACH ROW EXECUTE FUNCTION prevent_wallet_ledger_mutation();
