# GODS PERPS AI V1.6 — Google Cloud Deployment Guide

## 1. Architecture Overview
- **Frontend**: Firebase Hosting (`firebase.json`, `us-west1`) serving the Vite/React production bundle (`dist/`) over HTTPS with SPA fallback and `/api/**` rewrite to Cloud Run (`gods-perps-api`).
- **Backend**: Google Cloud Run (`infra/gcp/cloudrun-service.yaml`, `Dockerfile` built on `oven/bun:1.4-alpine` with `.dockerignore` and `bun install --frozen-lockfile`, copying `src/` and `firebase-applet-config.json`). API (`WORKER_ROLE=API_SERVICE`) is public-facing with auth/OIDC checks; background execution (`gods-perps-workers`, `WORKER_ROLE=EXECUTION_WORKER`) deploys with `--no-allow-unauthenticated` and `REQUIRE_POSTGRES=true`.
- **3-Network Cloud Run Presets (`infra/gcp/presets/`)**:
  - `paper.env.yaml`: Zero-cost `PAPER` simulation (`REQUIRE_POSTGRES=false`, `MAINNET_EXECUTION_LOCK=true`)
  - `devnet.env.yaml`: `DEVNET` verification preset (`SOLANA_DEVNET_RPC_URL`, genesis verification enabled, `MAINNET_EXECUTION_LOCK=true`)
  - `production.env.yaml`: Fail-closed Cloud SQL + Firebase App Check enforcement (`REQUIRE_POSTGRES=true`, `FIREBASE_APP_CHECK_ENFORCED=true`, `ACTIVE_NETWORK=PAPER`, `MAINNET_EXECUTION_LOCK=true`)
- **Authoritative Financial Database**: Google Cloud SQL for PostgreSQL (`ai-studio-fb7fe249` in `us-west1`, `cloud_sql_development_database`, `migrations/001_init.sql` through `migrations/007_v1_5_gcp_firebase_production.sql`, 39 tables, double-entry ledger, Row-Level Security).
- **Typed Read Views**: Firebase SQL Connect (`dataconnect/dataconnect.yaml` in `us-west1`, `dataconnect/schema/schema.gql`, `dataconnect/connector/queries.gql`) — strictly read-only `@auth(level: USER)` scoped to `auth.uid` (zero client `$userId` arguments).
- **Durable Scheduling**: Google Cloud Scheduler (`infra/gcp/cloud-scheduler.yaml`) invoking `/api/internal/workers/{market-tick|execution-tick|reconcile-tick}` authenticated via OIDC service account tokens + `X-Worker-Secret` and guarded by PostgreSQL distributed locks (`worker_execution_locks`).
- **Secrets & Keys**: Google Secret Manager + Google Cloud KMS (`server/gcpKms.ts`, `server/walletVault.ts`) accessed via Cloud Run Workload Identity (zero service-account JSON keys).

## 2. Estimated Monthly Infrastructure Costs (Owner Approval Required Before Provisioning)
| Service | Starter / Low-Traffic Tier | Free-Tier Eligible | Est. Monthly (USD) |
|---|---|---|---|
| Cloud SQL for PostgreSQL | Developer Edition (scale-to-zero, 10GB SSD) | Yes | $0 – $12 |
| Google Cloud Run | Serverless (`minScale=0` dev, `1` prod) | Yes (2M req/mo) | $0 – $8 |
| Firebase Hosting | Blaze pay-as-you-go | Yes (10GB / 360MB/day) | $0 – $2 |
| Firebase Auth + App Check | Email/Password + Google Sign-In | Yes (50,000 MAU) | $0 |
| Firebase SQL Connect | Backed by same Cloud SQL instance | Yes (250k ops/mo) | $0 – $2 |
| Cloud Scheduler + Tasks | 3 free Scheduler jobs / 1M tasks | Yes | $0 – $1 |
| Secret Manager + Cloud KMS | 6 active secret versions free; ~$0.06/key-ver | Partial | $0 – $2 |
| Cloud Storage + Logging | 5GB backups + 50GB logs | Yes | $0 – $2 |
| **Total Starter Estimate** | **Recommended Budget Alert: $25/month** | | **$0 – $29/mo** |

> Configure `infra/gcp/budget-alert.example.json` in GCP Billing before enabling production traffic.

## 3. Exact Step-by-Step Deployment Commands
```bash
# 1. Authenticate & set GCP project (single authoritative region: us-west1)
gcloud auth login
gcloud config set project flowing-camera-sskhn
gcloud config set compute/region us-west1

# 2. Enable required Google Cloud APIs
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  cloudkms.googleapis.com \
  cloudscheduler.googleapis.com \
  dataconnect.googleapis.com

# 3. Create Artifact Registry repository in us-west1
gcloud artifacts repositories create gods-perps \
  --repository-format=docker \
  --location=us-west1

# 4. Provision secrets in Secret Manager (never invent or commit secrets)
openssl rand -hex 32 | gcloud secrets create gods-perps-session-secret --data-file=-
openssl rand -hex 32 | gcloud secrets create gods-perps-worker-dispatch-secret --data-file=-

# 5. Idempotent Cloud KMS keyring + wallet-vault-kek setup (or run: bun scripts/provision-kms.ts --apply)
gcloud kms keyrings describe gods-perps-keyring --location=us-west1 --project=flowing-camera-sskhn >/dev/null 2>&1 || \
  gcloud kms keyrings create gods-perps-keyring --location=us-west1 --project=flowing-camera-sskhn
gcloud kms keys describe wallet-vault-kek --keyring=gods-perps-keyring --location=us-west1 --project=flowing-camera-sskhn >/dev/null 2>&1 || \
  gcloud kms keys create wallet-vault-kek --keyring=gods-perps-keyring --location=us-west1 --purpose=encryption --rotation-period=90d --next-rotation-time=+90d --project=flowing-camera-sskhn
gcloud kms keys add-iam-policy-binding wallet-vault-kek \
  --keyring=gods-perps-keyring --location=us-west1 --project=flowing-camera-sskhn \
  --member=serviceAccount:gods-perps-api-sa@flowing-camera-sskhn.iam.gserviceaccount.com \
  --role=roles/cloudkms.cryptoKeyEncrypterDecrypter
# Result GCP_KMS_KEY_RESOURCE:
# projects/flowing-camera-sskhn/locations/us-west1/keyRings/gods-perps-keyring/cryptoKeys/wallet-vault-kek

# 6. Apply forward-only SQL migrations against Cloud SQL PostgreSQL
#    (uses migrations/001..007 sequentially inside a transaction)
# POST /api/db/migrate (OWNER role) OR psql -f migrations/001_init.sql ... 007_v1_5_gcp_firebase_production.sql

# 7. Configure GitHub Actions WIF variables & optional non-secret App Check site key:
#    GCP_PROJECT_ID=flowing-camera-sskhn
#    GCP_REGION=us-west1
#    GCP_WORKLOAD_IDENTITY_PROVIDER=<provider resource name>
#    GCP_DEPLOY_SERVICE_ACCOUNT=<deploy SA email>
#    CLOUDSQL_INSTANCE_CONNECTION=flowing-camera-sskhn:us-west1:ai-studio-fb7fe249
#    VITE_FIREBASE_APP_CHECK_SITE_KEY=<reCAPTCHA Enterprise public site key>

# 8. Deploy via keyless GitHub Actions Workload Identity Federation
#    Trigger .github/workflows/deploy-gcp.yml -> environment: development | staging | production + network_preset: PAPER | DEVNET | PRODUCTION
```

## 4. Cloud Scheduler OIDC & Remaining Manual Owner Actions
- Configure `WORKER_OIDC_AUDIENCE` (deployed Cloud Run API/Worker URL) and `WORKER_OIDC_SERVICE_ACCOUNT` alongside Secret Manager `WORKER_DISPATCH_SECRET` so Cloud Scheduler (`infra/gcp/cloud-scheduler.yaml`) requests pass cryptographic OIDC + shared-secret verification.
- In Firebase Console, add authorized domains and register reCAPTCHA Enterprise App Check on Web App `1:1028784174656:web:ffac66e47ed059dc0a51a5`.
- Keep `MAINNET_EXECUTION_LOCK="true"` and `ACTIVE_NETWORK="PAPER"` in `Dockerfile`, `infra/gcp/cloudrun-service.yaml`, `infra/gcp/presets/*.env.yaml`, `.env*.example`, and `.github/workflows/deploy-gcp.yml`. Live Mainnet execution is NEVER enabled automatically during deployment.


