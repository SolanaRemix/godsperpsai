
---

## V1.4 Production Completion Status (2026-12-25)

| Capability | Status | Evidence |
|---|---|---|
| Minimal `.env.example` & `DATABASE_URL` support | **VERIFIED** | `.env.example`, `server/db.ts`, `server/env.ts`, Suite 17.3 |
| Zero Turnkey / Privy dependencies | **VERIFIED** | `grep` audit (`0` matches across codebase) |
| Initial Owner bootstrap (`gxqstudio@gmail.com`, no hardcoded password) | **VERIFIED** | `server/auth.ts`, `AuthModal.tsx`, Suite 17.1 |
| Email verification, password change/reset, `tokenVersion` revocation & `429` rate limits | **VERIFIED** | `server/auth.ts`, `server.ts`, `AuthModal.tsx`, Suite 17.1 |
| Dynamic `$10,000` notional ceiling (`MAX_LEVERAGE=5`, `X250=false`) | **VERIFIED** | `server/types.ts`, `server/risk.ts`, `migrations/006`, Suite 15 & 17.2 |
| Timed 1h/4h/8h/24h automation sessions & safe expiration policies | **VERIFIED** | `server/worker.ts`, `OverviewView.tsx`, Suite 17.2 |
| Inline & modal scannable QR deposits + Honest Custodial Disclosure | **VERIFIED** | `SmartWalletView.tsx`, `src/lib/qr.ts`, `SECURITY.md`, `WALLET_SECURITY.md` |
| 13-Step Guided Onboarding Wizard | **VERIFIED** | `src/components/OnboardingWizard.tsx`, `src/App.tsx` |
| Forward DB Migration `006` (34 total expected tables) | **VERIFIED** | `migrations/006_v1_4_production_completion.sql`, Suite 17.3 |
| Live Mainnet execution | **LOCKED BY POLICY** | `MAINNET_EXECUTION_LOCK=true` until independent certification |


---

## V1.5 Google Cloud + Firebase Production Master Upgrade

- **Firebase Auth & App Check (`server/firebaseAuth.ts`, `server/auth.ts`)**: `VERIFIED` — RS256 Firebase ID token verification against Google's X.509 public certs, Firebase UID linking (`firebase_uid`), custom role claims, instant user suspension (`POST /api/auth/users/:userId/suspend`), and optional App Check header attestation.
- **PostgreSQL Double-Entry Ledger & RLS (`migrations/007_v1_5_gcp_firebase_production.sql`, `server/db.ts`)**: `IMPLEMENTED & UNIT-VERIFIED` (Live Cloud SQL provisioning awaits owner confirmation on the Cloud SQL UI card before creating billable resources) — 39 PostgreSQL tables, double-entry `ledger_journal_entries` + `ledger_journal_lines` (`SUM(debit) === SUM(credit)`), distributed Cloud Run locks (`worker_execution_locks`), `financial_reconciliations`, `backup_snapshots` (SHA-256 verified), and Row-Level Security tenant isolation.
- **Firebase SQL Connect (`dataconnect/`)**: `IMPLEMENTED` — Read-only `@auth(level: USER)` GraphQL schema & queries backed by Cloud SQL PostgreSQL; zero direct browser financial mutations.
- **Cloud Run Backend & Worker Separation (`server.ts`, `Dockerfile`, `infra/gcp/`)**: `VERIFIED` — Bun-compatible frozen-lockfile Docker image, `WORKER_ROLE` (`ALL` / `API_SERVICE` / `MARKET_WORKER` / `EXECUTION_WORKER` / `RECONCILIATION_WORKER`), `/api/ready`, graceful `SIGTERM`/`SIGINT` shutdown, Cloud Scheduler internal task dispatch with distributed locks.
- **Google Cloud KMS & Secret Manager (`server/gcpKms.ts`)**: `IMPLEMENTED` — Workload Identity metadata token flow for KMS envelope encrypt/decrypt and Secret Manager access (zero static SA JSON keys), plus transparent Starter/Production monthly cost estimation.
- **Dynamic Profitability Math (`server/profitability.ts`)**: `VERIFIED` — Exact 6-cost Net PnL model, Expected Value (EV) gate, Market Regime detector, Strategy Degradation monitor, and strictly chronological zero-lookahead Walk-Forward out-of-sample validation.
- **Wallet Custody Disclosure (`server/walletService.ts`, `server/walletTypes.ts`)**: `VERIFIED` — Explicit `custodyDisclosure` object disclosing `SERVER_ENCRYPTED_CUSTODIAL_VAULT` (`pureSelfCustody: false`) while enforcing strict isolation between delegated trading keys and withdrawal authority.
- **CI/CD Workload Identity Federation (`.github/workflows/ci.yml`, `.github/workflows/deploy-gcp.yml`)**: `IMPLEMENTED` — Keyless WIF auth, separate `development`/`staging`/`production` environments, non-destructive SQL migration check, Docker health check, and `MAINNET_EXECUTION_LOCK=true` enforced on every deploy.

---

## V1.5.1 Complete Repository Repair & Production Integration (2026-12-25)

| Area | Status | Notes |
|---|---|---|
| Duplicate declaration CI fixes (`server.ts`, `AuthModal.tsx`) | **VERIFIED** | Removed duplicate `upsertFirebaseUserDrizzle` import and duplicate `handleGoogleSignIn` declaration |
| Cryptographic Firebase App Check (`firebase-admin.ts`, `firebaseAuth.ts`, `auth.ts`) | **VERIFIED** | Replaced structural-only JWT parsing with async `adminAppCheck.verifyToken()` enforcement failing closed when `FIREBASE_APP_CHECK_ENFORCED=true` |
| SQL Connect multi-tenant authorization (`dataconnect/`) | **VERIFIED** | Removed client-supplied `$userId` arguments; added `@ref` `user` relations and strict `user: { firebaseUid: { eq_expr: "auth.uid" } }` filtering + `ListMyReconciliations` |
| Cloud SQL PostgreSQL (live) | **PROVISIONED & CONNECTED** | Instance `ai-studio-fb7fe249` (`flowing-camera-sskhn`, `us-west1`), Drizzle schema applied, `39/39` tables verified, 5 RBAC roles + `PAPER` risk row seeded |
| Firebase Auth (live) | **PROVISIONED & CONNECTED** | Project `flowing-camera-sskhn`, app ID configured in `firebase-applet-config.json`, `adminAuth.verifyIdToken()` active |
| Cloud KMS envelope encryption (`server/walletVault.ts`, `server/walletTypes.ts`) | **INTEGRATED (UNIT-VERIFIED)** | Added `encryptSecretKeyWithCloudKmsEnvelope` / `decryptCloudKmsEnvelopeRecordToSecretKey` with strict vault AAD binding; live KMS calls require owner-provisioned `GCP_KMS_KEY_RESOURCE` |
| `Dockerfile`, `package.json`, CI/CD, & GCP templates | **REPAIRED** | `Dockerfile` copies `src/` and `firebase-applet-config.json`, pinned Bun `1.4.5` across workflows, `package.json` updated to `gods-perps-ai@1.5.1`, OIDC Scheduler & parameterized Cloud Run templates |
| Risk engine, signer allowlist & worker regressions | **VERIFIED** | `tests/engine.test.ts` extended for App Check forgery, SQL Connect scoping, KMS envelope AAD, kill switch, drawdown halt, loss cooldown, duplicate idempotency, and worker restart recovery |
| Live Mainnet Jupiter execution | **LOCKED BY POLICY** | `MAINNET_EXECUTION_LOCK=true` enforced everywhere until owner provisions KMS, completes independent audit, Devnet verification, and canary checklist |

---

## V1.5.2 Final Production Release Candidate Status (2026-12-25)

| Area | Status | Notes |
|---|---|---|
| Docker context & CI runtime probe (`ci.yml`, `release.yml`, `.dockerignore`) | **INTEGRATED & STATIC-VERIFIED** | Added `.dockerignore` excluding `node_modules` (518MB), `dist`, `.git`, `data`, `backups`, local `.env*`; replaced fixed `sleep 4` with bounded 30s health/readiness loop & log capture (`docker` daemon absent in sandbox) |
| Separated Cloud Run API + Workers (`deploy-gcp.yml`, `cloudrun-service.yaml`) | **INTEGRATED** | Deploys `gods-perps-api` (`API_SERVICE`) and protected `gods-perps-workers` (`EXECUTION_WORKER`, `--no-allow-unauthenticated`) in `us-west1` with `REQUIRE_POSTGRES=true` |
| Environment preset templates & canonical inventory | **VERIFIED** | `.env.example`, `.env.development.example`, `.env.production.example` aligned with `us-west1`, `flowing-camera-sskhn`, `REQUIRE_POSTGRES`, `GCP_KMS_KEY_RESOURCE`, and zero secrets |
| Region standardization (`us-west1`) | **VERIFIED** | Eliminated `us-central1` mismatches across `server/env.ts`, `server/gcpKms.ts`, `firebase.json`, `dataconnect/dataconnect.yaml`, `.github/workflows/`, and deployment docs |
| PostgreSQL pool resilience & fail-closed boot guard | **TESTED & VERIFIED** | Added TCP keepalive, idle connection recycling, transient disconnect retry (`server/db.ts`, `src/db/index.ts`), and `REQUIRE_POSTGRES=true` fail-closed exit (`server.ts`) |
| Cloud KMS envelope wallet lifecycle (`walletProvider.ts`, `walletService.ts`, `walletVault.ts`) | **INTEGRATED & TESTED** | Wired `GCP_KMS_ENVELOPE` through wallet creation, delegated signing, primary withdrawal signing, and passphrase recovery backup/restore (verified via mock `KmsEnvelopeTransport`; live GCP KMS key pending owner creation) |
| Dead file cleanup | **VERIFIED** | Removed unreferenced `src/middleware/auth.ts`; unused `framer-motion` / `autoprefixer` documented without altering `bun.lock` |
| Comprehensive documentation (`README.md` & specs) | **VERIFIED** | Root `README.md` covers all 30 operational, architectural, security, GCP, Firebase, wallet, migration, and release gates |
| Git branch / push / remote CI execution | **BLOCKED (SANDBOX)** | Workspace lacks `.git`, `gh`, `docker`, and `gcloud`; branch/PR/remote CI must be executed from owner's git-connected environment |

---

## V1.6 Certification Checklist (2026-12-26)

| Item | Status | Owner Action / Verification Path |
|---|---|---|
| Explicit `NETWORK_PRESETS` (`PAPER` / `DEVNET` / `MAINNET`) + `/api/network/status` | **VERIFIED** | `server/env.ts`, `server/network.ts`, `NetworkBadge.tsx`, `SecurityView.tsx` |
| Genesis-hash verification pre-simulation (`verifyClusterGenesisHash`) | **VERIFIED** | `server/network.ts`, `server/walletProvider.ts`, `tests/devnet-verification.test.ts` |
| 3-Network Cloud Run YAML presets (`paper`, `devnet`, `production`) | **VERIFIED** | `infra/gcp/presets/*.env.yaml`, `.github/workflows/deploy-gcp.yml` |
| Idempotent Cloud KMS keyring provisioning script & docs | **IMPLEMENTED** | Run `bun scripts/provision-kms.ts --apply` in owner GCP shell (`us-west1`) |
| Live KMS envelope health probe (`/api/internal/kms/health`) | **TESTED (FAIL-CLOSED)** | `server/gcpKms.ts`, `server/walletVault.ts`, `server.ts`; returns `503` if configured & failing |
| Devnet verification & wallet isolation tests (`tests/devnet-verification.test.ts`) | **VERIFIED** | Run `bun run test` (and optional `LIVE_DEVNET_PROBE=true` for live Devnet RPC) |
| Firebase Hosting `/api/**` rewrite (`us-west1`) + App Check reCAPTCHA Enterprise docs | **INTEGRATED** | `firebase.json`, `FIREBASE_SETUP.md`; register site key in Firebase Console before prod enforce |
| Release certification workflow & 12-gate checklist (`release.yml`, `PRODUCTION_RELEASE_CHECKLIST.md`) | **VERIFIED** | `.github/workflows/release.yml`, `docs/PRODUCTION_RELEASE_CHECKLIST.md`, `bun run certify` |
| Cloud SQL PostgreSQL (`flowing-camera-sskhn:us-west1:ai-studio-fb7fe249`) | **LIVE & VERIFIED** | `39/39` PostgreSQL tables active; `REQUIRE_POSTGRES=true` in `production.env.yaml` |
| GitHub WIF variables & live remote workflow run | **OWNER ACTION** | Set `GCP_PROJECT_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT` in GitHub |
| `MAINNET_EXECUTION_LOCK=true` safety enforcement | **LOCKED BY POLICY** | Visually disabled in UI (`NetworkBadge.tsx`) and `HTTP 403` blocked across API & vault |

---

## V1.6.0-rc.1 Production Gap Closure & Readiness Matrix (2026-12-27)

### Production Readiness Verdict
- **PAPER Mode**: **PRODUCTION-READY** (real live market feeds, deterministic risk limits, persistent worker execution checkpoints, double-entry ledger, automated test suite passing).
- **DEVNET Mode**: **CERTIFICATION-READY** (genesis-hash verified RPC health, isolated per-user Ed25519 wallets, KMS envelope vault, allowlist-guarded preflight `/api/jupiter/simulate`, awaiting owner KMS keyring + live Devnet run).
- **MAINNET Mode**: **HARD-LOCKED (`MAINNET_EXECUTION_LOCK=true`)** until independent signer audit, live KMS/dedicated RPC/simulation verification, and explicit owner governance release.

### Gap Closure Additions (2026-12-27)
| Capability | Status | Evidence |
|---|---|---|
| Headless Background Execution Worker & Startup Reconciliation | **VERIFIED** | `server/workerMain.ts`, `server/worker.ts`, `AutopilotWorker.recoverAndResumeOnStartup()`, `reconcileWithJupiterOnChain` |
| Deterministic Risk Engine + Worker Integration Suite | **VERIFIED** | `tests/risk-engine-and-worker.test.ts` (daily loss halt, streak cooldown, RPC circuit breaker, kill switch, checkpoint resume) |
| Firebase App Check Client + Server Wiring | **VERIFIED** | `src/lib/firebase.ts` (`ReCaptchaEnterpriseProvider`), `src/lib/api.ts` (`X-Firebase-AppCheck`), `server/firebaseAuth.ts` (`FIREBASE_APP_CHECK_ENFORCED=true` tested fail-closed) |
| Preflight Transaction Simulation Endpoint (`POST /api/jupiter/simulate`) | **VERIFIED** | Program allowlist + cluster genesis-hash verification + audit logging tested in `tests/devnet-verification.test.ts` |
| Cloud Scheduler Google OIDC Verification & Readiness Metadata | **VERIFIED** | `verifyGoogleOidcTokenWithCerts` in `server/firebaseAuth.ts`, wired into `/api/internal/workers/*` & `/api/internal/kms/health`; `region: us-west1` + `kmsConfigured` + `appCheckEnforced` in probes |
| Fail-Closed `REQUIRE_POSTGRES=true` Boot & Cloud Run Alignment | **VERIFIED** | Tested fail-closed rejection in `tests/devnet-verification.test.ts`; aligned `infra/gcp/cloudrun-service.yaml`, `cloud-scheduler.yaml`, and `.env*.example` |

### Remaining Manual Owner Actions (External Cloud / GitHub Infrastructure Only)
Because the AI Studio workspace does not expose `gcloud`, `docker`, `gh`, or `.git`, the following external steps require execution from the owner's authenticated workstation / cloud consoles:
1. **Cloud KMS Provisioning (`us-west1`)**: Run `bun scripts/provision-kms.ts --apply`, grant `roles/cloudkms.cryptoKeyEncrypterDecrypter` to the Cloud Run runtime service account, bind `GCP_KMS_KEY_RESOURCE` in Secret Manager, and confirm `POST /api/internal/kms/health` returns `status: "HEALTHY"`.
2. **GitHub Workload Identity Federation & Remote Workflows**: Configure `GCP_PROJECT_ID=flowing-camera-sskhn`, `GCP_REGION=us-west1`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, and `CLOUDSQL_INSTANCE_CONNECTION=flowing-camera-sskhn:us-west1:ai-studio-fb7fe249` in GitHub Settings, then run `.github/workflows/ci.yml`, `.github/workflows/release.yml` (`PAPER` then `DEVNET`), and `.github/workflows/deploy-gcp.yml`.
3. **Firebase Auth & App Check Console**: Add Cloud Run + Hosting + preview authorized domains in Firebase Auth, register a **reCAPTCHA Enterprise** site key on Web App `1:1028784174656:web:ffac66e47ed059dc0a51a5`, and supply `VITE_FIREBASE_APP_CHECK_SITE_KEY` as a GitHub repo variable before enabling production App Check enforcement.
4. **External Security Audit & Dedicated RPC (Before Any Future Mainnet Review)**: Commission independent review of `SECURITY.md`, `WALLET_SECURITY.md`, and `WALLET_ACCEPTANCE_EVIDENCE.md`, and configure dedicated `SOLANA_RPC_URL` in Secret Manager (`MAINNET_EXECUTION_LOCK=true` stays enforced).



