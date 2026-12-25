# IMPLEMENTATION_STATUS.md

Every capability maps to exactly one authoritative implementation and one status tag: `PLANNED`, `IMPLEMENTED`, `INTEGRATED`, `TESTED`, `VERIFIED`, `BLOCKED`.

> **Environment Note**: This workspace started from a standalone template (not a pre-cloned `SolanaRemix/gods-perps` branch / PR #2). No PR #2 was merged or modified, and no external Solana Mainnet wallet or KMS signer key is provisioned here.

| Capability | Authoritative Module | Status | Notes |
| --- | --- | --- | --- |
| Live Market Feed (SOL/BTC/ETH 15m OHLCV + spot) | `server/market.ts` | INTEGRATED | Uses Coinbase Exchange + Binance failover + Jupiter Price API v2 |
| Technical Indicators (EMA 9/21/50/200, RSI, MACD, ATR) | `server/market.ts` | TESTED | Covered by unit tests |
| Hybrid AI Engine (Gemini Interactions API `gemini-helium`) | `server/aiEngine.ts` | INTEGRATED | Falls back transparently to `DETERMINISTIC_ONLY` if `GEMINI_API_KEY` is absent |
| Deterministic Risk & Dynamic Leverage Engine | `server/risk.ts` | TESTED | Blocks kill switch, drawdown, daily loss, cooldown, martingale, stale prices, X250 without opt-in |
| Experimental X250 Size-Tier Cap | `server/risk.ts`, `server/types.ts` | TESTED | Disabled by default; inverse size-tier leverage caps enforced |
| Compounding Ledger (Verified Realized Profit Only) | `server/worker.ts` | TESTED | Never compounds unrealized gains |
| 15-State Lifecycle & Idempotent Worker | `server/worker.ts` | TESTED | Survives restart, enforces closure before reopen |
| Durable WAL Store & SHA-256 Hash-Chained Audit Log | `server/store.ts` | VERIFIED | Atomic temp-file rename + chain verification API & tests |
| Jupiter Perps Program ID & PDA Derivation | `server/jupiter.ts` | INTEGRATED | Official program `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`, read-only RPC |
| Isolated Signer Policy Guard | `server/signer.ts` | IMPLEMENTED | Policy checks, masking, revocation, spending limit active |
| KMS/HSM Private Key Signing & Anchor Tx Execution | External / `server/signer.ts` | BLOCKED | Awaiting independent signer review, `SOLANA_RPC_URL`, and `ENCRYPTED_SIGNER_KEYREF` |
| Mainnet Live Order Execution | `server/jupiter.ts`, `server.ts` | BLOCKED | Strictly locked (`MAINNET_EXECUTION_LOCK=true`) until all 12 release gates pass |
| Backtesting Simulation Module (SOL/BTC/ETH) | `server/backtest.ts` | IMPLEMENTED | Historical Coinbase/Binance OHLCV ingestion, zero-lookahead hybrid risk replay, equity/drawdown/Sharpe metrics, optional Gemini review |
| Alerting Webhook Service (Discord & Telegram) | `server/alerts.ts` | IMPLEMENTED | HTTPS allowlisted hosts, `redirect: 'error'`, in-memory secret storage, masked status, 30s risk throttling, delivery history |
| Control Center UI (Mobile-First Dark Glass) | `src/` | IMPLEMENTED | Overview, Markets & AI, Backtest, Alerts, Positions & Capital, Activity & Audit, Security & Gates |
