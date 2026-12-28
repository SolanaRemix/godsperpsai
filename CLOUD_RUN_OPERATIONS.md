# GODS PERPS AI V1.6 — Cloud Run Operations & Worker Runbook

> **Version**: `1.6.0-rc.1` · **Authoritative Region**: `us-west1` · **GCP Project**: `flowing-camera-sskhn`

## 1. Service & Worker Role Separation (`WORKER_ROLE`)
Set `WORKER_ROLE` per Cloud Run deployment to cleanly separate public API traffic from background trading workloads:
- `ALL` (default in dev): Runs API + market stream + autopilot loop (ideal for local `PAPER` and Starter single-service mode).
- `API_SERVICE` (default in production `gods-perps-api`): Serves authenticated REST API, SSE stream, wallet operations, and user settings without running continuous background loops.
- `MARKET_WORKER`: Runs live market data ingestion, multi-timeframe indicators, and verified Smart Money refresh.
- `EXECUTION_WORKER` (`gods-perps-workers`, deployed with `--no-allow-unauthenticated`): Runs deterministic risk validation, EV gating, 1h/4h/8h/24h session expiration enforcement, and restricted signing/execution. Can also be run headless (`npm run worker` -> `server/workerMain.ts`) with zero browser or Express dependency.
- `RECONCILIATION_WORKER`: Verifies on-chain position read-back (`reconcileWithJupiterOnChain`), double-entry PostgreSQL ledger balance invariants, and backup snapshot checksums.

## 2. Health, Readiness, Fail-Closed DB & Graceful Shutdown
- `GET /api/health` — Liveness probe returning `{ ok, version: "1.6.0-rc.1", region: "us-west1", workerRole, mainnetLock: true, mode, workerId, tickCount, lastHeartbeatAt, postgresConfigured }`.
- `GET /api/ready` — Readiness probe returning `{ ready, region: "us-west1", workerRole, mainnetLock: true, activeNetwork, persistenceMode, requirePostgres, kmsConfigured, appCheckEnforced, firebaseAuth, checkedAt }` (`HTTP 200` when ready, or `HTTP 503` during `SIGTERM`/`SIGINT` drain or when configured/`REQUIRE_POSTGRES=true` PostgreSQL is unreachable).
- `REQUIRE_POSTGRES=true` — Fail-closed production guard: if PostgreSQL is unconfigured or unreachable on boot, both `server.ts` and `server/workerMain.ts` exit with code `1` instead of silently falling back to JSON WAL.
- `SIGTERM` / `SIGINT` handlers stop background loops (`stopLoopAndDrain`), flush final execution checkpoints, close PostgreSQL pools cleanly, and drain active HTTP connections before exiting.

## 3. Preventing Duplicate Worker Execution & Startup Recovery
- Cloud Scheduler (`infra/gcp/cloud-scheduler.yaml`) triggers `POST /api/internal/workers/{market-tick|execution-tick|reconcile-tick}` using cryptographically verified Google Cloud OIDC Bearer tokens (`WORKER_OIDC_AUDIENCE` + optional `WORKER_OIDC_SERVICE_ACCOUNT`) and/or constant-time `X-Worker-Secret` (`WORKER_DISPATCH_SECRET` from Secret Manager).
- Every invocation acquires an atomic PostgreSQL lease lock in `worker_execution_locks` (`acquireDistributedLock`). Overlapping invocations immediately receive `409` and skip safely.
- On startup, `AutopilotWorker.recoverAndResumeOnStartup()` hydrates the persisted execution checkpoint from PostgreSQL (`loadExecutionCheckpoint`), checks pending signatures (`reconcileWithJupiterOnChain('STARTUP')`), and resumes active 1h/4h/8h/24h sessions safely.

## 4. Backups, Reconciliation & Restart Recovery
- `POST /api/db/reconcile` (`ADMIN`/`OWNER`) verifies `SUM(debit_usd) == SUM(credit_usd)` across `ledger_journal_lines` and compares against wallet balances.
- `POST /api/db/backup-snapshot` (`ADMIN`/`OWNER`) generates a SHA-256 checksummed snapshot manifest (`backup_snapshots`) targeting `gs://${GCS_BACKUP_BUCKET}/snapshots/` when configured.
- Cloud SQL connection pools (`server/db.ts`, `src/db/index.ts`) use TCP keepalives, bounded idle recycling (`10s`), and automatic transient idle-disconnect retry to recover smoothly from scale-to-zero / idle socket resets.
- Restart recovery preserves all JSON WAL audit chains and PostgreSQL double-entry records without losing active 1h/4h/8h/24h session state.

