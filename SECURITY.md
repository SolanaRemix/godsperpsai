# SECURITY.md — Isolation, Key Handling & Mainnet Lock

## Threat Model & Safeguards
1. **No Private Keys in Browser or Repo**: The frontend receives only masked public-key metadata (`TRADING_SIGNER_PUBKEY`) and never accepts, stores, or transmits private keys or seed phrases.
2. **Secret Redaction in Audit Logs**: `redactSecrets()` in `server/store.ts` scrubs API keys, base58 64-byte keypair strings, and sensitive field names (`private`, `secret`, `seed`, `mnemonic`, `token`, `password`) before writing any audit record.
3. **Immutable Server-Side Mainnet Lock**: `MAINNET_EXECUTION_LOCK=true` is enforced in `server/store.ts`, `server/signer.ts`, `server/jupiter.ts`, and `server.ts`. Even mutating the JSON state file on disk cannot unlock mainnet on reload—`load()` resets `mainnetLock = true` and `ownerApprovedMainnet = false`.
4. **Treasury Separation**: The isolated signer guard (`server/signer.ts`) strictly separates trading authority from treasury or admin wallets and enforces `dailySpendingLimitUsd` and emergency `signerRevoked`.
5. **AI Cannot Override Risk**: All LLM outputs from `@google/genai` pass through deterministic `evaluateTradeRisk()` (`server/risk.ts`) before any order can be quoted or executed.
6. **Input Validation & Path Confinement**: Every mutation route validates input with `zod`. `/api/docs/:name` validates against an explicit allowlist and `path.resolve` boundary check.
7. **Server-Side Gemini API**: `GEMINI_API_KEY` stays strictly in `process.env` on the server; client calls `/api/ai/analyze`.
8. **Tamper-Evident Audit Chain**: Every audit event links to `prevHash` via SHA-256. Any silent alteration breaks `/api/audit/verify`.
9. **Alert Webhook SSRF & Secret Isolation**: Outbound webhook requests strictly allowlist official HTTPS endpoints (`discord.com`, `discordapp.com`, `canary.discord.com`, `ptb.discord.com` matching `/^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/`, and `api.telegram.org`), enforce `redirect: 'error'`, keep UI-entered credentials strictly in server runtime memory (never written plaintext to disk JSON), mask secrets in `GET /api/alerts/status`, and scrub Discord webhook URLs and Telegram bot tokens in `redactSecrets()`.

## Remaining External Prerequisites Before Mainnet Can Ever Unlock
- Dedicated Solana Mainnet RPC (`SOLANA_RPC_URL` — Helius/QuickNode/Triton).
- Isolated HSM/KMS-backed trading wallet (`TRADING_SIGNER_PUBKEY`, `ENCRYPTED_SIGNER_KEYREF`).
- Optional persistent alerting secrets (`DISCORD_WEBHOOK_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`).
- Independent third-party signer & smart-contract integration audit.
- Small-value canary execution & on-chain finalized confirmation evidence.
- Explicit owner sign-off covering all 12 gates.
