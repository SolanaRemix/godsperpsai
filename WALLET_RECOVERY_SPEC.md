# GODS PERPS AI V1.3 — Native Wallet Recovery, Key Rotation & Crash Reconciliation

## 1. Passphrase-Protected Authenticated Recovery Backup (`GODS_PERPS_NATIVE_WALLET_RECOVERY_V1`)

GODS PERPS AI V1.3 enables users to export and restore an **encrypted recovery bundle** for their live (`DEVNET`/`MAINNET`) dual-keypair wallet without ever exposing plaintext private keys in the UI, API responses, or logs.

### Backup Creation (`POST /api/wallets/recovery/backup`)
1. Authenticates the user session and verifies the user's account password (`password`).
2. Requires a strong user-chosen `recoveryPassphrase` (minimum 12 characters).
3. **Immediately revokes all active delegated Autopilot sessions** for that wallet before generating the backup.
4. Decrypts `PRIMARY_OWNER` and `TRADING_AUTHORITY` keys in memory using `WALLET_MASTER_KEY`, packages them into an internal JSON payload, and immediately encrypts the payload with:
   - **KDF**: `crypto.scryptSync(passphrase, random32ByteSalt, 32, { N: 32768, r: 8, p: 1 })`
   - **Cipher**: `AES-256-GCM` with a fresh random 12-byte nonce
   - **AAD**: `gods-perps-recovery|v1|{userId}|{walletId}|{network}|{primaryPublicKey}|{tradingAuthorityPublicKey}`
5. Zeroes all plaintext secret key buffers in `finally`.
6. Returns the encrypted JSON bundle (`AuthenticatedRecoveryBundle`) and appends an immutable `wallet_recovery_events` + `wallet_audit_logs` entry.

### Backup Restoration (`POST /api/wallets/recovery/restore`)
1. Authenticates the user session and verifies the user's account password.
2. Validates `bundle.format === 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1'` and verifies `userId`, `walletId`, and `network` match the authenticated user's wallet.
3. Re-derives the recovery key with `scryptSync` and decrypts via `AES-256-GCM` + AAD. Any wrong passphrase, modified ciphertext, altered auth tag, or mismatched user/wallet/network fails closed immediately.
4. Re-derives Solana `Keypair` instances from both decrypted secret keys and verifies exact public key equality (`primaryPublicKey` and `tradingAuthorityPublicKey`).
5. Re-encrypts both keypairs under the current active `WALLET_MASTER_KEY` with fresh HKDF salts and GCM nonces, replaces the stored `wallet_encrypted_keys` records, revokes all active delegated sessions, zeroes memory buffers, and logs the restoration event.

---

## 2. Master Key Rotation (`rotateVaultKeyRecord` / `rotateVaultKeysForWallet`)

- Decrypts existing `wallet_encrypted_keys` records using the previous `WALLET_MASTER_KEY`.
- Re-encrypts each keypair under the new `WALLET_MASTER_KEY` with a **new 32-byte HKDF salt**, **new 12-byte GCM nonce**, incremented `version`, updated `keyId`, and `rotatedAt` timestamp.
- Preserves identical Solana public keys (`PRIMARY_OWNER` and `TRADING_AUTHORITY`) so user deposit addresses and on-chain positions remain uninterrupted.
- Verified by unit test `16.1`: after rotation, decryption with the old master key fails and decryption with the new master key succeeds with identical public keys.

---

## 3. Crash & Restart Reconciliation

On server restart (`StateStore` reload):
- Persisted `userWalletsState.wallets`, `encryptedKeys`, `policies`, `sessions`, `deposits`, `withdrawals`, `transactions`, `recoveryEvents`, and `auditLogs` are loaded atomically from the WAL/JSON store (or PostgreSQL when configured).
- `WALLET_MASTER_KEY` is **never** silently regenerated; if missing after restart, live vault operations fail closed until the operator supplies the valid master key.
- Expired delegated sessions are automatically rejected (`SESSION_EXPIRED`) on first access or trade check.
- Hash-chained audit log integrity is preserved across restarts.

---

## 4. Disaster Scenario: Loss of `WALLET_MASTER_KEY`

- If `WALLET_MASTER_KEY` is lost **and** the user possesses their `GODS_PERPS_NATIVE_WALLET_RECOVERY_V1` bundle + passphrase:
  1. Operator provisions a fresh `WALLET_MASTER_KEY`.
  2. User restores their wallet via `POST /api/wallets/recovery/restore`, which decrypts the passphrase-protected bundle and re-encrypts both keypairs under the new `WALLET_MASTER_KEY`.
- If `WALLET_MASTER_KEY` is lost **and** no recovery bundle exists:
  - Vault ciphertext in `wallet_encrypted_keys` is **cryptographically unrecoverable**. Operators must maintain secure offline escrow backups of `WALLET_MASTER_KEY` before moving real Mainnet value.
