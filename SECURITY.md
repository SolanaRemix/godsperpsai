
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

---

## V1.5.1 Security Hardening
1. **Cryptographic App Check Verification**: `verifyAppCheckToken()` verifies tokens through `firebase-admin/app-check` (`adminAppCheck.verifyToken`) instead of structural header decoding, failing closed on missing, malformed, unsigned, forged, or expired tokens when `FIREBASE_APP_CHECK_ENFORCED=true`.
2. **Tenant-Locked SQL Connect**: All read-only queries in `dataconnect/connector/queries.gql` remove client-supplied `$userId` parameters and bind strictly to the authenticated caller via `user: { firebaseUid: { eq_expr: "auth.uid" } }`.
3. **Cloud KMS Envelope Helpers**: `server/walletVault.ts` wraps per-wallet AES-256-GCM DEKs via Cloud KMS with strict AAD binding (`version`, `userId`, `walletId`, `network`, `keyRole`, `publicKey`) and fails closed when KMS is unreachable or metadata mismatches.

---

## V1.5.2 Security & Deployment Hardening
1. **End-to-End KMS Wallet Lifecycle**: `NativeSolanaWalletProvider` and `SmartWalletService` now route wallet key creation, delegated trading signature decryption, primary withdrawal signature decryption, and recovery restoration through `GCP_KMS_ENVELOPE` whenever `GCP_KMS_KEY_RESOURCE` is active.
2. **PostgreSQL Fail-Closed Enforcement**: Setting `REQUIRE_POSTGRES=true` (enforced in Cloud Run production and `.env.production.example`) prevents silent downgrade to local JSON WAL if Cloud SQL is misconfigured or unreachable.
3. **Unauthenticated Worker Isolation**: `.github/workflows/deploy-gcp.yml` deploys `gods-perps-workers` with `--no-allow-unauthenticated`, while Cloud Scheduler dispatches internal ticks using OIDC + constant-time `X-Worker-Secret` verification.
4. **Zero-Leak Build Context**: `.dockerignore` excludes `.env*` (except `.env*.example`), `data/`, `backups/`, `.git`, and `node_modules` from container images.

