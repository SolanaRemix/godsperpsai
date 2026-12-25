# MASTER_SPEC.md — GODS PERPS AI (Jupiter Autopilot X250)

## Mission
Autonomous AI + deterministic perpetuals trading control center targeting **Jupiter Perpetuals** (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) on Solana Mainnet for **SOL, BTC, and ETH** markets.

## Core Design Principles
1. **One Account. One Control Center. Automated Trading.**
2. **Deterministic Risk Supremacy**: AI (`gemini-helium` via `@google/genai` Interactions API) may propose `LONG`, `SHORT`, `HOLD`, or `CLOSE`, but **cannot** override drawdown limits, daily loss caps, exposure ceilings, consecutive-loss brakes, cooldowns, no-martingale sizing, slippage caps, or stale-price blocks.
3. **Experimental X250 Guard**: Maximum 250x leverage is supported in quote/risk math for eligible JLP pool positions subject to market size-tier caps, **strictly disabled by default** (`experimentalX250Enabled = false`). Default leverage is conservative (`3x`).
4. **Mainnet Lock Enforcement**: `MAINNET_EXECUTION_LOCK` remains **LOCKED** until all 12 release gates pass independent verification and explicit owner approval is recorded. All real-order requests are strictly refused and audited as `BLOCKED`.
5. **Zero Fabricated Metrics**: Live market prices and 15m OHLCV candles come directly from public exchange/Jupiter APIs. Paper positions never fabricate on-chain transaction signatures.

## Autonomous 15-State Lifecycle
`MARKET_MONITORING` → `SIGNAL_VALIDATION` → `RISK_VALIDATION` → `POSITION_QUOTE` → `TRANSACTION_BUILD` → `SECURE_SIGNING` → `TRANSACTION_EXECUTION` → `CONFIRMATION` → `ON_CHAIN_POSITION_READBACK` → `POSITION_MONITORING` → `EXIT_EVALUATION` → `VERIFIED_POSITION_CLOSURE` → `COOLDOWN` → `NEW_MARKET_ANALYSIS` → `REOPEN_QUALIFIED`.

No asset may reopen before its prior position transitions to `CLOSED`.

## Runtime Topology
- **Backend (`server.ts`)**: Express API + SSE live event bus + background `AutopilotWorker` (persists independently of open browser tabs).
- **Persistence (`server/store.ts`)**: Atomic write-rename durable state file (`data/gods-perps-state.json`) with tamper-evident SHA-256 hash-chained audit log.
- **Market Data (`server/market.ts`)**: Coinbase Exchange 15m candles (primary), Binance Public Klines (failover), Jupiter Price API v2 spot mark overlay, plus EMA 9/21/50/200, RSI 14, MACD 12/26/9, ATR 14, volume ratio, and reversal detection.
- **Jupiter Adapter (`server/jupiter.ts`)**: Official Program ID `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`, real PDA derivation, custody mint metadata (SOL, wBTC, wETH, USDC), read-only RPC health and account discovery.
- **Signer Guard (`server/signer.ts`)**: Isolated policy guard ensuring no private keys in browser code or logs, masked public key display, daily spending cap, and emergency revocation.
