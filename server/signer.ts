import crypto from 'node:crypto';
import { PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { maskPubkey, resolveMainnetExecutionLock } from './env.ts';
import { computeDailyDrawdownMetrics, computeEquityUsd } from './risk.ts';
import {
  AutopilotConfig,
  CapitalState,
  JUPITER_PERPS_PROGRAM_ID,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
} from './types.ts';

const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SPL_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

// Blocked SystemProgram instruction opcodes (u32 little-endian) on delegated automation transactions
const BLOCKED_SYSTEM_OPCODES: ReadonlyMap<number, string> = new Map([
  [1, 'Assign'],
  [2, 'Transfer'],
  [8, 'Allocate'],
  [10, 'AssignWithSeed'],
  [11, 'TransferWithSeed'],
]);

// Blocked SPL Token / Token-2022 instruction discriminators (first byte) on delegated automation transactions
const BLOCKED_SPL_TOKEN_OPCODES: ReadonlyMap<number, string> = new Map([
  [4, 'Approve'],
  [6, 'SetAuthority'],
  [13, 'ApproveChecked'],
]);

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
  mainnetSigningAllowed: boolean;
  replayProtectionActive?: true;
  drainInstructionGuardActive?: true;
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
    mainnetSigningAllowed: !resolveMainnetExecutionLock() && !config.signerRevoked && Boolean(mainnetPub && keyRef),
    replayProtectionActive: true,
    drainInstructionGuardActive: true,
    reason: config.signerRevoked
      ? 'Emergency signer revocation is active.'
      : resolveMainnetExecutionLock()
      ? 'MAINNET_EXECUTION_LOCK=true is active.'
      : !mainnetPub || !keyRef
      ? 'Mainnet enabled in live-data/simulation mode; configure TRADING_SIGNER_PUBKEY + WALLET_MASTER_KEY/KMS for delegated signing.'
      : kmsProvider === 'NONE'
      ? 'ENCRYPTED_SIGNER_KEYREF is set but does not match a supported KMS/HSM URI (AWS KMS / GCP KMS / Vault / Native Vault).'
      : 'Mainnet enabled with isolated signer policy guard active (Jupiter Perps allowlist + 5x cap + kill switch).',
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
  if (resolveMainnetExecutionLock()) {
    return {
      allowed: false,
      reason:
        'BLOCKED: MAINNET_EXECUTION_LOCK is active. Set MAINNET_EXECUTION_LOCK=false to enable Mainnet.',
    };
  }
  return {
    allowed: false,
    reason:
      'Mainnet policy verified; use AutomationSignerPolicyGuard.evaluateSigningRequest with a signed Jupiter Perps payload.',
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

export interface DecodedInstructionMeta {
  programId: string;
  dataLength: number;
  firstByte: number | null;
  u32Opcode: number | null;
}

export interface DecodedTransactionPrograms {
  ok: boolean;
  txVersion: 'legacy' | 'v0' | 'unknown';
  instructionCount: number;
  programIds: string[];
  instructions?: DecodedInstructionMeta[];
  addressTableLookupCount?: number;
  signerCount: number;
  error: string | null;
}

function summarizeInstructionData(programId: string, data: Uint8Array | Buffer): DecodedInstructionMeta {
  const buf = Buffer.from(data);
  const firstByte = buf.length >= 1 ? buf[0] : null;
  const u32Opcode = buf.length >= 4 ? buf.readUInt32LE(0) : null;
  return {
    programId,
    dataLength: buf.length,
    firstByte,
    u32Opcode,
  };
}

/**
 * Decodes a base64 serialized Solana transaction (legacy or v0 VersionedTransaction)
 * to extract every invoked program ID and instruction opcode before allowlist enforcement.
 * Fails closed if v0 Address Lookup Tables or out-of-bounds program indices are present.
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
    const lookupCount =
      'addressTableLookups' in vtx.message && Array.isArray(vtx.message.addressTableLookups)
        ? vtx.message.addressTableLookups.length
        : 0;
    if (lookupCount > 0) {
      return {
        ok: false,
        txVersion: vtx.version === 0 ? 'v0' : 'legacy',
        instructionCount: (vtx.message.compiledInstructions ?? []).length,
        programIds: [],
        addressTableLookupCount: lookupCount,
        signerCount: vtx.message.header.numRequiredSignatures,
        error:
          'Address Lookup Tables (ALTs) are blocked for delegated automation signing because hidden lookup accounts could bypass static program allowlists.',
      };
    }
    const staticKeys = vtx.message.staticAccountKeys;
    const progIds = new Set<string>();
    const decodedInstructions: DecodedInstructionMeta[] = [];
    const instructions = vtx.message.compiledInstructions ?? [];
    for (const ix of instructions) {
      const pk = staticKeys[ix.programIdIndex];
      if (!pk) {
        return {
          ok: false,
          txVersion: vtx.version === 0 ? 'v0' : 'legacy',
          instructionCount: instructions.length,
          programIds: [],
          signerCount: vtx.message.header.numRequiredSignatures,
          error: `Unresolved instruction programIdIndex (${ix.programIdIndex}) outside static account keys.`,
        };
      }
      const pid = pk.toBase58();
      progIds.add(pid);
      decodedInstructions.push(summarizeInstructionData(pid, ix.data));
    }
    return {
      ok: true,
      txVersion: vtx.version === 0 ? 'v0' : 'legacy',
      instructionCount: instructions.length,
      programIds: Array.from(progIds),
      instructions: decodedInstructions,
      addressTableLookupCount: 0,
      signerCount: vtx.message.header.numRequiredSignatures,
      error: null,
    };
  } catch {
    try {
      const legacy = Transaction.from(raw);
      const progIds = new Set<string>();
      const decodedInstructions: DecodedInstructionMeta[] = [];
      for (const ix of legacy.instructions) {
        const pid = ix.programId.toBase58();
        progIds.add(pid);
        decodedInstructions.push(summarizeInstructionData(pid, ix.data));
      }
      return {
        ok: true,
        txVersion: 'legacy',
        instructionCount: legacy.instructions.length,
        programIds: Array.from(progIds),
        instructions: decodedInstructions,
        addressTableLookupCount: 0,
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

export interface AutomationInstructionAudit {
  valid: boolean;
  code: string;
  programIds: string[];
  instructionCount: number;
  blockedReason: string | null;
}

/**
 * Performs deep instruction inspection on delegated automation transactions:
 * 1. Decodes transaction (rejecting v0 ALTs and out-of-bounds program indices).
 * 2. Verifies strict Jupiter Perps & Solana core program allowlist.
 * 3. Blocks raw SOL drain/ownership-transfer instructions (SystemProgram Transfer/Assign/Allocate)
 *    and SPL Token delegation/authority-hijack instructions (Approve/SetAuthority).
 */
export function validateAutomationTransactionInstructions(
  serializedTxBase64: string
): AutomationInstructionAudit {
  const decoded = decodeSerializedTransactionPrograms(serializedTxBase64);
  if (!decoded.ok) {
    return {
      valid: false,
      code:
        (decoded.addressTableLookupCount ?? 0) > 0
          ? 'ALT_LOOKUP_BLOCKED'
          : 'INVALID_TRANSACTION_INSTRUCTIONS',
      programIds: [],
      instructionCount: decoded.instructionCount,
      blockedReason: decoded.error ?? 'Unable to decode Solana transaction instructions.',
    };
  }

  const allowCheck = validateTransactionProgramAllowlist(decoded.programIds);
  if (!allowCheck.valid) {
    return {
      valid: false,
      code: 'UNAUTHORIZED_PROGRAM_ID',
      programIds: decoded.programIds,
      instructionCount: decoded.instructionCount,
      blockedReason: allowCheck.error ?? 'Transaction invokes an unauthorized Solana program.',
    };
  }

  for (const ix of decoded.instructions ?? []) {
    if (ix.programId === SYSTEM_PROGRAM_ID && ix.u32Opcode !== null) {
      const blockedOp = BLOCKED_SYSTEM_OPCODES.get(ix.u32Opcode);
      if (blockedOp) {
        return {
          valid: false,
          code: 'PROHIBITED_SYSTEM_INSTRUCTION',
          programIds: decoded.programIds,
          instructionCount: decoded.instructionCount,
          blockedReason: `Blocked prohibited SystemProgram.${blockedOp} instruction inside delegated trading transaction.`,
        };
      }
    }
    if (
      (ix.programId === SPL_TOKEN_PROGRAM_ID || ix.programId === SPL_TOKEN_2022_PROGRAM_ID) &&
      ix.firstByte !== null
    ) {
      const blockedSpl = BLOCKED_SPL_TOKEN_OPCODES.get(ix.firstByte);
      if (blockedSpl) {
        return {
          valid: false,
          code: 'PROHIBITED_TOKEN_AUTHORITY_INSTRUCTION',
          programIds: decoded.programIds,
          instructionCount: decoded.instructionCount,
          blockedReason: `Blocked prohibited SPL Token ${blockedSpl} instruction inside delegated trading transaction.`,
        };
      }
    }
  }

  return {
    valid: true,
    code: 'INSTRUCTIONS_VERIFIED',
    programIds: decoded.programIds,
    instructionCount: decoded.instructionCount,
    blockedReason: null,
  };
}

export function computeTransactionDigest(serializedTxBase64: string): string {
  return crypto
    .createHash('sha256')
    .update(Buffer.from(serializedTxBase64.trim(), 'base64'))
    .digest('hex');
}

export type AutomationSigningAction =
  | 'OPEN_POSITION'
  | 'CLOSE_POSITION'
  | 'INCREASE_POSITION'
  | 'DECREASE_POSITION'
  | 'REDUCE_POSITION'
  | 'SET_TPSL'
  | 'CANCEL_TPSL'
  | 'UPDATE_TPSL'
  | 'CANCEL_ORDER';

const RISK_INCREASING_ACTIONS: ReadonlySet<string> = new Set([
  'OPEN_POSITION',
  'INCREASE_POSITION',
]);

export interface AutomationSigningPolicyInput {
  network: NetworkMode;
  action: AutomationSigningAction | string;
  serializedTxBase64: string;
  notionalUsd: number;
  requestedLeverage: number;
  config: AutopilotConfig;
  capital: CapitalState;
  dailyTxCount?: number;
  walletPubkey?: string;
  idempotencyKey?: string;
  allowEmergencyReduceOnly?: boolean;
  now?: number;
}

export interface AutomationSigningPolicyDecision {
  allowed: boolean;
  code: string;
  reason: string;
  txDigest: string | null;
  programIds: string[];
  instructionCount: number;
  isRiskIncreasing: boolean;
}

/**
 * Unified backend secure automation signer policy guard with replay protection.
 * Enforces revocation, global kill switch, MAINNET_EXECUTION_LOCK, wallet isolation,
 * deterministic capital protection limits (daily drawdown, account drawdown, consecutive-loss cooldown),
 * daily spending/tx caps, and deep Solana instruction safety BEFORE any key decryption.
 */
export class AutomationSignerPolicyGuard {
  private seenDigests = new Map<string, number>();
  private seenIdempotencyKeys = new Map<string, number>();
  private readonly replayTtlMs: number;

  constructor(replayTtlMs = 24 * 60 * 60 * 1000) {
    this.replayTtlMs = replayTtlMs;
  }

  private pruneExpired(now: number) {
    if (this.seenDigests.size > 500) {
      for (const [k, exp] of this.seenDigests.entries()) {
        if (exp <= now) this.seenDigests.delete(k);
      }
    }
    if (this.seenIdempotencyKeys.size > 500) {
      for (const [k, exp] of this.seenIdempotencyKeys.entries()) {
        if (exp <= now) this.seenIdempotencyKeys.delete(k);
      }
    }
  }

  evaluate(
    input: AutomationSigningPolicyInput,
    opts?: { recordOnApproval?: boolean }
  ): AutomationSigningPolicyDecision {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    const isRiskIncreasing = RISK_INCREASING_ACTIONS.has(input.action);

    // 1. Unconditional isolated signer revocation check
    if (input.config.signerRevoked) {
      return {
        allowed: false,
        code: 'SIGNER_REVOKED',
        reason: 'BLOCKED: Isolated automation signer authority is revoked.',
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }

    // 2. Global emergency trading kill switch
    if (input.config.killSwitchActive) {
      if (isRiskIncreasing || !input.allowEmergencyReduceOnly) {
        return {
          allowed: false,
          code: 'GLOBAL_KILL_SWITCH_ACTIVE',
          reason: `BLOCKED: Global emergency trading kill switch is active (${input.config.killSwitchReason ?? 'manual halt'}).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
    }

    // 3. MAINNET_EXECUTION_LOCK (when set true) & cross-network wallet isolation
    if (input.network === 'MAINNET' && resolveMainnetExecutionLock()) {
      return {
        allowed: false,
        code: 'MAINNET_EXECUTION_LOCKED',
        reason:
          'BLOCKED: MAINNET_EXECUTION_LOCK=true is active. Set MAINNET_EXECUTION_LOCK=false to enable Mainnet signing.',
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }

    if (input.walletPubkey && (input.network === 'DEVNET' || input.network === 'MAINNET')) {
      const walletCheck = verifyWalletIdentity(input.walletPubkey, input.network);
      if (!walletCheck.ok) {
        return {
          allowed: false,
          code: 'WALLET_NETWORK_ISOLATION_VIOLATION',
          reason: `BLOCKED: ${walletCheck.error ?? 'Wallet network isolation violation.'}`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
    }

    // 4. Universal leverage & notional ceilings
    if (
      !Number.isFinite(input.requestedLeverage) ||
      input.requestedLeverage <= 0 ||
      input.requestedLeverage > MAX_LEVERAGE ||
      input.requestedLeverage > input.config.risk.maxLeverageCap
    ) {
      return {
        allowed: false,
        code: 'LEVERAGE_CAP_EXCEEDED',
        reason: `BLOCKED: Leverage ${input.requestedLeverage}x exceeds universal ceiling (${Math.min(MAX_LEVERAGE, input.config.risk.maxLeverageCap)}x).`,
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }

    const notionalCap = Math.min(
      MAX_NOTIONAL_USD,
      input.config.risk.maxNotionalUsd ?? MAX_NOTIONAL_USD
    );
    if (!Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0 || input.notionalUsd > notionalCap) {
      return {
        allowed: false,
        code: 'NOTIONAL_CAP_EXCEEDED',
        reason: `BLOCKED: Notional $${Number.isFinite(input.notionalUsd) ? input.notionalUsd.toFixed(2) : 'NaN'} exceeds hard cap ($${notionalCap.toFixed(2)}).`,
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }

    // 5. Deterministic capital protection checks on risk-increasing entries
    if (isRiskIncreasing) {
      const risk = input.config.risk;
      const daily = computeDailyDrawdownMetrics(input.capital);
      if (daily.dailyRealizedLossPct >= risk.maxDailyLossPct) {
        return {
          allowed: false,
          code: 'MAX_DAILY_LOSS_REACHED',
          reason: `BLOCKED: Max daily realized loss reached (${daily.dailyRealizedLossPct.toFixed(2)}% >= ${risk.maxDailyLossPct}%).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
      if (daily.dailyDrawdownPct >= risk.maxDailyLossPct) {
        return {
          allowed: false,
          code: 'MAX_DAILY_DRAWDOWN_REACHED',
          reason: `BLOCKED: Max intraday daily drawdown reached (${daily.dailyDrawdownPct.toFixed(2)}% >= ${risk.maxDailyLossPct}%).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
      const equity = computeEquityUsd(input.capital);
      const accountDdPct =
        input.capital.peakEquityUsd > 0
          ? Math.max(0, ((input.capital.peakEquityUsd - equity) / input.capital.peakEquityUsd) * 100)
          : 0;
      if (accountDdPct >= risk.maxAccountDrawdownPct) {
        return {
          allowed: false,
          code: 'MAX_ACCOUNT_DRAWDOWN_REACHED',
          reason: `BLOCKED: Max account drawdown reached (${accountDdPct.toFixed(2)}% >= ${risk.maxAccountDrawdownPct}%).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
      if (input.capital.cooldownUntil && now < input.capital.cooldownUntil) {
        const minsLeft = Math.ceil((input.capital.cooldownUntil - now) / 60_000);
        return {
          allowed: false,
          code: 'LOSS_COOLDOWN_ACTIVE',
          reason: `BLOCKED: Deterministic loss cooldown active (${minsLeft}m remaining).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
      if ((input.capital.consecutiveLosses ?? 0) >= risk.maxConsecutiveLosses) {
        return {
          allowed: false,
          code: 'CONSECUTIVE_LOSS_LIMIT_REACHED',
          reason: `BLOCKED: Consecutive loss limit reached (${input.capital.consecutiveLosses}/${risk.maxConsecutiveLosses}).`,
          txDigest: null,
          programIds: [],
          instructionCount: 0,
          isRiskIncreasing,
        };
      }
    }

    // 6. Daily spending & tx count ceilings
    if ((input.dailyTxCount ?? 0) >= DEFAULT_DAILY_TX_LIMIT) {
      return {
        allowed: false,
        code: 'DAILY_TX_LIMIT_REACHED',
        reason: `BLOCKED: Signer daily transaction limit reached (${input.dailyTxCount}/${DEFAULT_DAILY_TX_LIMIT}).`,
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }
    if (
      isRiskIncreasing &&
      input.capital.dailyNotionalUsedUsd + input.notionalUsd > input.config.risk.dailySpendingLimitUsd
    ) {
      return {
        allowed: false,
        code: 'DAILY_SPENDING_LIMIT_EXCEEDED',
        reason: `BLOCKED: Daily signer notional spending ceiling exceeded ($${(
          input.capital.dailyNotionalUsedUsd + input.notionalUsd
        ).toFixed(2)} > $${input.config.risk.dailySpendingLimitUsd.toFixed(2)}).`,
        txDigest: null,
        programIds: [],
        instructionCount: 0,
        isRiskIncreasing,
      };
    }

    // 7. Deep Solana transaction instruction inspection (ALT rejection, allowlist, drain-opcode guard)
    const ixAudit = validateAutomationTransactionInstructions(input.serializedTxBase64);
    if (!ixAudit.valid) {
      return {
        allowed: false,
        code: ixAudit.code,
        reason: `BLOCKED: ${ixAudit.blockedReason ?? 'Instruction audit failed.'}`,
        txDigest: null,
        programIds: ixAudit.programIds,
        instructionCount: ixAudit.instructionCount,
        isRiskIncreasing,
      };
    }

    // 8. Transaction replay protection (SHA-256 digest & idempotency key)
    const txDigest = computeTransactionDigest(input.serializedTxBase64);
    if ((this.seenDigests.get(txDigest) ?? 0) > now) {
      return {
        allowed: false,
        code: 'REPLAY_TRANSACTION_BLOCKED',
        reason: `BLOCKED: Duplicate transaction replay detected (sha256:${txDigest.slice(0, 12)}…).`,
        txDigest,
        programIds: ixAudit.programIds,
        instructionCount: ixAudit.instructionCount,
        isRiskIncreasing,
      };
    }
    if (input.idempotencyKey && (this.seenIdempotencyKeys.get(input.idempotencyKey) ?? 0) > now) {
      return {
        allowed: false,
        code: 'DUPLICATE_IDEMPOTENCY_KEY',
        reason: `BLOCKED: Duplicate signing idempotency key (${input.idempotencyKey}).`,
        txDigest,
        programIds: ixAudit.programIds,
        instructionCount: ixAudit.instructionCount,
        isRiskIncreasing,
      };
    }

    if (opts?.recordOnApproval) {
      this.recordApprovedDigest(txDigest, input.idempotencyKey, now);
    }

    return {
      allowed: true,
      code: 'SIGNING_POLICY_APPROVED',
      reason: 'Transaction passed all secure automation signer, capital protection, and instruction safety gates.',
      txDigest,
      programIds: ixAudit.programIds,
      instructionCount: ixAudit.instructionCount,
      isRiskIncreasing,
    };
  }

  recordApprovedDigest(txDigest: string, idempotencyKey?: string, now = Date.now()): void {
    this.pruneExpired(now);
    this.seenDigests.set(txDigest, now + this.replayTtlMs);
    if (idempotencyKey) {
      this.seenIdempotencyKeys.set(idempotencyKey, now + this.replayTtlMs);
    }
  }
}

export const defaultAutomationSignerGuard = new AutomationSignerPolicyGuard();

export function evaluateAutomationSigningPolicy(
  input: AutomationSigningPolicyInput,
  opts?: { recordOnApproval?: boolean; guard?: AutomationSignerPolicyGuard }
): AutomationSigningPolicyDecision {
  const guard = opts?.guard ?? defaultAutomationSignerGuard;
  return guard.evaluate(input, { recordOnApproval: opts?.recordOnApproval });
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
