# GODS PERPS AI V1.5 — Cloud Run Operations & Worker Runbook

## 1. Service & Worker Role Separation (`WORKER_ROLE`)
Set `WORKER_ROLE` per Cloud Run deployment to cleanly separate API traffic from background trading workloads:
- `ALL` (default): Runs API + market stream + autopilot loop (ideal for local PAPER and Starter single-service mode).
- `API_SERVICE`: Serves authenticated REST API, SSE stream, wallet operations, and user settings without running local background loops.
- `MARKET_WORKER`: Runs live market data ingestion, multi-timeframe indicators, and verified Smart Money refresh.
- `EXECUTION_WORKER`: Runs deterministic risk validation, EV gating, 1h/4h/8h/24h session expiration enforcement, and restricted signing/execution.
- `RECONCILIATION_WORKER`: Verifies on-chain position read-back, double-entry PostgreSQL ledger balance invariants, and backup snapshot checksums.

## 2. Health, Readiness & Graceful Shutdown
- `GET /api/health` — Liveness probe returning `{ ok, version, workerRole, mainnetLock: true, mode, workerId, tickCount, postgresConfigured }`.
- `GET /api/ready` — Readiness probe returning `200` when ready or `503` during `SIGTERM`/`SIGINT` drain or when configured PostgreSQL is unreachable.
- `SIGTERM` / `SIGINT` handlers stop background loops, close PostgreSQL pools cleanly, and drain active HTTP connections before exiting.

## 3. Preventing Duplicate Worker Execution
- Cloud Scheduler (`infra/gcp/cloud-scheduler.yaml`) triggers `POST /api/internal/workers/{market-tick|execution-tick|reconcile-tick}` using `X-Worker-Secret` (`WORKER_DISPATCH_SECRET` from Secret Manager).
- Every invocation acquires an atomic PostgreSQL lease lock in `worker_execution_locks` (`acquireDistributedLock`). Overlapping invocations immediately receive `409` and skip safely.

## 4. Backups, Reconciliation & Restart Recovery
- `POST /api/db/reconcile` (`ADMIN`/`OWNER`) verifies `SUM(debit_usd) == SUM(credit_usd)` across `ledger_journal_lines` and compares against wallet balances.
- `POST /api/db/backup-snapshot` (`ADMIN`/`OWNER`) generates a SHA-256 checksummed snapshot manifest (`backup_snapshots`) targeting `gs://${GCS_BACKUP_BUCKET}/snapshots/` when configured.
- Restart recovery preserves all JSON WAL audit chains and PostgreSQL double-entry records without losing active 1h/4h/8h/24h session state.
