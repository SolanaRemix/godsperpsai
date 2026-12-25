# GODS PERPS AI V1.3 — Native Smart Wallet Database Specification

## 1. Migration Sequence (Non-Destructive Forward Only)

PostgreSQL schema migrations are registered in `server/db.ts` (`MIGRATION_FILES`) and executed strictly in order:

1. `migrations/001_init.sql` — Core V1.0 trading, auth, risk, positions, orders, and append-only audit tables (21 tables).
2. `migrations/002_v1_risk_consistency.sql` — V1.0 stop-loss-risk-first defaults and 1x–5x leverage CHECK constraints.
3. `migrations/003_v1_1_dynamic_capacity.sql` — V1.1 `$5,000` notional ceiling, multi-timeframe signals, and adaptive scheduler columns.
4. `migrations/004_v1_2_multi_user_wallets.sql` — Multi-user Smart Wallet tables (11 wallet tables).
5. `migrations/005_v1_3_native_wallet_vault.sql` — **V1.3 Native AES-256-GCM Encrypted Wallet Vault** (+1 table `wallet_encrypted_keys`, +3 columns on `user_wallets`, updated constraints, `USER` role seed).

- **Total expected PostgreSQL tables**: **33** (21 core + 12 wallet tables).
- **Zero destructive SQL**: Migration `005` contains zero `DROP TABLE`, `TRUNCATE`, or `DELETE` statements and preserves all existing records.

---

## 2. Migration `005_v1_3_native_wallet_vault.sql` Changes

### A. `user_wallets` Extensions
Added columns:
- `trading_authority_public_key TEXT` — Separate Solana Ed25519 public key for restricted Autopilot signing; enforced unique per network via `uq_user_wallets_network_trading_auth`.
- `allocated_trading_capital_usd NUMERIC(20, 4) NOT NULL DEFAULT 0` — Explicit user-allocated Autopilot trading ceiling, constrained by `CHECK (allocated_trading_capital_usd >= 0 AND allocated_trading_capital_usd <= 5000)`.
- `encryption_version INTEGER NOT NULL DEFAULT 1` — Current vault encryption schema version (`CHECK (encryption_version >= 1 AND encryption_version <= 1000)`).

Updated constraints:
- `user_wallets_provider_check`: Permits `'NATIVE'` and `'PAPER_SIMULATED'` (retains legacy historical values for non-destructive migration compatibility).
- `chk_user_wallets_paper_only_sim`: Guarantees `PAPER` is always `simulated = TRUE` with `PAPER_SIMULATED`, while `DEVNET`/`MAINNET` are always `simulated = FALSE`.

### B. New Table: `wallet_encrypted_keys` (Server-Only Ciphertext Store)
Stores authenticated AES-256-GCM ciphertext records for live `DEVNET` and `MAINNET` keypairs. **Zero plaintext private keys or seed phrases are ever stored.**

| Column | Type | Constraints / Notes |
| --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` |
| `wallet_id` | `TEXT` | `NOT NULL REFERENCES user_wallets(id) ON DELETE RESTRICT` |
| `user_id` | `TEXT` | `NOT NULL` (indexed) |
| `network` | `TEXT` | `NOT NULL CHECK (network IN ('DEVNET', 'MAINNET'))` |
| `key_role` | `TEXT` | `NOT NULL CHECK (key_role IN ('PRIMARY_OWNER', 'TRADING_AUTHORITY'))` |
| `public_key` | `TEXT` | `NOT NULL` |
| `algorithm` | `TEXT` | `NOT NULL DEFAULT 'AES-256-GCM' CHECK (algorithm = 'AES-256-GCM')` |
| `kdf` | `TEXT` | `NOT NULL DEFAULT 'HKDF-SHA256' CHECK (kdf = 'HKDF-SHA256')` |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1 CHECK (version >= 1)` |
| `key_id` | `TEXT` | `NOT NULL` (master key fingerprint identifier, never the key itself) |
| `salt_b64` | `TEXT` | `NOT NULL` (unique 32-byte HKDF salt) |
| `nonce_b64` | `TEXT` | `NOT NULL` (unique 12-byte GCM nonce) |
| `auth_tag_b64` | `TEXT` | `NOT NULL` (16-byte GCM authentication tag) |
| `ciphertext_b64` | `TEXT` | `NOT NULL` (encrypted 64-byte Ed25519 secret key) |
| `aad_hash` | `TEXT` | `NOT NULL` (SHA-256 hash of AAD context string) |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT NOW()` |
| `rotated_at` | `TIMESTAMPTZ` | Nullable; populated on master key rotation |

Unique constraints:
- `uq_wallet_encrypted_keys_wallet_role UNIQUE (wallet_id, key_role)`
- `uq_wallet_encrypted_keys_network_pubkey UNIQUE (network, public_key)`

### C. `wallet_recovery_events` & `roles`
- Extended `wallet_recovery_events_recovery_method_check` to include `'NATIVE_VAULT_PASSPHRASE_BACKUP'`, `'NATIVE_VAULT_PASSPHRASE_RESTORE'`, `'NATIVE_VAULT_KEY_ROTATION'`, and `'PAPER_RESET'`.
- Seeded standard self-registration role `'USER'` into `roles` via `ON CONFLICT (name) DO NOTHING`.

---

## 3. Complete List of 12 Wallet Tables
1. `user_wallets`
2. `wallet_encrypted_keys` *(New in V1.3)*
3. `wallet_policies`
4. `wallet_delegated_sessions`
5. `wallet_deposits`
6. `wallet_withdrawals`
7. `wallet_transactions`
8. `wallet_positions`
9. `wallet_orders`
10. `wallet_pnl_snapshots`
11. `wallet_recovery_events`
12. `wallet_audit_logs`

---

## 4. Persistence Modes
- **Local WAL + JSON Store (`data/gods-perps-state.json`)**: Active by default in development and `PAPER` mode; persists `userWalletsState.encryptedKeys` atomically with crash recovery and restart normalization.
- **PostgreSQL (`DATABASE_URL`)**: Ready via migrations `001`–`005` (`server/db.ts`); requires live PostgreSQL provisioning for production deployment.
