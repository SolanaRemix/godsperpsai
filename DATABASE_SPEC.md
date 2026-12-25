# GODS PERPS AI — Database Specification (V1.0 Stable)

## 1. Authoritative Schema (`migrations/001_init.sql`)
Complete idempotent PostgreSQL DDL defining **21 tables** and an append-only audit mutation trigger (`prevent_audit_mutation()`):

1. `roles` — Seeded RBAC definitions (`OWNER`, `ADMIN`, `OPERATOR`, `READ_ONLY`)
2. `users` — Operator credentials (`scrypt` hash + salt) and active role foreign key
3. `network_configurations` — `PAPER`, `DEVNET`, `MAINNET` execution policy flags
4. `wallets` — Masked pubkeys separated strictly by network (`DEVNET` vs `MAINNET`)
5. `trading_accounts` — Isolated capital & compounding balance state per network
6. `trading_strategies` — Active direction mode, selected assets, Gemini analysis toggle
7. `risk_configurations` — Deterministic risk parameters (`0.25%` / `0.50%`, `MAX_LEVERAGE = 5`, `X250 = false`, optional `requireSmartMoneyConfirmation`)
8. `market_snapshots` — Persisted oracle/Jupiter prices, divergence %, JLP liquidity, and indicators
9. `trading_decisions` — Every AI/deterministic decision, confidence score, and rejection rationale
10. `idempotency_keys` — Duplicate order prevention table scoped by network
11. `positions` — Open/closed positions including `partial_closed_size_usd`, `tp_request_pubkey`, `sl_request_pubkey`
12. `orders` — Order execution intents and status lifecycle
13. `position_requests` — Jupiter-aligned request ledger (`OPEN`, `INCREASE`, `DECREASE`, `CLOSE`, `TP`, `SL`, `CANCEL_TPSL`)
14. `transaction_records` — Real transaction signatures, slot, error, and simulation status (never fabricated)
15. `realized_pnl` — Immutable record of closed trade realized PnL
16. `capital_ledger` — Double-entry style capital movements (collateral lock/release, fees, profits)
17. `compounding_history` — Strictly verified realized profit reinvestment log
18. `audit_events` — Append-only SHA-256 hash-chained ledger protected by PostgreSQL trigger `trg_audit_events_immutable`
19. `alerts` — Webhook delivery history with masked destination metadata
20. `worker_heartbeats` — Worker ID, tick count, RPC latency, and restart recovery counters
21. `release_gates` — 12 Mainnet readiness gates blocking real execution

## 2. Parameterized Repository Adapter (`server/db.ts`)
- Uses `pg.Pool` with discrete env vars (`SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME`) plus optional `SQL_PORT` (defaults to `5432`, validated integer `1..65535`) and `SQL_SSL` (defaults to `false`; set `true` for managed/remote TLS PostgreSQL).
- Neither `SQL_PORT` nor `SQL_SSL` is required for `PAPER` mode or JSON WAL persistence.
- Strictly parameterized SQL (`$1, $2, ...`) — zero string concatenation with untrusted input.
- Verifies live schema via `information_schema.tables` on `/api/db/health`.
- Standalone CLI migration runner: `npx tsx scripts/migrate.ts`.

## 3. Runtime Fallback Behavior
When PostgreSQL environment credentials are not provisioned in the hosting container, the server **never crashes and never claims PostgreSQL is connected**. It reports:
- `mode: "JSON_WAL"`
- `postgresConnected: false`
- `status: "FALLBACK_JSON_WAL"`
while persisting atomically to `data/gods-perps-state.json` (schemaVersion 2) with full SHA-256 audit hash-chain verification and restart recovery.

## 4. Runtime Separation & Backup Tooling
- Runtime state and backups are excluded from Git via `.gitignore` (`data/`, `backups/`, `*.state.json`).
- Standalone backup script: `npx tsx scripts/backup.ts` creates an atomic snapshot in `backups/`, verifies the SHA-256 audit hash chain, and prints the safe `pg_dump` command hint when PostgreSQL credentials are configured.
