
---

## V1.4 Security Architecture & Honest Custodial Disclosure

### Honest Custodial Disclosure
GODS PERPS AI's native self-hosted Solana Smart Wallet encrypts user keypairs at rest using `AES-256-GCM` + `HKDF-SHA256` derived from `WALLET_MASTER_KEY`. Because autonomous trading requires the server runtime to decrypt the restricted `TRADING_AUTHORITY` keypair in memory to sign allowlisted Jupiter Perps transactions, **this architecture is custodial hot-wallet signing — not trustless hardware self-custody**.
- **Privilege Separation**: Primary custody (`PRIMARY_OWNER`) and autonomous trading (`TRADING_AUTHORITY`) keypairs are cryptographically separate per user and per network.
- **Withdrawal Protection**: Delegated sessions can never withdraw funds or sign arbitrary SOL/SPL transfers; withdrawals require separate user password re-authentication and address validation.
- **User Backup**: Users can export a passphrase-encrypted (`scrypt` + `AES-256-GCM`) recovery bundle (`GODS_PERPS_NATIVE_WALLET_RECOVERY_V1`) without ever exposing plaintext private keys in API responses or logs.

### V1.4 Account Hardening
- Initial Owner bootstrap targets `gxqstudio@gmail.com` with **zero hardcoded passwords**; strong passwords (10+ characters, uppercase, lowercase, digit) are enforced server-side.
- Session JWT/HMAC tokens embed `tokenVersion`; changing passwords, completing a password reset, or revoking all sessions immediately invalidates all previously issued tokens.
- Sliding-window IP/route rate limiting protects all `/api/auth/*` endpoints (`HTTP 429`).
- `MAINNET_EXECUTION_LOCK=true` remains permanently enforced until independent security audit and execution certification pass.
