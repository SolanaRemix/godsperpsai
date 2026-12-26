
---

## V1.4 Database Schema & `DATABASE_URL` Addendum

- **Connection Resolution**: `server/db.ts` now supports standard `DATABASE_URL` (`postgresql://...`, honoring `sslmode=require` / `SQL_SSL`) with fallback to legacy `SQL_*` variables when `DATABASE_URL` is unset.
- **Forward Non-Destructive Migration**: `migrations/006_v1_4_production_completion.sql`
  - Extends `users` with `email`, `email_verified`, `token_version`, and `password_changed_at`.
  - Updates `risk_configurations` and `user_wallets` notional check constraints from `<= 5000` to `<= 10000` (non-destructive; preserves all existing records).
  - Creates `automation_sessions` table enforcing `duration_hours IN (1, 4, 8, 24)`, `expiration_policy IN ('CLOSE_AT_EXPIRATION', 'STOP_NEW_ENTRIES_MANAGE_OPEN')`, `max_notional_usd <= 10000`, and `max_leverage <= 5`.
- **Expected PostgreSQL Tables**: `34` tables total (`EXPECTED_PG_TABLES`), including `automation_sessions` and all `12` native multi-user wallet tables.


---

## V1.5 Authoritative PostgreSQL Schema & SQL Connect (`migrations/007_v1_5_gcp_firebase_production.sql`)
- **Total Tables**: 39 (adds `ledger_journal_entries`, `ledger_journal_lines`, `worker_execution_locks`, `financial_reconciliations`, `backup_snapshots`).
- **Double-Entry Invariant**: Enforced in both application code (`validateDoubleEntryLines`) and SQL `CHECK` constraints (`total_debit_usd = total_credit_usd`, single-sided positive journal legs, unique `idempotency_key`).
- **Row-Level Security (RLS)**: Enabled on `user_wallets`, `ledger_journal_entries`, `ledger_journal_lines`, `automation_sessions`, and `financial_reconciliations` keyed on `app.current_user_id` and `app.current_role`.
- **Firebase SQL Connect**: Read-only GraphQL queries in `dataconnect/connector/queries.gql` bound to `auth.uid`; zero direct browser writes to financial tables.

---

## V1.5.2 Connection Pool & Fail-Closed Addendum
- **Unified Dual-Config Resolution (`server/db.ts`, `src/db/index.ts`)**: Supports both structured Cloud SQL (`SQL_HOST`, `SQL_PORT`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME`, including `/cloudsql/...` Unix sockets) and standard `DATABASE_URL` across both the `pg` migration/engine adapter and Drizzle ORM.
- **Transient Idle-Disconnect Recovery**: Configured `keepAlive: true`, `keepAliveInitialDelayMillis: 10000`, `idleTimeoutMillis: 10000`, `maxUses: 500`, and single-retry health check logic to prevent spurious `postgres_pool_error: Connection terminated unexpectedly` outages.
- **Fail-Closed Startup (`REQUIRE_POSTGRES=true`)**: Refuses to boot and silently downgrade to JSON WAL when `REQUIRE_POSTGRES=true` is enabled without a healthy PostgreSQL connection.

