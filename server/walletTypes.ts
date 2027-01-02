import {
  AssetSymbol,
  AuditSeverity,
  DirectionMode,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
  TARGET_NOTIONAL_USD,
  TradeSide,
} from './types.ts';

export type WalletProviderId = 'NATIVE' | 'PAPER_SIMULATED';

export type WalletKeyRole = 'PRIMARY_OWNER' | 'TRADING_AUTHORITY';

export type SupportedCollateralSymbol = 'SOL' | 'USDC' | 'USDT' | 'WBTC' | 'WETH';

export type DelegatedAllowedAction =
  | 'OPEN_POSITION'
  | 'INCREASE_POSITION'
  | 'REDUCE_POSITION'
  | 'CLOSE_POSITION'
  | 'SET_TPSL'
  | 'CANCEL_TPSL';

export type DelegatedProhibitedAction =
  | 'ARBITRARY_TRANSFER'
  | 'WITHDRAWAL'
  | 'OWNERSHIP_CHANGE'
  | 'RECOVERY_CHANGE'
  | 'UNLIMITED_APPROVAL'
  | 'AI_ADDRESS_TRANSFER'
  | 'POLICY_MUTATION';

export const ALLOWED_DELEGATED_ACTIONS: readonly DelegatedAllowedAction[] = [
  'OPEN_POSITION',
  'INCREASE_POSITION',
  'REDUCE_POSITION',
  'CLOSE_POSITION',
  'SET_TPSL',
  'CANCEL_TPSL',
] as const;

export const PROHIBITED_DELEGATED_ACTIONS: readonly DelegatedProhibitedAction[] = [
  'ARBITRARY_TRANSFER',
  'WITHDRAWAL',
  'OWNERSHIP_CHANGE',
  'RECOVERY_CHANGE',
  'UNLIMITED_APPROVAL',
  'AI_ADDRESS_TRANSFER',
  'POLICY_MUTATION',
] as const;

export interface VerifiedTokenMintInfo {
  symbol: SupportedCollateralSymbol;
  mint: string;
  decimals: number;
  isNativeSol: boolean;
  minDepositAmount: number;
  jupiterPerpsCollateralFor: {
    longAssets: AssetSymbol[];
    shortAssets: AssetSymbol[];
  };
}

export const VERIFIED_TOKEN_MINTS: Record<
  NetworkMode,
  Record<SupportedCollateralSymbol, VerifiedTokenMintInfo>
> = {
  MAINNET: {
    SOL: {
      symbol: 'SOL',
      mint: 'So11111111111111111111111111111111111111112',
      decimals: 9,
      isNativeSol: true,
      minDepositAmount: 0.05,
      jupiterPerpsCollateralFor: { longAssets: ['SOL'], shortAssets: [] },
    },
    USDC: {
      symbol: 'USDC',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    USDT: {
      symbol: 'USDT',
      mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    WBTC: {
      symbol: 'WBTC',
      mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.0005,
      jupiterPerpsCollateralFor: { longAssets: ['BTC'], shortAssets: [] },
    },
    WETH: {
      symbol: 'WETH',
      mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.01,
      jupiterPerpsCollateralFor: { longAssets: ['ETH'], shortAssets: [] },
    },
  },
  DEVNET: {
    SOL: {
      symbol: 'SOL',
      mint: 'So11111111111111111111111111111111111111112',
      decimals: 9,
      isNativeSol: true,
      minDepositAmount: 0.05,
      jupiterPerpsCollateralFor: { longAssets: ['SOL'], shortAssets: [] },
    },
    USDC: {
      symbol: 'USDC',
      mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    USDT: {
      symbol: 'USDT',
      mint: 'EJwZgeZrdC8TXTQbQBoL6bfuAnFUUy1PVCMB4DYPzVaS',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    WBTC: {
      symbol: 'WBTC',
      mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.0005,
      jupiterPerpsCollateralFor: { longAssets: ['BTC'], shortAssets: [] },
    },
    WETH: {
      symbol: 'WETH',
      mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.01,
      jupiterPerpsCollateralFor: { longAssets: ['ETH'], shortAssets: [] },
    },
  },
  PAPER: {
    SOL: {
      symbol: 'SOL',
      mint: 'So11111111111111111111111111111111111111112',
      decimals: 9,
      isNativeSol: true,
      minDepositAmount: 0.05,
      jupiterPerpsCollateralFor: { longAssets: ['SOL'], shortAssets: [] },
    },
    USDC: {
      symbol: 'USDC',
      mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    USDT: {
      symbol: 'USDT',
      mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      decimals: 6,
      isNativeSol: false,
      minDepositAmount: 10,
      jupiterPerpsCollateralFor: { longAssets: [], shortAssets: ['SOL', 'BTC', 'ETH'] },
    },
    WBTC: {
      symbol: 'WBTC',
      mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.0005,
      jupiterPerpsCollateralFor: { longAssets: ['BTC'], shortAssets: [] },
    },
    WETH: {
      symbol: 'WETH',
      mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
      decimals: 8,
      isNativeSol: false,
      minDepositAmount: 0.01,
      jupiterPerpsCollateralFor: { longAssets: ['ETH'], shortAssets: [] },
    },
  },
};

export interface UserWalletBalances {
  SOL: number;
  USDC: number;
  USDT: number;
  WBTC: number;
  WETH: number;
}

/**
 * AES-256-GCM authenticated encrypted wallet keypair record stored ONLY server-side.
 * NEVER serialized into any frontend API response, AI prompt, or log payload.
 */
export interface EncryptedWalletKeyRecord {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  keyRole: WalletKeyRole;
  publicKey: string;
  algorithm: 'AES-256-GCM';
  kdf: 'HKDF-SHA256';
  version: number;
  keyId: string;
  saltB64: string;
  nonceB64: string;
  authTagB64: string;
  ciphertextB64: string;
  aadHash: string;
  envelopeMode?: 'LOCAL_HKDF' | 'GCP_KMS_ENVELOPE';
  kmsKeyVersion?: string | null;
  wrappedDekB64?: string | null;
  createdAt: number;
  rotatedAt: number | null;
}

/**
 * Authenticated, passphrase-encrypted recovery bundle for restoring a wallet into the vault.
 * Contains ONLY ciphertext + KDF metadata — NEVER plaintext private keys.
 */
export interface AuthenticatedRecoveryBundle {
  bundleFormat: 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1';
  walletId: string;
  userId: string;
  network: NetworkMode;
  primaryPublicKey: string;
  tradingAuthorityPublicKey: string;
  algorithm: 'AES-256-GCM';
  kdf: 'SCRYPT';
  kdfParams: {
    N: number;
    r: number;
    p: number;
    keyLen: number;
  };
  saltB64: string;
  nonceB64: string;
  authTagB64: string;
  ciphertextB64: string;
  aadHash: string;
  createdAt: number;
}

export interface WalletPermissionPolicy {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  providerPolicyId: string | null;
  allowedActions: DelegatedAllowedAction[];
  prohibitedActions: DelegatedProhibitedAction[];
  allowedProgramIds: string[];
  maxLeverage: number; // Always <= 5
  targetNotionalUsd: number; // Always <= 10000
  maxNotionalUsd: number; // Always <= 10000
  riskPerTradePct: number; // Always <= 0.25
  maxAggregateOpenRiskPct: number; // Always <= 0.50
  maxDailyLossPct: number; // Always <= 1.5
  maxDrawdownPct: number; // Always <= 5
  dailyTxLimit: number;
  dailyNotionalLimitUsd: number;
  minSolGasReserve: number;
  autoReinvestProfits: boolean; // Defaults false; explicit user opt-in only
  directionMode: DirectionMode;
  autopilotEnabled: boolean;
  updatedAt: number;
}

export interface UserWalletRecord {
  id: string;
  userId: string;
  username: string;
  network: NetworkMode;
  provider: WalletProviderId;
  providerSubOrgId: string;
  providerWalletId: string;
  /** Primary user custody / deposit wallet public key (used for deposits & user-authorized withdrawals). */
  publicKey: string;
  /** Dedicated restricted autonomous trading authority public key (used ONLY for Jupiter Perps execution). */
  tradingAuthorityPublicKey: string;
  /** Explicit user-allocated USD trading capital budget for Autopilot (never exceeds wallet equity or $10,000 cap). */
  allocatedTradingCapitalUsd: number;
  /** Vault encryption schema version for this wallet's encrypted keys. */
  encryptionVersion: number;
  simulated: boolean;
  status: 'ACTIVE' | 'PAUSED' | 'RECOVERING' | 'REVOKED';
  balances: UserWalletBalances;
  lockedCollateralUsd: number;
  minSolGasReserve: number;
  autoReinvestProfits: boolean;
  autopilotEnabled: boolean;
  directionMode: DirectionMode;
  lastSyncedAt: number | null;
  lastSyncError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WalletNetworkRecord {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  rpcEndpointMasked: string;
  genesisHashVerified: string | null;
  jupiterPerpsExecutable: boolean | null;
  mainnetLocked: boolean;
  lastVerifiedAt: number | null;
}

export interface DelegatedWalletSession {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  providerSessionRef: string;
  status: 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  grantedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revokeReason: string | null;
  txCountUsed: number;
  notionalUsedUsd: number;
  dayKey: string;
  policySnapshot: {
    maxLeverage: number;
    maxNotionalUsd: number;
    dailyTxLimit: number;
    dailyNotionalLimitUsd: number;
    allowedProgramIds: string[];
  };
}

export interface WalletDepositRecord {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  txSignature: string;
  asset: SupportedCollateralSymbol;
  mint: string;
  decimals: number;
  amount: number;
  usdValueAtCredit: number;
  confirmationStatus: 'FINALIZED' | 'PAPER_SIMULATED' | 'REJECTED';
  slot: number | null;
  fromAddress: string | null;
  toAddress: string;
  createdAt: number;
}

export interface WalletWithdrawalRecord {
  id: string;
  idempotencyKey: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  recipientAddress: string;
  asset: SupportedCollateralSymbol;
  mint: string;
  amount: number;
  estimatedNetworkFeeSol: number;
  status: 'PREVIEW' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'BLOCKED';
  txSignature: string | null;
  error: string | null;
  userReauthenticatedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface WalletTransactionRecord {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  txType: 'DEPOSIT' | 'WITHDRAWAL' | 'TRADE_OPEN' | 'TRADE_CLOSE' | 'SWAP' | 'TPSL' | 'GAS_FEE';
  status: 'PENDING' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'BLOCKED' | 'SIMULATED';
  txSignature: string | null;
  asset: SupportedCollateralSymbol | AssetSymbol;
  amount: number;
  usdValue: number;
  networkFeeSol: number;
  programIds: string[];
  idempotencyKey: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WalletFeeLedgerEntry {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  feeType: 'TRADING_OPEN' | 'TRADING_CLOSE' | 'BORROW' | 'NETWORK_GAS' | 'PRIORITY_FEE' | 'RENT' | 'SWAP_ROUTE';
  asset: SupportedCollateralSymbol;
  amount: number;
  usdValue: number;
  platformFeeUsd: 0; // Explicitly zero undisclosed platform fees
  txSignature: string | null;
  createdAt: number;
}

export interface WalletProfitLedgerEntry {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  positionId: string;
  asset: AssetSymbol;
  side: TradeSide;
  grossPnlUsd: number;
  tradingFeesUsd: number;
  borrowFeesUsd: number;
  networkFeesUsd: number;
  netProfitUsd: number;
  reinvested: boolean;
  createdAt: number;
}

export interface WalletRecoveryEvent {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  provider: WalletProviderId;
  providerActivityId: string | null;
  recoveryMethod:
    | 'NATIVE_VAULT_PASSPHRASE_BACKUP'
    | 'NATIVE_VAULT_PASSPHRASE_RESTORE'
    | 'GCP_KMS_PASSPHRASE_BACKUP'
    | 'GCP_KMS_PASSPHRASE_RESTORE'
    | 'NATIVE_VAULT_KEY_ROTATION'
    | 'PAPER_RESET';
  status: 'INITIATED' | 'COMPLETED' | 'BLOCKED' | 'FAILED';
  reason: string;
  sessionsRevokedCount: number;
  createdAt: number;
}

export interface WalletAuditEvent {
  seq: number;
  id: string;
  walletId: string | null;
  userId: string;
  network: NetworkMode;
  category:
    | 'WALLET_CREATED'
    | 'DEPOSIT_VERIFIED'
    | 'DEPOSIT_REJECTED'
    | 'WITHDRAWAL_PREVIEW'
    | 'WITHDRAWAL_SUBMITTED'
    | 'WITHDRAWAL_BLOCKED'
    | 'SESSION_GRANTED'
    | 'SESSION_REVOKED'
    | 'SIGNING_APPROVED'
    | 'SIGNING_BLOCKED'
    | 'TENANT_ISOLATION_VIOLATION'
    | 'POLICY_UPDATED'
    | 'ALLOCATION_UPDATED'
    | 'RECOVERY_INITIATED'
    | 'RECOVERY_RESTORED'
    | 'VAULT_KEY_ROTATED'
    | 'EMERGENCY_STOP'
    | 'BALANCE_SYNC';
  severity: AuditSeverity;
  message: string;
  data?: Record<string, unknown>;
  prevHash: string;
  hash: string;
  timestamp: number;
}

export interface GasReserveEstimate {
  availableSol: number;
  minSolGasReserve: number;
  baseTxFeeSol: number;
  priorityFeeSol: number;
  rentEstimateSol: number;
  totalRequiredGasSol: number;
  remainingSolAfterTx: number;
  sufficient: boolean;
  platformFeeUsd: 0;
  reason: string | null;
}

export interface SwapQuotePreview {
  inputMint: string;
  outputMint: string;
  inputSymbol: SupportedCollateralSymbol;
  outputSymbol: SupportedCollateralSymbol;
  inputAmount: number;
  expectedOutputAmount: number;
  priceImpactPct: number;
  slippageBps: number;
  estimatedRouteFeeUsd: number;
  source: 'JUPITER_SWAP_API' | 'PAPER_ESTIMATE' | 'UNAVAILABLE';
  requiresPolicyAuthorization: true;
  error: string | null;
}

export interface CollateralValidationResult {
  compatible: boolean;
  asset: AssetSymbol;
  side: TradeSide;
  requiredCollateralSymbols: SupportedCollateralSymbol[];
  heldCollateralSymbol: SupportedCollateralSymbol | null;
  heldCollateralAmount: number;
  heldCollateralUsd: number;
  swapRequired: boolean;
  swapQuote: SwapQuotePreview | null;
  reason: string;
}

export interface WithdrawalPreviewResult {
  ok: boolean;
  status: number;
  error?: string;
  preview?: {
    walletId: string;
    walletAddress: string;
    network: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    mint: string;
    amount: number;
    availableBalance: number;
    withdrawableMax: number;
    estimatedNetworkFeeSol: number;
    solGasReserveRemaining: number;
    mainnetLocked: boolean;
    requiresPasswordConfirmation: boolean;
    authMethod?: 'PASSWORD' | 'FIREBASE_REAUTH';
    requiresRecipientAtaCreation?: boolean;
    ataRentSol?: number;
    unsignedTxBase64: string | null;
  };
}

export interface MultiUserWalletStoreState {
  wallets: UserWalletRecord[];
  walletNetworks: WalletNetworkRecord[];
  /** Server-only AES-256-GCM encrypted wallet keys. NEVER exposed in any API response. */
  encryptedKeys: EncryptedWalletKeyRecord[];
  permissions: WalletPermissionPolicy[];
  sessions: DelegatedWalletSession[];
  deposits: WalletDepositRecord[];
  withdrawals: WalletWithdrawalRecord[];
  transactions: WalletTransactionRecord[];
  feeLedger: WalletFeeLedgerEntry[];
  profitLedger: WalletProfitLedgerEntry[];
  recoveryEvents: WalletRecoveryEvent[];
  auditEvents: WalletAuditEvent[];
}

export interface WalletProviderHealth {
  selectedProvider: WalletProviderId;
  configured: boolean;
  status: 'READY' | 'NOT_CONFIGURED' | 'DEGRADED';
  endpoint: string;
  enclaveIsolation: boolean;
  solanaPolicyEngine: boolean;
  softwareKeyFallbackAllowed: false;
  plaintextFallbackAllowed: false;
  autoKeyGenerationAllowed: false;
  encryptionAlgorithm: 'AES-256-GCM';
  encryptionVersion: number;
  masterKeyConfigured: boolean;
  masterKeyFingerprint: string | null;
  externalProviderDependencies: readonly [];
  mainnetExecutionLock: boolean;
  reason: string;
  requiredEnvVars: string[];
  configuredEnvVars: string[];
}

export interface WalletCustodyDisclosure {
  custodyModel: 'SERVER_ENCRYPTED_CUSTODIAL_VAULT' | 'PAPER_SIMULATED';
  pureSelfCustody: false;
  serverCanSignEncryptedKey: boolean;
  automatedTradingRestrictedFromWithdrawals: true;
  userRecoveryExportSupported: true;
  disclosureText: string;
}

export interface UserWalletDashboard {
  user: {
    id: string;
    username: string;
    role: string;
  };
  activeNetwork: NetworkMode;
  providerHealth: WalletProviderHealth;
  custodyDisclosure: WalletCustodyDisclosure;
  wallet: UserWalletRecord | null;
  allNetworkWallets: Array<{
    id: string;
    network: NetworkMode;
    publicKey: string;
    tradingAuthorityPublicKey: string;
    provider: WalletProviderId;
    simulated: boolean;
    status: UserWalletRecord['status'];
  }>;
  networkStatus: WalletNetworkRecord | null;
  policy: WalletPermissionPolicy | null;
  activeSession: DelegatedWalletSession | null;
  gasReserve: GasReserveEstimate | null;
  summary: {
    solBalance: number;
    usdcBalance: number;
    usdtBalance: number;
    wbtcBalance: number;
    wethBalance: number;
    solPriceUsd: number;
    totalWalletValueUsd: number;
    availableTradingCapitalUsd: number;
    allocatedTradingCapitalUsd: number;
    lockedCollateralUsd: number;
    realizedProfitUsd: number;
    unrealizedProfitUsd: number;
    tradingFeesUsd: number;
    borrowFeesUsd: number;
    networkFeesSol: number;
    networkFeesUsd: number;
    netProfitUsd: number;
    withdrawableByAsset: UserWalletBalances;
    autoReinvestProfits: boolean;
    platformFeeUsd: 0;
  } | null;
  history: {
    deposits: WalletDepositRecord[];
    withdrawals: WalletWithdrawalRecord[];
    transactions: WalletTransactionRecord[];
    fees: WalletFeeLedgerEntry[];
    profits: WalletProfitLedgerEntry[];
    recoveryEvents: WalletRecoveryEvent[];
    auditEvents: WalletAuditEvent[];
  };
}

export const DEFAULT_MIN_SOL_GAS_RESERVE = 0.05;
export const DEFAULT_WALLET_DAILY_TX_LIMIT = 25;
export const DEFAULT_WALLET_DAILY_NOTIONAL_LIMIT_USD = 25_000;
export const DEFAULT_DELEGATED_SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
export const MAX_DELEGATED_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_POLICY_CEILINGS = {
  maxLeverage: MAX_LEVERAGE,
  targetNotionalUsd: TARGET_NOTIONAL_USD,
  maxNotionalUsd: MAX_NOTIONAL_USD,
  riskPerTradePct: 0.25,
  maxAggregateOpenRiskPct: 0.50,
  maxDailyLossPct: 1.5,
  maxDrawdownPct: 5,
} as const;
