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
| Stop-Loss-Risk-First Engine & Strict Live Cost Validation | `TESTED` | `server/risk.ts` + `server/jupiter.ts`: `0.25%` / `0.50%`, universal `MAX_LEVERAGE = 5` (X250 disabled across API/worker/quote/UI), blocks missing live fee/borrow/slippage/maintenance margin/liquidation distance and non-positive net R:R (zero baseline substitution). |
| Network Controller (`PAPER`/`DEVNET`/`MAINNET`) & Env Config | `VERIFIED` | Zero-credential `PAPER` ready; separate public RPC defaults (`SOLANA_DEVNET_RPC_URL` / `SOLANA_RPC_URL`); `ACTIVE_NETWORK=MAINNET` and `MAINNET_EXECUTION_LOCK=false` refused; isolated state buckets. |
| Full/Partial Close & Position Request Lifecycle | `TESTED` | `OPEN`/`TP`/`SL`/`DECREASE`/`CLOSE` request tracking, `poolLiquidityAtOpenUsd`, UTC dailyTxCount rollover, crash recovery marks in-flight requests `FAILED`. |
| Tx Instruction Decoding, Allowlist & Wallet Identity | `TESTED` | `server/signer.ts` + `server/jupiter.ts`: decodes legacy & v0 `VersionedTransaction` before allowlist check and simulation; enforces `verifyWalletIdentity()` and Devnet/Mainnet separation. |
| KMS/HSM Live Signing Adapter Interface | `BLOCKED` | `KmsSignerAdapter` boundary implemented; requires AWS/GCP KMS, Vault, or Turnkey credentials + independent security review. |
| Smart Money Intelligence Engine (`server/smartMoney.ts`) | `TESTED` | Continuous background refresh, paginated RPC signatures, closed-vs-open separation, realized PnL, `<20%` drawdown, `>=50` trades eligibility, wallet dedup, stale rejection, decision gate (`requireSmartMoneyConfirmation`), `POST /api/smart-money/refresh`. Reports `NOT_CONFIGURED` / `DEGRADED` honestly when unset. |
| Auth & RBAC (`OWNER`/`ADMIN`/`OPERATOR`/`READ_ONLY`) | `VERIFIED` | `scrypt`, HMAC Bearer token in memory only, one-time first-run Owner claim, protected mutation routes (live `401` check passed). |
| PostgreSQL 21-Table Schema & Repository (`server/db.ts`) | `TESTED` | DDL verified for 21 tables + append-only trigger; `SQL_PORT`/`SQL_SSL` validated and optional; live Postgres connection `BLOCKED` until `SQL_*` env vars are supplied. |
| Durable JSON WAL Fallback, Backup Script & Audit Chain | `VERIFIED` | Atomic persistence, `scripts/backup.ts`, `.gitignore` separation (`data/`, `backups/`), tamper detection, restart recovery, secret redaction. |
| Backtesting Simulator & Discord/Telegram Alerts | `TESTED` | Zero-lookahead Coinbase backtest (clamped to `MAX_LEVERAGE = 5`) and optional SSRF-protected webhooks. |
| CI Workflow (`.github/workflows/ci.yml`), `PAPER_CERTIFICATION` Release Gate & Policy | `IMPLEMENTED` | `bun.lock` + `bun install --frozen-lockfile`; manual `release.yml` locked to `PAPER_CERTIFICATION` with `confirm_mainnet_locked == true`; `RELEASE_POLICY.md` separates PAPER certification from live Mainnet authorization. Remote GitHub Actions / PR creation `BLOCKED` (no `.git` remote in workspace). |
| Deployment (`Dockerfile`, `docker-compose.yml`) | `IMPLEMENTED` | Ready for containerized deployment with optional Postgres 16. |
| Real Mainnet Order Execution | `BLOCKED` | Strictly locked (`MAINNET_EXECUTION_LOCK = true`) pending all 12 release gates and owner approval. |
