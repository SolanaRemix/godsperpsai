# GODS PERPS AI V1.5.2 — Google Cloud Deployment Guide

## 1. Architecture Overview
- **Frontend**: Firebase Hosting (`firebase.json`, `us-west1`) serving the Vite/React production bundle (`dist/`) over HTTPS with SPA fallback and `/api/**` rewrite to Cloud Run (`gods-perps-api`).
- **Backend**: Google Cloud Run (`infra/gcp/cloudrun-service.yaml`, `Dockerfile` built on `oven/bun:1.4-alpine` with `.dockerignore` and `bun install --frozen-lockfile`, copying `src/` and `firebase-applet-config.json`). API (`WORKER_ROLE=API_SERVICE`) is public-facing with auth/OIDC checks; background execution (`gods-perps-workers`, `WORKER_ROLE=EXECUTION_WORKER`) deploys with `--no-allow-unauthenticated` and `REQUIRE_POSTGRES=true`.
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

# 5. Apply forward-only SQL migrations against Cloud SQL PostgreSQL
#    (uses migrations/001..007 sequentially inside a transaction)
# POST /api/db/migrate (OWNER role) OR psql -f migrations/001_init.sql ... 007_v1_5_gcp_firebase_production.sql

# 6. Deploy via keyless GitHub Actions Workload Identity Federation
#    Trigger .github/workflows/deploy-gcp.yml -> environment: development | staging | production
```

## 4. Mandatory Release Safety Lock
- `MAINNET_EXECUTION_LOCK="true"` and `ACTIVE_NETWORK="PAPER"` are enforced in `Dockerfile`, `infra/gcp/cloudrun-service.yaml`, `.env*.example`, and `.github/workflows/deploy-gcp.yml`.
- Live Mainnet execution is NEVER enabled automatically during deployment.
