# GODS PERPS AI — Security Architecture & Controls (V1.0 Stable)

## 1. Execution Safety Locks
- **Mainnet Execution Lock**: `MAINNET_EXECUTION_LOCK = true` enforced in server code, `NetworkController`, `JupiterPerpsAdapter`, and `DurableStore` reload recovery (tampering `mainnetLock: false` on disk is overwritten back to `true`).
- **Universal Hard V1.0 Leverage Ceiling (`MAX_LEVERAGE = 5`, `DEFAULT_LEVERAGE = 2`, `X250 = DISABLED`)**: Enforced across `server/types.ts`, `server/risk.ts`, `server/jupiter.ts` (`buildQuote`), `server/worker.ts` (`openPaperPosition`), `server/aiEngine.ts`, `server/backtest.ts`, `server.ts` (Zod schemas & route handlers), `DurableStore.load()`, and UI controls (`OverviewView`, `MarketsView`, `BacktestView`). `6x`, `10x`, `50x`, and `250x` are rejected everywhere while Jupiter protocol tiers remain preserved separately.
- **Fail-Closed Live Cost Validation**: `server/risk.ts` and `server/jupiter.ts` block new entries and quotes whenever live pool fee, borrow rate, verified slippage, maintenance margin, or liquidation distance is missing or net reward-to-risk is non-positive after all costs — never substituting baseline estimates.
- **Network Switch Guard**: Refuses `MAINNET` switch (`HTTP 403`). Refuses `PAPER <-> DEVNET` switch when open positions exist, requests are pending, or Autopilot is `RUNNING` (`HTTP 409`).
- **Devnet Honesty Guard**: Devnet execution is blocked because `PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu` is `executable: false` on Solana Devnet.

## 2. Signer & KMS/HSM Security (`server/signer.ts`)
- **Zero browser private keys**: No wallet private keys or seed phrases are ever requested, accepted, or stored in the browser.
- **Instruction Decoding**: `decodeSerializedTransactionPrograms()` deserializes both legacy `Transaction` and v0 `VersionedTransaction` base64 payloads to extract every invoked program ID **before** allowlist verification or RPC simulation in `server/jupiter.ts`.
- **Program ID Allowlist**: `validateTransactionProgramAllowlist()` restricts transactions exclusively to Jupiter Perpetuals (`PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu`) and core Solana system/token/compute/memo programs.
- **Wallet Identity & Network Separation**: `verifyWalletIdentity()` validates base58 Solana pubkeys, forbids identical Devnet/Mainnet keys, rejects `DEVNET_SIGNER_PUBKEY` for `MAINNET`, and rejects `TRADING_SIGNER_PUBKEY` for `DEVNET`.
- **Spend & Velocity Limits**: Daily USD spending cap + daily transaction count cap (`SIGNER_DAILY_TX_LIMIT`, default 25).
- **KMS/HSM Boundary**: `KmsSignerAdapter` / `getKmsSignerAdapter()` supports URI detection for AWS KMS, GCP KMS, HashiCorp Vault, and Turnkey; `signWithKmsBoundary()` always returns `BLOCKED` without real KMS credentials and unlocked mainnet. Never substitutes a fake software keypair.

## 3. Authentication, RBAC & Session Handling (`server/auth.ts`)
- Password hashing uses Node `crypto.scryptSync` with per-user random salt and `crypto.timingSafeEqual`.
- Bearer session tokens are HMAC-SHA256 signed (24h TTL) using `SESSION_SECRET` or a random per-process ephemeral secret.
- Client holds Bearer tokens strictly in **JavaScript/React memory** (never `localStorage` or `sessionStorage`).
- **First-Run Owner Claim**: When `GODS_OWNER_PASSCODE` is unset and no owner exists yet, `/api/auth/claim-owner` allows claiming the single `OWNER` account once, then locks permanently (`HTTP 409`).
- **Security Headers**: Sets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cache-Control: no-store` on `/api/*`. Deliberately omits `X-Frame-Options` so embedded preview frames render cleanly.

## 4. Audit Integrity & Secret Redaction
- Every sensitive action is appended to an immutable SHA-256 hash chain from `GENESIS`.
- `redactSecrets()` strips `apiKey`, `privateKey`, `password`, `authorization`, `webhookUrl`, Discord webhook tokens, Telegram bot tokens, and Google API key patterns before persistence.
- PostgreSQL migration enforces `trg_audit_events_immutable` blocking `UPDATE`/`DELETE` on `audit_events`.

## 5. External Webhook SSRF Protection (`server/alerts.ts`)
- Strictly allows only `https://discord.com/api/webhooks/...` and `https://api.telegram.org/bot...`.
- Blocks `http://`, localhost, link-local metadata IPs (`169.254.169.254`), and arbitrary hosts with `redirect: 'error'`.
