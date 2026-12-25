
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


---

## V1.5 Security Controls
1. **Firebase Auth & App Check**: Server verifies RS256 ID tokens against Google's X.509 certificates; never trusts frontend-supplied `userId` or `role`; enforces immediate rejection for suspended users.
2. **Zero Static Cloud Keys**: Cloud Run uses Workload Identity metadata tokens for Cloud KMS & Secret Manager; GitHub Actions uses keyless Workload Identity Federation (`id-token: write`).
3. **Custody Honesty**: Native AES-256-GCM / KMS wallets explicitly disclose `SERVER_ENCRYPTED_CUSTODIAL_VAULT` (`pureSelfCustody: false`) and isolate automated trading keys from withdrawal permissions.
4. **Mainnet Lock**: `MAINNET_EXECUTION_LOCK=true` remains enforced across runtime, Dockerfile, Cloud Run YAML, and CI/CD pipelines.
