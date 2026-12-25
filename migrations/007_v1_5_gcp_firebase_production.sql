-- GODS PERPS AI V1.5 — Google Cloud + Firebase Production Forward Migration
-- File: migrations/007_v1_5_gcp_firebase_production.sql
-- Strictly additive & non-destructive: preserves all existing rows, wallets, ledger entries, and audit history.
-- Adds:
--   1. Firebase Auth UID linkage, suspension status, and custom claims on users.
--   2. Double-entry financial ledger (ledger_journal_entries + ledger_journal_lines) with balanced debit=credit checks.
--   3. Distributed Cloud Run worker locks (worker_execution_locks) to prevent duplicate order execution.
--   4. Financial reconciliations (financial_reconciliations) and checksummed Cloud Storage backup metadata (backup_snapshots).
--   5. Row-Level Security (RLS) tenant isolation policies keyed on app.current_user_id / app.current_role.

-- 1. Extend users for Firebase Auth UID & suspension controls
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS firebase_uid TEXT,
  ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT,
  ADD COLUMN IF NOT EXISTS custom_claims JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_firebase_uid
  ON users (firebase_uid)
  WHERE firebase_uid IS NOT NULL;

-- 2. Double-entry financial journal header
CREATE TABLE IF NOT EXISTS ledger_journal_entries (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  entry_type TEXT NOT NULL CHECK (
    entry_type IN (
      'DEPOSIT',
      'WITHDRAWAL',
      'COLLATERAL_LOCK',
      'COLLATERAL_RELEASE',
      'REALIZED_PNL',
      'TRADING_FEE',
      'FUNDING_BORROW_FEE',
      'SOL_GAS_RESERVE',
      'PROFIT_DISTRIBUTION',
      'RECONCILIATION_ADJUSTMENT'
    )
  ),
  reference_id TEXT,
  description TEXT NOT NULL,
  total_debit_usd NUMERIC(20, 6) NOT NULL CHECK (total_debit_usd > 0),
  total_credit_usd NUMERIC(20, 6) NOT NULL CHECK (total_credit_usd > 0),
  balanced_verified BOOLEAN NOT NULL DEFAULT TRUE CHECK (total_debit_usd = total_credit_usd),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_journal_user_net_time
  ON ledger_journal_entries (user_id, network, created_at DESC);

-- 3. Double-entry financial journal lines
CREATE TABLE IF NOT EXISTS ledger_journal_lines (
  id BIGSERIAL PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES ledger_journal_entries(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  account_code TEXT NOT NULL,
  debit_usd NUMERIC(20, 6) NOT NULL DEFAULT 0 CHECK (debit_usd >= 0),
  credit_usd NUMERIC(20, 6) NOT NULL DEFAULT 0 CHECK (credit_usd >= 0),
  asset_symbol TEXT NOT NULL DEFAULT 'USD',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_ledger_line_single_sided CHECK (
    (debit_usd > 0 AND credit_usd = 0) OR (credit_usd > 0 AND debit_usd = 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_ledger_lines_entry
  ON ledger_journal_lines (entry_id);

CREATE INDEX IF NOT EXISTS idx_ledger_lines_user_account
  ON ledger_journal_lines (user_id, account_code);

-- 4. Distributed Cloud Run / Cloud Scheduler worker locks (prevents duplicate execution)
CREATE TABLE IF NOT EXISTS worker_execution_locks (
  lock_key TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL,
  worker_role TEXT NOT NULL CHECK (
    worker_role IN ('ALL', 'API_SERVICE', 'MARKET_WORKER', 'EXECUTION_WORKER', 'RECONCILIATION_WORKER')
  ),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_worker_locks_expires
  ON worker_execution_locks (expires_at);

-- 5. Financial reconciliation audit table
CREATE TABLE IF NOT EXISTS financial_reconciliations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('PAPER', 'DEVNET', 'MAINNET')),
  ledger_balance_usd NUMERIC(20, 6) NOT NULL,
  wallet_balance_usd NUMERIC(20, 6) NOT NULL,
  discrepancy_usd NUMERIC(20, 6) NOT NULL,
  double_entry_balanced BOOLEAN NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('MATCHED', 'DISCREPANCY_DETECTED', 'FAILED')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fin_recon_user_net
  ON financial_reconciliations (user_id, network, reconciled_at DESC);

-- 6. Protected Cloud Storage backup snapshot manifest
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id TEXT PRIMARY KEY,
  storage_uri TEXT,
  checksum_sha256 TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 7,
  row_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL CHECK (status IN ('VERIFIED', 'UPLOADED', 'FAILED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Row-Level Security (RLS) for strict multi-tenant financial isolation
-- Backend sets SET LOCAL app.current_user_id and app.current_role inside each transaction.
ALTER TABLE user_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_journal_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE financial_reconciliations ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_wallets' AND policyname = 'rls_user_wallets_tenant'
  ) THEN
    CREATE POLICY rls_user_wallets_tenant ON user_wallets
      USING (
        current_setting('app.current_role', true) IN ('OWNER', 'ADMIN', 'SYSTEM')
        OR user_id = current_setting('app.current_user_id', true)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ledger_journal_entries' AND policyname = 'rls_ledger_entries_tenant'
  ) THEN
    CREATE POLICY rls_ledger_entries_tenant ON ledger_journal_entries
      USING (
        current_setting('app.current_role', true) IN ('OWNER', 'ADMIN', 'SYSTEM')
        OR user_id = current_setting('app.current_user_id', true)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ledger_journal_lines' AND policyname = 'rls_ledger_lines_tenant'
  ) THEN
    CREATE POLICY rls_ledger_lines_tenant ON ledger_journal_lines
      USING (
        current_setting('app.current_role', true) IN ('OWNER', 'ADMIN', 'SYSTEM')
        OR user_id = current_setting('app.current_user_id', true)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'automation_sessions' AND policyname = 'rls_automation_sessions_tenant'
  ) THEN
    CREATE POLICY rls_automation_sessions_tenant ON automation_sessions
      USING (
        current_setting('app.current_role', true) IN ('OWNER', 'ADMIN', 'SYSTEM')
        OR user_id = current_setting('app.current_user_id', true)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'financial_reconciliations' AND policyname = 'rls_fin_recon_tenant'
  ) THEN
    CREATE POLICY rls_fin_recon_tenant ON financial_reconciliations
      USING (
        current_setting('app.current_role', true) IN ('OWNER', 'ADMIN', 'SYSTEM')
        OR user_id = current_setting('app.current_user_id', true)
      );
  END IF;
END $$;

COMMENT ON TABLE ledger_journal_entries IS
  'V1.5 authoritative double-entry financial ledger header with idempotency key and debit=credit balance check.';
COMMENT ON TABLE worker_execution_locks IS
  'V1.5 distributed lock table preventing duplicate Cloud Run workers from executing the same order or tick.';
