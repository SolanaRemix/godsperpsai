export type AssetSymbol = 'SOL' | 'BTC' | 'ETH';
export type DirectionMode = 'LONG' | 'SHORT' | 'BOTH';
export type TradeSide = 'LONG' | 'SHORT';
export type DecisionAction = 'LONG' | 'SHORT' | 'HOLD' | 'CLOSE';
export type AutopilotStatus = 'RUNNING' | 'PAUSED' | 'STOPPED';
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
  atr14: number | null;
  atrPct: number | null;
  volumeRatio20: number | null;
  trendBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  volatilityRegime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  reversalWarning: boolean;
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
}

export interface Position {
  id: string;
  idempotencyKey: string;
  mode: 'PAPER' | 'MAINNET';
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
}

export interface AutopilotConfig {
  status: AutopilotStatus;
  requestedMode: 'PAPER' | 'MAINNET';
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
}

export interface SignerStatus {
  mode: string;
  tradingWalletConfigured: boolean;
  tradingWalletPubkeyMasked: string | null;
  encryptedKeyRefConfigured: boolean;
  treasuryWalletExposed: false;
  browserPrivateKeysAllowed: false;
  revoked: boolean;
  dailySpendingLimitUsd: number;
  dailyNotionalUsedUsd: number;
  mainnetSigningAllowed: false;
  reason: string;
}

export interface ProtocolMetadata {
  programId: string;
  apiReference: string;
  positionAccountDocs: string;
  rpcConfigured: boolean;
  rpcEndpointMasked: string;
  custodies: Array<{
    asset: string;
    symbol: string;
    mint: string;
    decimals: number;
    maxUiLeverage: number;
    custodyPda: string;
  }>;
}

export type AlertChannelType = 'DISCORD' | 'TELEGRAM';

export type AlertEventKey =
  | 'positionOpened'
  | 'positionClosed'
  | 'stopLossOrTakeProfit'
  | 'riskBreach'
  | 'emergencyShutdown'
  | 'mainnetBlocked'
  | 'backtestComplete';

export interface AlertPreferences {
  discordEnabled: boolean;
  telegramEnabled: boolean;
  events: Record<AlertEventKey, boolean>;
}

export interface AlertDeliveryRecord {
  id: string;
  timestamp: number;
  channel: AlertChannelType;
  eventKey: AlertEventKey | 'test';
  severity: 'INFO' | 'WARN' | 'RISK' | 'CRITICAL' | 'BLOCKED';
  title: string;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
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
  history: AlertDeliveryRecord[];
}

export type BacktestTimeframe = '15m' | '1h' | '4h';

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
}

export interface BacktestAssetSummary {
  asset: AssetSymbol;
  source: string;
  bars: number;
  trades: number;
  winRatePct: number;
  netPnlUsd: number;
  buyAndHoldPct: number;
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
  assets: AssetSymbol[];
  timeframe: BacktestTimeframe;
  lookbackBars: number;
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
  maxDrawdownPct: number;
  sharpeRatio: number | null;
  totalFeesUsd: number;
  avgBarsHeld: number;
  signalsEvaluated: number;
  signalsRejected: number;
  rejectionBreakdown: Record<string, number>;
  assetSummaries: BacktestAssetSummary[];
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
  aiReview: BacktestAIReview;
}

export interface DashboardState {
  mainnetLock: true;
  ownerApprovedMainnet: false;
  geminiConfigured: boolean;
  config: AutopilotConfig;
  capital: CapitalState;
  positions: Position[];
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
  backtestRuns: BacktestRunResult[];
  updatedAt: number;
}

export type NavTab =
  | 'overview'
  | 'markets'
  | 'positions'
  | 'backtest'
  | 'alerts'
  | 'activity'
  | 'security';
