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
