import { simulateBacktestFromCandles } from './backtest.ts';
import {
  AssetSymbol,
  BacktestTimeframe,
  Candle,
  MarketSnapshot,
  Position,
  RiskConfig,
  TradeSide,
} from './types.ts';

export type MarketRegime =
  | 'TRENDING_BULL'
  | 'TRENDING_BEAR'
  | 'RANGING_CHOP'
  | 'HIGH_VOLATILITY_STRESS';

export interface NetPnlBreakdown {
  grossPnlUsd: number;
  openFeeUsd: number;
  closeFeeUsd: number;
  fundingFeeUsd: number;
  borrowFeeUsd: number;
  slippageCostUsd: number;
  networkFeeUsd: number;
  totalCostsUsd: number;
  netPnlUsd: number;
}

export interface ExpectedValueAssessment {
  winProbability: number;
  lossProbability: number;
  avgNetWinUsd: number;
  avgNetLossUsd: number;
  expectedValueUsd: number;
  rewardToRiskRatio: number;
  positiveEv: boolean;
  approved: boolean;
  reasons: string[];
  winBreakdown: NetPnlBreakdown;
  lossBreakdown: NetPnlBreakdown;
}

export interface RegimeAssessment {
  regime: MarketRegime;
  recommendedMinConfidence: number;
  adx14: number | null;
  atrPct: number | null;
  reason: string;
}

export interface StrategyDegradationStatus {
  degraded: boolean;
  rollingSampleSize: number;
  rollingWinRatePct: number;
  rollingAvgNetPnlUsd: number;
  consecutiveLosses: number;
  drawdownPct: number;
  action: 'NORMAL' | 'RAISE_CONFIDENCE_THRESHOLD' | 'PAUSE_AND_REVIEW';
  reasons: string[];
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

/**
 * Exact Net PnL model deducting all trading costs:
 * Net PnL = Gross PnL - Opening Fees - Closing Fees - Funding - Borrow Costs - Slippage - Network Fees
 */
export function computeNetPnlBreakdown(params: {
  notionalUsd: number;
  entryPrice: number;
  exitPrice: number;
  side: TradeSide;
  openFeeBps: number;
  closeFeeBps: number;
  fundingRateHourlyBps: number;
  borrowRateHourlyBps: number;
  expectedHoldHours: number;
  slippageBps: number;
  networkFeeUsd: number;
}): NetPnlBreakdown {
  const {
    notionalUsd,
    entryPrice,
    exitPrice,
    side,
    openFeeBps,
    closeFeeBps,
    fundingRateHourlyBps,
    borrowRateHourlyBps,
    expectedHoldHours,
    slippageBps,
    networkFeeUsd,
  } = params;

  const movePct =
    entryPrice > 0
      ? side === 'LONG'
        ? (exitPrice - entryPrice) / entryPrice
        : (entryPrice - exitPrice) / entryPrice
      : 0;
  const grossPnlUsd = Number((notionalUsd * movePct).toFixed(4));
  const openFeeUsd = Number(((notionalUsd * Math.max(0, openFeeBps)) / 10_000).toFixed(4));
  const closeFeeUsd = Number(((notionalUsd * Math.max(0, closeFeeBps)) / 10_000).toFixed(4));
  const holdHours = Math.max(0.25, expectedHoldHours);
  const fundingFeeUsd = Number(
    ((notionalUsd * Math.max(0, fundingRateHourlyBps) * holdHours) / 10_000).toFixed(4)
  );
  const borrowFeeUsd = Number(
    ((notionalUsd * Math.max(0, borrowRateHourlyBps) * holdHours) / 10_000).toFixed(4)
  );
  // Round-trip slippage impact
  const slippageCostUsd = Number(((notionalUsd * Math.max(0, slippageBps) * 2) / 10_000).toFixed(4));
  const netFeeUsd = Number(Math.max(0, networkFeeUsd).toFixed(4));
  const totalCostsUsd = Number(
    (openFeeUsd + closeFeeUsd + fundingFeeUsd + borrowFeeUsd + slippageCostUsd + netFeeUsd).toFixed(4)
  );
  const netPnlUsd = Number((grossPnlUsd - totalCostsUsd).toFixed(4));

  return {
    grossPnlUsd,
    openFeeUsd,
    closeFeeUsd,
    fundingFeeUsd,
    borrowFeeUsd,
    slippageCostUsd,
    networkFeeUsd: netFeeUsd,
    totalCostsUsd,
    netPnlUsd,
  };
}

/**
 * Expected Value (EV) Gate:
 * EV = (Win Probability * Average Net Win) - (Loss Probability * Average Net Loss)
 * Rejects any trade where net expected value <= 0 or market/cost conditions fail.
 */
export function evaluateExpectedValueGate(params: {
  notionalUsd: number;
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  side: TradeSide;
  confidenceScore: number; // 0..100
  market: MarketSnapshot;
  openFeeBps: number;
  closeFeeBps?: number;
  expectedHoldHours?: number;
  networkFeeUsd?: number;
  minRewardToRisk?: number;
  remainingDailyRiskUsd?: number;
}): ExpectedValueAssessment {
  const {
    notionalUsd,
    entryPrice,
    stopLossPrice,
    takeProfitPrice,
    side,
    confidenceScore,
    market,
    openFeeBps,
    closeFeeBps = openFeeBps,
    expectedHoldHours = 4,
    networkFeeUsd = 0.02,
    minRewardToRisk = 1.4,
    remainingDailyRiskUsd,
  } = params;

  const reasons: string[] = [];

  // Calibrated win probability bounded strictly to conservative [0.30, 0.72] (never overconfident)
  const rawProb = 0.30 + ((Math.min(95, Math.max(30, confidenceScore)) - 30) / 65) * 0.40;
  const winProbability = Number(Math.min(0.72, Math.max(0.30, rawProb)).toFixed(4));
  const lossProbability = Number((1 - winProbability).toFixed(4));

  const winBreakdown = computeNetPnlBreakdown({
    notionalUsd,
    entryPrice,
    exitPrice: takeProfitPrice,
    side,
    openFeeBps,
    closeFeeBps,
    fundingRateHourlyBps: market.fundingRateHourlyBps,
    borrowRateHourlyBps: market.borrowRateHourlyBps,
    expectedHoldHours,
    slippageBps: market.estimatedSlippageBps,
    networkFeeUsd,
  });

  const lossBreakdown = computeNetPnlBreakdown({
    notionalUsd,
    entryPrice,
    exitPrice: stopLossPrice,
    side,
    openFeeBps,
    closeFeeBps,
    fundingRateHourlyBps: market.fundingRateHourlyBps,
    borrowRateHourlyBps: market.borrowRateHourlyBps,
    expectedHoldHours,
    slippageBps: market.estimatedSlippageBps,
    networkFeeUsd,
  });

  const avgNetWinUsd = Math.max(0, winBreakdown.netPnlUsd);
  const avgNetLossUsd = Math.abs(Math.min(0, lossBreakdown.netPnlUsd));
  const expectedValueUsd = Number(
    (winProbability * avgNetWinUsd - lossProbability * avgNetLossUsd).toFixed(4)
  );
  const rewardToRiskRatio =
    avgNetLossUsd > 0 ? Number((avgNetWinUsd / avgNetLossUsd).toFixed(2)) : 0;

  if (market.stale) {
    reasons.push('Market data is stale; expected value cannot be trusted.');
  }
  if (market.liquidityTier === 'THIN') {
    reasons.push('Market liquidity tier is THIN; rejecting entry.');
  }
  if (market.estimatedSlippageBps > 20) {
    reasons.push(`Estimated price impact/slippage (${market.estimatedSlippageBps} bps) exceeds 20 bps cap.`);
  }
  if (rewardToRiskRatio < minRewardToRisk) {
    reasons.push(
      `Net reward-to-risk (${rewardToRiskRatio}R after fees/funding/slippage) is below minimum ${minRewardToRisk}R.`
    );
  }
  if (expectedValueUsd <= 0) {
    reasons.push(
      `Expected net value is non-positive ($${expectedValueUsd.toFixed(2)}). Entry rejected.`
    );
  }
  if (remainingDailyRiskUsd !== undefined && avgNetLossUsd > remainingDailyRiskUsd) {
    reasons.push(
      `Estimated net stop-loss risk ($${avgNetLossUsd.toFixed(2)}) exceeds remaining daily risk budget ($${remainingDailyRiskUsd.toFixed(2)}).`
    );
  }

  return {
    winProbability,
    lossProbability,
    avgNetWinUsd: Number(avgNetWinUsd.toFixed(4)),
    avgNetLossUsd: Number(avgNetLossUsd.toFixed(4)),
    expectedValueUsd,
    rewardToRiskRatio,
    positiveEv: expectedValueUsd > 0,
    approved: reasons.length === 0,
    reasons,
    winBreakdown,
    lossBreakdown,
  };
}

/**
 * Classifies current market regime and adjusts required confidence threshold dynamically.
 */
export function detectMarketRegime(
  market: MarketSnapshot,
  baseMinConfidence = 65
): RegimeAssessment {
  const { adx14, atrPct, trendBias, volatilityRegime } = market.indicators;
  const adx = adx14 ?? null;
  const atr = atrPct ?? null;

  if (volatilityRegime === 'EXTREME' || (atr !== null && atr >= 4.5)) {
    return {
      regime: 'HIGH_VOLATILITY_STRESS',
      recommendedMinConfidence: Math.min(90, baseMinConfidence + 15),
      adx14: adx,
      atrPct: atr,
      reason: 'Extreme volatility detected; tightening entry confidence threshold.',
    };
  }
  if (adx !== null && adx >= 25 && trendBias === 'BULLISH') {
    return {
      regime: 'TRENDING_BULL',
      recommendedMinConfidence: baseMinConfidence,
      adx14: adx,
      atrPct: atr,
      reason: 'Confirmed bullish trend regime (ADX >= 25).',
    };
  }
  if (adx !== null && adx >= 25 && trendBias === 'BEARISH') {
    return {
      regime: 'TRENDING_BEAR',
      recommendedMinConfidence: baseMinConfidence,
      adx14: adx,
      atrPct: atr,
      reason: 'Confirmed bearish trend regime (ADX >= 25).',
    };
  }
  return {
    regime: 'RANGING_CHOP',
    recommendedMinConfidence: Math.min(85, baseMinConfidence + 8),
    adx14: adx,
    atrPct: atr,
    reason: 'Low-ADX or choppy range detected; raising confidence bar to avoid whipsaws.',
  };
}

/**
 * Monitors closed position history for strategy degradation (rolling negative expectancy,
 * steep win-rate decay, or elevated drawdown) and recommends conservative throttling.
 */
export function detectStrategyDegradation(params: {
  closedPositions: Position[];
  consecutiveLosses: number;
  currentDrawdownPct: number;
  maxDrawdownPct: number;
  rollingWindow?: number;
}): StrategyDegradationStatus {
  const windowSize = params.rollingWindow ?? 10;
  const recent = params.closedPositions
    .filter((p) => p.status === 'CLOSED' && p.realizedPnlUsd !== null)
    .slice(0, windowSize);

  const wins = recent.filter((p) => (p.realizedPnlUsd ?? 0) > 0).length;
  const rollingWinRatePct =
    recent.length > 0 ? Number(((wins / recent.length) * 100).toFixed(1)) : 0;
  const totalNet = recent.reduce((s, p) => s + (p.realizedPnlUsd ?? 0), 0);
  const rollingAvgNetPnlUsd =
    recent.length > 0 ? Number((totalNet / recent.length).toFixed(2)) : 0;

  const reasons: string[] = [];
  if (recent.length >= 6 && rollingWinRatePct < 35) {
    reasons.push(`Rolling win rate dropped to ${rollingWinRatePct}% over last ${recent.length} trades.`);
  }
  if (recent.length >= 5 && rollingAvgNetPnlUsd < 0) {
    reasons.push(`Rolling average net PnL is negative ($${rollingAvgNetPnlUsd}/trade).`);
  }
  if (params.currentDrawdownPct >= params.maxDrawdownPct * 0.75) {
    reasons.push(
      `Account drawdown (${params.currentDrawdownPct.toFixed(2)}%) exceeded 75% of ${params.maxDrawdownPct}% limit.`
    );
  }
  if (params.consecutiveLosses >= 2) {
    reasons.push(`Consecutive losses reached ${params.consecutiveLosses}.`);
  }

  const action =
    params.currentDrawdownPct >= params.maxDrawdownPct * 0.85 ||
    (recent.length >= 6 && rollingWinRatePct < 30 && rollingAvgNetPnlUsd < 0)
      ? 'PAUSE_AND_REVIEW'
      : reasons.length > 0
      ? 'RAISE_CONFIDENCE_THRESHOLD'
      : 'NORMAL';

  return {
    degraded: action !== 'NORMAL',
    rollingSampleSize: recent.length,
    rollingWinRatePct,
    rollingAvgNetPnlUsd,
    consecutiveLosses: params.consecutiveLosses,
    drawdownPct: params.currentDrawdownPct,
    action,
    reasons,
  };
}

/**
 * Strictly chronological Walk-Forward + Out-of-Sample validation engine.
 * Splits historical candles forward in time into rolling In-Sample (train) and Out-Of-Sample (test)
 * windows with ZERO future data leakage.
 */
export function runWalkForwardValidation(params: {
  dataByAsset: Array<{ asset: AssetSymbol; candles: Candle[]; source: string }>;
  timeframe: BacktestTimeframe;
  initialCapitalUsd: number;
  directionMode: 'LONG' | 'SHORT' | 'BOTH';
  risk: RiskConfig;
  folds?: number;
}): WalkForwardValidationResult {
  const numFolds = Math.min(5, Math.max(2, params.folds ?? 3));
  const minBars = Math.min(...params.dataByAsset.map((d) => d.candles.length));
  const assets = params.dataByAsset.map((d) => d.asset);

  if (minBars < 160) {
    return {
      assets,
      timeframe: params.timeframe,
      folds: [],
      aggregateOosReturnPct: 0,
      aggregateOosWinRatePct: 0,
      aggregateOosTrades: 0,
      aggregateOosExpectancyUsd: 0,
      aggregateOosMaxDrawdownPct: 0,
      overfittingRatio: null,
      passedValidation: false,
      notes: [
        `Insufficient historical bars (${minBars}) for walk-forward split; at least 160 chronological candles required.`,
      ],
    };
  }

  const foldResults: WalkForwardFoldResult[] = [];
  const segmentSize = Math.floor(minBars / (numFolds + 1));

  for (let f = 0; f < numFolds; f++) {
    const trainEnd = segmentSize * (f + 1);
    const testStart = Math.max(0, trainEnd - 52); // Include warmup lookback only (never future data)
    const testEnd = Math.min(minBars, trainEnd + segmentSize);
    if (trainEnd < 90 || testEnd - trainEnd < 30) continue;

    const trainData = params.dataByAsset.map((d) => ({
      asset: d.asset,
      source: d.source,
      candles: d.candles.slice(0, trainEnd),
    }));
    const testData = params.dataByAsset.map((d) => ({
      asset: d.asset,
      source: d.source,
      candles: d.candles.slice(testStart, testEnd),
    }));

    const isRun = simulateBacktestFromCandles(
      {
        assets,
        timeframe: params.timeframe,
        lookbackBars: trainEnd,
        initialCapitalUsd: params.initialCapitalUsd,
        directionMode: params.directionMode,
        risk: params.risk,
      },
      trainData
    );
    const oosRun = simulateBacktestFromCandles(
      {
        assets,
        timeframe: params.timeframe,
        lookbackBars: testEnd - testStart,
        initialCapitalUsd: params.initialCapitalUsd,
        directionMode: params.directionMode,
        risk: params.risk,
      },
      testData
    );

    foldResults.push({
      foldIndex: f + 1,
      trainBars: trainEnd,
      testBars: testEnd - trainEnd,
      inSampleReturnPct: isRun.totalReturnPct,
      outOfSampleReturnPct: oosRun.totalReturnPct,
      inSampleWinRatePct: isRun.winRatePct,
      outOfSampleWinRatePct: oosRun.winRatePct,
      outOfSampleTrades: oosRun.totalTrades,
      outOfSampleExpectancyUsd: oosRun.expectancyUsd,
      outOfSampleMaxDrawdownPct: oosRun.maxDrawdownPct,
      outOfSampleSharpe: oosRun.sharpeRatio,
    });
  }

  const totalOosTrades = foldResults.reduce((s, r) => s + r.outOfSampleTrades, 0);
  const avgOosReturn =
    foldResults.length > 0
      ? Number(
          (
            foldResults.reduce((s, r) => s + r.outOfSampleReturnPct, 0) / foldResults.length
          ).toFixed(2)
        )
      : 0;
  const avgIsReturn =
    foldResults.length > 0
      ? foldResults.reduce((s, r) => s + r.inSampleReturnPct, 0) / foldResults.length
      : 0;
  const avgOosWinRate =
    foldResults.length > 0
      ? Number(
          (
            foldResults.reduce((s, r) => s + r.outOfSampleWinRatePct, 0) / foldResults.length
          ).toFixed(1)
        )
      : 0;
  const avgOosExp =
    foldResults.length > 0
      ? Number(
          (
            foldResults.reduce((s, r) => s + r.outOfSampleExpectancyUsd, 0) / foldResults.length
          ).toFixed(2)
        )
      : 0;
  const maxOosDd =
    foldResults.length > 0
      ? Math.max(...foldResults.map((r) => r.outOfSampleMaxDrawdownPct))
      : 0;
  const overfittingRatio =
    Math.abs(avgIsReturn) > 0.01 ? Number((avgOosReturn / avgIsReturn).toFixed(2)) : null;

  const passedValidation =
    foldResults.length >= 2 &&
    maxOosDd <= params.risk.maxAccountDrawdownPct &&
    avgOosReturn >= -params.risk.maxAccountDrawdownPct;

  return {
    assets,
    timeframe: params.timeframe,
    folds: foldResults,
    aggregateOosReturnPct: avgOosReturn,
    aggregateOosWinRatePct: avgOosWinRate,
    aggregateOosTrades: totalOosTrades,
    aggregateOosExpectancyUsd: avgOosExp,
    aggregateOosMaxDrawdownPct: Number(maxOosDd.toFixed(2)),
    overfittingRatio,
    passedValidation,
    notes: [
      'Walk-forward evaluation uses strictly chronological splits with zero future candle look-ahead.',
      'Historical and out-of-sample simulation metrics never guarantee future perpetual trading performance.',
    ],
  };
}
