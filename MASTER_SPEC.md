# GODS PERPS AI — Master Specification (V1.0 Stable)

## 1. Mission & Scope
Autonomous Jupiter Perpetuals trading control center for **SOL**, **BTC**, and **ETH** perpetual markets with strict capital protection, hybrid AI + deterministic strategy evaluation, isolated network buckets (`PAPER`, `DEVNET`, `MAINNET`), and immutable SHA-256 hash-chained audit logging.

- **Official Program ID**: `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`
- **Official OpenAPI Reference**: `https://perps-api.jup.ag/v2/docs` (REST base `https://perps-api.jup.ag/v1`)
- **Primary Environment Lock**: `MAINNET_EXECUTION_LOCK = true` (immutable until all 12 release gates are verified and explicit owner approval is granted)

## 2. Authoritative Architecture
Single source of truth across backend modules:
- **Market Data**: `server/market.ts` — parallel Jupiter Perps v1 (`/v1/market-stats`, `/v1/pool-info`) + Coinbase Exchange 15m candle feed for technical indicators (EMA 9/21/50/200, RSI 14, MACD, ATR 14) with `2.5%` oracle price divergence protection.
- **Jupiter Adapter**: `server/jupiter.ts` — authoritative `/v1/market-stats`, `/v1/pool-info`, `/v1/positions`, `/v1/collateral-limits`, increase/decrease/TP/SL/cancel tx builders, pre-flight simulation guard, Devnet + Mainnet RPC health checks, and locked Mainnet execution guard.
- **Hybrid Strategy Engine**: `server/aiEngine.ts` — deterministic scoring combined with optional Gemini (`@google/genai`) confirmation, clamped to `5x` max (X250 disabled). AI can never override deterministic risk controls.
- **Deterministic Risk Engine**: `server/risk.ts` — stop-loss-risk-first position sizing (`0.25%` per trade, `0.50%` aggregate open risk, `2x` default leverage, `5x` hard max, X250 disabled, `5%` max account drawdown, `1.5%` daily loss limit, `1` open position, `2` consecutive losses max, `75` min confidence, `15%` min liquidation distance, `20 bps` max slippage, `0%` auto profit reinvestment), honest `costSource` (`LIVE_JUPITER_POOL` vs `BASELINE_ESTIMATE`), anti-martingale loss decay, inverse size-tier leverage caps, price divergence guard, and JLP pool liquidity guard.
- **Network Controller**: `server/network.ts` — isolated `PAPER` / `DEVNET` / `MAINNET` state buckets, refusing `MAINNET` switching (HTTP 403) and refusing switches with open positions, unresolved requests, or RUNNING autopilot (HTTP 409).
- **Isolated Signer Boundary**: `server/signer.ts` — base64 legacy/v0 transaction instruction decoding (`decodeSerializedTransactionPrograms()`), program ID allowlist, `verifyWalletIdentity()`, Devnet/Mainnet wallet separation, daily notional and tx-count caps, and `KmsSignerAdapter` boundary (`BLOCKED` without external KMS + unlocked mainnet).
- **Smart Money Intelligence**: `server/smartMoney.ts` — `JupiterSmartMoneyProvider` tracking only explicitly configured `SMART_MONEY_WALLETS` using real Solana RPC signatures and Jupiter `/v1/positions?includeClosedPositions=true` realized PnL evidence (`NOT_CONFIGURED` / 0 wallets when unset; advisory only).
- **Persistence & Backups**: `migrations/001_init.sql` (21 PostgreSQL tables + append-only audit trigger) + `server/db.ts` (`pg.Pool` parameterized repository) with atomic JSON WAL fallback (`server/store.ts`), runtime data separated from Git (`.gitignore`: `data/`, `backups/`, `*.state.json`), and `scripts/backup.ts` backup/audit-verification script.
- **CI/CD & Release Governance**: `.github/workflows/ci.yml` (`bun.lock` + `bun install --frozen-lockfile`), `.github/workflows/release.yml` (manual release gate requiring `confirm_mainnet_locked == true`), and `RELEASE_POLICY.md`.
- **Auth & RBAC**: `server/auth.ts` — `scrypt` password hashing, HMAC Bearer tokens held strictly in JS memory on the client, one-time first-run Owner claim, and role hierarchy (`READ_ONLY < OPERATOR < ADMIN < OWNER`).
- **Alerting & Backtesting**: `server/alerts.ts` (HTTPS allowlisted Discord/Telegram webhooks with SSRF blocking) and `server/backtest.ts` (zero-lookahead historical simulation).

## 3. Verified External Reality Checks
- `https://api.jup.ag/price/v2` returns HTTP 404 (replaced by `https://perps-api.jup.ag/v1/market-stats` and `/v1/pool-info`).
- On Solana **Mainnet**, `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` is `executable: true` owned by `BPFLoaderUpgradeab1e11111111111111111111111`.
- On Solana **Devnet**, `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` is `executable: false` owned by `11111111111111111111111111111111` (not deployed as executable on Devnet).
