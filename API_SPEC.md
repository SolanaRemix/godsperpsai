
---

## V1.4 Account Security & Timed Automation Endpoints

All authentication routes are protected by sliding-window rate limiting (returning `HTTP 429` with `Retry-After` when exceeded).

### Account Security
- `POST /api/auth/claim-owner` — First-run bootstrap defaulting to `gxqstudio@gmail.com` (strong password required, never hardcoded; locks permanently after claim).
- `POST /api/auth/register` — Self-service `USER` registration with optional `email` (blocks reserved `gxqstudio@gmail.com`).
- `POST /api/auth/password/change` — Authenticated password rotation; increments `tokenVersion` to immediately invalidate all older sessions and returns a fresh Bearer token.
- `POST /api/auth/sessions/revoke-all` — Authenticated global session revocation (`tokenVersion++`).
- `POST /api/auth/password/reset-request` — Issues a 15-minute single-use SHA-256-hashed reset token (`LOCAL_DEV_PREVIEW` in non-production, `SMTP_REQUIRED` in production).
- `POST /api/auth/password/reset-confirm` — Consumes reset token, updates password, and increments `tokenVersion`.
- `POST /api/auth/email/request-verification` — Issues a 6-digit SHA-256-hashed email verification code.
- `POST /api/auth/email/verify` — Marks account email verified on matching code.

### Timed Automation Sessions (1h / 4h / 8h / 24h)
- `POST /api/automation/session/start` — Body: `{ durationHours: 1 | 4 | 8 | 24, directionMode: 'LONG' | 'SHORT' | 'BOTH', expirationPolicy: 'CLOSE_AT_EXPIRATION' | 'STOP_NEW_ENTRIES_MANAGE_OPEN', maxNotionalUsd?: number (<=10000), maxLeverage?: number (<=5) }`.
- `POST /api/automation/session/stop` — Manually ends the active timed automation session and pauses new entries.
- `PATCH /api/automation/session/policy` — Updates the active session expiration policy safely in flight.
- `GET /api/state` — Now includes `automationSession` (`id`, `durationHours`, `directionMode`, `expirationPolicy`, `status`, `startedAt`, `expiresAt`, `tradeCount`, `sessionPnlUsd`) and `auth.defaultOwnerEmail`.


---

## V1.5 Endpoints Added
- `GET /api/ready` — Cloud Run readiness probe (returns `200` when ready, `503` during shutdown or DB outage).
- `GET /api/gcp/status` — Read-only Google Cloud / Firebase / Cloud SQL / KMS / Secret Manager status & Starter cost estimate.
- `POST /api/auth/firebase-sync` — Verifies Firebase RS256 Bearer ID token and binds/returns internal user record.
- `POST /api/auth/users/:userId/suspend` (`ADMIN`/`OWNER`) — Suspends user immediately and revokes all active sessions.
- `POST /api/auth/users/:userId/unsuspend` (`ADMIN`/`OWNER`) — Restores a suspended user account.
- `POST /api/db/reconcile` (`ADMIN`/`OWNER`) — Verifies double-entry ledger balance invariant and compares against wallet balances.
- `POST /api/db/backup-snapshot` (`ADMIN`/`OWNER`) — Generates a SHA-256 verified backup snapshot manifest for Cloud Storage.
- `POST /api/profitability/ev-preview` — Computes exact 6-cost Net PnL, Expected Value (EV), Market Regime, and Strategy Degradation status.
- `POST /api/backtest/walk-forward` (`OPERATOR`+) — Runs strictly chronological zero-lookahead In-Sample / Out-of-Sample Walk-Forward validation.
- `POST /api/internal/workers/:task` (`market-tick` | `execution-tick` | `reconcile-tick`) — Protected by constant-time `X-Worker-Secret` or `ADMIN`/`OWNER` auth + PostgreSQL distributed lock (`worker_execution_locks`).

---

## V1.5.2 Health & Readiness Contract
- `GET /api/health` returns `{ ok: true, version: "1.5.2", region: "us-west1", workerRole, mainnetLock: true, mode, workerId, tickCount, postgresConfigured }`.
- `GET /api/ready` checks graceful drain state and PostgreSQL availability (enforced whenever PostgreSQL is configured or `REQUIRE_POSTGRES=true`), returning `HTTP 200 { ok: true, ready: true, version: "1.5.2", region: "us-west1", database }` or `HTTP 503` when unready.
- `GET /api/gcp/status` reports `region: "us-west1"`, Cloud SQL, Firebase Auth/App Check, KMS key presence (`GCP_KMS_KEY_RESOURCE` / `ENCRYPTED_SIGNER_KEYREF`), Secret Manager readiness, and Starter monthly cost estimate.

