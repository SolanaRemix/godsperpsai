# GODS PERPS AI — Acceptance Evidence (V1.0 Stable)

## 1. Live External Protocol Evidence
- **Jupiter Perps v2 Docs**: `https://perps-api.jup.ag/v2/docs` embeds OpenAPI spec targeting `https://perps-api.jup.ag/v1`.
- **Dead Endpoint Eliminated**: `https://api.jup.ag/price/v2` returned HTTP `404`; removed from `server/market.ts`.
- **Verified Live REST Endpoints**:
  - `GET https://perps-api.jup.ag/v1/market-stats?mint=...` → HTTP `200`
  - `GET https://perps-api.jup.ag/v1/pool-info?mint=...` → HTTP `200` (SOL sample confirmed `longAvailableLiquidity`, `shortAvailableLiquidity`, `longBorrowRatePercent`, `openFeePercent`, `maxRequestExecutionSec`, `maxPriceImpactFeePercent`).
  - `GET https://perps-api.jup.ag/v1/positions?walletAddress=11111111111111111111111111111111&includeClosedPositions=false` → HTTP `200` (`{"dataList":[],"count":0}`).
- **On-Chain Program Check (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`)**:
  - **Solana Mainnet**: `exists: true, executable: true, owner: BPFLoaderUpgradeab1e11111111111111111111111`
  - **Solana Devnet**: `exists: true, executable: false, owner: 11111111111111111111111111111111`
- **Release Audit Fixes Verified**:
  - Gate #1 updated to `VERIFIED` (read-only protocol verification); Gates #2–#5 remain strictly `BLOCKED`.
  - `closePosition()` now records confirmed `CLOSE` `PositionRequestRecord` entries and increments `dailyTxCount`.
  - `dailyTxCountDayKey` rolls over automatically inside worker ticks at UTC midnight.
  - `poolLiquidityAtOpenUsd` persisted on every opened position when Jupiter `/v1/pool-info` is available.
  - `simulateSerializedTransaction()` dead property read removed; added 8s timeout + `redirect: 'error'`.
  - `PostgresRepository.getCachedHealth()` feeds `/api/state` truthfully; `DurableStore.setAuditListener()` mirrors events to Postgres when configured.
  - `resetPaperAccount()` clears `positionRequests` while preserving the SHA-256 audit hash chain.
  - `runTick()` enforces `activeNetwork === 'PAPER'` defense-in-depth before automated entries.
  - Round 3 `server/risk.ts`: Added Jupiter pool capacity check (`availLiq >= 10_000 && positionSizeUsd > availLiq`) and SL/TP directionality validation relative to entry price (`LONG`: `SL < price < TP`; `SHORT`: `TP < price < SL`).
  - Round 3 `server/aiEngine.ts`: Passed live `jupiterPrice`, `priceDivergencePct`, and `poolInfo` (long/short liquidity, utilization, open fee) to the Gemini prompt payload and derived `expectedFeeBps` from live `poolInfo.openFeePercent * 100`.

## 2. Automated Test Suite Evidence
Executed via `npm test` (`tsx --test tests/engine.test.ts`):
- Technical indicators (EMA 9/21/50/200, RSI, MACD, ATR)
- Deterministic risk engine (kill switch, X250 explicit opt-in, size-tier caps, stale data, consecutive loss, daily loss, duplicate idempotency, anti-martingale sizing, realized-only compounding)
- Jupiter adapter PDA derivation, quote computation, Mainnet execution lock
- SHA-256 audit hash-chain tamper detection & secret redaction
- Restart recovery & re-enforcement of `mainnetLock: true`
- Backtesting zero-lookahead simulation on SOL/BTC/ETH
- Webhook HTTPS allowlist, SSRF rejection & credential masking
- NetworkController bucket isolation, `403` Mainnet block, `409` open-position switch refusal
- Signer program allowlist, Devnet/Mainnet wallet separation, daily tx limit, KMS `BLOCKED` boundary
- Oracle divergence guard (`>2.5%`) & thin JLP pool liquidity guard (`<$10,000`)
- Partial close (50%), TP/SL lifecycle request records, in-flight restart recovery (`FAILED`), emergency kill switch
- Auth/RBAC first-run owner claim locking, `scrypt` login, role token verification, iframe-safe security headers
- PostgreSQL DDL verification confirming all 21 required tables + `prevent_audit_mutation` trigger

## 3. Known External Blockers (Honest Disclosure)
1. **PostgreSQL Instance**: `SQL_HOST`, `SQL_USER`, `SQL_PASSWORD`, `SQL_DB_NAME` are not provisioned in this container; runtime operates safely on durable JSON WAL (`FALLBACK_JSON_WAL`). `SQL_PORT` (default `5432`) and `SQL_SSL` (default `false`) are optional and only used when PostgreSQL is configured.
2. **KMS/HSM Signer**: `ENCRYPTED_SIGNER_KEYREF` and independent security review are required before any live signing can occur.
3. **Dedicated Solana RPC & Wallets**: `SOLANA_RPC_URL` and `SOLANA_DEVNET_RPC_URL` default safely to free public read-only endpoints (`https://api.mainnet-beta.solana.com` and `https://api.devnet.solana.com`) with cluster genesis-hash verification (`Mainnet: 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`, `Devnet: EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`). Separate `TRADING_SIGNER_PUBKEY` / `DEVNET_SIGNER_PUBKEY` and dedicated RPC are still recommended/required for live trading.
4. **Devnet Execution**: Jupiter Perpetuals program `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` is NOT executable on Solana Devnet (`owner: 11111111111111111111111111111111`).
5. **Standalone Workspace**: This AI Studio workspace is not connected to a git remote (`SolanaRemix/godsperpsai`), so PR #2 cannot be inspected or updated from here (`bun.lock` is present and preserved untouched).

## 4. Environment Configuration Verification
- `PAPER` mode operates with zero paid services, wallet keys, signer credentials, PostgreSQL credentials, Gemini API key, or alert webhooks.
- `MAINNET_EXECUTION_LOCK` remains immutable `true` (attempts to set `MAINNET_EXECUTION_LOCK=false` or `ACTIVE_NETWORK=MAINNET` are refused with audit warnings).
- Free public RPC connectivity verified independently on 2026-12-25:
  - `https://api.devnet.solana.com` → `genesisHash: EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`, `slot: 537026245`, `latency: 126ms`, Jupiter Perps `executable: false`.
  - `https://api.mainnet-beta.solana.com` → `genesisHash: 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`, `slot: 485886559`, `latency: 126ms`, Jupiter Perps `executable: true`.

## 5. V1.0 Final Gap Closure Summary
- **Phase 1 (CI & Release Policy)**: Updated `.github/workflows/ci.yml` to use `bun.lock` + `bun install --frozen-lockfile`; added manual `.github/workflows/release.yml` requiring `confirm_mainnet_locked == true`; separated `data/`, `backups/`, and `*.state.json` in `.gitignore`; added `RELEASE_POLICY.md`.
- **Phase 2 (Stop-Loss-Risk-First Engine)**: Replaced collateral-first sizing in `server/risk.ts` with stop-loss-risk-first sizing (`0.25%` per trade, `0.50%` aggregate open risk, `2x` default / `5x` hard max, X250 disabled, `5%` drawdown, `1.5%` daily loss, `1` open position, `2` consecutive losses, `75` min confidence, `15%` min liq distance, `20 bps` slippage, `0%` auto reinvest, honest `costSource: 'LIVE_JUPITER_POOL' | 'BASELINE_ESTIMATE'`). Enforced hard clamp on `PATCH /api/config`, `server/aiEngine.ts`, and `DurableStore.load()`.
- **Phase 3 (Tx Instruction Decoding & KMS Adapter)**: Added `decodeSerializedTransactionPrograms()` (legacy & v0 `VersionedTransaction`), `verifyWalletIdentity()`, and `KmsSignerAdapter` in `server/signer.ts`; wired instruction decoding inside `simulateSerializedTransaction()` in `server/jupiter.ts` before genesis check and RPC simulation.
- **Phase 5 (Smart Money Honesty)**: Added `JupiterSmartMoneyProvider` in `server/smartMoney.ts`, wired to `GET /api/smart-money/status` and `/api/state`. Reports `NOT_CONFIGURED` / 0 wallets when `SMART_MONEY_WALLETS` is unset (zero fabricated wallets).
- **Phase 6 (Backup & Audit Script)**: Added `scripts/backup.ts` for atomic JSON WAL backup, SHA-256 audit chain verification, and PostgreSQL `pg_dump` guidance.

## 6. Post-Push Audit & Final Corrections
- **Universal 5x Leverage Enforcement**: Exported `MAX_LEVERAGE = 5`, `DEFAULT_LEVERAGE = 2`, `X250_ENABLED = false` in `server/types.ts` (preserving `JUPITER_CUSTODY_INFO` protocol tiers separately). Enforced rejection of `6x`, `10x`, `50x`, `250x` and `experimentalX250Enabled: true` across `server/risk.ts`, `server/jupiter.ts` (`buildQuote`), `server/worker.ts` (`openPaperPosition`), `server/aiEngine.ts`, `server/backtest.ts`, `server.ts` (Zod schemas & handlers), `server/store.ts` (`load()`), and UI (`OverviewView`, `MarketsView`, `BacktestView`).
- **Complete Smart Money Intelligence (`server/smartMoney.ts`)**: Added continuous background refresh (`startLoop()`), paginated RPC signature fetching, closed-vs-open separation, realized PnL, cumulative max drawdown scoring, recent activity weighting, base58 wallet deduplication, `>=50` trades / positive PnL / `<20%` drawdown eligibility, stale rejection, error/health reporting, `POST /api/smart-money/refresh`, and optional decision engine gating (`requireSmartMoneyConfirmation`).
- **Strict Live Risk Validation (`server/risk.ts`, `server/jupiter.ts`, `server/market.ts`)**: Blocks new entries and quotes whenever live pool fee, borrow rate, verified slippage (`slippageVerified`), maintenance margin ratio, or liquidation distance is missing or net reward-to-risk is non-positive after all costs — zero baseline estimate substitution.
- **Release Separation**: Updated `.github/workflows/release.yml` and `RELEASE_POLICY.md` to enforce `release_type: PAPER_CERTIFICATION` with `confirm_mainnet_locked == true`, separate from live Mainnet authorization.
- **Workspace Git Limitation**: This AI Studio environment has no `.git` directory or remote attached to `https://github.com/SolanaRemix/godsperpsai`; changes could not be pushed to a feature branch or PR from here. Bun (`bun install --frozen-lockfile`, `bun run lint`, `bun run test`, `bun run build`) is executed directly in this container.

