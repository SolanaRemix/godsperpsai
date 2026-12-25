# GODS PERPS AI — Implementation Status Matrix (V1.0 Stable)

Status vocabulary:
- `IMPLEMENTED` — Code written in repository
- `INTEGRATED` — Wired across server, worker, and UI
- `TESTED` — Automated unit/integration tests executed and passing
- `VERIFIED` — Independently checked against live external APIs or running HTTP endpoints
- `BLOCKED` — Requires external provisioning, credentials, or owner approval

| Capability | Status | Notes |
| --- | --- | --- |
| Live Market Stats, Pool Info & Positions (`perps-api.jup.ag/v1`) | `VERIFIED` | Replaced dead `api.jup.ag/price/v2` (HTTP 404). Verified HTTP 200 on `/v1/market-stats`, `/v1/pool-info`, and `/v1/positions`. |
| Coinbase 15m Candles & Indicators (EMA/RSI/MACD/ATR) | `VERIFIED` | Live candles feeding deterministic strategy & charting. |
| Oracle/Jupiter Price Divergence & Pool Liquidity Guards | `TESTED` | Blocks trades with `>2.5%` divergence or `<$10,000` liquidity or size > pool liquidity. |
| Mainnet & Devnet Program Executability & Genesis Check | `VERIFIED` | Independent public RPCs verified (`getGenesisHash` enforced before simulation/reads). Mainnet `executable: true`; Devnet `executable: false` (blocks Devnet execution). |
| Stop-Loss-Risk-First Engine & Anti-Martingale Sizing | `TESTED` | `server/risk.ts`: `0.25%` initial risk budget, `0.50%` aggregate open risk, `2x` default / `5x` hard max (X250 disabled), `5%` drawdown, `1.5%` daily loss, `1` open position, `2` consecutive losses, `75` confidence, `15%` min liq distance, `20 bps` slippage, `0%` auto reinvest, honest `costSource`. |
| Network Controller (`PAPER`/`DEVNET`/`MAINNET`) & Env Config | `VERIFIED` | Zero-credential `PAPER` ready; separate public RPC defaults (`SOLANA_DEVNET_RPC_URL` / `SOLANA_RPC_URL`); `ACTIVE_NETWORK=MAINNET` and `MAINNET_EXECUTION_LOCK=false` refused; isolated state buckets. |
| Full/Partial Close & Position Request Lifecycle | `TESTED` | `OPEN`/`TP`/`SL`/`DECREASE`/`CLOSE` request tracking, `poolLiquidityAtOpenUsd`, UTC dailyTxCount rollover, crash recovery marks in-flight requests `FAILED`. |
| Tx Instruction Decoding, Allowlist & Wallet Identity | `TESTED` | `server/signer.ts` + `server/jupiter.ts`: decodes legacy & v0 `VersionedTransaction` before allowlist check and simulation; enforces `verifyWalletIdentity()` and Devnet/Mainnet separation. |
| KMS/HSM Live Signing Adapter Interface | `BLOCKED` | `KmsSignerAdapter` boundary implemented; requires AWS/GCP KMS, Vault, or Turnkey credentials + independent security review. |
| Smart Money Background Intelligence (`server/smartMoney.ts`) | `INTEGRATED` | Honest `JupiterSmartMoneyProvider` using `SMART_MONEY_WALLETS` + real Solana RPC signatures + Jupiter `/v1/positions` closed-position PnL; reports `NOT_CONFIGURED` / 0 wallets when unset. |
| Auth & RBAC (`OWNER`/`ADMIN`/`OPERATOR`/`READ_ONLY`) | `VERIFIED` | `scrypt`, HMAC Bearer token in memory only, one-time first-run Owner claim, protected mutation routes (live `401` check passed). |
| PostgreSQL 21-Table Schema & Repository (`server/db.ts`) | `TESTED` | DDL verified for 21 tables + append-only trigger; `SQL_PORT`/`SQL_SSL` validated and optional; live Postgres connection `BLOCKED` until `SQL_*` env vars are supplied. |
| Durable JSON WAL Fallback, Backup Script & Audit Chain | `VERIFIED` | Atomic persistence, `scripts/backup.ts`, `.gitignore` separation (`data/`, `backups/`), tamper detection, restart recovery, secret redaction. |
| Backtesting Simulator & Discord/Telegram Alerts | `TESTED` | Zero-lookahead Coinbase backtest and optional SSRF-protected webhooks. |
| CI Workflow (`.github/workflows/ci.yml`), Release Gate & Policy | `IMPLEMENTED` | Switched to `bun.lock` + `bun install --frozen-lockfile`; added manual `release.yml` requiring `confirm_mainnet_locked == true` and `RELEASE_POLICY.md`. Remote GitHub Actions execution `BLOCKED` (no `.git` remote in workspace). |
| Deployment (`Dockerfile`, `docker-compose.yml`) | `IMPLEMENTED` | Ready for containerized deployment with optional Postgres 16. |
| Real Mainnet Order Execution | `BLOCKED` | Strictly locked (`MAINNET_EXECUTION_LOCK = true`) pending all 12 release gates and owner approval. |
