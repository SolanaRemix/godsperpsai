import crypto from 'node:crypto';
import { Connection, PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import {
  DEFAULT_SOLANA_DEVNET_RPC_URL,
  DEFAULT_SOLANA_MAINNET_RPC_URL,
  resolveMainnetExecutionLock,
  resolveNetworkRpcUrl,
} from './env.ts';

const ALLOWED_WITHDRAWAL_PROGRAM_IDS = new Set([
  '11111111111111111111111111111111', // System Program (SOL transfer)
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token Program
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token Program
  'ComputeBudget111111111111111111111111111111', // Compute Budget Program
]);
import {
  decodeSerializedTransactionPrograms,
  validateAutomationTransactionInstructions,
} from './signer.ts';
import {
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
} from './types.ts';
import { getCloudKmsKeyResourceName } from './gcpKms.ts';
import { verifyClusterGenesisHash } from './network.ts';
import {
  ALLOWED_DELEGATED_ACTIONS,
  DelegatedAllowedAction,
  DelegatedProhibitedAction,
  DelegatedWalletSession,
  EncryptedWalletKeyRecord,
  PROHIBITED_DELEGATED_ACTIONS,
  SupportedCollateralSymbol,
  WalletPermissionPolicy,
  WalletProviderHealth,
  WalletProviderId,
} from './walletTypes.ts';
import {
  encryptSecretKeyToVaultRecord,
  encryptSecretKeyWithCloudKmsEnvelope,
  generateNativeSolanaKeypair,
  getWalletEncryptionVersion,
  KmsEnvelopeTransport,
  parseWalletMasterKey,
  signSolanaTransactionWithVaultKey,
  zeroBuffer,
} from './walletVault.ts';

export interface TransactionSimulationResult {
  ok: boolean;
  err: unknown | null;
  unitsConsumed: number | null;
  logs: string[];
  error?: string;
}

export type SolanaTransactionSimulator = (params: {
  network: 'DEVNET' | 'MAINNET';
  signedTransactionBase64: string;
}) => Promise<TransactionSimulationResult>;

export interface ProviderCreateWalletResult {
  ok: boolean;
  status: 'CREATED' | 'BLOCKED' | 'FAILED';
  provider: WalletProviderId;
  providerSubOrgId?: string;
  providerWalletId?: string;
  publicKey?: string;
  tradingAuthorityPublicKey?: string;
  encryptionVersion?: number;
  encryptedKeys?: EncryptedWalletKeyRecord[];
  simulated?: boolean;
  code?: string;
  error?: string;
}

export interface ProviderPolicyResult {
  ok: boolean;
  status: 'APPLIED' | 'BLOCKED' | 'FAILED';
  providerPolicyId?: string;
  code?: string;
  error?: string;
}

export interface ProviderSignResult {
  ok: boolean;
  status: 'SIGNED' | 'SIMULATED' | 'BLOCKED' | 'FAILED';
  signedTransactionBase64?: string;
  signatureBase64?: string;
  providerActivityId?: string;
  simulation?: TransactionSimulationResult;
  code?: string;
  error?: string;
}

export interface DelegatedSigningValidationResult {
  allowed: boolean;
  code: string;
  reason: string;
  programIds?: string[];
}

export interface EmbeddedWalletProvider {
  readonly providerId: WalletProviderId;
  getHealth(): WalletProviderHealth;
  createUserWallet(params: {
    userId: string;
    username: string;
    walletId: string;
    network: NetworkMode;
  }): Promise<ProviderCreateWalletResult>;
  configureDelegatedPolicy(params: {
    subOrgId: string;
    walletId: string;
    network: NetworkMode;
    policy: WalletPermissionPolicy;
  }): Promise<ProviderPolicyResult>;
  signDelegatedTransaction(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    tradingAuthorityAddress: string;
    tradingAuthorityKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    action: DelegatedAllowedAction | DelegatedProhibitedAction;
    serializedTxBase64: string;
    session: DelegatedWalletSession;
    policy: WalletPermissionPolicy;
    notionalUsd: number;
    requestedLeverage: number;
    allocatedTradingCapitalUsd?: number;
    requireSimulation?: boolean;
  }): Promise<ProviderSignResult>;
  signUserWithdrawal(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    primaryOwnerKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    amount: number;
    serializedTxBase64: string;
  }): Promise<ProviderSignResult>;
}

/**
 * Validates every delegated AI signing attempt BEFORE decrypting the trading authority key.
 * Enforces:
 * - Prohibited actions unconditionally blocked (withdrawals, arbitrary transfers, ownership/recovery/policy mutations)
 * - Active, non-revoked, non-expired delegated session
 * - Exact network match & MAINNET_EXECUTION_LOCK=true
 * - Universal 5x leverage and $5,000 notional caps
 * - Explicit user-allocated trading capital ceiling
 * - Daily tx count and daily notional limits
 * - Serialized Solana transaction instruction decoding + Jupiter Perps program allowlist
 */
export function validateDelegatedSigningRequest(params: {
  network: NetworkMode;
  action: DelegatedAllowedAction | DelegatedProhibitedAction;
  serializedTxBase64: string;
  session: DelegatedWalletSession | null;
  policy: WalletPermissionPolicy;
  notionalUsd: number;
  requestedLeverage: number;
  allocatedTradingCapitalUsd?: number;
  now?: number;
}): DelegatedSigningValidationResult {
  const now = params.now ?? Date.now();

  if (PROHIBITED_DELEGATED_ACTIONS.includes(params.action as DelegatedProhibitedAction)) {
    return {
      allowed: false,
      code: 'PROHIBITED_DELEGATED_ACTION',
      reason: `Restricted trading authority is strictly prohibited from executing ${params.action}.`,
    };
  }

  if (!ALLOWED_DELEGATED_ACTIONS.includes(params.action as DelegatedAllowedAction)) {
    return {
      allowed: false,
      code: 'UNKNOWN_DELEGATED_ACTION',
      reason: `Unrecognized delegated trading action: ${String(params.action)}.`,
    };
  }

  if (!params.policy.allowedActions.includes(params.action as DelegatedAllowedAction)) {
    return {
      allowed: false,
      code: 'ACTION_NOT_IN_WALLET_POLICY',
      reason: `Wallet policy does not allow action ${params.action}.`,
    };
  }

  if (!params.session) {
    return {
      allowed: false,
      code: 'NO_ACTIVE_SESSION',
      reason: 'No active delegated trading session exists for this user wallet.',
    };
  }

  if (params.session.status === 'REVOKED' || params.session.revokedAt !== null) {
    return {
      allowed: false,
      code: 'SESSION_REVOKED',
      reason: 'Delegated trading session has been revoked. Autonomous signing is halted.',
    };
  }

  if (params.session.status === 'EXPIRED' || now >= params.session.expiresAt) {
    return {
      allowed: false,
      code: 'SESSION_EXPIRED',
      reason: 'Delegated trading session has expired. User must re-authorize a new session.',
    };
  }

  if (params.session.network !== params.network || params.policy.network !== params.network) {
    return {
      allowed: false,
      code: 'NETWORK_MISMATCH',
      reason: `Session/policy network mismatch: cannot sign ${params.network} transaction using ${params.session.network} session.`,
    };
  }

  if (params.network === 'MAINNET' && resolveMainnetExecutionLock()) {
    return {
      allowed: false,
      code: 'MAINNET_EXECUTION_LOCKED',
      reason:
        'MAINNET_EXECUTION_LOCK=true is active. Delegated Mainnet signing remains locked until independent security audit and explicit owner release sign-off.',
    };
  }

  if (
    !Number.isFinite(params.requestedLeverage) ||
    params.requestedLeverage <= 0 ||
    params.requestedLeverage > MAX_LEVERAGE ||
    params.requestedLeverage > params.policy.maxLeverage
  ) {
    return {
      allowed: false,
      code: 'LEVERAGE_CAP_EXCEEDED',
      reason: `Requested leverage ${params.requestedLeverage}x exceeds wallet/universal ceiling (${Math.min(MAX_LEVERAGE, params.policy.maxLeverage)}x).`,
    };
  }

  const maxNotional = Math.min(MAX_NOTIONAL_USD, params.policy.maxNotionalUsd);
  if (!Number.isFinite(params.notionalUsd) || params.notionalUsd <= 0 || params.notionalUsd > maxNotional) {
    return {
      allowed: false,
      code: 'NOTIONAL_CAP_EXCEEDED',
      reason: `Requested notional $${params.notionalUsd.toFixed(2)} exceeds permitted cap ($${maxNotional.toFixed(2)}).`,
    };
  }

  if (
    typeof params.allocatedTradingCapitalUsd === 'number' &&
    params.allocatedTradingCapitalUsd > 0 &&
    params.notionalUsd > params.allocatedTradingCapitalUsd
  ) {
    return {
      allowed: false,
      code: 'ALLOCATED_CAPITAL_EXCEEDED',
      reason: `Requested notional $${params.notionalUsd.toFixed(2)} exceeds user's explicitly allocated Autopilot trading capital ($${params.allocatedTradingCapitalUsd.toFixed(2)}).`,
    };
  }

  if (params.session.txCountUsed >= params.policy.dailyTxLimit) {
    return {
      allowed: false,
      code: 'DAILY_TX_LIMIT_REACHED',
      reason: `Delegated session daily transaction limit reached (${params.session.txCountUsed}/${params.policy.dailyTxLimit}).`,
    };
  }

  if (params.session.notionalUsedUsd + params.notionalUsd > params.policy.dailyNotionalLimitUsd) {
    return {
      allowed: false,
      code: 'DAILY_NOTIONAL_LIMIT_EXCEEDED',
      reason: `Trade exceeds delegated session daily notional ceiling ($${params.policy.dailyNotionalLimitUsd.toFixed(2)}).`,
    };
  }

  // Decode and inspect actual Solana instructions (ALT block, Jupiter Perps program allowlist, drain-opcode guard)
  const ixAudit = validateAutomationTransactionInstructions(params.serializedTxBase64);
  if (!ixAudit.valid) {
    return {
      allowed: false,
      code: ixAudit.code,
      reason: ixAudit.blockedReason ?? 'Transaction failed automated instruction security audit.',
      programIds: ixAudit.programIds,
    };
  }

  return {
    allowed: true,
    code: 'APPROVED',
    reason:
      'Delegated signing request passed policy, session, allocation, risk, drain-guard, and Solana program allowlist verification.',
    programIds: ixAudit.programIds,
  };
}

/**
 * Default live Solana RPC transaction simulator (DEVNET / MAINNET isolated).
 */
export async function defaultSolanaTransactionSimulator(params: {
  network: 'DEVNET' | 'MAINNET';
  signedTransactionBase64: string;
}): Promise<TransactionSimulationResult> {
  const rawRpc =
    params.network === 'DEVNET'
      ? process.env.SOLANA_DEVNET_RPC_URL ?? DEFAULT_SOLANA_DEVNET_RPC_URL
      : process.env.SOLANA_RPC_URL ?? DEFAULT_SOLANA_MAINNET_RPC_URL;
  const resolved = resolveNetworkRpcUrl(params.network, rawRpc);
  const genesisCheck = await verifyClusterGenesisHash(params.network, resolved.url);
  if (!genesisCheck.ok) {
    return {
      ok: false,
      err: 'GENESIS_HASH_VERIFICATION_FAILED',
      unitsConsumed: null,
      logs: [],
      error:
        genesisCheck.error ??
        `Cluster genesis hash verification failed for ${params.network} RPC.`,
    };
  }
  const conn = new Connection(resolved.url, 'confirmed');
  const raw = Buffer.from(params.signedTransactionBase64, 'base64');

  try {
    let simResp: {
      value: { err: unknown; unitsConsumed?: number | bigint | null; logs?: string[] | null };
    };
    try {
      const legacyTx = Transaction.from(raw);
      simResp = await conn.simulateTransaction(legacyTx);
    } catch {
      const vtx = VersionedTransaction.deserialize(raw);
      simResp = await conn.simulateTransaction(vtx);
    }

    const err = simResp.value.err ?? null;
    const rawUnits = simResp.value.unitsConsumed;
    const unitsConsumed =
      typeof rawUnits === 'number'
        ? rawUnits
        : typeof rawUnits === 'bigint'
          ? Number(rawUnits)
          : null;
    return {
      ok: err === null,
      err,
      unitsConsumed,
      logs: Array.isArray(simResp.value.logs) ? simResp.value.logs.slice(0, 30) : [],
      error: err ? `Solana transaction simulation failed: ${JSON.stringify(err)}` : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      err: 'SIMULATION_RPC_ERROR',
      unitsConsumed: null,
      logs: [],
      error:
        err instanceof Error
          ? `Solana RPC simulation error: ${err.message}`
          : 'Solana RPC transaction simulation failed.',
    };
  }
}

export interface NativeWalletProviderOptions {
  masterKeyOverride?: string;
  encryptionVersionOverride?: number;
  simulator?: SolanaTransactionSimulator;
}

/**
 * Native Self-Hosted Solana Smart Wallet Provider (V1.3).
 * - ZERO external MPC / embedded wallet dependencies (no Turnkey, no Privy, no Phantom).
 * - Uses @solana/web3.js cryptographic Ed25519 keypairs + Node.js AES-256-GCM encrypted vault.
 * - Generates TWO isolated keypairs per user per network:
 *   1. PRIMARY_OWNER — deposit & user-password-reauthenticated withdrawal custody wallet
 *   2. TRADING_AUTHORITY — restricted autonomous Jupiter Perps trading authority only
 * - Protected by a single server-side WALLET_MASTER_KEY (never auto-generated, never plaintext fallback).
 */
export class NativeSolanaWalletProvider implements EmbeddedWalletProvider {
  readonly providerId: WalletProviderId = 'NATIVE';
  private masterKeyOverride?: string;
  private encryptionVersionOverride?: number;
  private simulator: SolanaTransactionSimulator;
  private kmsTransport?: KmsEnvelopeTransport;

  constructor(options?: NativeWalletProviderOptions & { kmsTransport?: KmsEnvelopeTransport }) {
    this.masterKeyOverride = options?.masterKeyOverride;
    this.encryptionVersionOverride = options?.encryptionVersionOverride;
    this.simulator = options?.simulator ?? defaultSolanaTransactionSimulator;
    this.kmsTransport = options?.kmsTransport;
  }

  private resolveMasterKey() {
    return parseWalletMasterKey(
      this.masterKeyOverride !== undefined ? this.masterKeyOverride : process.env.WALLET_MASTER_KEY
    );
  }

  private resolveEncryptionVersion(): number {
    if (this.encryptionVersionOverride !== undefined) {
      return this.encryptionVersionOverride;
    }
    return getWalletEncryptionVersion();
  }

  private hasCloudKmsEnvelopeConfigured(): boolean {
    return Boolean(this.kmsTransport || getCloudKmsKeyResourceName());
  }

  getHealth(): WalletProviderHealth {
    const mk = this.resolveMasterKey();
    const kmsConfigured = this.hasCloudKmsEnvelopeConfigured();
    const configured = kmsConfigured || mk.ok;
    const fp = mk.fingerprint ?? null;
    if (mk.key) zeroBuffer(mk.key);

    const encVersion = this.resolveEncryptionVersion();
    const configuredEnvVars: string[] = [];
    if (kmsConfigured) configuredEnvVars.push('GCP_KMS_KEY_RESOURCE');
    if (mk.ok) configuredEnvVars.push('WALLET_MASTER_KEY');
    if ((process.env.WALLET_ENCRYPTION_VERSION ?? '').trim()) {
      configuredEnvVars.push('WALLET_ENCRYPTION_VERSION');
    }

    return {
      selectedProvider: 'NATIVE',
      configured,
      status: configured ? 'READY' : 'NOT_CONFIGURED',
      endpoint: kmsConfigured
        ? 'gcp-kms://envelope-aes-256-gcm-vault'
        : 'native://self-hosted-aes-256-gcm-vault',
      enclaveIsolation: false,
      solanaPolicyEngine: true,
      softwareKeyFallbackAllowed: false,
      plaintextFallbackAllowed: false,
      autoKeyGenerationAllowed: false,
      encryptionAlgorithm: 'AES-256-GCM',
      encryptionVersion: encVersion,
      masterKeyConfigured: mk.ok,
      masterKeyFingerprint: fp,
      externalProviderDependencies: [] as const,
      mainnetExecutionLock: resolveMainnetExecutionLock(),
      reason: configured
        ? kmsConfigured
          ? `Native Cloud KMS envelope AES-256-GCM vault is active (v${encVersion}). Dual-keypair isolation (Primary Custody + Restricted Trading Authority) enabled with Workload Identity. ${resolveMainnetExecutionLock() ? 'MAINNET_EXECUTION_LOCK=true.' : 'Mainnet enabled with capital guardrails.'}`
          : `Native self-hosted AES-256-GCM wallet vault is active (v${encVersion}, key fp ${fp}). Dual-keypair isolation (Primary Custody + Restricted Trading Authority) enabled with zero external wallet providers. ${resolveMainnetExecutionLock() ? 'MAINNET_EXECUTION_LOCK=true.' : 'Mainnet enabled with capital guardrails.'}`
        : mk.error ??
          'WALLET_MASTER_KEY or GCP_KMS_KEY_RESOURCE is not configured. PAPER wallets work without it; DEVNET/MAINNET wallet creation and signing fail closed with zero silent key generation and zero plaintext fallback.',
      requiredEnvVars: ['GCP_KMS_KEY_RESOURCE or WALLET_MASTER_KEY'],
      configuredEnvVars,
    };
  }

  async createUserWallet(params: {
    userId: string;
    username: string;
    walletId: string;
    network: NetworkMode;
  }): Promise<ProviderCreateWalletResult> {
    if (params.network === 'PAPER') {
      return {
        ok: false,
        status: 'BLOCKED',
        provider: 'NATIVE',
        code: 'USE_PAPER_SIMULATED_PROVIDER',
        error: 'PAPER network uses PaperSimulatedWalletProvider so PAPER operates without WALLET_MASTER_KEY.',
      };
    }

    const useKms = this.hasCloudKmsEnvelopeConfigured();
    const mk = useKms ? null : this.resolveMasterKey();
    if (!useKms && (!mk || !mk.ok || !mk.key)) {
      return {
        ok: false,
        status: 'BLOCKED',
        provider: 'NATIVE',
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error:
          mk?.error ??
          'GCP_KMS_KEY_RESOURCE or WALLET_MASTER_KEY is required for native encrypted wallet creation on DEVNET/MAINNET.',
      };
    }

    const version = this.resolveEncryptionVersion();
    let primaryKp: { publicKey: string; secretKey: Uint8Array } | null = null;
    let tradingKp: { publicKey: string; secretKey: Uint8Array } | null = null;

    try {
      primaryKp = await generateNativeSolanaKeypair();
      tradingKp = await generateNativeSolanaKeypair();

      if (primaryKp.publicKey === tradingKp.publicKey) {
        throw new Error('Primary custody keypair and trading authority keypair collided unexpectedly.');
      }

      const primaryRecord = useKms
        ? await encryptSecretKeyWithCloudKmsEnvelope({
            secretKey: primaryKp.secretKey,
            publicKey: primaryKp.publicKey,
            userId: params.userId,
            walletId: params.walletId,
            network: params.network,
            keyRole: 'PRIMARY_OWNER',
            version,
            transport: this.kmsTransport,
          })
        : encryptSecretKeyToVaultRecord({
            secretKey: primaryKp.secretKey,
            publicKey: primaryKp.publicKey,
            userId: params.userId,
            walletId: params.walletId,
            network: params.network,
            keyRole: 'PRIMARY_OWNER',
            masterKey: mk!.key!,
            version,
          });

      const tradingRecord = useKms
        ? await encryptSecretKeyWithCloudKmsEnvelope({
            secretKey: tradingKp.secretKey,
            publicKey: tradingKp.publicKey,
            userId: params.userId,
            walletId: params.walletId,
            network: params.network,
            keyRole: 'TRADING_AUTHORITY',
            version,
            transport: this.kmsTransport,
          })
        : encryptSecretKeyToVaultRecord({
            secretKey: tradingKp.secretKey,
            publicKey: tradingKp.publicKey,
            userId: params.userId,
            walletId: params.walletId,
            network: params.network,
            keyRole: 'TRADING_AUTHORITY',
            masterKey: mk!.key!,
            version,
          });

      return {
        ok: true,
        status: 'CREATED',
        provider: 'NATIVE',
        providerSubOrgId: `${useKms ? 'kms-vault' : 'native-vault'}-${params.network.toLowerCase()}-${params.userId}`,
        providerWalletId: params.walletId,
        publicKey: primaryKp.publicKey,
        tradingAuthorityPublicKey: tradingKp.publicKey,
        encryptionVersion: version,
        encryptedKeys: [primaryRecord, tradingRecord],
        simulated: false,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'FAILED',
        provider: 'NATIVE',
        code: useKms ? 'KMS_WALLET_GENERATION_FAILED' : 'NATIVE_WALLET_GENERATION_FAILED',
        error: err instanceof Error ? err.message : 'Failed to generate encrypted native Solana wallet.',
      };
    } finally {
      if (mk?.key) zeroBuffer(mk.key);
      if (primaryKp) zeroBuffer(primaryKp.secretKey);
      if (tradingKp) zeroBuffer(tradingKp.secretKey);
    }
  }

  async configureDelegatedPolicy(params: {
    subOrgId: string;
    walletId: string;
    network: NetworkMode;
    policy: WalletPermissionPolicy;
  }): Promise<ProviderPolicyResult> {
    if (params.network === 'PAPER') {
      return {
        ok: true,
        status: 'APPLIED',
        providerPolicyId: `paper-policy-${params.policy.id}`,
      };
    }

    const kmsConfigured = this.hasCloudKmsEnvelopeConfigured();
    const mk = kmsConfigured ? null : this.resolveMasterKey();
    if (!kmsConfigured && (!mk || !mk.ok)) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error: mk?.error ?? 'GCP_KMS_KEY_RESOURCE or WALLET_MASTER_KEY is required to enforce native vault policies.',
      };
    }
    if (mk?.key) zeroBuffer(mk.key);

    return {
      ok: true,
      status: 'APPLIED',
      providerPolicyId: `native-policy-${params.network.toLowerCase()}-${params.policy.id}`,
    };
  }

  async signDelegatedTransaction(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    tradingAuthorityAddress: string;
    tradingAuthorityKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    action: DelegatedAllowedAction | DelegatedProhibitedAction;
    serializedTxBase64: string;
    session: DelegatedWalletSession;
    policy: WalletPermissionPolicy;
    notionalUsd: number;
    requestedLeverage: number;
    allocatedTradingCapitalUsd?: number;
    requireSimulation?: boolean;
  }): Promise<ProviderSignResult> {
    // 1. Validate delegated policy, session, leverage, notional, allocation, network lock, and Solana program allowlist
    const check = validateDelegatedSigningRequest({
      network: params.network,
      action: params.action,
      serializedTxBase64: params.serializedTxBase64,
      session: params.session,
      policy: params.policy,
      notionalUsd: params.notionalUsd,
      requestedLeverage: params.requestedLeverage,
      allocatedTradingCapitalUsd: params.allocatedTradingCapitalUsd,
    });

    if (!check.allowed) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: check.code,
        error: check.reason,
      };
    }

    if (!params.tradingAuthorityKeyRecord) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'TRADING_AUTHORITY_KEY_MISSING',
        error: 'Encrypted TRADING_AUTHORITY key record not found in native vault.',
      };
    }

    // Strict isolation: delegated AI signing may ONLY use TRADING_AUTHORITY, never PRIMARY_OWNER
    if (params.tradingAuthorityKeyRecord.keyRole !== 'TRADING_AUTHORITY') {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'KEY_ROLE_VIOLATION',
        error: 'Delegated AI execution is strictly prohibited from using PRIMARY_OWNER key material.',
      };
    }

    const isKmsRecord = params.tradingAuthorityKeyRecord.envelopeMode === 'GCP_KMS_ENVELOPE';
    const mk = isKmsRecord ? null : this.resolveMasterKey();
    if (!isKmsRecord && (!mk || !mk.ok || !mk.key)) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error: mk?.error ?? 'WALLET_MASTER_KEY is required for native transaction signing.',
      };
    }

    try {
      const signed = await signSolanaTransactionWithVaultKey({
        record: params.tradingAuthorityKeyRecord,
        masterKey: mk?.key,
        serializedTxBase64: params.serializedTxBase64,
        expectedUserId: params.userId,
        expectedWalletId: params.walletId,
        expectedNetwork: params.network,
        expectedKeyRole: 'TRADING_AUTHORITY',
        kmsTransport: this.kmsTransport,
      });

      let simulation: TransactionSimulationResult | undefined;
      if (params.requireSimulation && (params.network === 'DEVNET' || params.network === 'MAINNET')) {
        simulation = await this.simulator({
          network: params.network,
          signedTransactionBase64: signed.signedTransactionBase64,
        });
        if (!simulation.ok) {
          return {
            ok: false,
            status: 'BLOCKED',
            code: 'TRANSACTION_SIMULATION_FAILED',
            simulation,
            error: simulation.error ?? 'Solana RPC transaction simulation failed before broadcast.',
          };
        }
      }

      return {
        ok: true,
        status: 'SIGNED',
        signedTransactionBase64: signed.signedTransactionBase64,
        signatureBase64: signed.signatureBase64,
        providerActivityId: `native-trade-${crypto.randomBytes(6).toString('hex')}`,
        simulation,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'FAILED',
        code: 'VAULT_SIGNING_FAILED',
        error: err instanceof Error ? err.message : 'Native vault signing failed.',
      };
    } finally {
      if (mk?.key) zeroBuffer(mk.key);
    }
  }

  async signUserWithdrawal(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    primaryOwnerKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    amount: number;
    serializedTxBase64: string;
  }): Promise<ProviderSignResult> {
    if (params.network === 'MAINNET' && resolveMainnetExecutionLock()) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'MAINNET_EXECUTION_LOCKED',
        error:
          'MAINNET_EXECUTION_LOCK=true blocks Mainnet withdrawal signing until independent security audit and owner sign-off.',
      };
    }

    const decoded = decodeSerializedTransactionPrograms(params.serializedTxBase64);
    if (!decoded.ok) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'INVALID_WITHDRAWAL_TX',
        error: decoded.error ?? 'Invalid withdrawal transaction payload.',
      };
    }
    const disallowedPrograms = decoded.programIds.filter((pid) => !ALLOWED_WITHDRAWAL_PROGRAM_IDS.has(pid));
    if (decoded.programIds.length === 0 || disallowedPrograms.length > 0) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'WITHDRAWAL_PROGRAM_NOT_ALLOWLISTED',
        error: `Withdrawal transaction contains disallowed program ID(s): ${disallowedPrograms.join(', ') || 'none'}. Only SOL/SPL transfer programs are permitted.`,
      };
    }

    if (!params.primaryOwnerKeyRecord || params.primaryOwnerKeyRecord.keyRole !== 'PRIMARY_OWNER') {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'PRIMARY_OWNER_KEY_MISSING',
        error: 'Encrypted PRIMARY_OWNER key record is required for user-authorized withdrawals.',
      };
    }

    const isKmsRecord = params.primaryOwnerKeyRecord.envelopeMode === 'GCP_KMS_ENVELOPE';
    const mk = isKmsRecord ? null : this.resolveMasterKey();
    if (!isKmsRecord && (!mk || !mk.ok || !mk.key)) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: mk?.code ?? 'WALLET_MASTER_KEY_MISSING',
        error: mk?.error ?? 'WALLET_MASTER_KEY is required to sign withdrawal transactions.',
      };
    }

    try {
      const signed = await signSolanaTransactionWithVaultKey({
        record: params.primaryOwnerKeyRecord,
        masterKey: mk?.key,
        serializedTxBase64: params.serializedTxBase64,
        expectedUserId: params.userId,
        expectedWalletId: params.walletId,
        expectedNetwork: params.network,
        expectedKeyRole: 'PRIMARY_OWNER',
        kmsTransport: this.kmsTransport,
      });

      return {
        ok: true,
        status: 'SIGNED',
        signedTransactionBase64: signed.signedTransactionBase64,
        signatureBase64: signed.signatureBase64,
        providerActivityId: `native-wd-${crypto.randomBytes(6).toString('hex')}`,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'FAILED',
        code: 'VAULT_WITHDRAWAL_SIGN_FAILED',
        error: err instanceof Error ? err.message : 'Native vault withdrawal signing failed.',
      };
    } finally {
      if (mk?.key) zeroBuffer(mk.key);
    }
  }
}

/**
 * Strictly PAPER-ONLY simulated embedded wallet provider.
 * Generates deterministic, non-signing Solana-formatted virtual addresses (SHA-256 hash bytes —
 * NOT a private keypair; zero private keys ever exist, zero WALLET_MASTER_KEY required).
 * Unconditionally rejects DEVNET and MAINNET so it can NEVER silently substitute for the native encrypted vault.
 */
export class PaperSimulatedWalletProvider implements EmbeddedWalletProvider {
  readonly providerId: WalletProviderId = 'PAPER_SIMULATED';

  getHealth(): WalletProviderHealth {
    return {
      selectedProvider: 'PAPER_SIMULATED',
      configured: true,
      status: 'READY',
      endpoint: 'local://paper-simulation',
      enclaveIsolation: false,
      solanaPolicyEngine: true,
      softwareKeyFallbackAllowed: false,
      plaintextFallbackAllowed: false,
      autoKeyGenerationAllowed: false,
      encryptionAlgorithm: 'AES-256-GCM',
      encryptionVersion: 1,
      masterKeyConfigured: false,
      masterKeyFingerprint: null,
      externalProviderDependencies: [] as const,
      mainnetExecutionLock: true,
      reason:
        'PAPER-only deterministic simulated wallet provider (zero private keys; zero WALLET_MASTER_KEY required; strictly forbidden on DEVNET/MAINNET).',
      requiredEnvVars: [],
      configuredEnvVars: [],
    };
  }

  async createUserWallet(params: {
    userId: string;
    username: string;
    walletId: string;
    network: NetworkMode;
  }): Promise<ProviderCreateWalletResult> {
    if (params.network !== 'PAPER') {
      return {
        ok: false,
        status: 'BLOCKED',
        provider: 'PAPER_SIMULATED',
        code: 'PAPER_PROVIDER_REJECTED_ON_LIVE_NETWORK',
        error: `PaperSimulatedWalletProvider is strictly forbidden on ${params.network}. Configure WALLET_MASTER_KEY for NativeSolanaWalletProvider.`,
      };
    }

    // Derive two deterministic 32-byte virtual addresses with zero private key material
    const seed = `${params.userId}:${params.username}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
    const primaryDigest = crypto.createHash('sha256').update(`GODS_PERPS_PAPER_PRIMARY_V1_3:${seed}`).digest();
    const tradingDigest = crypto.createHash('sha256').update(`GODS_PERPS_PAPER_TRADING_V1_3:${seed}`).digest();
    const primaryVirtualAddress = new PublicKey(primaryDigest).toBase58();
    const tradingVirtualAddress = new PublicKey(tradingDigest).toBase58();

    return {
      ok: true,
      status: 'CREATED',
      provider: 'PAPER_SIMULATED',
      providerSubOrgId: `paper-vault-${params.userId}`,
      providerWalletId: params.walletId,
      publicKey: primaryVirtualAddress,
      tradingAuthorityPublicKey: tradingVirtualAddress,
      encryptionVersion: 1,
      encryptedKeys: [],
      simulated: true,
    };
  }

  async configureDelegatedPolicy(params: {
    subOrgId: string;
    walletId: string;
    network: NetworkMode;
    policy: WalletPermissionPolicy;
  }): Promise<ProviderPolicyResult> {
    if (params.network !== 'PAPER') {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'PAPER_PROVIDER_REJECTED_ON_LIVE_NETWORK',
        error: 'Paper policy engine cannot be applied to DEVNET or MAINNET.',
      };
    }
    return {
      ok: true,
      status: 'APPLIED',
      providerPolicyId: `paper-pol-${params.policy.id}`,
    };
  }

  async signDelegatedTransaction(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    tradingAuthorityAddress: string;
    tradingAuthorityKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    action: DelegatedAllowedAction | DelegatedProhibitedAction;
    serializedTxBase64: string;
    session: DelegatedWalletSession;
    policy: WalletPermissionPolicy;
    notionalUsd: number;
    requestedLeverage: number;
    allocatedTradingCapitalUsd?: number;
  }): Promise<ProviderSignResult> {
    if (params.network !== 'PAPER') {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'PAPER_PROVIDER_REJECTED_ON_LIVE_NETWORK',
        error: 'PaperSimulatedWalletProvider cannot sign DEVNET or MAINNET transactions.',
      };
    }
    const check = validateDelegatedSigningRequest({
      network: params.network,
      action: params.action,
      serializedTxBase64: params.serializedTxBase64,
      session: params.session,
      policy: params.policy,
      notionalUsd: params.notionalUsd,
      requestedLeverage: params.requestedLeverage,
      allocatedTradingCapitalUsd: params.allocatedTradingCapitalUsd,
    });
    if (!check.allowed) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: check.code,
        error: check.reason,
      };
    }
    return {
      ok: true,
      status: 'SIMULATED',
      providerActivityId: `paper-act-${crypto.randomBytes(6).toString('hex')}`,
      signedTransactionBase64: params.serializedTxBase64,
    };
  }

  async signUserWithdrawal(params: {
    userId: string;
    subOrgId: string;
    walletId: string;
    walletAddress: string;
    primaryOwnerKeyRecord: EncryptedWalletKeyRecord | null;
    network: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    amount: number;
    serializedTxBase64: string;
  }): Promise<ProviderSignResult> {
    if (params.network !== 'PAPER') {
      return {
        ok: false,
        status: 'BLOCKED',
        code: 'PAPER_PROVIDER_REJECTED_ON_LIVE_NETWORK',
        error: 'PaperSimulatedWalletProvider cannot sign live withdrawals.',
      };
    }
    return {
      ok: true,
      status: 'SIMULATED',
      providerActivityId: `paper-wd-${crypto.randomBytes(6).toString('hex')}`,
      signedTransactionBase64: params.serializedTxBase64,
    };
  }
}

export function createWalletProviderFromEnv(
  options?: NativeWalletProviderOptions
): NativeSolanaWalletProvider {
  return new NativeSolanaWalletProvider(options);
}
