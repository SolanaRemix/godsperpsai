import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { maskPubkey } from './env.ts';
import {
  AutopilotConfig,
  CapitalState,
  JUPITER_PERPS_PROGRAM_ID,
  NetworkMode,
} from './types.ts';

export const ALLOWED_SOLANA_PROGRAM_IDS: ReadonlySet<string> = new Set([
  JUPITER_PERPS_PROGRAM_ID, // Jupiter Perpetuals
  '11111111111111111111111111111111', // System Program
  'ComputeBudget111111111111111111111111111111', // Compute Budget
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', // SPL Memo
]);

export const DEFAULT_DAILY_TX_LIMIT = Number(process.env.SIGNER_DAILY_TX_LIMIT || 25);

export interface SignerStatus {
  mode: 'ISOLATED_POLICY_GUARD';
  activeNetwork: NetworkMode;
  kmsProvider: 'NONE' | 'AWS_KMS' | 'GCP_KMS' | 'HASHICORP_VAULT' | 'NATIVE_VAULT';
  tradingWalletConfigured: boolean;
  tradingWalletPubkeyMasked: string | null;
  devnetWalletConfigured: boolean;
  devnetWalletPubkeyMasked: string | null;
  encryptedKeyRefConfigured: boolean;
  treasuryWalletExposed: false;
  browserPrivateKeysAllowed: false;
  revoked: boolean;
  dailySpendingLimitUsd: number;
  dailyNotionalUsedUsd: number;
  dailyTxCount: number;
  dailyTxLimit: number;
  allowedPrograms: string[];
  mainnetSigningAllowed: false;
  reason: string;
}

export interface InstructionValidationResult {
  valid: boolean;
  programIds: string[];
  unauthorizedPrograms: string[];
  error: string | null;
}

/**
 * Validates that every program ID invoked by a proposed transaction belongs
 * to the strict Jupiter Perpetuals & Solana core allowlist.
 */
export function validateTransactionProgramAllowlist(
  programIds: string[]
): InstructionValidationResult {
  if (!Array.isArray(programIds) || programIds.length === 0) {
    return {
      valid: false,
      programIds: [],
      unauthorizedPrograms: [],
      error: 'Transaction contains zero verifiable program instructions.',
    };
  }
  const unauthorized = programIds.filter((id) => !ALLOWED_SOLANA_PROGRAM_IDS.has(id));
  if (unauthorized.length > 0) {
    return {
      valid: false,
      programIds,
      unauthorizedPrograms: unauthorized,
      error: `Blocked unauthorized program(s) outside allowlist: ${unauthorized.join(', ')}`,
    };
  }
  if (!programIds.includes(JUPITER_PERPS_PROGRAM_ID)) {
    return {
      valid: false,
      programIds,
      unauthorizedPrograms: [],
      error: `Transaction does not target official Jupiter Perpetuals program (${JUPITER_PERPS_PROGRAM_ID}).`,
    };
  }
  return {
    valid: true,
    programIds,
    unauthorizedPrograms: [],
    error: null,
  };
}

function detectKmsProvider(): SignerStatus['kmsProvider'] {
  const ref = (
    process.env.GCP_KMS_KEY_RESOURCE ??
    process.env.ENCRYPTED_SIGNER_KEYREF ??
    ''
  )
    .trim()
    .toLowerCase();
  if (!ref) return 'NONE';
  if (ref.startsWith('arn:aws:kms:')) return 'AWS_KMS';
  if (ref.startsWith('projects/') && ref.includes('/cryptokeys/')) return 'GCP_KMS';
  if (ref.startsWith('vault:')) return 'HASHICORP_VAULT';
  if (ref.startsWith('native-vault:')) return 'NATIVE_VAULT';
  return 'NONE';
}

export function getSignerStatus(
  config: AutopilotConfig,
  capital: CapitalState,
  activeNetwork: NetworkMode = 'PAPER',
  dailyTxCount = 0
): SignerStatus {
  const mainnetPub = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
  const devnetPub = (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim();
  const keyRef = (
    process.env.GCP_KMS_KEY_RESOURCE ??
    process.env.ENCRYPTED_SIGNER_KEYREF ??
    ''
  ).trim();
  const kmsProvider = detectKmsProvider();

  return {
    mode: 'ISOLATED_POLICY_GUARD',
    activeNetwork,
    kmsProvider,
    tradingWalletConfigured: Boolean(mainnetPub),
    tradingWalletPubkeyMasked: maskPubkey(mainnetPub),
    devnetWalletConfigured: Boolean(devnetPub),
    devnetWalletPubkeyMasked: maskPubkey(devnetPub),
    encryptedKeyRefConfigured: Boolean(keyRef),
    treasuryWalletExposed: false,
    browserPrivateKeysAllowed: false,
    revoked: config.signerRevoked,
    dailySpendingLimitUsd: config.risk.dailySpendingLimitUsd,
    dailyNotionalUsedUsd: Number(capital.dailyNotionalUsedUsd.toFixed(2)),
    dailyTxCount,
    dailyTxLimit: DEFAULT_DAILY_TX_LIMIT,
    allowedPrograms: Array.from(ALLOWED_SOLANA_PROGRAM_IDS),
    mainnetSigningAllowed: false,
    reason: config.signerRevoked
      ? 'Emergency signer revocation is active.'
      : !mainnetPub || !keyRef
      ? 'MAINNET_EXECUTION_LOCK is active and no dedicated KMS/HSM signer key reference is provisioned.'
      : kmsProvider === 'NONE'
      ? 'ENCRYPTED_SIGNER_KEYREF is set but does not match a supported KMS/HSM URI (AWS KMS / GCP KMS / Vault / Turnkey).'
      : 'MAINNET_EXECUTION_LOCK is active pending independent signer review and owner approval.',
  };
}

export function assertCanSignMainnet(
  config: AutopilotConfig,
  notionalUsd: number,
  dailyUsedUsd: number,
  opts?: {
    dailyTxCount?: number;
    walletPubkey?: string;
    targetNetwork?: NetworkMode;
    programIds?: string[];
  }
): { allowed: false; reason: string } {
  if (config.signerRevoked) {
    return {
      allowed: false,
      reason: 'BLOCKED: Isolated signer authority is revoked.',
    };
  }
  const devnetPub = (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim();
  const mainnetPub = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
  if (opts?.walletPubkey && opts.targetNetwork === 'MAINNET' && devnetPub && opts.walletPubkey === devnetPub) {
    return {
      allowed: false,
      reason: 'BLOCKED: Devnet test wallet cannot sign Mainnet transactions.',
    };
  }
  if (opts?.walletPubkey && opts.targetNetwork === 'DEVNET' && mainnetPub && opts.walletPubkey === mainnetPub) {
    return {
      allowed: false,
      reason: 'BLOCKED: Mainnet trading wallet cannot sign Devnet transactions.',
    };
  }
  if (opts?.programIds) {
    const check = validateTransactionProgramAllowlist(opts.programIds);
    if (!check.valid) {
      return {
        allowed: false,
        reason: `BLOCKED: ${check.error}`,
      };
    }
  }
  if ((opts?.dailyTxCount ?? 0) >= DEFAULT_DAILY_TX_LIMIT) {
    return {
      allowed: false,
      reason: `BLOCKED: Daily transaction count limit reached (${opts?.dailyTxCount}/${DEFAULT_DAILY_TX_LIMIT}).`,
    };
  }
  if (dailyUsedUsd + notionalUsd > config.risk.dailySpendingLimitUsd) {
    return {
      allowed: false,
      reason: 'BLOCKED: Request exceeds isolated signer daily spending limit.',
    };
  }
  return {
    allowed: false,
    reason:
      'BLOCKED: MAINNET_EXECUTION_LOCK is active. All real-order requests are blocked until all 12 release gates are verified and explicit owner approval is granted.',
  };
}

/**
 * KMS/HSM External Signer Integration Boundary.
 * Never substitutes a fake software keypair or browser wallet.
 */
export async function signWithKmsBoundary(_params: {
  network: NetworkMode;
  serializedTxBase64: string;
  programIds: string[];
  notionalUsd: number;
}): Promise<{ ok: false; status: 'BLOCKED'; reason: string }> {
  const provider = detectKmsProvider();
  if (provider === 'NONE') {
    return {
      ok: false,
      status: 'BLOCKED',
      reason:
        'Native encrypted vault or KMS/HSM signer is not provisioned. Set WALLET_MASTER_KEY for native AES-256-GCM vault or ENCRYPTED_SIGNER_KEYREF (arn:aws:kms:*, projects/*/cryptokeys/*, vault:*) and complete independent security review.',
    };
  }
  const allowCheck = validateTransactionProgramAllowlist(_params.programIds);
  if (!allowCheck.valid) {
    return {
      ok: false,
      status: 'BLOCKED',
      reason: allowCheck.error ?? 'Program allowlist rejected transaction.',
    };
  }
  return {
    ok: false,
    status: 'BLOCKED',
    reason: `KMS provider ${provider} adapter boundary reached, but signing remains strictly blocked by MAINNET_EXECUTION_LOCK=true.`,
  };
}

export interface DecodedTransactionPrograms {
  ok: boolean;
  txVersion: 'legacy' | 'v0' | 'unknown';
  instructionCount: number;
  programIds: string[];
  signerCount: number;
  error: string | null;
}

/**
 * Decodes a base64 serialized Solana transaction (legacy or v0 VersionedTransaction)
 * to extract every invoked program ID before allowlist enforcement or RPC simulation.
 */
export function decodeSerializedTransactionPrograms(
  serializedTxBase64: string
): DecodedTransactionPrograms {
  if (!serializedTxBase64 || typeof serializedTxBase64 !== 'string') {
    return {
      ok: false,
      txVersion: 'unknown',
      instructionCount: 0,
      programIds: [],
      signerCount: 0,
      error: 'Missing base64 serialized transaction payload.',
    };
  }
  const raw = Buffer.from(serializedTxBase64, 'base64');
  if (raw.length < 32) {
    return {
      ok: false,
      txVersion: 'unknown',
      instructionCount: 0,
      programIds: [],
      signerCount: 0,
      error: 'Serialized transaction payload is too short to decode.',
    };
  }
  try {
    const vtx = VersionedTransaction.deserialize(new Uint8Array(raw));
    const staticKeys = vtx.message.staticAccountKeys;
    const progIds = new Set<string>();
    const instructions = vtx.message.compiledInstructions ?? [];
    for (const ix of instructions) {
      const pk = staticKeys[ix.programIdIndex];
      if (pk) progIds.add(pk.toBase58());
    }
    return {
      ok: true,
      txVersion: vtx.version === 0 ? 'v0' : 'legacy',
      instructionCount: instructions.length,
      programIds: Array.from(progIds),
      signerCount: vtx.message.header.numRequiredSignatures,
      error: null,
    };
  } catch {
    try {
      const legacy = Transaction.from(raw);
      const progIds = new Set<string>();
      for (const ix of legacy.instructions) {
        progIds.add(ix.programId.toBase58());
      }
      return {
        ok: true,
        txVersion: 'legacy',
        instructionCount: legacy.instructions.length,
        programIds: Array.from(progIds),
        signerCount: legacy.signatures.length,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        txVersion: 'unknown',
        instructionCount: 0,
        programIds: [],
        signerCount: 0,
        error: err instanceof Error ? err.message : 'Unable to deserialize Solana transaction.',
      };
    }
  }
}

export function verifyWalletIdentity(
  walletPubkey: string,
  network: 'DEVNET' | 'MAINNET'
): { ok: boolean; error: string | null } {
  const trimmed = (walletPubkey ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: `${network} wallet public key is missing.` };
  }
  try {
    const pk = new PublicKey(trimmed);
    const normalized = pk.toBase58();
    const devnetPub = (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim();
    const mainnetPub = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
    if (devnetPub && mainnetPub && devnetPub === mainnetPub) {
      return {
        ok: false,
        error: 'DEVNET_SIGNER_PUBKEY and TRADING_SIGNER_PUBKEY must never be identical.',
      };
    }
    if (network === 'MAINNET' && devnetPub && normalized === devnetPub) {
      return { ok: false, error: 'Devnet test wallet rejected for Mainnet execution.' };
    }
    if (network === 'DEVNET' && mainnetPub && normalized === mainnetPub) {
      return { ok: false, error: 'Mainnet trading wallet rejected for Devnet execution.' };
    }
    return { ok: true, error: null };
  } catch {
    return { ok: false, error: `Invalid Solana base58 public key for ${network}.` };
  }
}

export interface KmsSignerAdapter {
  readonly provider: SignerStatus['kmsProvider'];
  isConfigured(): boolean;
  signTransaction(params: {
    network: 'DEVNET' | 'MAINNET';
    walletPubkey: string;
    serializedTxBase64: string;
    notionalUsd: number;
  }): Promise<{ ok: false; status: 'BLOCKED'; reason: string }>;
}

export function getKmsSignerAdapter(): KmsSignerAdapter {
  const provider = detectKmsProvider();
  return {
    provider,
    isConfigured: () => provider !== 'NONE',
    async signTransaction(params) {
      const walletCheck = verifyWalletIdentity(params.walletPubkey, params.network);
      if (!walletCheck.ok) {
        return {
          ok: false,
          status: 'BLOCKED',
          reason: walletCheck.error ?? 'Wallet identity verification failed.',
        };
      }
      const decoded = decodeSerializedTransactionPrograms(params.serializedTxBase64);
      if (!decoded.ok) {
        return {
          ok: false,
          status: 'BLOCKED',
          reason: `Instruction decode failed: ${decoded.error}`,
        };
      }
      return signWithKmsBoundary({
        network: params.network,
        serializedTxBase64: params.serializedTxBase64,
        programIds: decoded.programIds,
        notionalUsd: params.notionalUsd,
      });
    },
  };
}
