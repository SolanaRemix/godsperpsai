# GODS PERPS AI — API Specification (V1.0 Stable)

All mutation endpoints enforce role-based access control via `Authorization: Bearer <token>`. Unauthenticated callers receive HTTP `401`. Insufficient role receives HTTP `403`. Tokens are held strictly in browser memory (never `localStorage` or `sessionStorage`).

## Public Read-Only Endpoints
- `GET /api/health` — Liveness, active network, worker ID, heartbeat, `mainnetLock: true`, `postgresConfigured`.
- `GET /api/db/health` — Live PostgreSQL health check verifying `migrations/001_init.sql` (21 tables) or reporting honest `FALLBACK_JSON_WAL` status.
- `GET /api/network/status` — Active network mode, Devnet/Mainnet RPC & wallet mask status, Devnet program executability, switch eligibility.
- `GET /api/state` — Full dashboard snapshot including `markets` (with live Jupiter v1 `poolInfo`, `jupiterPrice`, `priceDivergencePct`), `positions`, `positionRequests`, `capital`, `signer`, `auth`, `network`, `db`, `auditLog`, `releaseGates`, `alerts`, `backtestRuns`.
- `GET /api/stream` — Server-Sent Events stream pushing tick updates and heartbeats.
- `GET /api/audit/verify` — Verifies every consecutive SHA-256 hash link from `GENESIS`.
- `GET /api/env/status` — Environment & credential readiness report (zero-secret boolean status, public RPC defaults, `SQL_PORT`/`SQL_SSL` validation, `mainnetExecutionLock: true`).
- `GET /api/smart-money/status` — Smart Money background intelligence status (`NOT_CONFIGURED` / `ACTIVE` / `DEGRADED`), eligibility stats (`>=50` trades, PnL `>0`, DD `<20%`), deduplication count, and health telemetry.
- `POST /api/smart-money/refresh` *(ADMIN)* — Triggers immediate Smart Money refresh across configured `SMART_MONEY_WALLETS` and appends an audit event.
- `GET /api/alerts/status` — Masked Discord/Telegram webhook configuration and delivery history.
- `GET /api/docs/:name` — Allowlisted single-source-of-truth markdown docs.

## Authentication & RBAC
- `GET /api/auth/status` — Returns `{ authenticated, user, setupRequired, envOwnerConfigured, enforcementActive }`.
- `POST /api/auth/claim-owner` — One-time initial Owner setup (available only when `GODS_OWNER_PASSCODE` is unset and zero users exist). Locks permanently once claimed (HTTP `409`).
- `POST /api/auth/login` — Verifies credentials via `scrypt` + `timingSafeEqual`; returns `{ ok, token, user }`.
- `GET /api/auth/users` *(OWNER)* — Lists operator accounts (no password hashes or salts).
- `POST /api/auth/users` *(OWNER)* — Creates `ADMIN`, `OPERATOR`, or `READ_ONLY` account.

## Network Control
- `POST /api/network/switch` *(ADMIN)* — Switches between isolated `PAPER` and `DEVNET` buckets. Refuses `MAINNET` (HTTP `403`). Refuses switch when open positions exist, requests are pending, or Autopilot is `RUNNING` (HTTP `409`).

## Configuration & Safety
- `PATCH /api/config` *(ADMIN)* — Updates Autopilot status, direction mode, selected assets, Gemini flag, and deterministic risk caps (`riskPerTradePct`, `maxAggregateOpenRiskPct`, `maintenanceMarginRatio`, `requireSmartMoneyConfirmation`). Enforces `defaultLeverage <= 5`, `maxLeverageCap <= 5`, rejects `experimentalX250Enabled: true`, and rejects starting Autopilot outside `PAPER` mode while real execution is locked.
- `POST /api/kill-switch` *(OPERATOR to activate; ADMIN/OWNER to clear)* — Emergency halt closing all open paper positions and locking trading.
- `POST /api/signer/revoke` *(ADMIN to revoke; OWNER to lift)* — Emergency revocation of isolated signer authority.
- `POST /api/risk/reset-cooldown` *(ADMIN)* — Resets consecutive loss brake and cooldown after review.

## Markets, Execution & Diagnostics
- `POST /api/market/refresh` — Triggers immediate live market refresh across SOL/BTC/ETH.
- `POST /api/ai/analyze` *(OPERATOR)* — Runs hybrid AI + deterministic strategy evaluation with advisory/optional-gated Smart Money telemetry.
- `POST /api/positions/paper-open` *(OPERATOR)* — Opens a paper position after universal `MAX_LEVERAGE = 5` check, strict live cost verification (fee/borrow/slippage/maintenance margin/liquidation distance/net R:R), tier, divergence, liquidity, and idempotency checks.
- `PATCH /api/positions/:id/tpsl` *(OPERATOR)* — Updates Stop-Loss / Take-Profit prices and appends `PositionRequestRecord` entries.
- `POST /api/positions/:id/partial-close` *(OPERATOR)* — Closes `closeFraction` (`0.05..0.99`) of an open position, realizing pro-rata PnL and compounding verified profits only.
- `POST /api/positions/:id/close` *(OPERATOR)* — Full position close with compounding accounting and audit hash record.
- `POST /api/mainnet/attempt-order` — Always refuses with HTTP `403` (`MAINNET_EXECUTION_LOCK`) and records an immutable audit event.
- `POST /api/jupiter/rpc-check` — Probes Solana `MAINNET` or `DEVNET` RPC latency, slot, and `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` executability.
- `GET /api/audit/export` *(ADMIN)* — Downloads full SHA-256 hash-chained audit JSON.
- `POST /api/paper/reset` *(ADMIN)* — Resets paper collateral (only allowed in `PAPER` mode).

## Backtesting & Alerts
- `POST /api/backtest/run` *(OPERATOR)* — Runs zero-lookahead historical backtest on Coinbase candles.
- `PUT /api/alerts/preferences` *(ADMIN)* — Updates channel and event notification toggles.
- `POST /api/alerts/discord` *(ADMIN)* — Sets/clears memory Discord webhook URL (HTTPS allowlisted).
- `POST /api/alerts/telegram` *(ADMIN)* — Sets/clears memory Telegram bot token & chat ID.
- `POST /api/alerts/test` *(ADMIN)* — Dispatches verified test webhook alert.
