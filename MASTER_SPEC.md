
---

## V1.4 Production Completion Addendum (2026-12-25)

1. **Minimal Environment Configuration**: `.env.example` consolidated to minimal required keys (`NODE_ENV`, `PORT`, `ACTIVE_NETWORK`, `MAINNET_EXECUTION_LOCK`, `SOLANA_RPC_URL`, `SOLANA_DEVNET_RPC_URL`, `JUPITER_PERPS_API_URL`, `DATABASE_URL`, `SESSION_SECRET`, `WALLET_MASTER_KEY`, `GEMINI_API_KEY`). Zero Turnkey or Privy dependencies.
2. **Initial Owner Bootstrap & Account Security**: First-run bootstrap defaults to `gxqstudio@gmail.com` (`role: OWNER`) requiring a fresh strong password (never hardcoded). Added email verification, password change, single-use 15-minute password reset tokens, `tokenVersion`-backed global session revocation, and sliding-window authentication rate limiting (`HTTP 429`).
3. **Dynamic `$10,000` Target/Max Notional Ceiling**: Raised `TARGET_NOTIONAL_USD` and `MAX_NOTIONAL_USD` from `$5,000` to `$10,000` strictly as a maximum risk-capped exposure ceiling derived from realized equity, collateral, stop-loss distance, fees, funding/borrow, slippage, maintenance margin, and liquidation distance (never guaranteed borrowed capital). Universal hard ceilings remain locked: `DEFAULT_LEVERAGE = 2`, `MAX_LEVERAGE = 5`, `X250_ENABLED = false`, `RISK_PER_TRADE = 0.25%`, `MAX_AGGREGATE_OPEN_RISK = 0.50%`, `MAX_DAILY_LOSS = 1.50%`, `MAX_ACCOUNT_DRAWDOWN = 5.00%`, `MAX_OPEN_POSITIONS = 1`, `AUTO_REINVESTMENT = 0%`, `MAINNET_EXECUTION_LOCK = true`.
4. **Timed Automation Sessions (1H / 4H / 8H / 24H)**: Added user-selectable session durations with live countdown, session PnL/trade counters, and explicit safe expiration policies (`STOP_NEW_ENTRIES_MANAGE_OPEN` or `CLOSE_AT_EXPIRATION`) — open leveraged positions are never abandoned on expiry.
5. **13-Step Guided Onboarding Wizard & Honest Custodial Disclosure**: Added an interactive 13-step setup checklist modal wired to live wallet/session/gate telemetry, inline scannable ISO/IEC 18004 QR deposit code, and explicit disclosure that server-decrypted hot-wallet signing for autonomous trading is custodial (not trustless self-custody).


---

## V1.5 Master Architecture Summary
- **Platform**: Google Cloud Run (Bun container, role-separated workers), Firebase Hosting (SPA + `/api/**` rewrite in `us-west1`), Firebase Authentication + App Check, Cloud SQL for PostgreSQL (39 tables, double-entry ledger, RLS), Firebase SQL Connect (read-only views), Cloud Scheduler, Secret Manager, Cloud KMS, Cloud Storage verified backups.
- **Trading Safety**: `MAX_NOTIONAL_USD=10000`, `MAX_LEVERAGE=5`, `DEFAULT_LEVERAGE=2`, `X250=false`, `RISK_PER_TRADE=0.25%`, `MAX_AGGREGATE_RISK=0.50%`, `MAX_DAILY_LOSS=1.50%`, `MAX_DRAWDOWN=5.00%`, `MAINNET_EXECUTION_LOCK=true`, `PAPER` runs zero-cost without paid services.

---

## V1.5.2 Final Production Release Addendum (2026-12-25)
- **Single Authoritative Region**: Standardized to **`us-west1`** (`flowing-camera-sskhn`, Cloud SQL `ai-studio-fb7fe249`) across server config, Firebase Hosting, Data Connect, GCP Cloud Run/Scheduler templates, `.env*.example`, and CI/CD.
- **Fail-Closed PostgreSQL & Resilient Pooling**: Added `REQUIRE_POSTGRES=true` production boot enforcement (`server.ts`, `server/env.ts`) plus TCP keepalives, bounded idle recycling, and transient disconnect retry (`server/db.ts`, `src/db/index.ts`).
- **Docker & CI Determinism**: Added `.dockerignore` and bounded 30s `/api/health` + `/api/ready` runtime checks (`ci.yml`, `release.yml`), plus separated protected Cloud Run worker deployment (`--no-allow-unauthenticated`).
- **Canonical KMS Lifecycle**: Integrated `GCP_KMS_ENVELOPE` into wallet creation, delegated/withdrawal signing, and recovery backup/restore (`walletProvider.ts`, `walletService.ts`, `walletVault.ts`).

---

## V1.6 Production Certification & 3-Network Operating Model (2026-12-26)

1. **Authoritative `NETWORK_PRESETS` Contract (`server/env.ts`, `server/network.ts`)**:
   - **`PAPER` (Zero-Cost)**: Off-chain simulation with live Jupiter Perps telemetry, isolated `PAPER` equity bucket, zero paid keys/RPC required.
   - **`DEVNET` (Verification)**: Uses `SOLANA_DEVNET_RPC_URL` (`https://api.devnet.solana.com`), enforces live `verifyClusterGenesisHash` (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`) prior to any `simulateTransaction`, and isolates `DEVNET_SIGNER_PUBKEY` from Mainnet keys.
   - **`MAINNET` (Locked)**: Enforces `MAINNET_EXECUTION_LOCK=true` (`HTTP 403` across API and `walletProvider.ts`), genesis-hash lock (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`), and all 12 production release gates.
2. **Infrastructure & Release Hardening**: Added 3-network Cloud Run env presets (`infra/gcp/presets/`), idempotent Cloud KMS provisioning (`scripts/provision-kms.ts`), `/api/internal/kms/health` live envelope verification, Devnet verification test suite (`tests/devnet-verification.test.ts`), and 12-gate release checklist (`docs/PRODUCTION_RELEASE_CHECKLIST.md`).

