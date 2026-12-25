# GODS PERPS AI — Database Specification (V1.0 Stable)

## 1. Authoritative Schema (`migrations/001_init.sql` + `migrations/002_v1_risk_consistency.sql`)
Complete idempotent PostgreSQL DDL defining **21 core tables** (plus `schema_migrations` version tracking managed by `server/db.ts`) and an append-only audit mutation trigger (`prevent_audit_mutation()`). Forward migration `migrations/002_v1_risk_consistency.sql` is strictly non-destructive (no drops/truncates/deletes), preserves existing historical rows (`NOT VALID` constraints on historical tables enforce all future writes without breaking legacy records), and aligns existing databases to V1.0 defaults:

1. `roles` — Seeded RBAC definitions (`OWNER`, `ADMIN`, `OPERATOR`, `READ_ONLY`)
2. `users` — Operator credentials (`scrypt` hash + salt) and active role foreign key
3. `network_configurations` — `PAPER`, `DEVNET`, `MAINNET` execution policy flags (`MAINNET` locked)
4. `wallets` — Masked pubkeys separated strictly by network (`DEVNET` vs `MAINNET`)
5. `trading_accounts` — Isolated capital & compounding balance state per network
6. `trading_strategies` — Active direction mode, selected assets, Gemini analysis toggle
7. `risk_configurations` — Deterministic V1.0 risk defaults (`risk_per_trade_pct = 0.25`, `max_aggregate_open_risk_pct = 0.50`, `maintenance_margin_ratio = 0.005`, `default_leverage = 2`, `max_leverage_cap = 5`, `max_account_drawdown_pct = 5`, `max_daily_loss_pct = 1.5`, `max_position_exposure_pct = 10`, `max_open_positions = 1`, `max_consecutive_losses = 2`, `min_confidence_score = 75`, `min_liquidation_distance_pct = 15`, `max_slippage_bps = 20`, `reinvest_realized_profit_pct = 0`, `experimental_x250_enabled = FALSE`, `default_stop_loss_pct = 2.0`, `default_take_profit_pct = 4.0`, `daily_spending_limit_usd = 25000`, `require_smart_money_confirmation = FALSE`) with `CHECK` constraints enforcing `1x–5x` leverage, `X250 = FALSE`, `min_liquidation_distance_pct >= 15`, and `max_slippage_bps <= 20`. Rows loaded by `server/db.ts` pass through `sanitizeRiskConfigFromDb()`.
8. `market_snapshots` — Persisted oracle/Jupiter prices, divergence %, JLP liquidity, and indicators
9. `trading_decisions` — Every AI/deterministic decision, confidence score, rejection rationale, and `recommended_leverage CHECK (1..5)`
10. `idempotency_keys` — Duplicate order prevention table scoped by network
11. `positions` — Open/closed positions including `leverage CHECK (1..5)`, `partial_closed_size_usd`, `tp_request_pubkey`, `sl_request_pubkey`
12. `orders` — Order execution intents including `requested_leverage CHECK (IS NULL OR 1..5)` and status lifecycle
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
