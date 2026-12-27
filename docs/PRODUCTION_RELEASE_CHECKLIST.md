# GODS PERPS AI V1.6 — Production Release & 12-Gate Certification Checklist

> **Version**: `1.6.0-rc.1` · **Region**: `us-west1` · **Project**: `flowing-camera-sskhn`  
> **Default Runtime Safety**: `ACTIVE_NETWORK=PAPER` · `MAINNET_EXECUTION_LOCK=true`

This document governs promotion from `PAPER` -> `DEVNET` -> gated `MAINNET` readiness. All **12 system release gates** in `server/store.ts` must reach verified status before `MAINNET_EXECUTION_LOCK` may ever be reviewed for lifting.

---

## Pre-Release Infrastructure Verification

- [ ] **GitHub WIF Variables Configured**: `GCP_PROJECT_ID=flowing-camera-sskhn`, `GCP_REGION=us-west1`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `CLOUDSQL_INSTANCE_CONNECTION=flowing-camera-sskhn:us-west1:ai-studio-fb7fe249`.
- [ ] **3-Network Presets Verified**: `infra/gcp/presets/{paper,devnet,production}.env.yaml` contain zero plaintext secrets and enforce `MAINNET_EXECUTION_LOCK: "true"`.
- [ ] **Cloud KMS Provisioned (`us-west1`)**: Keyring `gods-perps-keyring` + key `wallet-vault-kek` created via `bun scripts/provision-kms.ts --apply`, IAM role `roles/cloudkms.cryptoKeyEncrypterDecrypter` granted, and `POST /api/internal/kms/health` returns `HTTP 200` (`status: "HEALTHY"`).
- [ ] **Cloud SQL PostgreSQL Active**: `39/39` tables verified (`cloud_sql_development_database`), forward migrations `001`–`007` applied, and `REQUIRE_POSTGRES=true` passes `/api/ready`.
- [ ] **Firebase Auth & App Check**: Authorized domains added (`flowing-camera-sskhn.web.app`, `flowing-camera-sskhn.firebaseapp.com`, Cloud Run URL, AI Studio preview origin), **reCAPTCHA Enterprise** site key registered on Web App `1:1028784174656:web:ffac66e47ed059dc0a51a5`, and `FIREBASE_APP_CHECK_ENFORCED=true` active in production.
- [ ] **Automated Certification (`bun run certify`)**: Typecheck (`tsc --noEmit`), full test suite (`tests/engine.test.ts` + `tests/devnet-verification.test.ts`), and network preset invariants pass cleanly.

---

## The 12 Production Mainnet Release Gates

| # | Gate Key | Gate Title | Required Evidence | Status |
|---|---|---|---|---|
| 1 | `jupiter_protocol_verified` | Jupiter Perpetuals Protocol Integration (Read-Only) | Live `/v1/market-stats`, `/v1/pool-info`, `/v1/positions` + Mainnet program `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` executable verified | **VERIFIED** |
| 2 | `signer_security_review` | Isolated Signer Security Review | Live Cloud KMS `GCP_KMS_KEY_RESOURCE` active, zero browser keys, spending limits enforced, independent external security sign-off | **BLOCKED (Owner + Audit)** |
| 3 | `transaction_simulation` | Transaction Simulation Succeeds | Dedicated RPC + genesis-hash check passes preflight `simulateTransaction` for open/increase/decrease/close | **BLOCKED (Dedicated RPC + Signer)** |
| 4 | `small_value_live_exec` | Small-Value Controlled Execution | Canary Mainnet trade within strict notional ceiling under direct owner supervision | **BLOCKED (`MAINNET_EXECUTION_LOCK=true`)** |
| 5 | `tx_confirmation_verified` | Finalized Transaction Confirmation | On-chain signature confirmed at `finalized` commitment prior to ledger/position state transition | **BLOCKED (Awaiting Canary)** |
| 6 | `onchain_position_readback` | On-Chain Position Read-Back | Jupiter Perps `Position` PDA decoded and reconciled against PostgreSQL state directly from RPC | **IMPLEMENTED** |
| 7 | `tpsl_execution_verified` | TP/SL Execution Verified | Take-profit & stop-loss request accounts verified on Devnet/Canary and tested in PAPER worker loop | **TESTED (PAPER)** |
| 8 | `automated_closing_verified` | Automated Closing & Reconciliation | Autonomous exit closes exposure and confirms `0` remaining size + double-entry ledger balance before reopening | **TESTED (PAPER)** |
| 9 | `restart_recovery_tests` | Restart & Crash Recovery Tests | Distributed `worker_execution_locks`, PostgreSQL + JSON WAL resume cleanly across restarts with idempotency intact | **TESTED** |
| 10 | `kill_switch_verified` | Global Kill Switch & Emergency Close | Header & API kill switch immediately halts autopilot and closes/blocks entries with SHA-256 audit logging | **TESTED** |
| 11 | `server_side_risk_enforced` | Server-Side Risk Limits Enforced | `MAX_LEVERAGE=5`, `MAX_NOTIONAL_USD=10000`, `X250=false`, `0.25%` per-trade risk, `1.50%` daily loss halt, `5.00%` drawdown halt verified in API, risk engine, & SQL `CHECK` constraints | **TESTED** |
| 12 | `audit_evidence_complete` | Tamper-Evident Audit Evidence | SHA-256 hash-chained `audit_log` covers every decision, rejection, KMS probe, and blocked Mainnet attempt (`GET /api/audit/verify`) | **VERIFIED** |

---

## Devnet & Release Sign-Off Protocol

1. Run `.github/workflows/ci.yml` on `main` -> confirm green unit, security, Devnet verification, build, and Docker runtime probes.
2. Run `.github/workflows/release.yml` with `target_network=PAPER` first (`1.6.0-rc.1`).
3. To test `DEVNET` verification, set `ACTIVE_NETWORK=DEVNET` via `target_network=DEVNET` in `.github/workflows/release.yml` — GitHub's `devnet-verification` environment enforces manual reviewer approval before Devnet certification completes.
4. **Never unlock Mainnet automatically.** Only after all 12 gates above are independently signed off may the platform owner explicitly authorize a separate Mainnet governance release.
