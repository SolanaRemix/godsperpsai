# GODS PERPS AI V1.6 — Enterprise Solana Perpetual Trading Platform

> **Release**: `1.6.0-rc.1` · **Primary Region**: `us-west1` · **Mainnet Gate**: `MAINNET_EXECUTION_LOCK=true`  
> **Owner Email Bootstrap**: `gxqstudio@gmail.com` · **Platform**: Google Cloud + Firebase + Cloud SQL PostgreSQL + Solana + Jupiter Perpetuals

---

## Table of Contents
1. [Product Overview](#1-product-overview)
2. [Architecture Diagram](#2-architecture-diagram)
3. [Feature List](#3-feature-list)
4. [Tech Stack](#4-tech-stack)
5. [Repository Structure](#5-repository-structure)
6. [Local Setup (Mobile / iPhone-Friendly)](#6-local-setup-mobile--iphone-friendly)
7. [Google AI Studio Setup](#7-google-ai-studio-setup)
8. [Firebase Setup](#8-firebase-setup)
9. [Google Cloud Project Setup](#9-google-cloud-project-setup)
10. [Cloud Run Deployment](#10-cloud-run-deployment)
11. [Cloud SQL PostgreSQL Configuration](#11-cloud-sql-postgresql-configuration)
12. [Google Cloud KMS Setup](#12-google-cloud-kms-setup)
13. [Google Secret Manager Setup](#13-google-secret-manager-setup)
14. [Environment Variable Inventory](#14-environment-variable-inventory)
15. [Running in PAPER Mode](#15-running-in-paper-mode)
16. [Running in DEVNET Verification Mode](#16-running-in-devnet-verification-mode)
17. [Jupiter Perpetuals Integration Status](#17-jupiter-perpetuals-integration-status)
18. [Wallet Custody & Security Disclosure](#18-wallet-custody--security-disclosure)
19. [Trading Risk Limits & Hard Ceilings](#19-trading-risk-limits--hard-ceilings)
20. [Automated Trading Session Controls](#20-automated-trading-session-controls)
21. [Background Worker Architecture](#21-background-worker-architecture)
22. [Database Migrations](#22-database-migrations)
23. [Backup & Recovery Procedures](#23-backup--recovery-procedures)
24. [CI/CD GitHub Actions Workflows](#24-cicd-github-actions-workflows)
25. [Testing & Quality Checks](#25-testing--quality-checks)
26. [Production Deployment Instructions](#26-production-deployment-instructions)
27. [Troubleshooting Guide](#27-troubleshooting-guide)
28. [Production Release Checklist](#28-production-release-checklist)
29. [Mainnet Enablement Restrictions](#29-mainnet-enablement-restrictions)
30. [Security Policy & Specification Index](#30-security-policy--specification-index)

---

## 1. Product Overview

**GODS PERPS AI** is a multi-user automated Solana perpetuals trading platform targeting **SOL-PERP**, **BTC-PERP**, and **ETH-PERP** on **Jupiter Perpetuals** (`https://perps-api.jup.ag`). It combines deterministic stop-loss-risk-first sizing, 6-cost Expected Value (`EV`) gating, multi-timeframe technical/regime analysis, optional Gemini market briefings, and role-based user wallet isolation backed by **Google Cloud SQL for PostgreSQL** and **Firebase Authentication**.

- **PAPER Mode (`ACTIVE_NETWORK=PAPER`)**: Runs live against official Jupiter Perps market data with zero paid infrastructure required, isolated paper balances, and deterministic risk/fill accounting.
- **DEVNET Mode (`ACTIVE_NETWORK=DEVNET`)**: Uses isolated Devnet Solana wallets, on-chain Devnet genesis-hash validation, simulation gating, and strict program allowlists.
- **MAINNET Mode (`ACTIVE_NETWORK=MAINNET`)**: **Locked by policy (`MAINNET_EXECUTION_LOCK=true`)** across runtime, Dockerfiles, Cloud Run templates, and CI/CD until independent security review, live Cloud KMS provisioning, and full Devnet reconciliation sign-off.

### 3-Network Operating Model

Every environment preset (`NETWORK_PRESETS` in `server/env.ts` & `server/network.ts`) is strictly isolated at state-bucket, wallet-key, RPC-genesis, and execution layers:

| Network | Execution Status | Default RPC & Genesis Guard | Wallet & Secrets Rule | Required Env |
|---|---|---|---|---|
| **`PAPER`** | Allowed (Off-chain deterministic ledger) | `https://perps-api.jup.ag` (live market telemetry, no chain signing) | Zero Solana keys permitted (`walletConfigured: false`); `JSON_WAL` fallback ready | None (zero-cost) |
| **`DEVNET`** | Simulation & Probe Ready (Exec gated by `devnetProgramExecutable`) | `https://api.devnet.solana.com` (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` verified pre-sim) | Isolated `DEVNET_SIGNER_PUBKEY` only; never permitted to sign Mainnet txs | `WALLET_MASTER_KEY` or `GCP_KMS_KEY_RESOURCE` |
| **`MAINNET`** | **LOCKED** (`MAINNET_EXECUTION_LOCK=true`, `HTTP 403`) | `https://api.mainnet-beta.solana.com` (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`) | Isolated `TRADING_SIGNER_PUBKEY` + Cloud KMS; never mixed with Devnet keys | All 12 release gates + Owner sign-off |

Preset environment manifests live under [`infra/gcp/presets/`](./infra/gcp/presets/) (`paper.env.yaml`, `devnet.env.yaml`, `production.env.yaml`). Live network metadata is exposed at `GET /api/network/status`.

---

## 2. Architecture Diagram

```mermaid
flowchart TB
  subgraph Client["Browser / Mobile PWA (Firebase Hosting - us-west1)"]
    UI["React 19 + Vite SPA (dist/)"]
    FBClient["Firebase Auth + App Check"]
  end

  subgraph GCP["Google Cloud Platform (flowing-camera-sskhn / us-west1)"]
    API["Cloud Run: gods-perps-api\nWORKER_ROLE=API_SERVICE\nserver.ts (Bun 1.4.5)"]
    Workers["Cloud Run: gods-perps-workers\nWORKER_ROLE=EXECUTION_WORKER\n(--no-allow-unauthenticated)"]
    Scheduler["Cloud Scheduler\nOIDC + X-Worker-Secret"]
    CloudSQL["Cloud SQL for PostgreSQL\nai-studio-fb7fe249 (39 tables, RLS)"]
    KMS["Google Cloud KMS\nus-west1 Envelope Encryption"]
    Secrets["Google Secret Manager\nSESSION_SECRET / WORKER_DISPATCH_SECRET"]
    GCS["Google Cloud Storage\nSHA-256 Checksummed Snapshots"]
    SQLConnect["Firebase SQL Connect (Read-Only)\n@auth(level: USER)"]
  end

  subgraph External["Solana & Market APIs"]
    Jup["Jupiter Perps API\nperps-api.jup.ag"]
    SolRPC["Solana RPC\nMainnet / Devnet"]
  end

  UI --> FBClient
  UI -->|/api/**| API
  UI --> SQLConnect
  SQLConnect --> CloudSQL
  Scheduler -->|POST /api/internal/workers/*| API
  API --> CloudSQL
  Workers --> CloudSQL
  API --> KMS
  Workers --> KMS
  Secrets --> API
  Secrets --> Workers
  API --> GCS
  Workers --> Jup
  Workers --> SolRPC
```

---

## 3. Feature List

- **Multi-User Auth & RBAC (`server/auth.ts`, `server/firebaseAuth.ts`)**: Local `scrypt` + HMAC-SHA256 `tokenVersion` sessions and cryptographic Firebase RS256 ID token + Firebase App Check verification; roles `OWNER`, `ADMIN`, `OPERATOR`, `USER`, `READ_ONLY`.
- **Owner Account Governance**: Initial Owner bootstrap (`gxqstudio@gmail.com`) without hardcoded credentials, email verification, password change/reset, account suspension, and sliding-window `HTTP 429` rate limits.
- **Native Isolated Multi-User Smart Wallets (`server/walletService.ts`, `server/walletProvider.ts`, `server/walletVault.ts`)**: Real `@solana/web3.js` Ed25519 keypairs encrypted at rest with **Cloud KMS envelope encryption (`GCP_KMS_ENVELOPE`)** or `WALLET_MASTER_KEY` (`AES-256-GCM` + `HKDF-SHA256`), separate `PRIMARY_OWNER` vs `TRADING_AUTHORITY` keys, and passphrase-encrypted recovery backups.
- **Deterministic Risk & Profitability Engine (`server/risk.ts`, `server/profitability.ts`, `server/aiEngine.ts`)**: Enforces `0.25%` risk per trade, `0.50%` aggregate risk, `1.50%` daily loss halt, `5.00%` drawdown halt, `MAX_LEVERAGE=5`, `MAX_NOTIONAL_USD=10000`, `X250_ENABLED=false`, 6-cost Net PnL + EV gating, regime detection, and zero-lookahead Walk-Forward validation.
- **Timed Automation Sessions**: User-configurable `1h / 4h / 8h / 24h` autonomous sessions with countdown telemetry and explicit expiry handling (`STOP_NEW_ENTRIES_MANAGE_OPEN` or `CLOSE_AT_EXPIRATION`).
- **PostgreSQL Double-Entry Ledger & RLS (`migrations/001`–`007`, `src/db/schema.ts`)**: 39 tables enforcing `SUM(debit_usd) == SUM(credit_usd)`, distributed worker locks (`worker_execution_locks`), audit hash chain, and tenant Row-Level Security.
- **Mobile-First Guided Terminal (`src/App.tsx`, `src/components/`)**: 13-step onboarding checklist, live market monitor, interactive Trade Ticket, Smart Wallet QR deposits, Ledger Reconciliation Inspector, Risk Engine Inspector, and Role Management.

---

## 4. Tech Stack

| Layer | Technology |
|---|---|
| **Runtime & Package Manager** | Bun `1.4.5`, Node.js ESM (`server.ts`, `tsx` / `bun`) |
| **Frontend** | React `19`, TypeScript `5.8`, Vite `6`, Tailwind CSS `4`, Lucide Icons |
| **Backend API** | Express `4`, WebSockets/SSE telemetry, Zod validation |
| **Database & ORM** | Google Cloud SQL for PostgreSQL, `pg`, Drizzle ORM (`src/db/`) |
| **Auth & Cloud** | `firebase` + `firebase-admin` (Auth + App Check), Firebase Hosting, Firebase SQL Connect, Google Cloud Run, Cloud KMS, Secret Manager, Cloud Scheduler, Cloud Storage |
| **Blockchain** | `@solana/web3.js` `1.98+`, Jupiter Perps API |
| **Container & CI/CD** | Docker (`oven/bun:1.4-alpine`), GitHub Actions (Workload Identity Federation) |

---

## 5. Repository Structure

```text
.
├── .dockerignore                 # Excludes node_modules, dist, .git, data, backups, local .env*
├── .env.example                  # Canonical environment variable template (zero secrets)
├── .env.development.example      # Local PAPER dev template (PORT=3000, WORKER_ROLE=ALL)
├── .env.production.example       # Cloud Run template (REQUIRE_POSTGRES=true, us-west1)
├── .firebaserc.example           # Sample Firebase project alias
├── .github/workflows/
│   ├── ci.yml                    # Frozen install, lint, test, build, Docker build & /api/ready check
│   ├── deploy-gcp.yml            # WIF deploy to Cloud Run (API + protected workers) & Firebase Hosting
│   └── release.yml               # Manual gated PAPER_CERTIFICATION workflow
├── Dockerfile                    # oven/bun:1.4-alpine container running server.ts on port 8080
├── firebase-applet-config.json   # Non-secret Firebase Web App & project metadata
├── firebase.json                 # Firebase Hosting SPA + /api/** proxy (us-west1) & SQL Connect
├── dataconnect/                  # Read-only Firebase SQL Connect schema & @auth(level: USER) queries
├── infra/gcp/
│   ├── cloudrun-service.yaml     # Parameterized Cloud Run service spec (us-west1)
│   ├── cloud-scheduler.yaml      # OIDC-authenticated 1m/5m Cloud Scheduler tick jobs
│   └── budget-alert.example.json # Starter $25/month GCP billing alert template
├── migrations/
│   ├── 001_init.sql ... 007_v1_5_gcp_firebase_production.sql
├── scripts/
│   ├── push-drizzle-schema.ts    # Syncs Drizzle schema & seeds RBAC roles + risk baseline
│   └── verify-cloud-sql.ts       # Inspects live PostgreSQL table count and health
├── server.ts                     # Express + Vite/dist API server, /api/health, /api/ready, probes
├── server/                       # 22 backend modules (auth, db, env, gcpKms, walletVault, worker, etc.)
├── src/
│   ├── App.tsx                   # Mobile-first SPA shell & 13-step onboarding modal
│   ├── components/               # OverviewView, TradeTicketView, SmartWalletView, RiskView, etc.
│   ├── db/                       # Drizzle pgTable schema, index pool, seed helpers
│   └── lib/                      # firebaseClient, qr generator, formatters
└── tests/
    └── engine.test.ts            # Unit, security, KMS, ledger, DB, and V1.5.2 release regression tests
```

---

## 6. Local Setup (Mobile / iPhone-Friendly)

Designed to require minimal manual entry:
1. **Copy the dev template**:
   ```bash
   cp .env.development.example .env
   ```
2. **Install exact locked dependencies**:
   ```bash
   bun install --frozen-lockfile
   ```
3. **Start the app**:
   ```bash
   bun run dev
   ```
4. Open `http://localhost:3000` (or your Google AI Studio preview URL). First run opens the **Owner Bootstrap** prompt for `gxqstudio@gmail.com` where you choose a strong password directly in the UI—no manual `.env` secrets needed to test PAPER trading.

---

## 7. Google AI Studio Setup

- **Applet ID**: `fb7fe249-2f93-4d49-90cf-054779f150e5`
- **Cloud SQL Integration**: Provisioned natively via AI Studio (`flowing-camera-sskhn` / `us-west1` / `ai-studio-fb7fe249` / DB `cloud_sql_development_database`), injecting `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME`, and `DATABASE_URL` into protected runtime configuration.
- **Firebase Integration**: Configured in `/firebase-applet-config.json` (`flowing-camera-sskhn`, App ID `1:1028784174656:web:ffac66e47ed059dc0a51a5`) with no secrets stored in Git.
- **Optional AI Briefings**: Set `GEMINI_API_KEY` server-side in Google AI Studio Secrets (never prefixed with `VITE_`).

---

## 8. Firebase Setup

1. Copy `.firebaserc.example` -> `.firebaserc` pointing to `flowing-camera-sskhn`.
2. In Firebase Console -> **Authentication**, enable **Email/Password** and **Google** providers.
3. Add your Cloud Run / Hosting domains (`*.web.app`, `*.firebaseapp.com`, and AI Studio preview domains) under **Authentication -> Settings -> Authorized domains**.
4. Configure **Firebase App Check** (reCAPTCHA v3 / Enterprise) for the web app before setting `FIREBASE_APP_CHECK_ENFORCED=true`.
5. Deploy Hosting & SQL Connect schema validation:
   ```bash
   bun run build
   npx firebase-tools deploy --only hosting,dataconnect --project flowing-camera-sskhn
   ```
See [`FIREBASE_SETUP.md`](./FIREBASE_SETUP.md) for verification internals.

---

## 9. Google Cloud Project Setup

Authoritative project: `flowing-camera-sskhn` in region **`us-west1`**.
```bash
gcloud config set project flowing-camera-sskhn
gcloud config set compute/region us-west1

gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  cloudkms.googleapis.com \
  cloudscheduler.googleapis.com \
  dataconnect.googleapis.com

gcloud artifacts repositories create gods-perps \
  --repository-format=docker \
  --location=us-west1
```
Also configure [`infra/gcp/budget-alert.example.json`](./infra/gcp/budget-alert.example.json) ($25/mo recommended alert).

---

## 10. Cloud Run Deployment

GODS PERPS AI separates public API traffic from background trading loops using `WORKER_ROLE`:
- **`gods-perps-api`** (`WORKER_ROLE=API_SERVICE`, `--allow-unauthenticated`): serves the API, SSE telemetry, wallet views, and scheduler triggers behind auth/OIDC checks.
- **`gods-perps-workers`** (`WORKER_ROLE=EXECUTION_WORKER`, `--no-allow-unauthenticated`): executes autonomous background ticks with Cloud SQL socket mount `flowing-camera-sskhn:us-west1:ai-studio-fb7fe249` and `REQUIRE_POSTGRES=true`.

See [`infra/gcp/cloudrun-service.yaml`](./infra/gcp/cloudrun-service.yaml), [`CLOUD_RUN_OPERATIONS.md`](./CLOUD_RUN_OPERATIONS.md), and [`GOOGLE_CLOUD_DEPLOYMENT.md`](./GOOGLE_CLOUD_DEPLOYMENT.md).

---

## 11. Cloud SQL PostgreSQL Configuration

- **Instance**: `ai-studio-fb7fe249` (`flowing-camera-sskhn:us-west1:ai-studio-fb7fe249`)
- **Database**: `cloud_sql_development_database` (`39/39` PostgreSQL tables active)
- **Pool Resilience**: Configured with TCP keepalives (`keepAliveInitialDelayMillis: 10000`), bounded idle teardown (`idleTimeoutMillis: 10000`, `maxUses: 500`), and automatic transient idle-disconnect retry in `server/db.ts` and `src/db/index.ts`.
- **Fail-Closed Flag**: Set `REQUIRE_POSTGRES=true` in Cloud Run production so startup aborts cleanly if PostgreSQL is unreachable instead of falling back to local JSON WAL.

---

## 12. Google Cloud KMS Setup

Cloud Run uses Workload Identity (no static SA JSON keys) with [`server/gcpKms.ts`](./server/gcpKms.ts) and [`server/walletVault.ts`](./server/walletVault.ts) for `GCP_KMS_ENVELOPE` wallet wrapping:
```bash
gcloud kms keyrings create gods-perps-keyring --location=us-west1

gcloud kms keys create wallet-vault-kek \
  --keyring=gods-perps-keyring \
  --location=us-west1 \
  --purpose=encryption

# Full resource ID for GCP_KMS_KEY_RESOURCE:
# projects/flowing-camera-sskhn/locations/us-west1/keyRings/gods-perps-keyring/cryptoKeys/wallet-vault-kek
```
Grant `roles/cloudkms.cryptoKeyEncrypterDecrypter` on `wallet-vault-kek` to your Cloud Run runtime service account.

---

## 13. Google Secret Manager Setup

Store runtime secrets in Secret Manager and bind via `--set-secrets` or `secretKeyRef` (never in `.env*` committed to Git):
```bash
openssl rand -hex 32 | gcloud secrets create gods-perps-session-secret --data-file=-
openssl rand -hex 32 | gcloud secrets create gods-perps-worker-dispatch-secret --data-file=-
openssl rand -hex 32 | gcloud secrets create gods-perps-wallet-master-key --data-file=-
```
Grant `roles/secretmanager.secretAccessor` only to the dedicated Cloud Run service accounts.

---

## 14. Environment Variable Inventory

Canonical inventory verified against `server/env.ts`, `server/db.ts`, `server/gcpKms.ts`, `server/signer.ts`, `server/firebaseAuth.ts`, and `.env*.example`:

| Variable | Consumer File(s) | Purpose | Default | Secret? | Required? | Provisioning |
|---|---|---|---|---|---|---|
| `NODE_ENV` | `server.ts`, `server/env.ts` | Runtime mode (`development` / `production`) | `development` | No | Optional | Template / CI |
| `PORT` | `server.ts` | HTTP server port (`3000` dev, `8080` container) | `3000` | No | Optional | Cloud Run injects |
| `WORKER_ROLE` | `server/env.ts`, `server/gcpKms.ts` | `ALL`, `API_SERVICE`, `MARKET_WORKER`, `EXECUTION_WORKER`, `RECONCILIATION_WORKER` | `ALL` (`API_SERVICE` in Cloud Run) | No | Optional | Cloud Run env |
| `REQUIRE_POSTGRES` | `server.ts`, `server/env.ts` | Fail-closed startup if PostgreSQL unavailable | `false` (`true` prod) | No | Prod Req | Cloud Run env |
| `ACTIVE_NETWORK` | `server/env.ts`, `server.ts` | Network (`PAPER` / `DEVNET` / `MAINNET`) | `PAPER` | No | Optional | App Config |
| `MAINNET_EXECUTION_LOCK` | `server/env.ts`, `server/walletProvider.ts` | Hard Mainnet execution safety lock | `true` | No | Safety Lock | Enforced `true` |
| `SOLANA_RPC_URL` | `server/env.ts` | Solana Mainnet RPC endpoint | `https://api.mainnet-beta.solana.com` | Optional | Optional | Dedicated RPC optional |
| `SOLANA_DEVNET_RPC_URL` | `server/env.ts` | Solana Devnet RPC endpoint | `https://api.devnet.solana.com` | Optional | Optional | Dedicated RPC optional |
| `JUPITER_PERPS_API_URL` | `server/env.ts`, `server/jupiter.ts` | Jupiter Perpetuals API base URL | `https://perps-api.jup.ag` | No | Optional | Fixed |
| `GOOGLE_CLOUD_PROJECT` | `server/gcpKms.ts`, `server/env.ts` | Active GCP project ID | `flowing-camera-sskhn` (detected) | No | Prod Req | GCP / Metadata |
| `GCP_REGION` | `server/gcpKms.ts`, `server/env.ts` | Authoritative GCP region | `us-west1` | No | Optional | GCP Config |
| `FIREBASE_PROJECT_ID` | `server/firebaseAuth.ts`, `server/env.ts` | Firebase project ID for RS256 ID verification | `flowing-camera-sskhn` | No | Prod Req | Firebase Config |
| `FIREBASE_APP_ID` | `server/env.ts`, `firebase-applet-config.json` | Firebase Web App identifier | `1:1028784174656:web:...` | No | Optional | Firebase Console |
| `FIREBASE_APP_CHECK_ENFORCED` | `server/firebaseAuth.ts` | Fail-closed enforcement of `X-Firebase-AppCheck` | `false` (`true` prod) | No | Optional | App Config |
| `DATABASE_URL` | `server/db.ts`, `src/db/index.ts` | PostgreSQL connection string (`postgresql://...`) | Unset | **Yes** | When Postgres used | AI Studio / Secret Manager |
| `SQL_HOST` / `SQL_PORT` / `SQL_USER` / `SQL_PASSWORD` / `SQL_DB_NAME` / `SQL_SSL` | `server/db.ts`, `src/db/index.ts` | Structured Cloud SQL connection (takes priority over `DATABASE_URL` if host/user/pw/db set) | `5432`, `true` | **Yes (`SQL_PASSWORD`)** | When `DATABASE_URL` unset | AI Studio Cloud SQL |
| `GCP_KMS_KEY_RESOURCE` | `server/gcpKms.ts`, `server/walletProvider.ts`, `server/signer.ts` | Canonical Cloud KMS CryptoKey path (`projects/.../locations/us-west1/...`) | Unset | **Resource ID** | Req for KMS envelope | Cloud KMS |
| `ENCRYPTED_SIGNER_KEYREF` | `server/signer.ts`, `server/gcpKms.ts` | Optional alias fallback if `GCP_KMS_KEY_RESOURCE` is unset | Unset | Ref only | Optional | Secret / KMS |
| `GCS_BACKUP_BUCKET` | `server/gcpKms.ts`, `server.ts` | Cloud Storage bucket for SHA-256 WAL/DB snapshots | Unset | No | Optional | Cloud Storage |
| `WORKER_DISPATCH_SECRET` | `server.ts`, `infra/gcp/cloud-scheduler.yaml` | Constant-time `X-Worker-Secret` shared secret | Unset | **Yes** | Prod Worker Req | Secret Manager |
| `SESSION_SECRET` | `server/auth.ts`, `server/env.ts` | HMAC-SHA256 session cookie/token signing secret | CSPRNG fallback in dev | **Yes** | Prod Req | Secret Manager |
| `WALLET_MASTER_KEY` | `server/walletVault.ts`, `server/walletProvider.ts` | 32-byte key (`64 hex` or `base64`) fallback when KMS unset | Unset | **Yes** | Devnet/Local non-KMS | Secret Manager / `openssl` |
| `WALLET_ENCRYPTION_VERSION` | `server/walletVault.ts` | Key rotation epoch integer (`>=1`) | `1` | No | Optional | App Config |
| `DEVNET_SIGNER_PUBKEY` / `TRADING_SIGNER_PUBKEY` | `server/signer.ts` | Optional external Devnet/trading public key reference | Unset | No | Optional | Wallet Pubkey |
| `GEMINI_API_KEY` | `server/aiEngine.ts` | Optional Gemini advisory market context | Unset | **Yes** | Optional | AI Studio Secrets |
| `DISCORD_WEBHOOK_URL` / `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | `server/alerts.ts` | Optional trade & halt alert delivery | Unset | **Yes** | Optional | Secret Manager |
| `SMART_MONEY_WALLETS` | `server/smartMoney.ts` | Optional comma-separated tracked Solana pubkeys | Unset | No | Optional | App Config |

---

## 15. Running in PAPER Mode

1. Leave `ACTIVE_NETWORK=PAPER` and `MAINNET_EXECUTION_LOCK=true`.
2. Start with `bun run dev` (development) or `NODE_ENV=production bun server.ts` (production single container).
3. Verify `GET /api/health` -> `"mode":"PAPER"`, `"mainnetLock":true`, `"version":"1.6.0-rc.1"`, `"region":"us-west1"`.
4. All market data uses live Jupiter Perps telemetry while orders settle exclusively against the isolated `PAPER` equity & double-entry ledger.

---

## 16. Running in DEVNET Verification Mode

1. Ensure `WALLET_MASTER_KEY` (64 hex chars via `openssl rand -hex 32`) OR `GCP_KMS_KEY_RESOURCE` is set.
2. In the UI, switch active network to `DEVNET`, register your `DEVNET` Smart Wallet (backed by real `@solana/web3.js` keypairs), and authorize a delegated session (`1h/4h/8h/24h`).
3. Verify live genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` via `GET /api/network/status`.
4. Only Devnet-isolated wallets and Jupiter/Solana allowlisted program IDs are accepted by `validateDelegatedSigningRequest` and preflight `POST /api/jupiter/simulate`.

---

## 17. Jupiter Perpetuals Integration Status

- **Live Market Data**: `IMPLEMENTED & VERIFIED` — `server/jupiter.ts` queries `https://perps-api.jup.ag` (`SOL-PERP`, `BTC-PERP`, `ETH-PERP`) with graceful fallback status visibility when offline.
- **Transaction Construction & Preflight Simulation**: `IMPLEMENTED & TESTED` — Decodes Versioned/Legacy transactions (`server/signer.ts`), enforces Jupiter/System/Token/ComputeBudget program allowlists + Solana cluster genesis hash verification, and exposes read-only `POST /api/jupiter/simulate` prior to any future broadcast.
- **Real On-Chain Execution**: `DEVNET-GATED / MAINNET LOCKED` — `MAINNET_EXECUTION_LOCK=true` blocks any `MAINNET` execution at both API (`HTTP 403`) and `walletProvider` levels until live Devnet reconciliation and external audit pass.

---

## 18. Wallet Custody & Security Disclosure

- **Honest Custody Model (`SERVER_ENCRYPTED_CUSTODIAL_VAULT`)**: Automated trading requires server-side transaction signing of allowlisted Jupiter Perps instructions without manual per-trade browser popups. Therefore, **GODS PERPS AI does NOT claim pure hardware self-custody** (`pureSelfCustody: false`).
- **Key Separation**: Each user and network (`PAPER` / `DEVNET` / `MAINNET`) receives isolated `PRIMARY_OWNER` (withdrawal authority) and `TRADING_AUTHORITY` (delegated trade authority only) Ed25519 keypairs.
- **Encryption**: Secrets are encrypted immediately after generation using **Google Cloud KMS Envelope Encryption (`GCP_KMS_ENVELOPE`)** when `GCP_KMS_KEY_RESOURCE` is present, or `AES-256-GCM` + `HKDF-SHA256` under `WALLET_MASTER_KEY`, bound by strict AAD (`version | userId | walletId | network | keyRole | publicKey`). Plaintext buffers are zeroed in `finally` blocks.
- **Withdrawal Isolation**: Delegated sessions are explicitly blocked from `WITHDRAW`, `TRANSFER_EXTERNAL`, `CHANGE_OWNER`, and `EXPORT_KEY`.
- See [`WALLET_SECURITY.md`](./WALLET_SECURITY.md), [`WALLET_RECOVERY_SPEC.md`](./WALLET_RECOVERY_SPEC.md), and [`SECURITY.md`](./SECURITY.md).

---

## 19. Trading Risk Limits & Hard Ceilings

Locked constants enforced server-side in `server/types.ts`, `server/risk.ts`, `server/walletProvider.ts`, and PostgreSQL `CHECK` constraints (`migrations/006`):

| Parameter | Locked Value | Purpose |
|---|---|---|
| `DEFAULT_LEVERAGE` | `2x` | Conservative default leverage |
| `MAX_LEVERAGE` | `5x` | Hard ceiling across API, risk engine, and SQL |
| `X250_ENABLED` | `false` | High-leverage (`250x`) permanently disabled |
| `TARGET_NOTIONAL_USD` / `MAX_NOTIONAL_USD` | `$10,000` | Maximum risk-capped notional ceiling (not guaranteed loan) |
| `RISK_PER_TRADE_PCT` | `0.25%` | Stop-loss-first capital risk per position |
| `MAX_AGGREGATE_OPEN_RISK_PCT` | `0.50%` | Max simultaneous open risk |
| `MAX_DAILY_LOSS_PCT` | `1.50%` | Hard daily drawdown circuit breaker |
| `MAX_ACCOUNT_DRAWDOWN_PCT` | `5.00%` | Account halt circuit breaker |
| `MAX_OPEN_POSITIONS` | `1` | Single-position focus ceiling |
| `AUTO_REINVESTMENT_PCT` | `0%` | No automated compounding until approved |
| `MAINNET_EXECUTION_LOCK` | `true` | Blocks all Mainnet orders |

---

## 20. Automated Trading Session Controls

- Supported durations: **`1h` | `4h` | `8h` | `24h`** (`POST /api/automation/session/start`).
- Explicit expiration policies (`PATCH /api/automation/session/policy`):
  - `STOP_NEW_ENTRIES_MANAGE_OPEN`: pauses new entries on timer expiry while actively monitoring/closing any open position under risk rules.
  - `CLOSE_AT_EXPIRATION`: closes any open exposure cleanly when the timer expires.
- Active sessions persist across server restarts in PostgreSQL `automation_sessions` + JSON WAL.

---

## 21. Background Worker Architecture

Set `WORKER_ROLE` per Cloud Run service or run the standalone headless entrypoint (`npm run worker` -> `server/workerMain.ts`):
- `ALL` — Runs API + market stream + autopilot (local dev / single-container mode).
- `API_SERVICE` — Serves REST API, SSE, and internal tick webhooks without continuous local loops.
- `MARKET_WORKER` / `EXECUTION_WORKER` / `RECONCILIATION_WORKER` — Dedicated background role containers (`AutopilotWorker.recoverAndResumeOnStartup()`, persistent PostgreSQL execution checkpoints, and `reconcileWithJupiterOnChain`).
- Cloud Scheduler ([`infra/gcp/cloud-scheduler.yaml`](./infra/gcp/cloud-scheduler.yaml)) triggers `/api/internal/workers/{market-tick|execution-tick|reconcile-tick}` using cryptographically verified Google OIDC tokens (`WORKER_OIDC_AUDIENCE` / `WORKER_OIDC_SERVICE_ACCOUNT`) and/or `X-Worker-Secret`. Each tick acquires a PostgreSQL distributed lease in `worker_execution_locks` so duplicate invocations return `HTTP 409` cleanly.

---

## 22. Database Migrations

Sequential, forward-only transactional SQL migrations under `/migrations`:
1. `001_init.sql` — Core tables, settings, wallet state, audit logs.
2. `002_v1_2_security_wallet_rbac.sql` — RBAC roles, sessions, native encrypted wallet vault tables.
3. `003_wallet_custody_alignment.sql` — Vault custody metadata alignment.
4. `004_wallet_architecture_repair.sql` — Trading/primary key split & delegated policy ceilings.
5. `005_native_wallet_hardening.sql` — Per-wallet audit & nonce/version tracking.
6. `006_v1_4_production_completion.sql` — `$10,000` notional constraints, `automation_sessions`, user `token_version`.
7. `007_v1_5_gcp_firebase_production.sql` — 39-table schema, double-entry `ledger_journal_entries` & `ledger_journal_lines`, `worker_execution_locks`, `financial_reconciliations`, `backup_snapshots`, and Postgres RLS policies.

Run migrations safely via `POST /api/db/migrate` (`OWNER` role) or `bun run scripts/push-drizzle-schema.ts`.

---

## 23. Backup & Recovery Procedures

- **Database & WAL Snapshots**: `POST /api/db/backup-snapshot` (`ADMIN`/`OWNER`) writes a SHA-256-verified snapshot manifest to `backup_snapshots` and targets `gs://${GCS_BACKUP_BUCKET}/snapshots/` when configured.
- **Double-Entry Reconciliation**: `POST /api/db/reconcile` verifies `SUM(debit_usd) == SUM(credit_usd)` across `ledger_journal_lines` and compares wallet ledger balances.
- **User Wallet Recovery**: `POST /api/wallets/recovery-backup` exports an encrypted `GODS_PERPS_NATIVE_WALLET_RECOVERY_V1` bundle (`scrypt` + `AES-256-GCM`), verified against original public keys and re-wrapped under active Cloud KMS or `WALLET_MASTER_KEY` during `POST /api/wallets/restore-recovery`.
- **Restart Recovery**: On restart, `DurableStore` + PostgreSQL hydrate active sessions, `worker_execution_locks` prevent duplicate ticks, and JSON WAL + Postgres state remain intact.

---

## 24. CI/CD GitHub Actions Workflows

| Workflow | Trigger | Actions |
|---|---|---|
| [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) | Push / PR to `main` | `bun install --frozen-lockfile`, `bun run lint`, `bun run test`, `bun run build`, secret/lock static checks, Docker image build & bounded 30s `/api/health` + `/api/ready` runtime verification (`version: 1.6.0-rc.1`, `region: us-west1`, `mainnetLock: true`) |
| [`.github/workflows/deploy-gcp.yml`](./.github/workflows/deploy-gcp.yml) | Manual `workflow_dispatch` (`development`/`staging`/`production`) | Keyless Workload Identity Federation (`id-token: write`), Artifact Registry push to `us-west1`, Cloud Run deploy for `gods-perps-api` + protected `gods-perps-workers` (`--no-allow-unauthenticated`), `/api/health` + `/api/ready` + `/api/gcp/status` checks, Firebase Hosting deploy (`VITE_FIREBASE_APP_CHECK_SITE_KEY`) |
| [`.github/workflows/release.yml`](./.github/workflows/release.yml) | Manual `workflow_dispatch` (`PAPER`/`DEVNET`) | Verifies `package.json` matches release `1.6.0-rc.1`, runs `bun run certify` + Docker verification, enforces `MAINNET_EXECUTION_LOCK=true`, requires manual `devnet-verification` approval for `DEVNET` |

---

## 25. Testing & Quality Checks

```bash
bun install --frozen-lockfile   # Install exact dependencies
bun run lint                    # TypeScript strict typecheck (tsc --noEmit)
bun run test                    # Automated engine, security, Devnet, risk, KMS, App Check & worker tests
bun run certify                 # Full lint + test suite + network preset assertions
bun run build                   # Vite production frontend build (dist/)
NODE_ENV=production bun server.ts  # Production server boot verification
```

---

## 26. Production Deployment Instructions

1. Confirm all secrets (`SESSION_SECRET`, `WORKER_DISPATCH_SECRET`, `SQL_PASSWORD` / `DATABASE_URL`) exist in Google Secret Manager.
2. Confirm GitHub Environment (`production`) variables: `GCP_PROJECT_ID=flowing-camera-sskhn`, `GCP_REGION=us-west1`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `CLOUDSQL_INSTANCE_CONNECTION=flowing-camera-sskhn:us-west1:ai-studio-fb7fe249`, and optional `VITE_FIREBASE_APP_CHECK_SITE_KEY`.
3. Run `.github/workflows/ci.yml` to verify green build & container probes.
4. Trigger `.github/workflows/deploy-gcp.yml` for `development` first -> verify `/api/ready` & `/api/db/health` -> promote to `production`.

---

## 27. Troubleshooting Guide

- **`postgres_pool_error: Connection terminated unexpectedly`**: Normal when Cloud SQL closes idle TCP sockets; handled automatically via TCP keepalives (`idleTimeoutMillis: 10000`) and single-retry health check in `server/db.ts`. Verify `SQL_SSL` and `/cloudsql/...` socket mount if persistent.
- **`REQUIRE_POSTGRES=true` boot exit**: PostgreSQL is unreachable or unconfigured while strict mode is enabled. Confirm Cloud SQL instance `ai-studio-fb7fe249` is running and `DATABASE_URL` or `SQL_*` secrets are mounted.
- **`401` on `/api/internal/workers/*`**: Missing or mismatched `X-Worker-Secret` header or invalid Cloud Scheduler OIDC token (`WORKER_OIDC_AUDIENCE`).
- **`403` on Mainnet routes**: Expected behavior while `MAINNET_EXECUTION_LOCK=true`.
- **`503` on `POST /api/wallets/register` (DEVNET/MAINNET)**: Set either `GCP_KMS_KEY_RESOURCE` (with Cloud KMS IAM permission) or `WALLET_MASTER_KEY` (`64` hex chars).

---

## 28. Production Readiness & Release Checklist

- **PAPER Mode**: **PRODUCTION-READY** (live market feeds, deterministic risk ceilings, persistent worker checkpoints, double-entry ledger, automated test suite verified).
- **DEVNET Mode**: **CERTIFICATION-READY** (genesis-hash verified RPC health, isolated per-user wallets, Cloud KMS envelope vault, allowlist-guarded preflight `/api/jupiter/simulate`).
- **MAINNET Mode**: **HARD-LOCKED (`MAINNET_EXECUTION_LOCK=true`)** pending independent external audit and explicit owner governance.

- [x] `bun install --frozen-lockfile`, `bun run lint`, `bun run test`, `bun run certify`, `bun run build` pass locally
- [x] `.dockerignore` removes `node_modules`, `.git`, local `.env.*`, `data/`, `backups/` from build context
- [x] `us-west1` standardized across `server/env.ts`, `server/gcpKms.ts`, `firebase.json`, `dataconnect/dataconnect.yaml`, CI/CD, and `.env*.example`
- [x] Cloud SQL `ai-studio-fb7fe249` (`39/39` tables) & Firebase Auth (`flowing-camera-sskhn`) connected; `REQUIRE_POSTGRES=true` fail-closed boot tested
- [x] Firebase App Check client (`src/lib/firebase.ts` + `src/lib/api.ts`) + Cloud Scheduler OIDC verification (`server/firebaseAuth.ts`) + preflight `/api/jupiter/simulate` implemented & tested
- [x] `MAINNET_EXECUTION_LOCK=true` enforced across code, Dockerfiles, Cloud Run, and workflows
- [ ] **Owner Action**: Create Cloud KMS `GCP_KMS_KEY_RESOURCE` (`bun scripts/provision-kms.ts --apply`), grant IAM, and verify `/api/internal/kms/health`
- [ ] **Owner Action**: Configure GitHub WIF variables, register Firebase App Check reCAPTCHA Enterprise + authorized domains, and execute remote `.github/workflows/{ci,release,deploy-gcp}.yml`
- [ ] **Owner Action**: Complete live Devnet end-to-end Jupiter Perps execution, external security audit, and dedicated Mainnet RPC provisioning before any future Mainnet governance review

---

## 29. Mainnet Enablement Restrictions

**Live real-money Mainnet trading MUST NOT be enabled automatically.** Unlocking `MAINNET` requires:
1. Live Cloud KMS `GCP_KMS_KEY_RESOURCE` + Secret Manager (`WALLET_MASTER_KEY` / `SESSION_SECRET`) active on Cloud Run.
2. Independent smart-contract, vault custody, and RBAC security audit sign-off.
3. Full Devnet verification of Jupiter Perps order lifecycle, slippage guards, and double-entry ledger reconciliation.
4. Dedicated redundant Solana RPC endpoints + budget alerts configured.
5. Explicit owner approval and controlled canary cap deployment (`RISK_PER_TRADE=0.25%`).

---

## 30. Security Policy & Specification Index

| Document | Focus |
|---|---|
| [`MASTER_SPEC.md`](./MASTER_SPEC.md) | Master architectural & safety specification |
| [`API_SPEC.md`](./API_SPEC.md) | Complete REST, auth, automation & internal worker API contract |
| [`DATABASE_SPEC.md`](./DATABASE_SPEC.md) | PostgreSQL 39-table schema, RLS & double-entry ledger model |
| [`SECURITY.md`](./SECURITY.md) | Cryptographic auth, App Check, custody & Mainnet lock controls |
| [`WALLET_SECURITY.md`](./WALLET_SECURITY.md) | Keypair isolation, AES-256-GCM/KMS vault & signing allowlists |
| [`WALLET_RECOVERY_SPEC.md`](./WALLET_RECOVERY_SPEC.md) | Passphrase-encrypted recovery bundles & re-auth restore |
| [`WALLET_API_SPEC.md`](./WALLET_API_SPEC.md) & [`WALLET_DATABASE_SPEC.md`](./WALLET_DATABASE_SPEC.md) | Wallet endpoints & table specs |
| [`GOOGLE_CLOUD_DEPLOYMENT.md`](./GOOGLE_CLOUD_DEPLOYMENT.md) & [`FIREBASE_SETUP.md`](./FIREBASE_SETUP.md) | Step-by-step GCP (`us-west1`) & Firebase setup |
| [`CLOUD_RUN_OPERATIONS.md`](./CLOUD_RUN_OPERATIONS.md) & [`RELEASE_POLICY.md`](./RELEASE_POLICY.md) | Operations runbook & GitHub branch protection policy |
| [`IMPLEMENTATION_STATUS.md`](./IMPLEMENTATION_STATUS.md) & [`ACCEPTANCE_EVIDENCE.md`](./ACCEPTANCE_EVIDENCE.md) | Honest engineering status matrix & verified evidence ledger |
