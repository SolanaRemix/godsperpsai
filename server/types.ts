export type AssetSymbol = 'SOL' | 'BTC' | 'ETH';
export type DirectionMode = 'LONG' | 'SHORT' | 'BOTH';
export type TradeSide = 'LONG' | 'SHORT';
export type DecisionAction = 'LONG' | 'SHORT' | 'HOLD' | 'CLOSE';
export type NetworkMode = 'PAPER' | 'DEVNET' | 'MAINNET';
export type ExecutionMode = NetworkMode;
export type UserRole = 'OWNER' | 'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY';
export type AutopilotStatus = 'RUNNING' | 'PAUSED' | 'STOPPED';
export type AutomationDurationHours = 1 | 4 | 8 | 24;
export const ALLOWED_AUTOMATION_DURATIONS: readonly AutomationDurationHours[] = [1, 4, 8, 24] as const;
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

export type LifecycleState =
  | 'RECOVERING_STATE'
  | 'RECONCILING_ONCHAIN'
  | 'MARKET_MONITORING'
  | 'SIGNAL_VALIDATION'
  | 'RISK_VALIDATION'
  | 'POSITION_QUOTE'
  | 'TRANSACTION_BUILD'
  | 'SECURE_SIGNING'
  | 'TRANSACTION_EXECUTION'
  | 'CONFIRMATION'
  | 'ON_CHAIN_POSITION_READBACK'
  | 'POSITION_MONITORING'
  | 'EXIT_EVALUATION'
  | 'VERIFIED_POSITION_CLOSURE'
  | 'COOLDOWN'
  | 'NEW_MARKET_ANALYSIS'
  | 'REOPEN_QUALIFIED';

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
  available: boolean;
  emaAligned: boolean;
  rsi14: number | null;
  macdPositive: boolean | null;
}

export interface MultiTimeframeSummary {
  timeframes: TimeframeConfirmation[];
  bullishCount: number;
  bearishCount: number;
  neutralCount: number;
  availableCount: number;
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
  atr14: number | null;
  atrPct: number | null;
  vwap?: number | null;
  volumeRatio20: number | null;
  volumeDeltaPct?: number | null;
  marketStructure?: 'UPTREND_HH_HL' | 'DOWNTREND_LH_LL' | 'RANGING';
  spreadBps?: number | null;
  openInterestUsd?: number | null;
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

export interface JupiterMarketStats {
  mint: string;
  price: number;
  priceChange24hPct: number;
  priceHigh24h: number;
  priceLow24h: number;
  volume24hUsd: number;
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
  // Authoritative Jupiter Perps v1 overlay (when available)
  jupiterPrice?: number | null;
  analyticalPrice?: number | null;
  priceDivergencePct?: number | null;
  poolInfo?: JupiterPoolInfo | null;
  rateSource?: 'JUPITER_POOL_INFO' | 'BASELINE_ESTIMATE';
  slippageVerified?: boolean;
  multiTimeframe?: MultiTimeframeSummary | null;
  transport?: 'WEBSOCKET' | 'REST_FALLBACK';
}

export interface AIDecision {
  id: string;
  asset: AssetSymbol;
  timestamp: number;
  action: DecisionAction;
  confidence: number; // 0..100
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
  deterministicScore: number; // -100..+100
  longScore?: number; // 0..100 independent LONG evaluation
  shortScore?: number; // 0..100 independent SHORT evaluation
  independentConfirmations?: number; // Distinct non-correlated evidence families confirming action
  confirmationFamilies?: string[];
  mtfAgreementPct?: number | null;
  mtfBias?: 'BULLISH' | 'BEARISH' | 'NEUTRAL' | null;
  smartMoneyConfirmed?: boolean | null;
  smartMoneyNote?: string | null;
}

export interface JupiterQuote {
  asset: AssetSymbol;
  side: TradeSide;
  collateralUsd: number;
  sizeUsd: number;
  leverage: number;
  entryPrice: number;
  markPrice: number;
  priceImpactBps: number;
  openFeeUsd: number;
  closeFeeUsd: number;
  borrowFeeHourlyUsd: number;
  estimatedLiquidationPrice: number;
  liquidationDistancePct: number;
  maxAllowedLeverageForSize: number;
  godsMaxLeverage?: number;
  protocolProgramId: string;
  custodyPubkey: string;
  collateralCustodyPubkey: string;
  timestamp: number;
}

export interface Position {
  id: string;
  idempotencyKey: string;
  mode: ExecutionMode;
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
  lifecycleState: LifecycleState;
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
  targetNotionalUsd?: number; // Default $10,000 target exposure ceiling (NEVER a forced minimum)
  maxNotionalUsd?: number; // Default $10,000 hard maximum notional ceiling
  riskPerTradePct?: number; // Default 0.25% of realized equity risked per stop-loss
  maxAggregateOpenRiskPct?: number; // Default 0.50% aggregate stop-loss risk across open positions
  maintenanceMarginRatio?: number; // Default 0.005 (0.5% MMR)
  maxAccountDrawdownPct: number; // Default 5%
  maxDailyLossPct: number; // Default 1.5%
  maxPositionExposurePct: number; // Default 10% collateral ceiling of realized equity
  maxOpenPositions: number; // Default 1
  maxConsecutiveLosses: number; // Default 2
  cooldownMinutesAfterLoss: number; // e.g., 15
  cooldownMinutesAfterClose: number; // e.g., 2
  defaultLeverage: number; // Default 2x
  maxLeverageCap: number; // Default 5x (universal hard ceiling; X250 disabled)
  experimentalX250Enabled: boolean; // MUST remain false
  minConfidenceScore: number; // Default 75
  minLiquidationDistancePct: number; // Default 15%
  maxSlippageBps: number; // Default 20 bps
  maxPriceStaleMs: number; // e.g., 120_000
  reinvestRealizedProfitPct: number; // Default 0% (zero automatic profit reinvestment)
  defaultStopLossPct: number; // e.g., 2.0 price move
  defaultTakeProfitPct: number; // e.g., 4.0 price move
  dailySpendingLimitUsd: number; // signer spend cap
  requireSmartMoneyConfirmation?: boolean; // Optional gate requiring verified Smart Money provider
  trailingStopEnabled?: boolean; // Default true
  trailingStopAtrMult?: number; // Default 1.25
  breakEvenTriggerR?: number; // Default 1.0R
  partialTakeProfitEnabled?: boolean; // Default true
  partialTakeProfitFraction?: number; // Default 0.5 (50%)
  partialTakeProfitR?: number; // Default 1.2R
}

export interface AutopilotConfig {
  status: AutopilotStatus;
  requestedMode: ExecutionMode;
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
  dayStartEquityUsd?: number;
}

export type AuditSeverity = 'INFO' | 'WARN' | 'RISK' | 'CRITICAL' | 'BLOCKED';

export interface AuditEvent {
  seq: number;
  id: string;
  timestamp: number;
  category:
    | 'AI_DECISION'
    | 'TRADE_REJECTED'
    | 'STATE_TRANSITION'
    | 'ORDER_SUBMITTED'
    | 'ORDER_CONFIRMED'
    | 'POSITION_CLOSED'
    | 'RISK_INTERVENTION'
    | 'MAINNET_BLOCKED'
    | 'NETWORK_SWITCH'
    | 'AUTH'
    | 'SIGNER'
    | 'SYSTEM'
    | 'SECURITY';
  severity: AuditSeverity;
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
  lifecycleState: LifecycleState;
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
  severity: AuditSeverity;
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
  closeReason: 'TAKE_PROFIT_HIT' | 'STOP_LOSS_HIT' | 'LIQUIDATION_TRIGGERED' | 'TREND_REVERSAL_EXIT' | 'END_OF_DATA';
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
  riskConfigUsed: Pick<
    RiskConfig,
    | 'defaultLeverage'
    | 'maxLeverageCap'
    | 'experimentalX250Enabled'
    | 'maxAccountDrawdownPct'
    | 'maxDailyLossPct'
    | 'maxPositionExposurePct'
    | 'maxConsecutiveLosses'
    | 'minConfidenceScore'
    | 'reinvestRealizedProfitPct'
  >;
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

export interface AuthUserRecord {
  id: string;
  username: string;
  firebaseUid?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  emailVerificationCodeHash?: string | null;
  emailVerificationExpiresAt?: number | null;
  passwordResetTokenHash?: string | null;
  passwordResetExpiresAt?: number | null;
  tokenVersion?: number;
  passwordChangedAt?: number | null;
  role: UserRole;
  passwordHash: string;
  passwordSalt: string;
  createdAt: number;
  lastLoginAt: number | null;
  active: boolean;
  suspended?: boolean;
  suspendedAt?: number | null;
  suspensionReason?: string | null;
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

export interface NetworkStateBucket {
  capital: CapitalState;
  positions: Position[];
  decisions: AIDecision[];
  compoundingHistory: CompoundingEntry[];
  positionRequests: PositionRequestRecord[];
  automationSession?: AutomationSessionState | null;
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
  lockReason: string | null;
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
  presets: Record<NetworkMode, NetworkPresetSpec>;
  networks: Array<{
    mode: NetworkMode;
    label: string;
    available: boolean;
    executionAllowed: boolean;
    walletConfigured: boolean;
    rpcDefault: string;
    expectedGenesisHash: string | null;
    walletIsolationRule: string;
    requiredEnv: string[];
    lockReason: string | null;
    note: string;
  }>;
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

export interface PersistedState {
  schemaVersion: number;
  mainnetLock: boolean;
  ownerApprovedMainnet: boolean;
  activeNetwork?: NetworkMode;
  config: AutopilotConfig;
  capital: CapitalState;
  positions: Position[];
  decisions: AIDecision[];
  compoundingHistory: CompoundingEntry[];
  positionRequests?: PositionRequestRecord[];
  networkBuckets?: Partial<Record<NetworkMode, NetworkStateBucket>>;
  auditLog: AuditEvent[];
  idempotencyKeys: string[];
  dailyTxCount?: number;
  dailyTxCountDayKey?: string;
  authUsers?: AuthUserRecord[];
  worker: WorkerHealth;
  releaseGates: ReleaseGate[];
  alertPreferences?: AlertPreferences;
  alertHistory?: AlertDeliveryRecord[];
  backtestRuns?: BacktestRunResult[];
  lastClosedByAsset?: Partial<Record<AssetSymbol, { closedAt: number; decisionId: string; candleTs: number }>>;
  automationSession?: AutomationSessionState | null;
  userWalletsState?: import('./walletTypes.ts').MultiUserWalletStoreState;
  updatedAt: number;
}

export interface RiskEvaluationResult {
  approved: boolean;
  reasons: string[];
  effectiveLeverage: number;
  collateralUsd: number;
  positionSizeUsd: number;
  liquidationPrice: number | null;
  liquidationDistancePct: number | null;
  stopLossPrice: number | null;
  takeProfitPrice: number | null;
  riskBudgetUsd?: number;
  aggregateOpenRiskUsd?: number;
  stopDistancePct?: number;
  estimatedRoundTripCostUsd?: number;
  costSource?: 'LIVE_JUPITER_POOL' | 'BASELINE_ESTIMATE';
  netRewardToRisk?: number | null;
  protocolMaxLeverageForSize?: number | null;
  targetNotionalUsd?: number;
  maxNotionalUsd?: number;
  notionalCappedBy?: 'TARGET_CEILING' | 'RISK_BUDGET' | 'COLLATERAL' | 'EXPOSURE_CAP' | 'LIQUIDITY';
}

// Universal GODS PERPS AI V1.4 application safety ceilings (separate from Jupiter protocol tiers)
export const DEFAULT_OWNER_EMAIL = 'gxqstudio@gmail.com';
export const TARGET_NOTIONAL_USD = 10000;
export const MAX_NOTIONAL_USD = 10000;
export const MAX_LEVERAGE = 5;
export const DEFAULT_LEVERAGE = 2;
export const X250_ENABLED = false;

export const JUPITER_PERPS_PROGRAM_ID = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';

// Core JLP pool custody mints & documented Solana Mainnet addresses
export const JUPITER_CUSTODY_INFO: Record<
  AssetSymbol | 'USDC',
  {
    symbol: string;
    mint: string;
    decimals: number;
    maxUiLeverage: number;
    maxSizeTierTable: Array<{ maxSizeUsd: number; maxLeverage: number }>;
  }
> = {
  SOL: {
    symbol: 'SOL',
    mint: 'So11111111111111111111111111111111111111112',
    decimals: 9,
    maxUiLeverage: 250,
    // Risk-tier inverse leverage cap mirroring Jupiter Perps documentation
    maxSizeTierTable: [
      { maxSizeUsd: 25_000, maxLeverage: 250 },
      { maxSizeUsd: 100_000, maxLeverage: 100 },
      { maxSizeUsd: 500_000, maxLeverage: 50 },
      { maxSizeUsd: 2_000_000, maxLeverage: 25 },
      { maxSizeUsd: Number.POSITIVE_INFINITY, maxLeverage: 10 },
    ],
  },
  BTC: {
    symbol: 'wBTC',
    mint: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
    decimals: 8,
    maxUiLeverage: 250,
    maxSizeTierTable: [
      { maxSizeUsd: 50_000, maxLeverage: 250 },
      { maxSizeUsd: 250_000, maxLeverage: 100 },
      { maxSizeUsd: 1_000_000, maxLeverage: 50 },
      { maxSizeUsd: 4_000_000, maxLeverage: 25 },
      { maxSizeUsd: Number.POSITIVE_INFINITY, maxLeverage: 10 },
    ],
  },
  ETH: {
    symbol: 'wETH',
    mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
    decimals: 8,
    maxUiLeverage: 250,
    maxSizeTierTable: [
      { maxSizeUsd: 35_000, maxLeverage: 250 },
      { maxSizeUsd: 150_000, maxLeverage: 100 },
      { maxSizeUsd: 750_000, maxLeverage: 50 },
      { maxSizeUsd: 3_000_000, maxLeverage: 25 },
      { maxSizeUsd: Number.POSITIVE_INFINITY, maxLeverage: 10 },
    ],
  },
  USDC: {
    symbol: 'USDC',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    decimals: 6,
    maxUiLeverage: 1,
    maxSizeTierTable: [{ maxSizeUsd: Number.POSITIVE_INFINITY, maxLeverage: 1 }],
  },
};

export const JLP_POOL_PUBKEY_SEED = 'pool';
export const DEFAULT_PAPER_INITIAL_CAPITAL_USD = 10_000;
