# GODS PERPS AI V1.3 — Native Smart Wallet & Auth API Specification

All endpoints below are mounted on the Express server (`server.ts`). Every wallet mutation and private read requires a valid `Authorization: Bearer <token>` session token and enforces strict per-user tenant ownership (`actor.id === wallet.userId`).

**Security Invariant**: No API endpoint EVER returns private keys, seed phrases, `WALLET_MASTER_KEY`, or `wallet_encrypted_keys` ciphertext fields (`ciphertextB64`, `authTagB64`, `saltB64`, `nonceB64`).

---

## 1. Multi-User Authentication Endpoints

### `POST /api/auth/register` *(New in V1.3)*
Self-service registration for standard multi-user accounts (`role: "USER"`).
- **Request**: `{ "username": "alice_trader", "password": "StrongPassword!123" }`
- **Validation**: Unique username (3–40 chars, `[a-zA-Z0-9._-]`), blocks reserved `owner` username, minimum 8-character password, scrypt salted password hashing.
- **Response (`201`)**: `{ "ok": true, "token": "<bearer>", "user": { "id": "...", "username": "alice_trader", "role": "USER" } }`

### `POST /api/auth/users` *(Updated in V1.3)*
Owner-only user provisioning; now supports roles `'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY'`.

---

## 2. Native Vault Status & Dashboard Endpoints

### `GET /api/wallets/provider-status` *(Public, Safe)*
Returns native vault health without exposing any secrets.
- **Response (`200`)**:
```json
{
  "selectedProvider": "NATIVE",
  "readyForLive": true,
  "readyForPaper": true,
  "masterKeyConfigured": true,
  "encryptionAlgorithm": "AES-256-GCM",
  "encryptionVersion": 1,
  "plaintextFallbackAllowed": false,
  "autoKeyGenerationAllowed": false,
  "externalProviderDependencies": [],
  "mainnetLocked": true,
  "missingEnvVars": [],
  "notes": "..."
}
```

### `GET /api/wallets/me?network=PAPER|DEVNET|MAINNET` *(Auth Required)*
Returns the authenticated user's isolated Smart Wallet dashboard for the requested network.
- Includes `wallet` (with `publicKey`, `tradingAuthorityPublicKey`, `allocatedTradingCapitalUsd`, `encryptionVersion`, `balances`, `gasReserveSol`, `status`), `policy`, `activeSessions`, `deposits`, `withdrawals`, `transactions`, `recoveryEvents`, and `auditLogs`.
- Strictly excludes `encryptedKeys`.

### `POST /api/wallets/create` *(Auth Required)*
Creates a unique isolated wallet for `actor.id` on `network` (`PAPER`, `DEVNET`, or `MAINNET`).
- On `DEVNET`/`MAINNET`, requires valid `WALLET_MASTER_KEY`; generates distinct `PRIMARY_OWNER` and `TRADING_AUTHORITY` Ed25519 keypairs and encrypts both under AES-256-GCM.
- **Request**: `{ "network": "DEVNET" }`
- **Response (`201`)**: `{ "ok": true, "wallet": { ... } }`

---

## 3. Capital Allocation, Policy & Delegated Session Endpoints

### `POST /api/wallets/allocation` *(New in V1.3 — Auth Required)*
Sets the user's explicit Autopilot trading capital allocation ceiling (`$0` to `$5,000`).
- **Request**: `{ "network": "DEVNET", "allocatedTradingCapitalUsd": 1500 }`
- **Response (`200`)**: `{ "ok": true, "wallet": { "allocatedTradingCapitalUsd": 1500, ... } }`

### `POST /api/wallets/policy` *(Auth Required)*
Updates user-scoped Autopilot policy within server-enforced V1.1 hard caps (`maxLeverage <= 5`, `maxNotionalUsd <= 5000`, `allowWithdrawals: false`, `allowExternalTransfers: false`, `requireSimulation: true`).

### `POST /api/wallets/sessions` *(Auth Required)*
Creates a time-bounded delegated trading session bound to the wallet's `TRADING_AUTHORITY` keypair.

### `POST /api/wallets/sessions/revoke` *(Auth Required)*
Emergency revocation of active delegated sessions for the authenticated user's wallet.

---

## 4. Deposits & Withdrawals Endpoints

### `POST /api/wallets/deposits/verify` *(Auth Required)*
- **PAPER**: Credits simulated SOL/USDC deposit for testing.
- **DEVNET / MAINNET**: Verifies transaction on the isolated Solana RPC at `finalized` confirmation status, validates recipient matches `wallet.publicKey` (`PRIMARY_OWNER`), prevents duplicate `txSignature` replay, and credits balance.

### `POST /api/wallets/withdraw/preview` *(Auth Required)*
Validates Solana recipient address, available balance, gas reserve, and returns fee/net-amount preview.

### `POST /api/wallets/withdraw/execute` *(Auth Required)*
- Requires separate password re-authentication (`password`), `confirmWithdrawal: true`, and unique `idempotencyKey` (8–128 chars).
- Rejects any request marked `fromDelegatedSession: true` (`403 DELEGATED_WITHDRAWAL_FORBIDDEN`).
- Uses ONLY `PRIMARY_OWNER` keypair on live networks.

---

## 5. Authenticated Vault Recovery Endpoints *(New in V1.3)*

### `POST /api/wallets/recovery/backup` *(Auth Required)*
Creates an authenticated, passphrase-encrypted recovery bundle (`GODS_PERPS_NATIVE_WALLET_RECOVERY_V1`) using `scrypt` + AES-256-GCM + AAD.
- Requires account password re-authentication and a strong `recoveryPassphrase` (min 12 chars).
- Automatically revokes all active delegated sessions for the wallet.
- Never returns plaintext private keys.
- **Request**: `{ "network": "DEVNET", "password": "...", "recoveryPassphrase": "...", "reason": "..." }`
- **Response (`200`)**: `{ "ok": true, "bundle": { "format": "GODS_PERPS_NATIVE_WALLET_RECOVERY_V1", ... }, "recovery": { ... } }`

### `POST /api/wallets/recovery/restore` *(Auth Required)*
Verifies account password + `recoveryPassphrase` + GCM auth tag + AAD + derived Solana public keys, then re-encrypts both `PRIMARY_OWNER` and `TRADING_AUTHORITY` keypairs into `wallet_encrypted_keys` under the current `WALLET_MASTER_KEY`.
- Automatically revokes all active delegated sessions.
- **Request**: `{ "network": "DEVNET", "password": "...", "recoveryPassphrase": "...", "bundle": { ... }, "reason": "..." }`
- **Response (`200`)**: `{ "ok": true, "restoredKeysCount": 2, "recovery": { ... } }`

### `POST /api/wallets/recovery` *(Updated in V1.3 — Auth Required)*
Initiates a recovery audit event and revokes active delegated sessions on the target network.
