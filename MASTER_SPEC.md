
---

## V1.4 Production Completion Addendum (2026-12-25)

1. **Minimal Environment Configuration**: `.env.example` consolidated to minimal required keys (`NODE_ENV`, `PORT`, `ACTIVE_NETWORK`, `MAINNET_EXECUTION_LOCK`, `SOLANA_RPC_URL`, `SOLANA_DEVNET_RPC_URL`, `JUPITER_PERPS_API_URL`, `DATABASE_URL`, `SESSION_SECRET`, `WALLET_MASTER_KEY`, `GEMINI_API_KEY`). Zero Turnkey or Privy dependencies.
2. **Initial Owner Bootstrap & Account Security**: First-run bootstrap defaults to `gxqstudio@gmail.com` (`role: OWNER`) requiring a fresh strong password (never hardcoded). Added email verification, password change, single-use 15-minute password reset tokens, `tokenVersion`-backed global session revocation, and sliding-window authentication rate limiting (`HTTP 429`).
3. **Dynamic `$10,000` Target/Max Notional Ceiling**: Raised `TARGET_NOTIONAL_USD` and `MAX_NOTIONAL_USD` from `$5,000` to `$10,000` strictly as a maximum risk-capped exposure ceiling derived from realized equity, collateral, stop-loss distance, fees, funding/borrow, slippage, maintenance margin, and liquidation distance (never guaranteed borrowed capital). Universal hard ceilings remain locked: `DEFAULT_LEVERAGE = 2`, `MAX_LEVERAGE = 5`, `X250_ENABLED = false`, `RISK_PER_TRADE = 0.25%`, `MAX_AGGREGATE_OPEN_RISK = 0.50%`, `MAX_DAILY_LOSS = 1.50%`, `MAX_ACCOUNT_DRAWDOWN = 5.00%`, `MAX_OPEN_POSITIONS = 1`, `AUTO_REINVESTMENT = 0%`, `MAINNET_EXECUTION_LOCK = true`.
4. **Timed Automation Sessions (1H / 4H / 8H / 24H)**: Added user-selectable session durations with live countdown, session PnL/trade counters, and explicit safe expiration policies (`STOP_NEW_ENTRIES_MANAGE_OPEN` or `CLOSE_AT_EXPIRATION`) — open leveraged positions are never abandoned on expiry.
5. **13-Step Guided Onboarding Wizard & Honest Custodial Disclosure**: Added an interactive 13-step setup checklist modal wired to live wallet/session/gate telemetry, inline scannable ISO/IEC 18004 QR deposit code, and explicit disclosure that server-decrypted hot-wallet signing for autonomous trading is custodial (not trustless self-custody).


---

## V1.5 Master Architecture Summary
- **Platform**: Google Cloud Run (Bun container, role-separated workers), Firebase Hosting (SPA + `/api/**` rewrite), Firebase Authentication + App Check, Cloud SQL for PostgreSQL (39 tables, double-entry ledger, RLS), Firebase SQL Connect (read-only views), Cloud Scheduler, Secret Manager, Cloud KMS, Cloud Storage verified backups.
- **Trading Safety**: `MAX_NOTIONAL_USD=10000`, `MAX_LEVERAGE=5`, `DEFAULT_LEVERAGE=2`, `X250=false`, `RISK_PER_TRADE=0.25%`, `MAX_AGGREGATE_RISK=0.50%`, `MAX_DAILY_LOSS=1.50%`, `MAX_DRAWDOWN=5.00%`, `MAINNET_EXECUTION_LOCK=true`, `PAPER` runs zero-cost without paid services.
