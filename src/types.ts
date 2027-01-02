export type AssetSymbol = 'SOL' | 'BTC' | 'ETH';
export type DirectionMode = 'LONG' | 'SHORT' | 'BOTH';
export type TradeSide = 'LONG' | 'SHORT';
export type DecisionAction = 'LONG' | 'SHORT' | 'HOLD' | 'CLOSE';
export type AutopilotStatus = 'RUNNING' | 'PAUSED' | 'STOPPED';
export type NetworkMode = 'PAPER' | 'DEVNET' | 'MAINNET';
export type UserRole = 'OWNER' | 'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY';
export type AutomationDurationHours = 1 | 4 | 8 | 24;
export type SessionExpirationPolicy = 'CLOSE_AT_EXPIRATION' | 'STOP_NEW_ENTRIES_MANAGE_OPEN';

export interface AutomationSessionState {
  id: string;
  userId: string;
  username: string;
  network: NetworkMode;
  durationHours: AutomationDurationHours;
  startedAt: number;
  expiresAt: number;
  status: 'ACTIVE' | 'EXPIRED' | 'STOPPED';
  directionMode: DirectionMode;
  expirationPolicy: SessionExpirationPolicy;
  maxNotionalUsd: number;
  maxLeverage: number;
  sessionPnlUsd: number;
  tradeCount: number;
  openEntriesBlockedAt: number | null;
  stoppedAt: number | null;
}
export type ImplementationStatus =
  | 'PLANNED'
  | 'IMPLEMENTED'
  | 'INTEGRATED'
  | 'TESTED'
  | 'VERIFIED'
  | 'BLOCKED';

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type TimeframeKey = '1m' | '5m' | '15m' | '1h' | '4h';

export interface TimeframeConfirmation {
  timeframe: TimeframeKey;
  bias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  emaFast: number | null;
  emaSlow: number | null;
  rsi14: number | null;
  bars: number;
}

export interface MultiTimeframeSummary {
  timeframes: TimeframeConfirmation[];
  bullishCount: number;
  bearishCount: number;
  neutralCount: number;
  agreementPct: number;
  dominantBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

export interface TechnicalIndicators {
  ema9: number | null;
  ema21: number | null;
  ema50: number | null;
  ema200: number | null;
  rsi14: number | null;
  macd: {
    line: number | null;
    signal: number | null;
    histogram: number | null;
  };
  adx14?: number | null;
  plusDi14?: number | null;
  minusDi14?: number | null;
  vwap?: number | null;
  volumeDeltaPct?: number | null;
  marketStructure?: 'HH_HL' | 'LH_LL' | 'RANGE';
  spreadBps?: number | null;
  openInterestUsd?: number | null;
  atr14: number | null;
  atrPct: number | null;
  volumeRatio20: number | null;
  trendBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  volatilityRegime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  reversalWarning: boolean;
}

export interface JupiterPoolInfo {
  mint: string;
  longAvailableLiquidityUsd: number;
  shortAvailableLiquidityUsd: number;
  longBorrowRatePercentPerHour: number;
  shortBorrowRatePercentPerHour: number;
  longUtilizationPercent: number;
  shortUtilizationPercent: number;
  openFeePercent: number;
  maxRequestExecutionSec: number;
  maxPriceImpactFeePercent: number;
  fetchedAt: number;
}

export interface MarketSnapshot {
  asset: AssetSymbol;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  volume24hUsd: number;
  source: string;
  fundingRateHourlyBps: number;
  borrowRateHourlyBps: number;
  liquidityTier: 'DEEP' | 'NORMAL' | 'THIN';
  estimatedSlippageBps: number;
  timestamp: number;
  stale: boolean;
  error: string | null;
  indicators: TechnicalIndicators;
  candles: Candle[];
  jupiterPrice?: number | null;
  analyticalPrice?: number | null;
  priceDivergencePct?: number | null;
  poolInfo?: JupiterPoolInfo | null;
  rateSource?: 'JUPITER_POOL_INFO' | 'BASELINE_ESTIMATE';
  multiTimeframe?: MultiTimeframeSummary;
  transport?: 'WEBSOCKET' | 'REST_FALLBACK';
}

export interface AIDecision {
  id: string;
  asset: AssetSymbol;
  timestamp: number;
  action: DecisionAction;
  confidence: number;
  engineSource: 'HYBRID_GEMINI' | 'DETERMINISTIC_ONLY';
  aiModel: string | null;
  aiError: string | null;
  entryPrice: number;
  entryConditions: string;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  recommendedLeverage: number;
  expectedFeeUsd: number;
  expectedFeeBps: number;
  estimatedLiquidationPrice: number | null;
  maxPermittedPositionUsd: number;
  reason: string;
  riskApproved: boolean;
  riskRejectionReasons: string[];
  deterministicScore: number;
  longScore?: number;
  shortScore?: number;
  independentConfirmations?: number;
  confirmationFamilies?: string[];
  mtfAgreementPct?: number;
  mtfBias?: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  smartMoneyConfirmed?: boolean;
}

export interface Position {
  id: string;
  idempotencyKey: string;
  mode: NetworkMode;
  asset: AssetSymbol;
  side: TradeSide;
  status: 'OPEN' | 'CLOSING' | 'CLOSED';
  entryPrice: number;
  markPrice: number;
  sizeUsd: number;
  collateralUsd: number;
  leverage: number;
  liquidationPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  openFeeUsd: number;
  accumulatedBorrowFeeUsd: number;
  unrealizedPnlUsd: number;
  realizedPnlUsd: number | null;
  openedAt: number;
  closedAt: number | null;
  closeReason: string | null;
  openTxSignature: string | null;
  closeTxSignature: string | null;
  onChainVerified: boolean;
  positionPda: string;
  lifecycleState: string;
  decisionId: string;
  partialClosedSizeUsd?: number;
  tpRequestPubkey?: string | null;
  slRequestPubkey?: string | null;
  poolLiquidityAtOpenUsd?: number | null;
  initialStopLossPrice?: number;
  highestPriceSeen?: number;
  lowestPriceSeen?: number;
  breakEvenActivated?: boolean;
  trailingStopActive?: boolean;
  partialTpTaken?: boolean;
}

export interface PositionRequestRecord {
  id: string;
  positionId: string;
  network: NetworkMode;
  requestType: 'OPEN' | 'INCREASE' | 'DECREASE' | 'CLOSE' | 'TP' | 'SL' | 'CANCEL_TPSL';
  status: 'PENDING' | 'SIMULATED' | 'SUBMITTED' | 'CONFIRMED' | 'FAILED' | 'CANCELLED' | 'BLOCKED';
  asset: AssetSymbol;
  side: TradeSide;
  sizeUsdDelta: number;
  triggerPriceUsd: number | null;
  positionRequestPubkey: string | null;
  txSignature: string | null;
  idempotencyKey: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CompoundingEntry {
  id: string;
  timestamp: number;
  positionId: string;
  realizedPnlUsd: number;
  reinvestPct: number;
  reinvestedUsd: number;
  reservedUsd: number;
  capitalBeforeUsd: number;
  capitalAfterUsd: number;
  verifiedRealizedOnly: true;
}

export interface RiskConfig {
  riskPerTradePct?: number;
  maxAggregateOpenRiskPct?: number;
  targetNotionalUsd?: number;
  maxNotionalUsd?: number;
  maintenanceMarginRatio?: number;
  maxAccountDrawdownPct: number;
  maxDailyLossPct: number;
  maxPositionExposurePct: number;
  maxOpenPositions: number;
  maxConsecutiveLosses: number;
  cooldownMinutesAfterLoss: number;
  cooldownMinutesAfterClose: number;
  defaultLeverage: number;
  maxLeverageCap: number;
  experimentalX250Enabled: boolean;
  minConfidenceScore: number;
  minLiquidationDistancePct: number;
  maxSlippageBps: number;
  maxPriceStaleMs: number;
  reinvestRealizedProfitPct: number;
  defaultStopLossPct: number;
  defaultTakeProfitPct: number;
  dailySpendingLimitUsd: number;
  requireSmartMoneyConfirmation?: boolean;
  trailingStopEnabled?: boolean;
  trailingStopAtrMult?: number;
  breakEvenTriggerR?: number;
  partialTakeProfitEnabled?: boolean;
  partialTakeProfitFraction?: number;
  partialTakeProfitR?: number;
}

export interface AutopilotConfig {
  status: AutopilotStatus;
  requestedMode: NetworkMode;
  directionMode: DirectionMode;
  selectedAssets: AssetSymbol[];
  useGeminiAnalysis: boolean;
  killSwitchActive: boolean;
  killSwitchReason: string | null;
  signerRevoked: boolean;
  risk: RiskConfig;
}

export interface CapitalState {
  initialCapitalUsd: number;
  availableCollateralUsd: number;
  lockedCollateralUsd: number;
  realizedProfitTotalUsd: number;
  realizedProfitTodayUsd: number;
  realizedProfitDayKey: string;
  unrealizedPnlUsd: number;
  totalFeesPaidUsd: number;
  peakEquityUsd: number;
  currentDrawdownPct: number;
  consecutiveLosses: number;
  cooldownUntil: number | null;
  lastClosedAt: number | null;
  dailyNotionalUsedUsd: number;
  dailyNotionalDayKey: string;
}

export interface AuditEvent {
  seq: number;
  id: string;
  timestamp: number;
  category: string;
  severity: 'INFO' | 'WARN' | 'RISK' | 'CRITICAL' | 'BLOCKED';
  asset?: AssetSymbol;
  message: string;
  data?: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ReleaseGate {
  id: number;
  key: string;
  title: string;
  description: string;
  status: ImplementationStatus;
  verifiedAt: number | null;
  evidence: string;
  blocksMainnet: true;
}

export interface WorkerHealth {
  workerId: string;
  startedAt: number;
  lastHeartbeatAt: number;
  tickCount: number;
  lifecycleState: string;
  lastError: string | null;
  rpcHealthy: boolean;
  rpcLatencyMs: number | null;
  rpcLastCheckedAt: number | null;
  rpcError: string | null;
  recoveredFromRestart: boolean;
  restartCount: number;
  processedIdempotencyKeysCount: number;
  nextEvaluationAt?: number | null;
  nextMonitorAt?: number | null;
  signalIntervalMs?: number;
  monitorIntervalMs?: number;
  marketTransport?: 'WEBSOCKET' | 'REST_FALLBACK';
  wsConnected?: boolean;
  consecutiveErrors?: number;
  backoffMs?: number;
  schedulerHealthy?: boolean;
  workerRole?: string;
  headlessMode?: boolean;
  leaderLockHeld?: boolean;
  leaderLockMode?: 'POSTGRES' | 'IN_MEMORY';
  lastCheckpointAt?: number | null;
  lastReconciledAt?: number | null;
  reconciliationStatus?: 'IDLE' | 'MATCHED' | 'DISCREPANCY' | 'ERROR';
  reconciliationSummary?: string | null;
  rpcConsecutiveFailures?: number;
  rpcCircuitOpen?: boolean;
  rpcIdentityVerified?: boolean;
}

export interface RiskTelemetrySnapshot {
  dailyLossUsd: number;
  dailyLossPct: number;
  dailyDrawdownUsd?: number;
  dailyDrawdownPct?: number;
  dailyDrawdownBreached?: boolean;
  maxDailyLossPct: number;
  dailyLossRemainingPct: number;
  dailyLossBreached: boolean;
  drawdownPct: number;
  maxDrawdownPct: number;
  consecutiveLosses: number;
  maxConsecutiveLosses: number;
  consecutiveLossBreached: boolean;
  cooldownActive: boolean;
  cooldownRemainingMs: number;
  dailyNotionalUsedUsd: number;
  dailySpendingLimitUsd: number;
  dailyTxCount: number;
  dailyTxLimit: number;
  rpcHealthy: boolean;
  rpcCircuitOpen: boolean;
  rpcConsecutiveFailures: number;
  rpcProtectionEngaged: boolean;
  killSwitchActive: boolean;
  signerRevoked: boolean;
  anyRiskBrakeActive: boolean;
  activeBlockers: string[];
}

export interface SmartMoneySignalPublic {
  asset: AssetSymbol;
  side: TradeSide | 'NEUTRAL';
  supportingWallets: number;
  opposingWallets: number;
  directionalAgreementPct?: number;
  weightedConfidence: number;
  freshnessMinutes: number | null;
  stale: boolean;
  summary: string;
}

export interface SmartMoneyStatusPublic {
  status: 'NOT_CONFIGURED' | 'DEGRADED' | 'ACTIVE';
  configured: boolean;
  trackedWalletsCount: number;
  eligibleWalletsCount: number;
  lastRefreshedAt: number | null;
  stale: boolean;
  note: string;
  signals: Record<AssetSymbol, SmartMoneySignalPublic>;
}

export interface SignerStatus {
  mode: string;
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
  reason: string;
}

export interface AuthUserPublic {
  id: string;
  username: string;
  firebaseUid?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  passwordChangedAt?: number | null;
  role: UserRole;
  isSetAdmin?: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  active: boolean;
  suspended?: boolean;
  suspensionReason?: string | null;
  source: 'ENV' | 'DB_CLAIMED' | 'FIREBASE';
}

export interface AuthCapabilities {
  canManageBot: boolean;
  canManageUsers: boolean;
  canSwitchNetwork: boolean;
  canConfigureAlerts: boolean;
  canManageInfra: boolean;
  canOperateTrading: boolean;
  canTriggerKillSwitch: boolean;
  canClearKillSwitch: boolean;
  canExportAudit: boolean;
}

export interface AuthStatusPublic {
  authenticated: boolean;
  user: AuthUserPublic | null;
  isSetAdmin: boolean;
  setAdminEmail: string;
  capabilities: AuthCapabilities;
  setupRequired: boolean;
  envOwnerConfigured: boolean;
  enforcementActive: boolean;
  defaultOwnerEmail?: string;
  firebaseConfigured?: boolean;
  firebaseAppCheckEnforced?: boolean;
}

export interface NetworkPresetSpec {
  mode: NetworkMode;
  label: string;
  rpcDefault: string;
  expectedGenesisHash: string | null;
  available: boolean;
  executionAllowed: boolean;
  walletIsolationRule: string;
  requiredEnv: string[];
  lockReason: string | null;
}

export interface NetworkStatusPublic {
  activeNetwork: NetworkMode;
  mainnetLock: boolean;
  lockReason?: string | null;
  devnetProgramExecutable: boolean | null;
  devnetRpcConfigured: boolean;
  devnetRpcSource: 'ENV' | 'PUBLIC_DEFAULT';
  devnetRpcMasked: string;
  mainnetRpcConfigured: boolean;
  mainnetRpcSource: 'ENV' | 'PUBLIC_DEFAULT';
  mainnetRpcMasked: string;
  jupiterPerpsApiOrigin: string;
  devnetWalletConfigured: boolean;
  devnetWalletMasked: string | null;
  mainnetWalletConfigured: boolean;
  mainnetWalletMasked: string | null;
  canSwitchNetwork: boolean;
  switchBlockReason: string | null;
  presets?: Record<NetworkMode, NetworkPresetSpec>;
  networks: Array<{
    mode: NetworkMode;
    label: string;
    available: boolean;
    executionAllowed: boolean;
    walletConfigured?: boolean;
    rpcDefault?: string;
    expectedGenesisHash?: string | null;
    walletIsolationRule?: string;
    requiredEnv?: string[];
    lockReason?: string | null;
    note: string;
  }>;
}

export type EnvSetupCategory =
  | 'AUTO_CONFIGURED'
  | 'PROVISIONING_REQUIRED'
  | 'MANUAL_OWNER_ACTION'
  | 'OPTIONAL'
  | 'NOT_REQUIRED';

export interface EnvConfigItem {
  key: string;
  group: 'CORE' | 'GCP' | 'NETWORK' | 'SIGNER' | 'DATABASE' | 'OPTIONAL';
  setupCategory?: EnvSetupCategory;
  status: 'CONFIGURED' | 'PUBLIC_DEFAULT' | 'OPTIONAL_UNSET' | 'REQUIRED_FOR_LIVE_MISSING' | 'INVALID';
  requiredFor: string;
  effectiveValueMasked: string | null;
  note: string;
}

export interface EnvPublicSummary {
  paperReady: boolean;
  activeNetworkRequested: NetworkMode;
  activeNetworkEffective: NetworkMode;
  mainnetExecutionLock: boolean;
  mainnetUnlockAttempted: boolean;
  jupiterPerpsApiOrigin: string;
  sqlPort: number;
  sqlPortValid: boolean;
  sqlSsl: boolean;
  postgresPartialConfig: boolean;
  categoryCounts?: Record<EnvSetupCategory, number>;
  items: EnvConfigItem[];
  warnings: string[];
}

export interface GcpServiceProvisioningItem {
  id: string;
  name: string;
  category: EnvSetupCategory;
  status: 'ACTIVE' | 'NEEDS_APPROVAL' | 'NOT_CONFIGURED' | 'NOT_REQUIRED';
  detail: string;
}

export interface GcpInfrastructureStatus {
  projectId: string | null;
  projectSource: 'ENV' | 'FIREBASE_CONFIG' | 'GCP_METADATA' | 'UNSET';
  region: string;
  regionSource: 'ENV' | 'GCP_METADATA' | 'DEFAULT';
  cloudRunService: string | null;
  cloudRunRevision: string | null;
  workloadIdentityActive: boolean;
  serviceAccountMasked: string | null;
  workerRole: string;
  workerDispatchConfigured: boolean;
  cloudSqlConfigured: boolean;
  sqlConnectConfigured: boolean;
  secretManagerConfigured: boolean;
  cloudKmsConfigured: boolean;
  cloudKmsKeyRefMasked: string | null;
  backupBucketConfigured: boolean;
  backupBucketName: string | null;
  firebaseAuthConfigured: boolean;
  firebaseProjectId: string | null;
  firebaseAppId: string | null;
  firebaseAppCheckEnforced: boolean;
  sessionSecretMode: 'SECRET_MANAGER_OR_ENV' | 'AUTO_GENERATED_EPHEMERAL';
  services: GcpServiceProvisioningItem[];
  estimatedMonthlyCosts: {
    currency: 'USD';
    profile: string;
    estimatedMonthlyTotalUsdMin: number;
    estimatedMonthlyTotalUsdMax: number;
    budgetAlertRecommendedUsd: number;
    requiresOwnerApprovalBeforeProvisioning: true;
  };
  lastAutoDetectedAt: number | null;
}

export interface DbHealthStatus {
  mode: 'POSTGRES' | 'JSON_WAL';
  postgresConfigured: boolean;
  postgresConnected: boolean;
  status: 'CONNECTED' | 'FALLBACK_JSON_WAL' | 'BLOCKED';
  migrationFile: string;
  expectedTables: number;
  verifiedTables: number | null;
  error: string | null;
  checkedAt: number | null;
}

export interface ProtocolMetadata {
  programId: string;
  apiOrigin?: string;
  apiBase?: string;
  apiReference: string;
  positionAccountDocs: string;
  rpcConfigured: boolean;
  rpcSource?: 'ENV' | 'PUBLIC_DEFAULT';
  rpcEndpointMasked: string;
  devnetRpcConfigured?: boolean;
  devnetRpcSource?: 'ENV' | 'PUBLIC_DEFAULT';
  devnetRpcEndpointMasked?: string;
  custodies: Array<{
    asset: string;
    symbol: string;
    mint: string;
    decimals: number;
    maxUiLeverage: number;
    custodyPda: string;
  }>;
}

export type AlertChannelType = 'DISCORD' | 'TELEGRAM' | 'WEBHOOK';

export type AlertEventKey =
  | 'positionOpened'
  | 'positionClosed'
  | 'stopLossOrTakeProfit'
  | 'riskBreach'
  | 'emergencyShutdown'
  | 'mainnetBlocked'
  | 'dailyPnlSummary'
  | 'backtestComplete';

export interface AlertPreferences {
  discordEnabled: boolean;
  telegramEnabled: boolean;
  webhookEnabled?: boolean;
  events: Record<AlertEventKey, boolean>;
}

export interface AlertDeliveryRecord {
  id: string;
  timestamp: number;
  channel: AlertChannelType;
  eventKey: AlertEventKey | 'test';
  severity: 'INFO' | 'WARN' | 'RISK' | 'CRITICAL' | 'BLOCKED';
  title: string;
  status: 'QUEUED' | 'SENT' | 'RETRYING' | 'FAILED' | 'SKIPPED';
  httpStatus: number | null;
  latencyMs: number | null;
  attempts?: number;
  maxAttempts?: number;
  error: string | null;
}

export interface NotificationWorkerStats {
  workerRunning: boolean;
  queueDepth: number;
  sentCount: number;
  retriedCount: number;
  failedCount: number;
  skippedCount: number;
  dedupedCount: number;
  lastDispatchAt: number | null;
  lastDailySummaryDayKey: string | null;
}

export interface AlertStatusPublic {
  preferences: AlertPreferences;
  discordConfigured: boolean;
  discordSource: 'ENV' | 'MEMORY' | 'NONE';
  discordMasked: string | null;
  telegramConfigured: boolean;
  telegramSource: 'ENV' | 'MEMORY' | 'NONE';
  telegramBotMasked: string | null;
  telegramChatMasked: string | null;
  webhookConfigured?: boolean;
  webhookSource?: 'ENV' | 'MEMORY' | 'NONE';
  webhookMasked?: string | null;
  webhookSigningEnabled?: boolean;
  worker?: NotificationWorkerStats;
  history: AlertDeliveryRecord[];
}

export type BacktestTimeframe = '15m' | '1h' | '4h';
export type BacktestStrategyMode = 'DETERMINISTIC' | 'HYBRID_AI';

export interface BacktestTrade {
  id: string;
  asset: AssetSymbol;
  side: TradeSide;
  entryTimestamp: number;
  exitTimestamp: number;
  entryPrice: number;
  exitPrice: number;
  collateralUsd: number;
  sizeUsd: number;
  leverage: number;
  feesUsd: number;
  fundingPaidUsd?: number;
  borrowFeeUsd?: number;
  slippageBpsApplied?: number;
  volatilityPctAtEntry?: number;
  volatilityRegimeAtEntry?: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  fundingBps8hAtEntry?: number;
  aiConfidenceAdjusted?: number;
  netPnlUsd: number;
  returnPct: number;
  closeReason: string;
  barsHeld: number;
}

export interface BacktestEquityPoint {
  timestamp: number;
  equityUsd: number;
  drawdownPct: number;
  benchmarkEquityUsd: number;
  volatilityPct?: number;
  fundingBps8h?: number;
}

export interface BacktestAssetSummary {
  asset: AssetSymbol;
  source: string;
  fundingSource?: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY';
  bars: number;
  trades: number;
  winRatePct: number;
  netPnlUsd: number;
  buyAndHoldPct: number;
  avgAnnualizedVolPct?: number;
  avgFundingBps8h?: number;
  totalFundingPaidUsd?: number;
}

export interface BacktestVolatilityBucket {
  regime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  trades: number;
  winRatePct: number;
  netPnlUsd: number;
  avgReturnPct: number;
}

export interface BacktestAIReview {
  engineSource: 'HYBRID_GEMINI' | 'DETERMINISTIC_ONLY';
  model: string | null;
  error: string | null;
  summary: string;
  strengths: string[];
  risks: string[];
  recommendations: string[];
}

export interface BacktestRunResult {
  id: string;
  createdAt: number;
  strategyMode?: BacktestStrategyMode;
  assets: AssetSymbol[];
  timeframe: BacktestTimeframe;
  lookbackBars: number;
  dateRangeStart?: number | null;
  dateRangeEnd?: number | null;
  initialCapitalUsd: number;
  finalEquityUsd: number;
  totalReturnUsd: number;
  totalReturnPct: number;
  benchmarkReturnPct: number;
  winRatePct: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  longTrades: number;
  longWinRatePct: number;
  shortTrades: number;
  shortWinRatePct: number;
  profitFactor: number | null;
  expectancyUsd: number;
  avgWinUsd?: number;
  avgLossUsd?: number;
  payoffRatio?: number | null;
  maxConsecutiveWins?: number;
  maxConsecutiveLosses?: number;
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  sortinoRatio?: number | null;
  calmarRatio?: number | null;
  avgAnnualizedVolPct?: number;
  peakAnnualizedVolPct?: number;
  totalFundingPaidUsd?: number;
  totalFeesUsd: number;
  avgBarsHeld: number;
  signalsEvaluated: number;
  signalsRejected: number;
  aiFilteredSignals?: number;
  rejectionBreakdown: Record<string, number>;
  volatilityBreakdown?: BacktestVolatilityBucket[];
  assetSummaries: BacktestAssetSummary[];
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
  aiReview: BacktestAIReview;
}

export interface BacktestComparisonResult {
  createdAt: number;
  assets: AssetSymbol[];
  timeframe: BacktestTimeframe;
  lookbackBars: number;
  deterministic: BacktestRunResult;
  hybridAi: BacktestRunResult;
  deltas: {
    returnPctDelta: number;
    winRatePctDelta: number;
    maxDrawdownPctDelta: number;
    sharpeDelta: number | null;
    tradesDelta: number;
  };
}

export interface WalkForwardFoldResult {
  foldIndex: number;
  trainBars: number;
  testBars: number;
  inSampleReturnPct: number;
  outOfSampleReturnPct: number;
  inSampleWinRatePct: number;
  outOfSampleWinRatePct: number;
  outOfSampleTrades: number;
  outOfSampleExpectancyUsd: number;
  outOfSampleMaxDrawdownPct: number;
  outOfSampleSharpe: number | null;
}

export interface WalkForwardValidationResult {
  assets: AssetSymbol[];
  timeframe: BacktestTimeframe;
  folds: WalkForwardFoldResult[];
  aggregateOosReturnPct: number;
  aggregateOosWinRatePct: number;
  aggregateOosTrades: number;
  aggregateOosExpectancyUsd: number;
  aggregateOosMaxDrawdownPct: number;
  overfittingRatio: number | null;
  passedValidation: boolean;
  notes: string[];
}

export interface DashboardState {
  mainnetLock: boolean;
  ownerApprovedMainnet: boolean;
  activeNetwork: NetworkMode;
  network: NetworkStatusPublic;
  auth: AuthStatusPublic;
  db: DbHealthStatus;
  geminiConfigured: boolean;
  env?: EnvPublicSummary;
  config: AutopilotConfig;
  capital: CapitalState;
  positions: Position[];
  positionRequests: PositionRequestRecord[];
  decisions: AIDecision[];
  compoundingHistory: CompoundingEntry[];
  auditLog: AuditEvent[];
  auditTotalCount: number;
  worker: WorkerHealth;
  releaseGates: ReleaseGate[];
  markets: MarketSnapshot[];
  signer: SignerStatus;
  protocol: ProtocolMetadata;
  alerts: AlertStatusPublic;
  smartMoney?: SmartMoneyStatusPublic;
  backtestRuns: BacktestRunResult[];
  automationSession?: AutomationSessionState | null;
  riskTelemetry?: RiskTelemetrySnapshot;
  updatedAt: number;
}

export type NavTab =
  | 'overview'
  | 'wallet'
  | 'markets'
  | 'positions'
  | 'backtest'
  | 'alerts'
  | 'activity'
  | 'security';

export type WalletProviderId = 'NATIVE' | 'PAPER_SIMULATED';
export type SupportedCollateralSymbol = 'SOL' | 'USDC' | 'USDT' | 'WBTC' | 'WETH';

export interface UserWalletBalances {
  SOL: number;
  USDC: number;
  USDT: number;
  WBTC: number;
  WETH: number;
}

export interface AuthenticatedRecoveryBundle {
  bundleFormat: 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1';
  walletId: string;
  userId: string;
  network: NetworkMode;
  primaryPublicKey: string;
  tradingAuthorityPublicKey: string;
  algorithm: 'AES-256-GCM';
  kdf: 'SCRYPT';
  kdfParams: { N: number; r: number; p: number; keyLen: number };
  saltB64: string;
  nonceB64: string;
  authTagB64: string;
  ciphertextB64: string;
  aadHash: string;
  createdAt: number;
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

export interface UserWalletRecord {
  id: string;
  userId: string;
  username: string;
  network: NetworkMode;
  provider: WalletProviderId;
  providerSubOrgId: string;
  providerWalletId: string;
  publicKey: string;
  tradingAuthorityPublicKey: string;
  allocatedTradingCapitalUsd: number;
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

export interface WalletPermissionPolicy {
  id: string;
  walletId: string;
  userId: string;
  network: NetworkMode;
  providerPolicyId: string | null;
  allowedActions: string[];
  prohibitedActions: string[];
  allowedProgramIds: string[];
  maxLeverage: number;
  targetNotionalUsd: number;
  maxNotionalUsd: number;
  riskPerTradePct: number;
  maxAggregateOpenRiskPct: number;
  maxDailyLossPct: number;
  maxDrawdownPct: number;
  dailyTxLimit: number;
  dailyNotionalLimitUsd: number;
  minSolGasReserve: number;
  autoReinvestProfits: boolean;
  directionMode: DirectionMode;
  autopilotEnabled: boolean;
  updatedAt: number;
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

export interface CollateralValidationResult {
  compatible: boolean;
  asset: AssetSymbol;
  side: TradeSide;
  requiredCollateralSymbols: SupportedCollateralSymbol[];
  heldCollateralSymbol: SupportedCollateralSymbol | null;
  heldCollateralAmount: number;
  heldCollateralUsd: number;
  swapRequired: boolean;
  swapQuote: {
    inputSymbol: SupportedCollateralSymbol;
    outputSymbol: SupportedCollateralSymbol;
    inputAmount: number;
    expectedOutputAmount: number;
    priceImpactPct: number;
    slippageBps: number;
    estimatedRouteFeeUsd: number;
    source: string;
    requiresPolicyAuthorization: true;
    error: string | null;
  } | null;
  reason: string;
}

export interface WithdrawalPreview {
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
}

export interface UserWalletDashboard {
  user: { id: string; username: string; role: string };
  activeNetwork: NetworkMode;
  providerHealth: WalletProviderHealth;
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
    deposits: Array<{
      id: string;
      txSignature: string;
      asset: SupportedCollateralSymbol;
      amount: number;
      usdValueAtCredit: number;
      confirmationStatus: string;
      createdAt: number;
    }>;
    withdrawals: Array<{
      id: string;
      recipientAddress: string;
      asset: SupportedCollateralSymbol;
      amount: number;
      estimatedNetworkFeeSol: number;
      status: string;
      txSignature: string | null;
      error: string | null;
      createdAt: number;
    }>;
    transactions: Array<{
      id: string;
      txType: string;
      status: string;
      txSignature: string | null;
      asset: string;
      amount: number;
      usdValue: number;
      networkFeeSol: number;
      createdAt: number;
    }>;
    fees: Array<{
      id: string;
      feeType: string;
      asset: SupportedCollateralSymbol;
      amount: number;
      usdValue: number;
      platformFeeUsd: 0;
      createdAt: number;
    }>;
    profits: Array<{
      id: string;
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
    }>;
    recoveryEvents: Array<{
      id: string;
      provider: string;
      recoveryMethod: string;
      status: string;
      reason: string;
      sessionsRevokedCount: number;
      createdAt: number;
    }>;
    auditEvents: Array<{
      seq: number;
      id: string;
      category: string;
      severity: string;
      message: string;
      timestamp: number;
    }>;
  };
}

