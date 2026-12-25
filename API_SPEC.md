# API_SPEC.md — GODS PERPS AI Backend Endpoints

All routes are served under `/api/*` by `server.ts`. All request bodies are validated with `zod`.

| Method | Endpoint | Purpose | Enforcement |
| --- | --- | --- | --- |
| `GET` | `/api/health` | Liveness, worker ID, tick count, mainnet lock flag | Always reports `mainnetLock: true` |
| `GET` | `/api/state` | Full dashboard state (config, capital, positions, decisions, audit tail, markets, signer, gates) | Never exposes private keys or raw secrets |
| `GET` | `/api/stream` | Server-Sent Events (SSE) push channel for live ticks & state changes | Browser tab not required to keep worker running |
| `PATCH` | `/api/config` | Update Autopilot status, direction mode, selected assets, Gemini toggle, and risk parameters | Returns `409` if starting while kill switch/revocation active; caps leverage at `50x` unless `experimentalX250Enabled: true` |
| `POST` | `/api/kill-switch` | Activate global kill switch & emergency close all open paper positions, or clear switch (leaves PAUSED) | Logged as `CRITICAL` in hash chain |
| `POST` | `/api/signer/revoke` | Toggle emergency isolated signer revocation | Halts Autopilot immediately |
| `POST` | `/api/risk/reset-cooldown` | Clear consecutive-loss brake and cooldown after manual review | Audited |
| `POST` | `/api/market/refresh` | Trigger immediate market refresh and TP/SL evaluation tick | Rate limited |
| `POST` | `/api/ai/analyze` | Trigger immediate hybrid AI + deterministic analysis for one or all selected assets | Transparently records `aiError` if key unavailable |
| `POST` | `/api/positions/paper-open` | Submit a manual paper trade order | Passes identical deterministic risk engine & idempotency guard |
| `PATCH` | `/api/positions/:id/tpsl` | Update stop-loss and take-profit on an open paper position | Validates LONG SL < TP and SHORT SL > TP |
| `POST` | `/api/positions/:id/close` | Close an open paper position and verify closure | Computes fees, realized PnL, compounding entry, cooldown |
| `POST` | `/api/mainnet/attempt-order` | Test or submit a live mainnet order request | **Always returns HTTP 403 `BLOCKED`** and records `MAINNET_BLOCKED` audit entry |
| `POST` | `/api/jupiter/rpc-check` | Read-only Solana RPC health & Jupiter Perps PDA position discovery | Never signs transactions |
| `GET` | `/api/audit/verify` | Verify SHA-256 hash chain from `GENESIS` to latest event | Returns `{ valid, checkedCount, brokenAtSeq, reason }` |
| `GET` | `/api/audit/export` | Download complete audit log as JSON | Redacted of secrets |
| `POST` | `/api/paper/reset` | Reset paper capital to starting collateral | Preserves audit hash chain |
| `GET` | `/api/docs/:name` | Read allowlisted spec markdown files | Strict path confinement |
| `POST` | `/api/backtest/run` | Run zero-lookahead historical backtest on SOL/BTC/ETH with hybrid engine | Paper-only simulation; optional Gemini review with deterministic fallback |
| `GET` | `/api/alerts/status` | Get alert preferences, delivery history, and masked channel status | Never returns plaintext webhook URLs or bot tokens |
| `PUT` | `/api/alerts/preferences` | Update Discord/Telegram channel toggles and event subscriptions | Validated with `zod`; audited |
| `POST` | `/api/alerts/discord` | Configure or clear runtime-memory Discord webhook URL | Strict HTTPS official Discord host allowlist; never persisted plaintext on disk |
| `POST` | `/api/alerts/telegram` | Configure or clear runtime-memory Telegram bot token & chat ID | Strict bot token/chat ID validation; HTTPS `api.telegram.org` only |
| `POST` | `/api/alerts/test` | Send a live test alert to configured Discord or Telegram channel | `redirect: 'error'`; records delivery status & errors |
