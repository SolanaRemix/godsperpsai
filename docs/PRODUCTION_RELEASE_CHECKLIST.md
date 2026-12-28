# GODS PERPS AI V1.6 — Production Release & 12-Gate Certification Checklist

> **Version**: `1.6.0-rc.1` · **Region**: `us-west1` · **Project**: `flowing-camera-sskhn`  
> **Default Runtime Safety**: `ACTIVE_NETWORK=PAPER` · `MAINNET_EXECUTION_LOCK=true`

This document governs promotion from `PAPER` -> `DEVNET` -> gated `MAINNET` readiness. All **12 system release gates** in `server/store.ts` must reach verified status before `MAINNET_EXECUTION_LOCK` may ever be reviewed for lifting.

---

## Pre-Release Infrastructure Verification

- [ ] **GitHub WIF Variables Configured (Owner Action)**: Set `GCP_PROJECT_ID=flowing-camera-sskhn`, `GCP_REGION=us-west1`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `CLOUDSQL_INSTANCE_CONNECTION=flowing-camera-sskhn:us-west1:ai-studio-fb7fe249` (plus optional non-secret `VITE_FIREBASE_APP_CHECK_SITE_KEY`).
- [x] **3-Network Presets & Runbooks Verified**: `infra/gcp/presets/{paper,devnet,production}.env.yaml` and `infra/gcp/cloudrun-service.yaml` contain zero plaintext secrets and enforce `MAINNET_EXECUTION_LOCK: "true"`.
- [ ] **Cloud KMS Provisioned (`us-west1`, Owner Action)**: Run `bun scripts/provision-kms.ts --apply` to create keyring `gods-perps-keyring` + key `wallet-vault-kek`, grant `roles/cloudkms.cryptoKeyEncrypterDecrypter`, bind `GCP_KMS_KEY_RESOURCE` via Secret Manager, and confirm `POST /api/internal/kms/health` returns `HTTP 200` (`status: "HEALTHY"`).
- [x] **Cloud SQL PostgreSQL Connected & Fail-Closed Guard Tested**: `39/39` tables verified on `cloud_sql_development_database`; `REQUIRE_POSTGRES=true` fail-closed boot guard and `workerMain.ts` checkpoint persistence tested.
- [ ] **Firebase Auth & App Check (Client+Server Wired; Console Pending Owner Action)**: Client App Check (`src/lib/firebase.ts`) + API header attachment (`src/lib/api.ts`) + server enforcement (`FIREBASE_APP_CHECK_ENFORCED=true`) verified; owner must add authorized domains and register reCAPTCHA Enterprise site key on Web App `1:1028784174656:web:ffac66e47ed059dc0a51a5`.
- [x] **Automated Local Certification (`bun run certify`)**: Typecheck (`tsc --noEmit`), full test suite (`tests/engine.test.ts` + `tests/devnet-verification.test.ts` + `tests/risk-engine-and-worker.test.ts`), and network preset invariants pass locally.
- [ ] **Remote GitHub Release Workflows (Owner Action)**: Trigger `.github/workflows/ci.yml`, `.github/workflows/release.yml` (`PAPER` then `DEVNET` with manual approval), and `.github/workflows/deploy-gcp.yml`.

---

## Production Readiness Verdict (`1.6.0-rc.1`)

- **PAPER Mode**: **PRODUCTION-READY** (real live market feeds, deterministic risk limits, persistent worker execution checkpoints, double-entry ledger, and full automated test coverage).
- **DEVNET Mode**: **CERTIFICATION-READY** (genesis-hash verified RPC health, isolated per-user Ed25519 wallets, KMS envelope vault, allowlist-guarded preflight `/api/jupiter/simulate`, pending live owner KMS + Devnet run).
- **MAINNET Mode**: **HARD-LOCKED (`MAINNET_EXECUTION_LOCK=true`)** until independent security audit, live KMS/dedicated RPC/simulation verification, and explicit owner governance release.

---

## The 12 Production Mainnet Release Gates

| # | Gate Key | Gate Title | Required Evidence | Status |
|---|---|---|---|---|
| 1 | `jupiter_protocol_verified` | Jupiter Perpetuals Protocol Integration (Read-Only) | Live `/v1/market-stats`, `/v1/pool-info`, `/v1/positions` + Mainnet program `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` executable verified | **VERIFIED** |
| 2 | `signer_security_review` | Isolated Signer Security Review | Policy guard & KMS envelope implemented (`SECURITY.md`, `WALLET_SECURITY.md`, `WALLET_ACCEPTANCE_EVIDENCE.md`); requires live Cloud KMS `GCP_KMS_KEY_RESOURCE` + independent external security sign-off | **BLOCKED (Owner KMS + Audit)** |
| 3 | `transaction_simulation` | Transaction Simulation Succeeds | Preflight `POST /api/jupiter/simulate` enforces program allowlists + genesis-hash verification (`server/jupiter.ts`); blocked until dedicated `SOLANA_RPC_URL` + funded signer pass live Mainnet preflight | **BLOCKED (Dedicated RPC + Signer)** |
| 4 | `small_value_live_exec` | Small-Value Controlled Execution | Canary Mainnet trade within strict notional ceiling under direct owner supervision | **BLOCKED (`MAINNET_EXECUTION_LOCK=true`)** |
| 5 | `tx_confirmation_verified` | Finalized Transaction Confirmation | On-chain signature confirmed at `finalized` commitment prior to ledger/position state transition | **BLOCKED (Awaiting Gate 4 Canary)** |
| 6 | `onchain_position_readback` | On-Chain Position Read-Back | Jupiter Perps `Position` PDA decoded and reconciled against PostgreSQL state (`reconcileWithJupiterOnChain`) | **IMPLEMENTED** |
| 7 | `tpsl_execution_verified` | TP/SL Execution Verified | Take-profit & stop-loss verified in PAPER worker loop & `tests/risk-engine-and-worker.test.ts`; live on-chain TPSL locked | **TESTED (PAPER)** |
| 8 | `automated_closing_verified` | Automated Closing & Reconciliation | Autonomous exit closes exposure, confirms zero remaining size, and reconciles across restarts via persistent worker checkpoints | **TESTED (PAPER)** |
| 9 | `restart_recovery_tests` | Restart & Crash Recovery Tests | Distributed `worker_execution_locks`, PostgreSQL + JSON WAL resume cleanly across restarts with idempotency intact | **TESTED** |
| 10 | `kill_switch_verified` | Global Kill Switch & Emergency Close | Header & API kill switch immediately halts autopilot and closes/blocks entries with SHA-256 audit logging | **TESTED** |
| 11 | `server_side_risk_enforced` | Server-Side Risk Limits Enforced | `MAX_LEVERAGE=5`, `MAX_NOTIONAL_USD=10000`, `X250=false`, `0.25%` per-trade risk, `1.50%` daily loss halt, `5.00%` drawdown halt verified in API, risk engine, & SQL `CHECK` constraints | **TESTED** |
| 12 | `audit_evidence_complete` | Tamper-Evident Audit Evidence | SHA-256 hash-chained `audit_log` covers every decision, rejection, KMS probe, preflight simulation, and blocked Mainnet attempt (`GET /api/audit/verify`) | **VERIFIED** |

---

## Devnet & Release Sign-Off Protocol

1. Run `.github/workflows/ci.yml` on `main` -> confirm green unit, security, Devnet verification, build, and Docker runtime probes.
2. Run `.github/workflows/release.yml` with `target_network=PAPER` first (`1.6.0-rc.1`).
3. To test `DEVNET` verification, set `ACTIVE_NETWORK=DEVNET` via `target_network=DEVNET` in `.github/workflows/release.yml` — GitHub's `devnet-verification` environment enforces manual reviewer approval before Devnet certification completes.
4. **Never unlock Mainnet automatically.** Only after all 12 gates above are independently signed off may the platform owner explicitly authorize a separate Mainnet governance release.

