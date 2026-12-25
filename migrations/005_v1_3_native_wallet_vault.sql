-- GODS PERPS AI V1.3 — Safe Forward Migration (005_v1_3_native_wallet_vault.sql)
-- Non-destructive native self-hosted Solana Smart Wallet AES-256-GCM vault upgrade.
-- Strictly additive forward schema evolution; preserves all existing records.
-- ZERO plaintext private keys or seed phrases are ever stored in PostgreSQL.

-- 1. Extend user_wallets for Native Self-Hosted Dual-Keypair Vault & Explicit Capital Allocation
ALTER TABLE user_wallets
  ADD COLUMN IF NOT EXISTS trading_authority_public_key TEXT,
  ADD COLUMN IF NOT EXISTS allocated_trading_capital_usd NUMERIC(20, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS encryption_version INTEGER NOT NULL DEFAULT 1;

-- Backfill non-null defaults safely on any pre-existing records
UPDATE user_wallets
SET trading_authority_public_key = public_key
WHERE trading_authority_public_key IS NULL;

-- Safely update provider and live-network check constraints to enforce NATIVE & PAPER_SIMULATED
ALTER TABLE user_wallets DROP CONSTRAINT IF EXISTS user_wallets_provider_check;
ALTER TABLE user_wallets DROP CONSTRAINT IF EXISTS chk_user_wallets_paper_only_sim;
ALTER TABLE user_wallets DROP CONSTRAINT IF EXISTS chk_user_wallets_allocated_cap;
ALTER TABLE user_wallets DROP CONSTRAINT IF EXISTS chk_user_wallets_enc_version;

ALTER TABLE user_wallets
  ADD CONSTRAINT user_wallets_provider_check
    CHECK (provider IN ('NATIVE', 'PAPER_SIMULATED', 'TURNKEY', 'PRIVY')),
  ADD CONSTRAINT chk_user_wallets_paper_only_sim
    CHECK (
      (network = 'PAPER' AND simulated = TRUE AND provider = 'PAPER_SIMULATED')
      OR (network IN ('DEVNET', 'MAINNET') AND simulated = FALSE AND provider IN ('NATIVE', 'TURNKEY', 'PRIVY'))
    ),
  ADD CONSTRAINT chk_user_wallets_allocated_cap
    CHECK (allocated_trading_capital_usd >= 0 AND allocated_trading_capital_usd <= 5000),
  ADD CONSTRAINT chk_user_wallets_enc_version
    CHECK (encryption_version >= 1 AND encryption_version <= 1000);

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_wallets_network_trading_auth
  ON user_wallets (network, trading_authority_public_key)
  WHERE trading_authority_public_key IS NOT NULL;

-- 2. wallet_encrypted_keys: Server-only AES-256-GCM authenticated ciphertext storage
-- Stores per-wallet HKDF-SHA256 salt, unique 12-byte nonce, 16-byte GCM auth tag, AAD hash, and ciphertext.
-- NEVER queried by or returned to frontend API responses, AI models, or logs.
CREATE TABLE IF NOT EXISTS wallet_encrypted_keys (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES user_wallets (id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL,
  network TEXT NOT NULL CHECK (network IN ('DEVNET', 'MAINNET')),
  key_role TEXT NOT NULL CHECK (key_role IN ('PRIMARY_OWNER', 'TRADING_AUTHORITY')),
  public_key TEXT NOT NULL,
  algorithm TEXT NOT NULL DEFAULT 'AES-256-GCM' CHECK (algorithm = 'AES-256-GCM'),
  kdf TEXT NOT NULL DEFAULT 'HKDF-SHA256' CHECK (kdf = 'HKDF-SHA256'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  key_id TEXT NOT NULL,
  salt_b64 TEXT NOT NULL,
  nonce_b64 TEXT NOT NULL,
  auth_tag_b64 TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  aad_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  rotated_at TIMESTAMPTZ,
  CONSTRAINT uq_wallet_encrypted_keys_wallet_role UNIQUE (wallet_id, key_role),
  CONSTRAINT uq_wallet_encrypted_keys_network_pubkey UNIQUE (network, public_key)
);

CREATE INDEX IF NOT EXISTS idx_wallet_encrypted_keys_user_id ON wallet_encrypted_keys (user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_encrypted_keys_wallet_id ON wallet_encrypted_keys (wallet_id);

-- 3. Extend wallet_recovery_events for native vault passphrase backup, restoration, and key rotation
ALTER TABLE wallet_recovery_events DROP CONSTRAINT IF EXISTS wallet_recovery_events_provider_check;
ALTER TABLE wallet_recovery_events DROP CONSTRAINT IF EXISTS wallet_recovery_events_recovery_method_check;

ALTER TABLE wallet_recovery_events
  ADD CONSTRAINT wallet_recovery_events_provider_check
    CHECK (provider IN ('NATIVE', 'PAPER_SIMULATED', 'TURNKEY', 'PRIVY')),
  ADD CONSTRAINT wallet_recovery_events_recovery_method_check
    CHECK (
      recovery_method IN (
        'NATIVE_VAULT_PASSPHRASE_BACKUP',
        'NATIVE_VAULT_PASSPHRASE_RESTORE',
        'NATIVE_VAULT_KEY_ROTATION',
        'PAPER_RESET',
        'TURNKEY_ROOT_QUORUM_EMAIL',
        'PRIVY_RECOVERY'
      )
    );

-- 4. Ensure roles table includes standard multi-user self-registration 'USER' role
INSERT INTO roles (name, description)
VALUES ('USER', 'Standard authenticated user with isolated Smart Wallet and Autopilot controls')
ON CONFLICT (name) DO NOTHING;

COMMENT ON TABLE wallet_encrypted_keys IS
  'V1.3 Native AES-256-GCM encrypted Solana wallet keypairs (PRIMARY_OWNER & TRADING_AUTHORITY). Protected by server WALLET_MASTER_KEY; zero plaintext private keys stored.';
