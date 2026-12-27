import crypto from 'node:crypto';
import {
  Keypair,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  gcpKmsDecrypt,
  gcpKmsEncrypt,
  getCloudKmsKeyResourceName,
  KmsHealthProbeResult,
  runCloudKmsHealthProbe,
} from './gcpKms.ts';
import { NetworkMode } from './types.ts';
import {
  AuthenticatedRecoveryBundle,
  EncryptedWalletKeyRecord,
  WalletKeyRole,
} from './walletTypes.ts';

const MASTER_KEY_BYTES = 32;
const SALT_BYTES = 32;
const NONCE_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const SOLANA_SECRET_KEY_BYTES = 64;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

export interface MasterKeyValidationResult {
  ok: boolean;
  key?: Buffer;
  fingerprint?: string;
  code?: string;
  error?: string;
}

export interface GeneratedNativeKeypair {
  publicKey: string;
  secretKey: Uint8Array;
}

export interface NativeTransactionSignResult {
  signedTransactionBase64: string;
  signatureBase64: string;
  version: 'legacy' | 'v0';
}

/**
 * Safely zeroes sensitive key material in-place.
 */
export function zeroBuffer(buf: Uint8Array | Buffer | null | undefined): void {
  if (!buf) return;
  buf.fill(0);
}

/**
 * Reads WALLET_ENCRYPTION_VERSION from environment (positive integer, default 1).
 */
export function getWalletEncryptionVersion(raw?: string): number {
  const val = (raw ?? process.env.WALLET_ENCRYPTION_VERSION ?? '1').trim();
  const parsed = Number.parseInt(val, 10);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1000) {
    return 1;
  }
  return parsed;
}

/**
 * Strictly validates WALLET_MASTER_KEY.
 * - Accepts 64-char hex (32 bytes) or base64 decoding to exactly 32 bytes.
 * - NEVER silently auto-generates a key on startup or restart.
 * - Rejects missing, malformed, wrong-length, all-zero, or low-entropy placeholder keys.
 */
export function parseWalletMasterKey(rawInput?: string): MasterKeyValidationResult {
  const raw = (rawInput ?? process.env.WALLET_MASTER_KEY ?? '').trim();
  if (!raw) {
    return {
      ok: false,
      code: 'WALLET_MASTER_KEY_MISSING',
      error:
        'WALLET_MASTER_KEY is not configured. Native encrypted vault fails closed on DEVNET/MAINNET (zero silent key generation, zero plaintext fallback).',
    };
  }

  let decoded: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    decoded = Buffer.from(raw, 'hex');
  } else {
    // Reject obvious placeholder words before base64 decoding
    if (/^(changeme|replace|placeholder|test|default|password)/i.test(raw)) {
      return {
        ok: false,
        code: 'WALLET_MASTER_KEY_WEAK',
        error: 'WALLET_MASTER_KEY appears to be a placeholder value. Generate a cryptographically random 32-byte key.',
      };
    }
    const candidate = Buffer.from(raw, 'base64');
    // Ensure canonical base64 decoding yielded exactly 32 bytes
    if (
      candidate.length === MASTER_KEY_BYTES &&
      candidate.toString('base64').replace(/=+$/, '') === raw.replace(/=+$/, '')
    ) {
      decoded = candidate;
    }
  }

  if (!decoded || decoded.length !== MASTER_KEY_BYTES) {
    return {
      ok: false,
      code: 'WALLET_MASTER_KEY_INVALID_LENGTH',
      error:
        'WALLET_MASTER_KEY must be exactly 32 bytes encoded as 64-character hex or standard base64.',
    };
  }

  // Reject all-zero or single-byte-repeated low-entropy keys
  const uniqueBytes = new Set<number>(decoded);
  if (uniqueBytes.size < 8) {
    zeroBuffer(decoded);
    return {
      ok: false,
      code: 'WALLET_MASTER_KEY_LOW_ENTROPY',
      error:
        'WALLET_MASTER_KEY has insufficient byte entropy. Use crypto.randomBytes(32).toString("hex") or openssl rand -hex 32.',
    };
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update('GODS_PERPS_MASTER_KEY_FP_V1:')
    .update(decoded)
    .digest('hex')
    .slice(0, 12);

  return {
    ok: true,
    key: decoded,
    fingerprint,
  };
}

function buildVaultAad(params: {
  version: number;
  userId: string;
  walletId: string;
  network: NetworkMode;
  keyRole: WalletKeyRole;
  publicKey: string;
}): Buffer {
  return Buffer.from(
    `gods-perps-vault|v${params.version}|${params.userId}|${params.walletId}|${params.network}|${params.keyRole}|${params.publicKey}`,
    'utf8'
  );
}

function derivePerWalletDek(params: {
  masterKey: Buffer;
  salt: Buffer;
  version: number;
  userId: string;
  walletId: string;
  network: NetworkMode;
  keyRole: WalletKeyRole;
}): Buffer {
  const info = Buffer.from(
    `gods-perps-dek:v${params.version}:${params.userId}:${params.walletId}:${params.network}:${params.keyRole}`,
    'utf8'
  );
  const derived = crypto.hkdfSync('sha256', params.masterKey, params.salt, info, 32);
  return Buffer.from(derived);
}

/**
 * Generates a real cryptographically random Solana Ed25519 keypair via @solana/web3.js.
 * Caller MUST zero `secretKey` immediately after encrypting into the vault.
 */
export async function generateNativeSolanaKeypair(): Promise<GeneratedNativeKeypair> {
  const kp = await Keypair.generate();
  const publicKey = kp.publicKey.toBase58();
  const secretKey = new Uint8Array(kp.secretKey);
  if (secretKey.length !== SOLANA_SECRET_KEY_BYTES) {
    zeroBuffer(secretKey);
    throw new Error('Generated Solana Ed25519 secret key has unexpected length.');
  }
  // Zero the Keypair object's internal secret copy if writable
  try {
    kp.secretKey.fill(0);
  } catch {
    // ignore if frozen
  }
  return { publicKey, secretKey };
}

/**
 * Encrypts a 64-byte Solana secret key using AES-256-GCM with:
 * - Per-wallet 32-byte random salt + HKDF-SHA256 DEK derivation
 * - Unique 12-byte random nonce per encryption
 * - Strict AAD binding (version, userId, walletId, network, keyRole, publicKey)
 * - Unconditional zeroing of derived DEK in finally block
 */
export function encryptSecretKeyToVaultRecord(params: {
  secretKey: Uint8Array;
  publicKey: string;
  userId: string;
  walletId: string;
  network: NetworkMode;
  keyRole: WalletKeyRole;
  masterKey: Buffer;
  version?: number;
  keyId?: string;
  id?: string;
  createdAt?: number;
  rotatedAt?: number | null;
}): EncryptedWalletKeyRecord {
  if (params.secretKey.length !== SOLANA_SECRET_KEY_BYTES) {
    throw new Error('Invalid Solana secret key byte length for vault encryption.');
  }
  if (params.masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error('Invalid WALLET_MASTER_KEY byte length.');
  }
  // Validate public key format before encrypting
  new PublicKey(params.publicKey);

  const version = params.version ?? getWalletEncryptionVersion();
  const salt = crypto.randomBytes(SALT_BYTES);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const aad = buildVaultAad({
    version,
    userId: params.userId,
    walletId: params.walletId,
    network: params.network,
    keyRole: params.keyRole,
    publicKey: params.publicKey,
  });

  const dek = derivePerWalletDek({
    masterKey: params.masterKey,
    salt,
    version,
    userId: params.userId,
    walletId: params.walletId,
    network: params.network,
    keyRole: params.keyRole,
  });

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce, {
      authTagLength: AUTH_TAG_BYTES,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(params.secretKey)),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const aadHash = crypto.createHash('sha256').update(aad).digest('hex');

    const fp = crypto
      .createHash('sha256')
      .update('GODS_PERPS_MASTER_KEY_FP_V1:')
      .update(params.masterKey)
      .digest('hex')
      .slice(0, 12);

    return {
      id: params.id ?? `wkey-${crypto.randomBytes(6).toString('hex')}`,
      walletId: params.walletId,
      userId: params.userId,
      network: params.network,
      keyRole: params.keyRole,
      publicKey: params.publicKey,
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      version,
      keyId: params.keyId ?? `mk-v${version}-${fp}`,
      saltB64: salt.toString('base64'),
      nonceB64: nonce.toString('base64'),
      authTagB64: authTag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64'),
      aadHash,
      createdAt: params.createdAt ?? Date.now(),
      rotatedAt: params.rotatedAt ?? null,
    };
  } finally {
    zeroBuffer(dek);
  }
}

/**
 * Authenticates and decrypts an EncryptedWalletKeyRecord into a transient 64-byte Uint8Array.
 * Throws strictly on:
 * - Tampered ciphertext, authTag, nonce, or salt
 * - Wrong WALLET_MASTER_KEY
 * - Cross-user, cross-wallet, cross-network, or cross-role AAD mismatch
 * - Derived Solana publicKey mismatch
 */
export async function decryptVaultRecordToSecretKey(params: {
  record: EncryptedWalletKeyRecord;
  masterKey?: Buffer;
  expectedUserId?: string;
  expectedWalletId?: string;
  expectedNetwork?: NetworkMode;
  expectedKeyRole?: WalletKeyRole;
  kmsTransport?: KmsEnvelopeTransport;
}): Promise<Uint8Array> {
  const { record, masterKey } = params;
  if (record.envelopeMode === 'GCP_KMS_ENVELOPE') {
    return decryptCloudKmsEnvelopeRecordToSecretKey({
      record,
      expectedUserId: params.expectedUserId,
      expectedWalletId: params.expectedWalletId,
      expectedNetwork: params.expectedNetwork,
      expectedKeyRole: params.expectedKeyRole,
      transport: params.kmsTransport,
    });
  }
  if (!masterKey || masterKey.length !== MASTER_KEY_BYTES) {
    throw new Error('VAULT_DECRYPT_FAILED: Invalid WALLET_MASTER_KEY length.');
  }
  if (record.algorithm !== 'AES-256-GCM') {
    throw new Error(`VAULT_DECRYPT_FAILED: Unsupported algorithm ${String(record.algorithm)}.`);
  }
  if (params.expectedUserId && record.userId !== params.expectedUserId) {
    throw new Error('VAULT_DECRYPT_FAILED: User ownership mismatch.');
  }
  if (params.expectedWalletId && record.walletId !== params.expectedWalletId) {
    throw new Error('VAULT_DECRYPT_FAILED: Wallet ID mismatch.');
  }
  if (params.expectedNetwork && record.network !== params.expectedNetwork) {
    throw new Error('VAULT_DECRYPT_FAILED: Network isolation mismatch.');
  }
  if (params.expectedKeyRole && record.keyRole !== params.expectedKeyRole) {
    throw new Error('VAULT_DECRYPT_FAILED: Key role isolation mismatch.');
  }

  const salt = Buffer.from(record.saltB64, 'base64');
  const nonce = Buffer.from(record.nonceB64, 'base64');
  const authTag = Buffer.from(record.authTagB64, 'base64');
  const ciphertext = Buffer.from(record.ciphertextB64, 'base64');

  if (salt.length !== SALT_BYTES || nonce.length !== NONCE_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('VAULT_DECRYPT_FAILED: Malformed cryptographic envelope lengths.');
  }

  const aad = buildVaultAad({
    version: record.version,
    userId: record.userId,
    walletId: record.walletId,
    network: record.network,
    keyRole: record.keyRole,
    publicKey: record.publicKey,
  });
  const computedAadHash = crypto.createHash('sha256').update(aad).digest('hex');
  if (record.aadHash && computedAadHash !== record.aadHash) {
    throw new Error('VAULT_DECRYPT_FAILED: Authenticated metadata integrity (AAD) mismatch.');
  }

  const dek = derivePerWalletDek({
    masterKey,
    salt,
    version: record.version,
    userId: record.userId,
    walletId: record.walletId,
    network: record.network,
    keyRole: record.keyRole,
  });

  let plaintext: Buffer | null = null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, nonce, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    if (plaintext) zeroBuffer(plaintext);
    throw new Error(
      'VAULT_DECRYPT_FAILED: AES-256-GCM authentication tag verification failed (wrong WALLET_MASTER_KEY or tampered ciphertext).'
    );
  } finally {
    zeroBuffer(dek);
  }

  if (plaintext.length !== SOLANA_SECRET_KEY_BYTES) {
    zeroBuffer(plaintext);
    throw new Error('VAULT_DECRYPT_FAILED: Decrypted key material has invalid byte length.');
  }

  // Cryptographically verify that decrypted secret key actually corresponds to record.publicKey
  const secretCopy = new Uint8Array(plaintext);
  zeroBuffer(plaintext);

  try {
    const kp = await Keypair.fromSecretKey(secretCopy);
    const derivedPub = kp.publicKey.toBase58();
    try {
      kp.secretKey.fill(0);
    } catch {
      // ignore if frozen
    }
    if (derivedPub !== record.publicKey) {
      zeroBuffer(secretCopy);
      throw new Error('VAULT_DECRYPT_FAILED: Decrypted keypair public key does not match stored public key.');
    }
    return secretCopy;
  } catch (err) {
    zeroBuffer(secretCopy);
    throw err;
  }
}

/**
 * Executes a short-lived operation with a decrypted Keypair and unconditionally zeroes
 * all secret key bytes immediately after completion (even on error).
 */
export async function withDecryptedVaultKeypair<T>(
  params: {
    record: EncryptedWalletKeyRecord;
    masterKey?: Buffer;
    expectedUserId?: string;
    expectedWalletId?: string;
    expectedNetwork?: NetworkMode;
    expectedKeyRole?: WalletKeyRole;
    kmsTransport?: KmsEnvelopeTransport;
  },
  fn: (keypair: Keypair) => Promise<T>
): Promise<T> {
  const secretKey = await decryptVaultRecordToSecretKey(params);
  let kp: Keypair | null = null;
  try {
    kp = await Keypair.fromSecretKey(secretKey);
    return await fn(kp);
  } finally {
    zeroBuffer(secretKey);
    if (kp) {
      try {
        kp.secretKey.fill(0);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Signs a serialized base64 Solana transaction (v0 VersionedTransaction OR legacy Transaction)
 * using the decrypted vault keypair, then immediately zeroes key memory.
 */
export async function signSolanaTransactionWithVaultKey(params: {
  record: EncryptedWalletKeyRecord;
  masterKey?: Buffer;
  serializedTxBase64: string;
  expectedUserId: string;
  expectedWalletId: string;
  expectedNetwork: NetworkMode;
  expectedKeyRole: WalletKeyRole;
  kmsTransport?: KmsEnvelopeTransport;
}): Promise<NativeTransactionSignResult> {
  const raw = Buffer.from(params.serializedTxBase64.trim(), 'base64');
  if (raw.length < 32) {
    throw new Error('Serialized Solana transaction payload is too short.');
  }

  return withDecryptedVaultKeypair(
    {
      record: params.record,
      masterKey: params.masterKey,
      expectedUserId: params.expectedUserId,
      expectedWalletId: params.expectedWalletId,
      expectedNetwork: params.expectedNetwork,
      expectedKeyRole: params.expectedKeyRole,
      kmsTransport: params.kmsTransport,
    },
    async (kp) => {
      // Try VersionedTransaction first (handles both v0 and legacy message formats cleanly in web3.js)
      let legacyFailed = false;
      try {
        const tx = Transaction.from(raw);
        await tx.partialSign(kp);
        const signedBytes = await tx.serialize({
          requireAllSignatures: false,
          verifySignatures: false,
        });
        const sigBuf = tx.signature ? Buffer.from(tx.signature) : Buffer.alloc(64);
        return {
          signedTransactionBase64: Buffer.from(signedBytes).toString('base64'),
          signatureBase64: sigBuf.toString('base64'),
          version: 'legacy',
        };
      } catch {
        legacyFailed = true;
      }

      if (legacyFailed) {
        const vtx = VersionedTransaction.deserialize(raw);
        await vtx.sign([kp]);
        const signedBytes = await vtx.serialize();
        const firstSig = vtx.signatures[0] ? Buffer.from(vtx.signatures[0]) : Buffer.alloc(64);
        return {
          signedTransactionBase64: Buffer.from(signedBytes).toString('base64'),
          signatureBase64: firstSig.toString('base64'),
          version: 'v0',
        };
      }

      throw new Error('Unable to parse or sign serialized Solana transaction.');
    }
  );
}

/**
 * Re-encrypts an existing EncryptedWalletKeyRecord under a new WALLET_MASTER_KEY
 * with a fresh salt, fresh nonce, and incremented version while preserving the same publicKey.
 */
export async function rotateVaultKeyRecord(params: {
  record: EncryptedWalletKeyRecord;
  oldMasterKey: Buffer;
  newMasterKey: Buffer;
  newVersion?: number;
}): Promise<EncryptedWalletKeyRecord> {
  const secretKey = await decryptVaultRecordToSecretKey({
    record: params.record,
    masterKey: params.oldMasterKey,
  });
  try {
    return encryptSecretKeyToVaultRecord({
      id: params.record.id,
      secretKey,
      publicKey: params.record.publicKey,
      userId: params.record.userId,
      walletId: params.record.walletId,
      network: params.record.network,
      keyRole: params.record.keyRole,
      masterKey: params.newMasterKey,
      version: params.newVersion ?? params.record.version + 1,
      createdAt: params.record.createdAt,
      rotatedAt: Date.now(),
    });
  } finally {
    zeroBuffer(secretKey);
  }
}

/**
 * Creates an authenticated, passphrase-encrypted recovery bundle for both keys
 * (PRIMARY_OWNER + TRADING_AUTHORITY) of a user's wallet.
 * NEVER returns plaintext private keys — only AES-256-GCM ciphertext protected by scrypt(passphrase).
 */
export async function createAuthenticatedRecoveryBackup(params: {
  primaryRecord: EncryptedWalletKeyRecord;
  tradingRecord: EncryptedWalletKeyRecord;
  masterKey?: Buffer;
  userPassphrase: string;
  kmsTransport?: KmsEnvelopeTransport;
}): Promise<AuthenticatedRecoveryBundle> {
  if (!params.userPassphrase || params.userPassphrase.length < 10) {
    throw new Error('Recovery passphrase must be at least 10 characters.');
  }
  if (
    params.primaryRecord.walletId !== params.tradingRecord.walletId ||
    params.primaryRecord.userId !== params.tradingRecord.userId ||
    params.primaryRecord.network !== params.tradingRecord.network
  ) {
    throw new Error('Primary and trading authority key records belong to different wallets.');
  }

  const primarySec = await decryptVaultRecordToSecretKey({
    record: params.primaryRecord,
    masterKey: params.masterKey,
    expectedKeyRole: 'PRIMARY_OWNER',
    kmsTransport: params.kmsTransport,
  });
  let tradingSec: Uint8Array | null = null;
  let recoveryKey: Buffer | null = null;

  try {
    tradingSec = await decryptVaultRecordToSecretKey({
      record: params.tradingRecord,
      masterKey: params.masterKey,
      expectedKeyRole: 'TRADING_AUTHORITY',
      kmsTransport: params.kmsTransport,
    });

    const salt = crypto.randomBytes(SALT_BYTES);
    const nonce = crypto.randomBytes(NONCE_BYTES);
    recoveryKey = crypto.scryptSync(params.userPassphrase, salt, 32, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    });

    const aad = Buffer.from(
      `gods-perps-recovery-v1|${params.primaryRecord.userId}|${params.primaryRecord.walletId}|${params.primaryRecord.network}|${params.primaryRecord.publicKey}|${params.tradingRecord.publicKey}`,
      'utf8'
    );
    const payloadBuf = Buffer.from(
      JSON.stringify({
        primarySecretB64: Buffer.from(primarySec).toString('base64'),
        tradingSecretB64: Buffer.from(tradingSec).toString('base64'),
      }),
      'utf8'
    );

    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', recoveryKey, nonce, {
        authTagLength: AUTH_TAG_BYTES,
      });
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(payloadBuf), cipher.final()]);
      const authTag = cipher.getAuthTag();

      return {
        bundleFormat: 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1',
        walletId: params.primaryRecord.walletId,
        userId: params.primaryRecord.userId,
        network: params.primaryRecord.network,
        primaryPublicKey: params.primaryRecord.publicKey,
        tradingAuthorityPublicKey: params.tradingRecord.publicKey,
        algorithm: 'AES-256-GCM',
        kdf: 'SCRYPT',
        kdfParams: { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, keyLen: 32 },
        saltB64: salt.toString('base64'),
        nonceB64: nonce.toString('base64'),
        authTagB64: authTag.toString('base64'),
        ciphertextB64: ciphertext.toString('base64'),
        aadHash: crypto.createHash('sha256').update(aad).digest('hex'),
        createdAt: Date.now(),
      };
    } finally {
      zeroBuffer(payloadBuf);
    }
  } finally {
    zeroBuffer(primarySec);
    zeroBuffer(tradingSec);
    zeroBuffer(recoveryKey);
  }
}

/**
 * Restores a wallet's encrypted key records into the active WALLET_MASTER_KEY vault
 * from an AuthenticatedRecoveryBundle after verifying passphrase, AAD integrity, and
 * cryptographic public key correspondence.
 */
export async function restoreVaultKeysFromRecoveryBackup(params: {
  bundle: AuthenticatedRecoveryBundle;
  userPassphrase: string;
  targetMasterKey?: Buffer;
  useCloudKmsEnvelope?: boolean;
  kmsTransport?: KmsEnvelopeTransport;
  expectedUserId: string;
  expectedWalletId: string;
  expectedNetwork: NetworkMode;
  targetVersion?: number;
}): Promise<{
  primaryRecord: EncryptedWalletKeyRecord;
  tradingRecord: EncryptedWalletKeyRecord;
}> {
  const { bundle } = params;
  if (bundle.bundleFormat !== 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1') {
    throw new Error('RECOVERY_FAILED: Unsupported recovery bundle format.');
  }
  if (
    bundle.userId !== params.expectedUserId ||
    bundle.walletId !== params.expectedWalletId ||
    bundle.network !== params.expectedNetwork
  ) {
    throw new Error('RECOVERY_FAILED: Recovery bundle does not match authenticated user/wallet/network.');
  }
  if (!params.useCloudKmsEnvelope && (!params.targetMasterKey || params.targetMasterKey.length !== MASTER_KEY_BYTES)) {
    throw new Error('RECOVERY_FAILED: Either WALLET_MASTER_KEY or Cloud KMS envelope is required.');
  }

  const salt = Buffer.from(bundle.saltB64, 'base64');
  const nonce = Buffer.from(bundle.nonceB64, 'base64');
  const authTag = Buffer.from(bundle.authTagB64, 'base64');
  const ciphertext = Buffer.from(bundle.ciphertextB64, 'base64');

  const aad = Buffer.from(
    `gods-perps-recovery-v1|${bundle.userId}|${bundle.walletId}|${bundle.network}|${bundle.primaryPublicKey}|${bundle.tradingAuthorityPublicKey}`,
    'utf8'
  );
  const computedAadHash = crypto.createHash('sha256').update(aad).digest('hex');
  if (computedAadHash !== bundle.aadHash) {
    throw new Error('RECOVERY_FAILED: Recovery bundle metadata integrity check failed.');
  }

  const recoveryKey = crypto.scryptSync(params.userPassphrase, salt, 32, {
    N: bundle.kdfParams?.N ?? SCRYPT_N,
    r: bundle.kdfParams?.r ?? SCRYPT_R,
    p: bundle.kdfParams?.p ?? SCRYPT_P,
  });

  let plaintext: Buffer | null = null;
  let primarySec: Uint8Array | null = null;
  let tradingSec: Uint8Array | null = null;

  try {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', recoveryKey, nonce, {
        authTagLength: AUTH_TAG_BYTES,
      });
      decipher.setAAD(aad);
      decipher.setAuthTag(authTag);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error('RECOVERY_FAILED: Invalid recovery passphrase or tampered recovery bundle.');
    }

    const parsed = JSON.parse(plaintext.toString('utf8')) as {
      primarySecretB64?: string;
      tradingSecretB64?: string;
    };
    if (!parsed.primarySecretB64 || !parsed.tradingSecretB64) {
      throw new Error('RECOVERY_FAILED: Decrypted recovery bundle payload is incomplete.');
    }

    primarySec = new Uint8Array(Buffer.from(parsed.primarySecretB64, 'base64'));
    tradingSec = new Uint8Array(Buffer.from(parsed.tradingSecretB64, 'base64'));

    const kpPrimary = await Keypair.fromSecretKey(primarySec);
    const kpTrading = await Keypair.fromSecretKey(tradingSec);
    const primaryPub = kpPrimary.publicKey.toBase58();
    const tradingPub = kpTrading.publicKey.toBase58();
    try {
      kpPrimary.secretKey.fill(0);
      kpTrading.secretKey.fill(0);
    } catch {
      // ignore
    }

    if (primaryPub !== bundle.primaryPublicKey || tradingPub !== bundle.tradingAuthorityPublicKey) {
      throw new Error('RECOVERY_FAILED: Restored keypairs do not match expected Solana public keys.');
    }

    const version = params.targetVersion ?? getWalletEncryptionVersion();
    const now = Date.now();
    if (params.useCloudKmsEnvelope) {
      const primaryRecord = await encryptSecretKeyWithCloudKmsEnvelope({
        secretKey: primarySec,
        publicKey: primaryPub,
        userId: bundle.userId,
        walletId: bundle.walletId,
        network: bundle.network,
        keyRole: 'PRIMARY_OWNER',
        version,
        transport: params.kmsTransport,
      });
      const tradingRecord = await encryptSecretKeyWithCloudKmsEnvelope({
        secretKey: tradingSec,
        publicKey: tradingPub,
        userId: bundle.userId,
        walletId: bundle.walletId,
        network: bundle.network,
        keyRole: 'TRADING_AUTHORITY',
        version,
        transport: params.kmsTransport,
      });
      return { primaryRecord, tradingRecord };
    }

    const primaryRecord = encryptSecretKeyToVaultRecord({
      secretKey: primarySec,
      publicKey: primaryPub,
      userId: bundle.userId,
      walletId: bundle.walletId,
      network: bundle.network,
      keyRole: 'PRIMARY_OWNER',
      masterKey: params.targetMasterKey!,
      version,
      createdAt: now,
      rotatedAt: now,
    });
    const tradingRecord = encryptSecretKeyToVaultRecord({
      secretKey: tradingSec,
      publicKey: tradingPub,
      userId: bundle.userId,
      walletId: bundle.walletId,
      network: bundle.network,
      keyRole: 'TRADING_AUTHORITY',
      masterKey: params.targetMasterKey!,
      version,
      createdAt: now,
      rotatedAt: now,
    });

    return { primaryRecord, tradingRecord };
  } finally {
    zeroBuffer(recoveryKey);
    zeroBuffer(plaintext);
    zeroBuffer(primarySec);
    zeroBuffer(tradingSec);
  }
}

export interface KmsEnvelopeTransport {
  encrypt(
    plaintext: Buffer,
    aad?: Buffer
  ): Promise<{ ok: boolean; ciphertextBase64?: string; keyVersion?: string; error?: string }>;
  decrypt(
    ciphertextBase64: string,
    aad?: Buffer
  ): Promise<{ ok: boolean; plaintext?: Buffer; error?: string }>;
}

const defaultGcpKmsTransport: KmsEnvelopeTransport = {
  encrypt: gcpKmsEncrypt,
  decrypt: gcpKmsDecrypt,
};

/**
 * Generates a fresh 32-byte Data Encryption Key (DEK), wraps it via Google Cloud KMS
 * using strict vault AAD binding (version, userId, walletId, network, keyRole, publicKey),
 * and encrypts the 64-byte Solana secret key using AES-256-GCM.
 * Fails closed when Cloud KMS is unavailable or returns an error.
 */
export async function encryptSecretKeyWithCloudKmsEnvelope(params: {
  secretKey: Uint8Array;
  publicKey: string;
  userId: string;
  walletId: string;
  network: NetworkMode;
  keyRole: WalletKeyRole;
  version?: number;
  id?: string;
  transport?: KmsEnvelopeTransport;
}): Promise<EncryptedWalletKeyRecord> {
  if (params.secretKey.length !== SOLANA_SECRET_KEY_BYTES) {
    throw new Error('KMS_ENVELOPE_FAILED: Invalid Solana secret key byte length.');
  }
  new PublicKey(params.publicKey);
  const version = params.version ?? getWalletEncryptionVersion();
  const salt = crypto.randomBytes(SALT_BYTES);
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const dek = crypto.randomBytes(MASTER_KEY_BYTES);
  const aad = buildVaultAad({
    version,
    userId: params.userId,
    walletId: params.walletId,
    network: params.network,
    keyRole: params.keyRole,
    publicKey: params.publicKey,
  });

  const transport = params.transport ?? defaultGcpKmsTransport;
  try {
    const wrapped = await transport.encrypt(dek, aad);
    if (!wrapped.ok || !wrapped.ciphertextBase64) {
      throw new Error(
        `KMS_ENVELOPE_FAILED: ${wrapped.error ?? 'Cloud KMS failed to wrap DEK.'}`
      );
    }

    const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce, {
      authTagLength: AUTH_TAG_BYTES,
    });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(params.secretKey)),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const aadHash = crypto.createHash('sha256').update(aad).digest('hex');

    return {
      id: params.id ?? `wkey-kms-${crypto.randomBytes(6).toString('hex')}`,
      walletId: params.walletId,
      userId: params.userId,
      network: params.network,
      keyRole: params.keyRole,
      publicKey: params.publicKey,
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      version,
      keyId: getCloudKmsKeyResourceName() || wrapped.keyVersion || 'gcp-kms-envelope',
      saltB64: salt.toString('base64'),
      nonceB64: nonce.toString('base64'),
      authTagB64: authTag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64'),
      aadHash,
      envelopeMode: 'GCP_KMS_ENVELOPE',
      kmsKeyVersion: wrapped.keyVersion ?? null,
      wrappedDekB64: wrapped.ciphertextBase64,
      createdAt: Date.now(),
      rotatedAt: null,
    };
  } finally {
    zeroBuffer(dek);
  }
}

/**
 * Unwraps a Cloud KMS envelope-encrypted vault record, verifies strict AAD ownership,
 * decrypts the 64-byte Solana secret key, validates public key correspondence, and
 * unconditionally zeroes the transient DEK in a finally block.
 */
export async function decryptCloudKmsEnvelopeRecordToSecretKey(params: {
  record: EncryptedWalletKeyRecord;
  expectedUserId?: string;
  expectedWalletId?: string;
  expectedNetwork?: NetworkMode;
  expectedKeyRole?: WalletKeyRole;
  transport?: KmsEnvelopeTransport;
}): Promise<Uint8Array> {
  const { record } = params;
  if (record.envelopeMode !== 'GCP_KMS_ENVELOPE' || !record.wrappedDekB64) {
    throw new Error('KMS_ENVELOPE_FAILED: Record is not a Cloud KMS envelope record.');
  }
  if (params.expectedUserId && record.userId !== params.expectedUserId) {
    throw new Error('KMS_ENVELOPE_FAILED: User ownership mismatch.');
  }
  if (params.expectedWalletId && record.walletId !== params.expectedWalletId) {
    throw new Error('KMS_ENVELOPE_FAILED: Wallet ID mismatch.');
  }
  if (params.expectedNetwork && record.network !== params.expectedNetwork) {
    throw new Error('KMS_ENVELOPE_FAILED: Network isolation mismatch.');
  }
  if (params.expectedKeyRole && record.keyRole !== params.expectedKeyRole) {
    throw new Error('KMS_ENVELOPE_FAILED: Key role isolation mismatch.');
  }

  const nonce = Buffer.from(record.nonceB64, 'base64');
  const authTag = Buffer.from(record.authTagB64, 'base64');
  const ciphertext = Buffer.from(record.ciphertextB64, 'base64');
  if (nonce.length !== NONCE_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw new Error('KMS_ENVELOPE_FAILED: Malformed nonce or authTag length.');
  }

  const aad = buildVaultAad({
    version: record.version,
    userId: record.userId,
    walletId: record.walletId,
    network: record.network,
    keyRole: record.keyRole,
    publicKey: record.publicKey,
  });
  const computedAadHash = crypto.createHash('sha256').update(aad).digest('hex');
  if (record.aadHash && computedAadHash !== record.aadHash) {
    throw new Error('KMS_ENVELOPE_FAILED: Authenticated metadata integrity (AAD) mismatch.');
  }

  const transport = params.transport ?? defaultGcpKmsTransport;
  const unwrapped = await transport.decrypt(record.wrappedDekB64, aad);
  if (!unwrapped.ok || !unwrapped.plaintext || unwrapped.plaintext.length !== MASTER_KEY_BYTES) {
    if (unwrapped.plaintext) zeroBuffer(unwrapped.plaintext);
    throw new Error(
      `KMS_ENVELOPE_FAILED: ${unwrapped.error ?? 'Cloud KMS failed to unwrap DEK.'}`
    );
  }

  const dek = unwrapped.plaintext;
  let plaintext: Buffer | null = null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek, nonce, {
      authTagLength: AUTH_TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    if (plaintext) zeroBuffer(plaintext);
    throw new Error('KMS_ENVELOPE_FAILED: Ciphertext authentication tag verification failed.');
  } finally {
    zeroBuffer(dek);
  }

  if (plaintext.length !== SOLANA_SECRET_KEY_BYTES) {
    zeroBuffer(plaintext);
    throw new Error('KMS_ENVELOPE_FAILED: Decrypted key material has invalid byte length.');
  }

  const secretCopy = new Uint8Array(plaintext);
  zeroBuffer(plaintext);
  try {
    const kp = await Keypair.fromSecretKey(secretCopy);
    const derivedPub = kp.publicKey.toBase58();
    try {
      kp.secretKey.fill(0);
    } catch {
      // ignore if frozen
    }
    if (derivedPub !== record.publicKey) {
      zeroBuffer(secretCopy);
      throw new Error('KMS_ENVELOPE_FAILED: Decrypted public key does not match record.');
    }
    return secretCopy;
  } catch (err) {
    zeroBuffer(secretCopy);
    throw err;
  }
}

/**
 * Verifies live Cloud KMS + AES-256-GCM wallet vault envelope encrypt/decrypt round-trip.
 * Fails closed when GCP_KMS_KEY_RESOURCE is configured (or custom transport provided) and any step fails.
 */
export async function verifyWalletVaultKmsHealth(
  transport?: KmsEnvelopeTransport
): Promise<KmsHealthProbeResult> {
  const baseProbe = await runCloudKmsHealthProbe(transport);
  if (!baseProbe.configured || !baseProbe.ok) {
    return baseProbe;
  }

  const started = Date.now();
  let ephemeralSecret: Uint8Array | null = null;
  let decryptedSecret: Uint8Array | null = null;
  try {
    const generated = await generateNativeSolanaKeypair();
    ephemeralSecret = generated.secretKey;
    const envelopeRecord = await encryptSecretKeyWithCloudKmsEnvelope({
      secretKey: ephemeralSecret,
      publicKey: generated.publicKey,
      userId: 'kms-health-probe',
      walletId: 'kms-health-wallet',
      network: 'DEVNET',
      keyRole: 'TRADING_AUTHORITY',
      transport,
    });
    decryptedSecret = await decryptCloudKmsEnvelopeRecordToSecretKey({
      record: envelopeRecord,
      expectedUserId: 'kms-health-probe',
      expectedWalletId: 'kms-health-wallet',
      expectedNetwork: 'DEVNET',
      expectedKeyRole: 'TRADING_AUTHORITY',
      transport,
    });
    const exactMatch =
      decryptedSecret.length === ephemeralSecret.length &&
      crypto.timingSafeEqual(Buffer.from(ephemeralSecret), Buffer.from(decryptedSecret));
    if (!exactMatch) {
      return {
        ...baseProbe,
        ok: false,
        status: 'FAILED',
        roundTripVerified: false,
        latencyMs: Date.now() - started,
        error: 'Wallet vault KMS envelope round-trip decrypted key bytes did not match.',
      };
    }
    return {
      ...baseProbe,
      ok: true,
      status: 'HEALTHY',
      roundTripVerified: true,
      latencyMs: Date.now() - started,
      error: null,
    };
  } catch (err) {
    return {
      ...baseProbe,
      ok: false,
      status: 'FAILED',
      roundTripVerified: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : 'Wallet vault KMS envelope round-trip failed.',
    };
  } finally {
    zeroBuffer(ephemeralSecret);
    zeroBuffer(decryptedSecret);
  }
}
