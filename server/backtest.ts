import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import { computeDeterministicSignal } from './aiEngine.ts';
import { JUPITER_OPEN_CLOSE_FEE_BPS } from './jupiter.ts';
import { computeIndicators } from './market.ts';
import {
  calculateLiquidationPrice,
  evaluateTradeRisk,
} from './risk.ts';
import { getTodayUtcKey } from './store.ts';
import {
  AssetSymbol,
  AutopilotConfig,
  BacktestAIReview,
  BacktestAssetSummary,
  BacktestComparisonResult,
  BacktestEquityPoint,
  BacktestRunResult,
  BacktestStrategyMode,
  BacktestTimeframe,
  BacktestTrade,
  BacktestVolatilityBucket,
  Candle,
  CapitalState,
  MarketSnapshot,
  Position,
  RiskConfig,
  TradeSide,
} from './types.ts';

const COINBASE_PRODUCTS: Record<AssetSymbol, string> = {
  SOL: 'SOL-USD',
  BTC: 'BTC-USD',
  ETH: 'ETH-USD',
};

const BINANCE_SYMBOLS: Record<AssetSymbol, string> = {
  SOL: 'SOLUSDT',
  BTC: 'BTCUSDT',
  ETH: 'ETHUSDT',
};

const TIMEFRAME_SECONDS: Record<BacktestTimeframe, number> = {
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
};

const BASELINE_BORROW_BPS_HR: Record<AssetSymbol, number> = {
  SOL: 0.72,
  BTC: 0.45,
  ETH: 0.55,
};

const BASELINE_SLIPPAGE_BPS: Record<AssetSymbol, number> = {
  SOL: 8,
  BTC: 5,
  ETH: 6,
};

async function fetchJsonWithTimeout(url: string, timeoutMs = 8000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'GODS-PERPS-AI/1.0',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHistoricalCoinbase(
  asset: AssetSymbol,
  timeframe: BacktestTimeframe,
  targetBars: number
): Promise<{ candles: Candle[]; source: string }> {
  const product = COINBASE_PRODUCTS[asset];
  const gran = TIMEFRAME_SECONDS[timeframe];
  // 4h (14400) isn't native on Coinbase Exchange; pull 1h and aggregate
  const fetchGran = timeframe === '4h' ? 3600 : gran;
  const fetchBars = timeframe === '4h' ? targetBars * 4 : targetBars;
  const chunkSize = 280;
  const maxChunks = Math.min(6, Math.ceil(fetchBars / chunkSize));

  const map = new Map<number, Candle>();
  let endMs = Date.now();
  for (let i = 0; i < maxChunks; i++) {
    const startMs = endMs - chunkSize * fetchGran * 1000;
    const url = `https://api.exchange.coinbase.com/products/${product}/candles?granularity=${fetchGran}&start=${encodeURIComponent(
      new Date(startMs).toISOString()
    )}&end=${encodeURIComponent(new Date(endMs).toISOString())}`;
    const rows = (await fetchJsonWithTimeout(url)) as Array<number[]>;
    if (!Array.isArray(rows) || rows.length === 0) break;
    for (const r of rows) {
      const ts = Number(r[0]) * 1000;
      map.set(ts, {
        timestamp: ts,
        low: Number(r[1]),
        high: Number(r[2]),
        open: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
      });
    }
    endMs = startMs;
  }

  let sorted = Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
  if (timeframe === '4h') {
    const agg: Candle[] = [];
    for (let i = 0; i + 3 < sorted.length; i += 4) {
      const slice = sorted.slice(i, i + 4);
      agg.push({
        timestamp: slice[0].timestamp,
        open: slice[0].open,
        high: Math.max(...slice.map((c) => c.high)),
        low: Math.min(...slice.map((c) => c.low)),
        close: slice[slice.length - 1].close,
        volume: slice.reduce((a, c) => a + c.volume, 0),
      });
    }
    sorted = agg;
  }

  if (sorted.length < 80) {
    throw new Error(`Coinbase returned insufficient historical candles (${sorted.length})`);
  }
  return {
    candles: sorted.slice(-targetBars),
    source: `Coinbase Exchange (${timeframe})`,
  };
}

async function fetchHistoricalBinance(
  asset: AssetSymbol,
  timeframe: BacktestTimeframe,
  targetBars: number
): Promise<{ candles: Candle[]; source: string }> {
  const symbol = BINANCE_SYMBOLS[asset];
  const limit = Math.min(1000, Math.max(120, targetBars));
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${timeframe}&limit=${limit}`;
  const rows = (await fetchJsonWithTimeout(url)) as Array<Array<string | number>>;
  if (!Array.isArray(rows) || rows.length < 80) {
    throw new Error('Binance returned insufficient historical candles');
  }
  return {
    candles: rows.map((r) => ({
      timestamp: Number(r[0]),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    })),
    source: `Binance Public Klines (${timeframe})`,
  };
}

export interface FundingRatePoint {
  timestamp: number;
  /** Funding rate expressed in basis points per 8-hour settlement (e.g. 1.0 = 0.01% / 8h) */
  fundingBps8h: number;
}

export async function fetchHistoricalFundingRates(
  asset: AssetSymbol,
  startTimeMs?: number,
  endTimeMs?: number
): Promise<{ rates: FundingRatePoint[]; source: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY' }> {
  const symbol = BINANCE_SYMBOLS[asset];
  const qs = new URLSearchParams({ symbol, limit: '500' });
  if (startTimeMs && Number.isFinite(startTimeMs)) qs.set('startTime', String(Math.floor(startTimeMs)));
  if (endTimeMs && Number.isFinite(endTimeMs)) qs.set('endTime', String(Math.floor(endTimeMs)));
  try {
    const url = `https://fapi.binance.com/fapi/v1/fundingRate?${qs.toString()}`;
    const rows = (await fetchJsonWithTimeout(url, 6000)) as Array<{
      fundingTime?: number;
      fundingRate?: string | number;
    }>;
    if (!Array.isArray(rows) || rows.length < 3) {
      return { rates: [], source: 'MODELED_FROM_VOLATILITY' };
    }
    const rates = rows
      .map((r) => ({
        timestamp: Number(r.fundingTime),
        fundingBps8h: Number((Number(r.fundingRate) * 10_000).toFixed(4)),
      }))
      .filter((r) => Number.isFinite(r.timestamp) && Number.isFinite(r.fundingBps8h))
      .sort((a, b) => a.timestamp - b.timestamp);
    if (rates.length < 3) {
      return { rates: [], source: 'MODELED_FROM_VOLATILITY' };
    }
    return { rates, source: 'LIVE_BINANCE_FUNDING' };
  } catch {
    return { rates: [], source: 'MODELED_FROM_VOLATILITY' };
  }
}

export async function fetchHistoricalCandles(
  asset: AssetSymbol,
  timeframe: BacktestTimeframe,
  lookbackBars: number
): Promise<{ candles: Candle[]; source: string }> {
  try {
    return await fetchHistoricalCoinbase(asset, timeframe, lookbackBars);
  } catch {
    return await fetchHistoricalBinance(asset, timeframe, lookbackBars);
  }
}

/** Computes annualized realized volatility (%) over a trailing window of closes. */
function computeRealizedVolPct(candles: Candle[], endIdx: number, windowBars: number, barsPerYear: number): number {
  const start = Math.max(1, endIdx - windowBars + 1);
  if (endIdx < start) return 0;
  const logReturns: number[] = [];
  for (let i = start; i <= endIdx; i++) {
    const prev = candles[i - 1]?.close ?? 0;
    const curr = candles[i]?.close ?? 0;
    if (prev > 0 && curr > 0) {
      logReturns.push(Math.log(curr / prev));
    }
  }
  if (logReturns.length < 3) return 0;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance = logReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / logReturns.length;
  return Number((Math.sqrt(variance) * Math.sqrt(barsPerYear) * 100).toFixed(2));
}

/** Finds nearest prior historical funding rate (zero look-ahead) or derives volatility-linked estimate. */
function resolveFundingBps8hAt(
  rates: FundingRatePoint[],
  ts: number,
  emaFast: number | null,
  emaSlow: number | null,
  annualizedVolPct: number
): number {
  if (rates.length > 0) {
    // Binary search for latest funding observation <= ts (strictly zero look-ahead)
    let lo = 0;
    let hi = rates.length - 1;
    let bestIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (rates[mid].timestamp <= ts) {
        bestIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (bestIdx >= 0) return rates[bestIdx].fundingBps8h;
    return rates[0].fundingBps8h;
  }
  // Volatility & trend-skew fallback estimate when live funding feed is unavailable
  const trendTilt =
    emaFast !== null && emaSlow !== null && emaSlow > 0
      ? Math.max(-1, Math.min(1, ((emaFast - emaSlow) / emaSlow) * 40))
      : 0;
  const volFactor = Math.max(0.5, Math.min(2.5, annualizedVolPct / 65));
  return Number((1.0 + trendTilt * 1.4 * volFactor).toFixed(4));
}

/** Volatility-scaled slippage estimate mirroring order-book thinning during stress regimes. */
function computeSlippageBpsForVol(
  baseBps: number,
  regime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME'
): number {
  switch (regime) {
    case 'EXTREME':
      return Number((baseBps * 2.25).toFixed(2));
    case 'ELEVATED':
      return Number((baseBps * 1.5).toFixed(2));
    case 'LOW':
      return Number((baseBps * 0.85).toFixed(2));
    default:
      return baseBps;
  }
}

/**
 * Deterministic zero-lookahead Hybrid AI overlay mimicking Gemini's regime,
 * volatility stress, and funding-crowding filter during historical replay.
 */
function evaluateHybridAiOverlay(params: {
  side: TradeSide;
  baseConfidence: number;
  fundingBps8h: number;
  volatilityRegime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  adx14: number | null | undefined;
  rsi14: number | null;
}): { adjustedConfidence: number; veto: boolean; note: string } {
  const { side, baseConfidence, fundingBps8h, volatilityRegime, adx14, rsi14 } = params;
  let delta = 0;
  const notes: string[] = [];

  // Funding crowding adjustment (contrarian risk awareness)
  if (side === 'LONG' && fundingBps8h >= 4.0) {
    delta -= 12;
    notes.push(`long funding crowded (${fundingBps8h.toFixed(1)} bps/8h)`);
  } else if (side === 'SHORT' && fundingBps8h <= -3.5) {
    delta -= 12;
    notes.push(`short funding crowded (${fundingBps8h.toFixed(1)} bps/8h)`);
  } else if (
    (side === 'LONG' && fundingBps8h <= 0.2) ||
    (side === 'SHORT' && fundingBps8h >= 2.0)
  ) {
    delta += 5;
    notes.push('favorable carry');
  }

  // Volatility regime discipline
  if (volatilityRegime === 'EXTREME') {
    delta -= 15;
    notes.push('extreme volatility stress');
  } else if (volatilityRegime === 'ELEVATED') {
    delta -= 4;
    notes.push('elevated vol');
  } else if (volatilityRegime === 'LOW' && (adx14 ?? 0) >= 22) {
    delta += 4;
    notes.push('clean low-vol trend');
  }

  // Trend strength confirmation
  if (adx14 !== null && adx14 !== undefined) {
    if (adx14 < 16) {
      delta -= 8;
      notes.push(`weak trend ADX ${adx14.toFixed(0)}`);
    } else if (adx14 >= 26) {
      delta += 5;
      notes.push(`strong trend ADX ${adx14.toFixed(0)}`);
    }
  }

  // Exhaustion filter
  if (rsi14 !== null) {
    if (side === 'LONG' && rsi14 >= 73) {
      delta -= 9;
      notes.push(`RSI ${rsi14.toFixed(0)} stretched`);
    } else if (side === 'SHORT' && rsi14 <= 27) {
      delta -= 9;
      notes.push(`RSI ${rsi14.toFixed(0)} stretched`);
    }
  }

  const adjustedConfidence = Math.max(0, Math.min(100, Math.round(baseConfidence + delta)));
  const extremeUnfavorable =
    volatilityRegime === 'EXTREME' &&
    ((side === 'LONG' && fundingBps8h >= 5.0) || (side === 'SHORT' && fundingBps8h <= -4.0));
  return {
    adjustedConfidence,
    veto: extremeUnfavorable,
    note: notes.length > 0 ? notes.join(', ') : 'neutral regime overlay',
  };
}

export interface BacktestParams {
  assets: AssetSymbol[];
  timeframe: BacktestTimeframe;
  lookbackBars: number; // e.g., 240..720
  initialCapitalUsd: number;
  directionMode: 'LONG' | 'SHORT' | 'BOTH';
  strategyMode?: BacktestStrategyMode;
  risk: RiskConfig;
  includeAiReview?: boolean;
  /** Optional preloaded candle map for deterministic unit tests */
  preloadedCandles?: Partial<Record<AssetSymbol, { candles: Candle[]; source: string }>>;
  /** Optional preloaded funding map for deterministic unit tests */
  preloadedFunding?: Partial<
    Record<AssetSymbol, { rates: FundingRatePoint[]; source: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY' }>
  >;
}

interface SimOpenPos {
  id: string;
  asset: AssetSymbol;
  side: TradeSide;
  entryTimestamp: number;
  entryBarIdx: number;
  entryPrice: number;
  markPrice: number;
  collateralUsd: number;
  sizeUsd: number;
  leverage: number;
  liquidationPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  openFeeUsd: number;
  accumulatedFundingUsd: number;
  slippageBpsApplied: number;
  volatilityPctAtEntry: number;
  volatilityRegimeAtEntry: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  fundingBps8hAtEntry: number;
  aiConfidenceAdjusted: number;
}

export function simulateBacktestFromCandles(
  params: BacktestParams,
  dataByAsset: Array<{
    asset: AssetSymbol;
    candles: Candle[];
    source: string;
    fundingRates?: FundingRatePoint[];
    fundingSource?: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY';
  }>
): Omit<BacktestRunResult, 'aiReview'> {
  const {
    timeframe,
    lookbackBars,
    initialCapitalUsd,
    directionMode,
    risk,
  } = params;
  const strategyMode: BacktestStrategyMode = params.strategyMode ?? 'DETERMINISTIC';

  const hoursPerBar = TIMEFRAME_SECONDS[timeframe] / 3600;
  const barsPerYear = (365 * 24) / hoursPerBar;
  const simConfig: AutopilotConfig = {
    status: 'RUNNING',
    requestedMode: 'PAPER',
    directionMode,
    selectedAssets: dataByAsset.map((d) => d.asset),
    useGeminiAnalysis: false,
    killSwitchActive: false,
    killSwitchReason: null,
    signerRevoked: false,
    risk,
  };

  // Build unified chronological timeline
  const timelineSet = new Set<number>();
  const candleLookup = new Map<AssetSymbol, Map<number, { idx: number; candle: Candle }>>();
  const allCandlesByAsset = new Map<AssetSymbol, Candle[]>();
  const assetSourceMap = new Map<AssetSymbol, string>();
  const firstClose = new Map<AssetSymbol, number>();
  const lastClose = new Map<AssetSymbol, number>();

  const fundingByAsset = new Map<AssetSymbol, FundingRatePoint[]>();
  const fundingSourceMap = new Map<AssetSymbol, 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY'>();
  const volSumByAsset = new Map<AssetSymbol, number>();
  const volCountByAsset = new Map<AssetSymbol, number>();
  const fundingSumByAsset = new Map<AssetSymbol, number>();
  const fundingCountByAsset = new Map<AssetSymbol, number>();
  const fundingPaidByAsset = new Map<AssetSymbol, number>();

  for (const item of dataByAsset) {
    allCandlesByAsset.set(item.asset, item.candles);
    assetSourceMap.set(item.asset, item.source);
    fundingByAsset.set(item.asset, item.fundingRates ?? []);
    fundingSourceMap.set(
      item.asset,
      item.fundingSource ?? (item.fundingRates && item.fundingRates.length >= 3 ? 'LIVE_BINANCE_FUNDING' : 'MODELED_FROM_VOLATILITY')
    );
    const cmap = new Map<number, { idx: number; candle: Candle }>();
    item.candles.forEach((c, idx) => {
      cmap.set(c.timestamp, { idx, candle: c });
      timelineSet.add(c.timestamp);
    });
    candleLookup.set(item.asset, cmap);
    if (item.candles.length > 0) {
      firstClose.set(item.asset, item.candles[Math.min(50, item.candles.length - 1)].close);
      lastClose.set(item.asset, item.candles[item.candles.length - 1].close);
    }
  }

  const timestamps = Array.from(timelineSet).sort((a, b) => a - b);
  const warmupBars = 52;

  const capital: CapitalState = {
    initialCapitalUsd,
    availableCollateralUsd: initialCapitalUsd,
    lockedCollateralUsd: 0,
    realizedProfitTotalUsd: 0,
    realizedProfitTodayUsd: 0,
    realizedProfitDayKey: timestamps.length > 0 ? getTodayUtcKey(timestamps[0]) : getTodayUtcKey(),
    unrealizedPnlUsd: 0,
    totalFeesPaidUsd: 0,
    peakEquityUsd: initialCapitalUsd,
    currentDrawdownPct: 0,
    consecutiveLosses: 0,
    cooldownUntil: null,
    lastClosedAt: null,
    dailyNotionalUsedUsd: 0,
    dailyNotionalDayKey: timestamps.length > 0 ? getTodayUtcKey(timestamps[0]) : getTodayUtcKey(),
  };

  const openPositions: SimOpenPos[] = [];
  const closedTrades: BacktestTrade[] = [];
  const equityCurve: BacktestEquityPoint[] = [];
  const rejectionBreakdown: Record<string, number> = {};
  let signalsEvaluated = 0;
  let signalsRejected = 0;
  let aiFilteredSignals = 0;
  let maxDrawdownPct = 0;
  let totalFundingPaidUsd = 0;
  let globalVolSum = 0;
  let globalVolCount = 0;
  let peakAnnualizedVolPct = 0;

  function closeSimPos(
    pos: SimOpenPos,
    exitPrice: number,
    exitTs: number,
    barIdx: number,
    reason: BacktestTrade['closeReason']
  ) {
    const closeFeeUsd = Number(
      ((pos.sizeUsd * JUPITER_OPEN_CLOSE_FEE_BPS) / 10_000).toFixed(4)
    );
    const barsHeld = Math.max(1, barIdx - pos.entryBarIdx);
    const borrowFeeUsd = Number(
      (
        pos.sizeUsd *
        (BASELINE_BORROW_BPS_HR[pos.asset] / 10_000) *
        (barsHeld * hoursPerBar)
      ).toFixed(4)
    );
    const diffPct =
      pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) / pos.entryPrice
        : (pos.entryPrice - exitPrice) / pos.entryPrice;
    const rawPnl = pos.sizeUsd * diffPct;
    // Signed funding: positive fundingPaidUsd reduces PnL (paid), negative boosts PnL (received)
    const fundingPaidUsd = Number(pos.accumulatedFundingUsd.toFixed(4));
    const totalFees = pos.openFeeUsd + closeFeeUsd + borrowFeeUsd;
    const netPnlUsd = Number(
      Math.max(-pos.collateralUsd, rawPnl - totalFees - fundingPaidUsd).toFixed(2)
    );
    const returnPct = pos.collateralUsd > 0 ? (netPnlUsd / pos.collateralUsd) * 100 : 0;

    totalFundingPaidUsd = Number((totalFundingPaidUsd + fundingPaidUsd).toFixed(4));
    fundingPaidByAsset.set(
      pos.asset,
      Number(((fundingPaidByAsset.get(pos.asset) ?? 0) + fundingPaidUsd).toFixed(4))
    );

    capital.lockedCollateralUsd = Math.max(0, capital.lockedCollateralUsd - pos.collateralUsd);
    capital.availableCollateralUsd = Number(
      (capital.availableCollateralUsd + Math.max(0, pos.collateralUsd + netPnlUsd)).toFixed(2)
    );
    capital.realizedProfitTotalUsd = Number(
      (capital.realizedProfitTotalUsd + netPnlUsd).toFixed(2)
    );
    capital.realizedProfitTodayUsd = Number(
      (capital.realizedProfitTodayUsd + netPnlUsd).toFixed(2)
    );
    capital.totalFeesPaidUsd = Number((capital.totalFeesPaidUsd + closeFeeUsd + borrowFeeUsd).toFixed(4));
    capital.lastClosedAt = exitTs;

    if (netPnlUsd > 0) {
      capital.consecutiveLosses = 0;
      capital.cooldownUntil = exitTs + risk.cooldownMinutesAfterClose * 60_000;
    } else {
      capital.consecutiveLosses += 1;
      capital.cooldownUntil = exitTs + risk.cooldownMinutesAfterLoss * 60_000;
    }

    closedTrades.push({
      id: pos.id,
      asset: pos.asset,
      side: pos.side,
      entryTimestamp: pos.entryTimestamp,
      exitTimestamp: exitTs,
      entryPrice: Number(pos.entryPrice.toFixed(4)),
      exitPrice: Number(exitPrice.toFixed(4)),
      collateralUsd: pos.collateralUsd,
      sizeUsd: pos.sizeUsd,
      leverage: pos.leverage,
      feesUsd: Number(totalFees.toFixed(2)),
      fundingPaidUsd: Number(fundingPaidUsd.toFixed(2)),
      borrowFeeUsd: Number(borrowFeeUsd.toFixed(2)),
      slippageBpsApplied: pos.slippageBpsApplied,
      volatilityPctAtEntry: pos.volatilityPctAtEntry,
      volatilityRegimeAtEntry: pos.volatilityRegimeAtEntry,
      fundingBps8hAtEntry: pos.fundingBps8hAtEntry,
      aiConfidenceAdjusted: pos.aiConfidenceAdjusted,
      netPnlUsd,
      returnPct: Number(returnPct.toFixed(2)),
      closeReason: reason,
      barsHeld,
    });
  }

  for (let tIdx = 0; tIdx < timestamps.length; tIdx++) {
    const ts = timestamps[tIdx];
    const dayKey = getTodayUtcKey(ts);
    if (capital.realizedProfitDayKey !== dayKey) {
      capital.realizedProfitDayKey = dayKey;
      capital.realizedProfitTodayUsd = 0;
    }
    if (capital.dailyNotionalDayKey !== dayKey) {
      capital.dailyNotionalDayKey = dayKey;
      capital.dailyNotionalUsedUsd = 0;
    }

    // 1. Check intrabar TP / SL / Liquidation on open positions (conservative SL-first ordering)
    for (let p = openPositions.length - 1; p >= 0; p--) {
      const pos = openPositions[p];
      const bar = candleLookup.get(pos.asset)?.get(ts);
      if (!bar) continue;
      const c = bar.candle;
      pos.markPrice = c.close;

      // Accrue per-bar perpetual funding (signed: LONG pays positive, SHORT receives positive)
      const assetCandles = allCandlesByAsset.get(pos.asset) ?? [];
      const barVol = computeRealizedVolPct(assetCandles, bar.idx, 20, barsPerYear);
      const barFundingBps8h = resolveFundingBps8hAt(
        fundingByAsset.get(pos.asset) ?? [],
        ts,
        null,
        null,
        barVol
      );
      const fundingSign = pos.side === 'LONG' ? 1 : -1;
      pos.accumulatedFundingUsd +=
        fundingSign * pos.sizeUsd * ((barFundingBps8h / 10_000) * (hoursPerBar / 8));

      const hitLiq =
        (pos.side === 'LONG' && c.low <= pos.liquidationPrice) ||
        (pos.side === 'SHORT' && c.high >= pos.liquidationPrice);
      const hitSl =
        (pos.side === 'LONG' && c.low <= pos.stopLossPrice) ||
        (pos.side === 'SHORT' && c.high >= pos.stopLossPrice);
      const hitTp =
        (pos.side === 'LONG' && c.high >= pos.takeProfitPrice) ||
        (pos.side === 'SHORT' && c.low <= pos.takeProfitPrice);

      if (hitLiq) {
        closeSimPos(pos, pos.liquidationPrice, ts, bar.idx, 'LIQUIDATION_TRIGGERED');
        openPositions.splice(p, 1);
      } else if (hitSl) {
        closeSimPos(pos, pos.stopLossPrice, ts, bar.idx, 'STOP_LOSS_HIT');
        openPositions.splice(p, 1);
      } else if (hitTp) {
        closeSimPos(pos, pos.takeProfitPrice, ts, bar.idx, 'TAKE_PROFIT_HIT');
        openPositions.splice(p, 1);
      }
    }

    // 2. Recompute unrealized PnL and equity curve
    let unreal = 0;
    for (const pos of openPositions) {
      const diffPct =
        pos.side === 'LONG'
          ? (pos.markPrice - pos.entryPrice) / pos.entryPrice
          : (pos.entryPrice - pos.markPrice) / pos.entryPrice;
      unreal += pos.sizeUsd * diffPct - pos.openFeeUsd - pos.accumulatedFundingUsd;
    }
    capital.unrealizedPnlUsd = Number(unreal.toFixed(2));

    // Equal-weight buy-and-hold benchmark from warmup close
    let benchSum = 0;
    let benchCount = 0;
    for (const item of dataByAsset) {
      const startP = firstClose.get(item.asset) ?? 0;
      const bar = candleLookup.get(item.asset)?.get(ts);
      if (startP > 0 && bar) {
        benchSum += bar.candle.close / startP;
        benchCount += 1;
      }
    }
    const benchmarkEquityUsd =
      benchCount > 0 ? Number(((benchSum / benchCount) * initialCapitalUsd).toFixed(2)) : initialCapitalUsd;

    // 3. Evaluate deterministic / hybrid AI signals with zero look-ahead bias
    let barVolAcc = 0;
    let barVolN = 0;
    let barFundingAcc = 0;
    let barFundingN = 0;
    for (const item of dataByAsset) {
      const bar = candleLookup.get(item.asset)?.get(ts);
      if (!bar || bar.idx < warmupBars) continue;
      const allCandles = allCandlesByAsset.get(item.asset) ?? [];
      // Slice strictly up to bar.idx inclusive
      const windowStart = Math.max(0, bar.idx - 219);
      const historySlice = allCandles.slice(windowStart, bar.idx + 1);
      const indicators = computeIndicators(historySlice);
      const barVolPct = computeRealizedVolPct(allCandles, bar.idx, 20, barsPerYear);
      const fundingBps8h = resolveFundingBps8hAt(
        fundingByAsset.get(item.asset) ?? [],
        ts,
        indicators.ema9,
        indicators.ema21,
        barVolPct
      );
      barVolAcc += barVolPct;
      barVolN += 1;
      barFundingAcc += fundingBps8h;
      barFundingN += 1;
      volSumByAsset.set(item.asset, (volSumByAsset.get(item.asset) ?? 0) + barVolPct);
      volCountByAsset.set(item.asset, (volCountByAsset.get(item.asset) ?? 0) + 1);
      fundingSumByAsset.set(item.asset, (fundingSumByAsset.get(item.asset) ?? 0) + fundingBps8h);
      fundingCountByAsset.set(item.asset, (fundingCountByAsset.get(item.asset) ?? 0) + 1);
      globalVolSum += barVolPct;
      globalVolCount += 1;
      if (barVolPct > peakAnnualizedVolPct) peakAnnualizedVolPct = barVolPct;

      const slippageBps = computeSlippageBpsForVol(
        BASELINE_SLIPPAGE_BPS[item.asset],
        indicators.volatilityRegime
      );
      const market: MarketSnapshot = {
        asset: item.asset,
        price: bar.candle.close,
        change24hPct: 0,
        high24h: bar.candle.high,
        low24h: bar.candle.low,
        volume24hUsd: 200_000_000,
        source: item.source,
        fundingRateHourlyBps: Number((fundingBps8h / 8).toFixed(4)),
        borrowRateHourlyBps: BASELINE_BORROW_BPS_HR[item.asset],
        liquidityTier: indicators.volatilityRegime === 'EXTREME' ? 'NORMAL' : 'DEEP',
        estimatedSlippageBps: slippageBps,
        timestamp: ts,
        stale: false,
        error: null,
        indicators,
        candles: historySlice,
      };

      const existingIdx = openPositions.findIndex((p) => p.asset === item.asset);
      const existingSim = existingIdx >= 0 ? openPositions[existingIdx] : undefined;
      const pseudoPos: Position | undefined = existingSim
        ? {
            id: existingSim.id,
            idempotencyKey: existingSim.id,
            mode: 'PAPER',
            asset: existingSim.asset,
            side: existingSim.side,
            status: 'OPEN',
            entryPrice: existingSim.entryPrice,
            markPrice: existingSim.markPrice,
            sizeUsd: existingSim.sizeUsd,
            collateralUsd: existingSim.collateralUsd,
            leverage: existingSim.leverage,
            liquidationPrice: existingSim.liquidationPrice,
            stopLossPrice: existingSim.stopLossPrice,
            takeProfitPrice: existingSim.takeProfitPrice,
            openFeeUsd: existingSim.openFeeUsd,
            accumulatedBorrowFeeUsd: 0,
            unrealizedPnlUsd: 0,
            realizedPnlUsd: null,
            openedAt: existingSim.entryTimestamp,
            closedAt: null,
            closeReason: null,
            openTxSignature: null,
            closeTxSignature: null,
            onChainVerified: false,
            positionPda: 'sim',
            lifecycleState: 'POSITION_MONITORING',
            decisionId: 'sim',
          }
        : undefined;

      const sig = computeDeterministicSignal(market, simConfig, pseudoPos);

      if (existingSim) {
        if (sig.action === 'CLOSE') {
          closeSimPos(existingSim, bar.candle.close, ts, bar.idx, 'TREND_REVERSAL_EXIT');
          openPositions.splice(existingIdx, 1);
        }
        continue;
      }

      if (sig.action !== 'LONG' && sig.action !== 'SHORT') continue;
      signalsEvaluated += 1;

      let effectiveConfidence = sig.confidence;
      if (strategyMode === 'HYBRID_AI') {
        const aiOverlay = evaluateHybridAiOverlay({
          side: sig.action,
          baseConfidence: sig.confidence,
          fundingBps8h,
          volatilityRegime: indicators.volatilityRegime,
          adx14: indicators.adx14,
          rsi14: indicators.rsi14,
        });
        effectiveConfidence = aiOverlay.adjustedConfidence;
        if (aiOverlay.veto || effectiveConfidence < risk.minConfidenceScore) {
          signalsRejected += 1;
          aiFilteredSignals += 1;
          const label = aiOverlay.veto
            ? 'Hybrid AI veto (extreme vol & crowded funding)'
            : 'Hybrid AI regime/funding confidence filter';
          rejectionBreakdown[label] = (rejectionBreakdown[label] ?? 0) + 1;
          continue;
        }
      }

      const atrPct =
        indicators.atrPct && indicators.atrPct > 0
          ? indicators.atrPct
          : risk.defaultStopLossPct / 1.5;
      const slPct = Math.max(
        0.8,
        Math.min(risk.defaultStopLossPct, atrPct * 1.5)
      );
      const tpPct = Math.max(slPct * 1.9, risk.defaultTakeProfitPct);
      const slPrice =
        sig.action === 'LONG'
          ? bar.candle.close * (1 - slPct / 100)
          : bar.candle.close * (1 + slPct / 100);
      const tpPrice =
        sig.action === 'LONG'
          ? bar.candle.close * (1 + tpPct / 100)
          : bar.candle.close * (1 - tpPct / 100);

      // Build virtual open positions array for deterministic risk check
      const virtualOpen: Position[] = openPositions.map((op) => ({
        id: op.id,
        idempotencyKey: op.id,
        mode: 'PAPER',
        asset: op.asset,
        side: op.side,
        status: 'OPEN',
        entryPrice: op.entryPrice,
        markPrice: op.markPrice,
        sizeUsd: op.sizeUsd,
        collateralUsd: op.collateralUsd,
        leverage: op.leverage,
        liquidationPrice: op.liquidationPrice,
        stopLossPrice: op.stopLossPrice,
        takeProfitPrice: op.takeProfitPrice,
        openFeeUsd: op.openFeeUsd,
        accumulatedBorrowFeeUsd: 0,
        unrealizedPnlUsd: 0,
        realizedPnlUsd: null,
        openedAt: op.entryTimestamp,
        closedAt: null,
        closeReason: null,
        openTxSignature: null,
        closeTxSignature: null,
        onChainVerified: false,
        positionPda: 'sim',
        lifecycleState: 'POSITION_MONITORING',
        decisionId: 'sim',
      }));

      // Compounding base scales with reinvested share of positive realized profits
      const realizedProfitBonus =
        capital.realizedProfitTotalUsd > 0
          ? capital.realizedProfitTotalUsd * ((100 - risk.reinvestRealizedProfitPct) / 100)
          : 0;
      const effectiveAvailable = Math.max(0, capital.availableCollateralUsd - realizedProfitBonus);

      const riskEval = evaluateTradeRisk({
        decision: {
          asset: item.asset,
          action: sig.action,
          confidence: effectiveConfidence,
          recommendedLeverage: sig.recommendedLeverage,
          stopLossPrice: slPrice,
          takeProfitPrice: tpPrice,
        },
        market,
        config: simConfig,
        capital: {
          ...capital,
          availableCollateralUsd: effectiveAvailable,
        },
        openPositions: virtualOpen,
        now: ts,
        historicalBacktestCosts: {
          openFeeBps: JUPITER_OPEN_CLOSE_FEE_BPS,
          borrowBpsPerHr: BASELINE_BORROW_BPS_HR[item.asset],
          slippageBps,
        },
      });

      if (!riskEval.approved) {
        signalsRejected += 1;
        const primary = (riskEval.reasons[0] ?? 'Risk rejected').split('(')[0].trim();
        rejectionBreakdown[primary] = (rejectionBreakdown[primary] ?? 0) + 1;
        continue;
      }

      const impact = slippageBps / 10_000;
      const fillPrice =
        sig.action === 'LONG' ? bar.candle.close * (1 + impact) : bar.candle.close * (1 - impact);
      const openFeeUsd = Number(
        ((riskEval.positionSizeUsd * JUPITER_OPEN_CLOSE_FEE_BPS) / 10_000).toFixed(4)
      );

      capital.availableCollateralUsd = Number(
        Math.max(0, capital.availableCollateralUsd - riskEval.collateralUsd).toFixed(2)
      );
      capital.lockedCollateralUsd = Number(
        (capital.lockedCollateralUsd + riskEval.collateralUsd).toFixed(2)
      );
      capital.totalFeesPaidUsd = Number((capital.totalFeesPaidUsd + openFeeUsd).toFixed(4));
      capital.dailyNotionalUsedUsd = Number(
        (capital.dailyNotionalUsedUsd + riskEval.positionSizeUsd).toFixed(2)
      );

      openPositions.push({
        id: `bt-${crypto.randomBytes(3).toString('hex')}`,
        asset: item.asset,
        side: sig.action,
        entryTimestamp: ts,
        entryBarIdx: bar.idx,
        entryPrice: fillPrice,
        markPrice: fillPrice,
        collateralUsd: riskEval.collateralUsd,
        sizeUsd: riskEval.positionSizeUsd,
        leverage: riskEval.effectiveLeverage,
        liquidationPrice:
          riskEval.liquidationPrice ??
          calculateLiquidationPrice(fillPrice, riskEval.effectiveLeverage, sig.action),
        stopLossPrice: riskEval.stopLossPrice ?? slPrice,
        takeProfitPrice: riskEval.takeProfitPrice ?? tpPrice,
        openFeeUsd,
        accumulatedFundingUsd: 0,
        slippageBpsApplied: slippageBps,
        volatilityPctAtEntry: barVolPct,
        volatilityRegimeAtEntry: indicators.volatilityRegime,
        fundingBps8hAtEntry: fundingBps8h,
        aiConfidenceAdjusted: effectiveConfidence,
      });
    }

    const equityNow = Number(
      (capital.availableCollateralUsd + capital.lockedCollateralUsd + capital.unrealizedPnlUsd).toFixed(2)
    );
    if (equityNow > capital.peakEquityUsd) capital.peakEquityUsd = equityNow;
    const ddPct =
      capital.peakEquityUsd > 0
        ? Math.max(0, ((capital.peakEquityUsd - equityNow) / capital.peakEquityUsd) * 100)
        : 0;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    capital.currentDrawdownPct = Number(ddPct.toFixed(2));

    // Sample equity curve after warmup
    if (tIdx >= warmupBars || equityCurve.length === 0) {
      equityCurve.push({
        timestamp: ts,
        equityUsd: equityNow,
        drawdownPct: Number(ddPct.toFixed(2)),
        benchmarkEquityUsd,
        volatilityPct: barVolN > 0 ? Number((barVolAcc / barVolN).toFixed(2)) : undefined,
        fundingBps8h: barFundingN > 0 ? Number((barFundingAcc / barFundingN).toFixed(3)) : undefined,
      });
    }
  }

  // Close remaining open positions at final candle close
  const lastTs = timestamps[timestamps.length - 1] ?? Date.now();
  for (const pos of openPositions) {
    const candles = allCandlesByAsset.get(pos.asset) ?? [];
    const lastCandle = candles[candles.length - 1];
    closeSimPos(pos, lastCandle?.close ?? pos.markPrice, lastTs, candles.length - 1, 'END_OF_DATA');
  }

  const finalEquityUsd = Number(capital.availableCollateralUsd.toFixed(2));
  const totalReturnUsd = Number((finalEquityUsd - initialCapitalUsd).toFixed(2));
  const totalReturnPct = initialCapitalUsd > 0 ? (totalReturnUsd / initialCapitalUsd) * 100 : 0;

  let benchRetSum = 0;
  let benchAssets = 0;
  const assetSummaries: BacktestAssetSummary[] = dataByAsset.map((item) => {
    const s = firstClose.get(item.asset) ?? 0;
    const e = lastClose.get(item.asset) ?? 0;
    const bh = s > 0 ? ((e - s) / s) * 100 : 0;
    benchRetSum += bh;
    benchAssets += 1;
    const aTrades = closedTrades.filter((t) => t.asset === item.asset);
    const aWins = aTrades.filter((t) => t.netPnlUsd > 0).length;
    const vCount = volCountByAsset.get(item.asset) ?? 0;
    const fCount = fundingCountByAsset.get(item.asset) ?? 0;
    return {
      asset: item.asset,
      source: item.source,
      fundingSource: fundingSourceMap.get(item.asset) ?? 'MODELED_FROM_VOLATILITY',
      bars: item.candles.length,
      trades: aTrades.length,
      winRatePct: aTrades.length > 0 ? Number(((aWins / aTrades.length) * 100).toFixed(1)) : 0,
      netPnlUsd: Number(aTrades.reduce((acc, t) => acc + t.netPnlUsd, 0).toFixed(2)),
      buyAndHoldPct: Number(bh.toFixed(2)),
      avgAnnualizedVolPct:
        vCount > 0 ? Number(((volSumByAsset.get(item.asset) ?? 0) / vCount).toFixed(1)) : 0,
      avgFundingBps8h:
        fCount > 0 ? Number(((fundingSumByAsset.get(item.asset) ?? 0) / fCount).toFixed(3)) : 0,
      totalFundingPaidUsd: Number((fundingPaidByAsset.get(item.asset) ?? 0).toFixed(2)),
    };
  });
  const benchmarkReturnPct = benchAssets > 0 ? Number((benchRetSum / benchAssets).toFixed(2)) : 0;

  const winningTrades = closedTrades.filter((t) => t.netPnlUsd > 0);
  const losingTrades = closedTrades.filter((t) => t.netPnlUsd <= 0);
  const grossWin = winningTrades.reduce((s, t) => s + t.netPnlUsd, 0);
  const grossLoss = Math.abs(losingTrades.reduce((s, t) => s + t.netPnlUsd, 0));
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99.9 : null;
  const winRatePct =
    closedTrades.length > 0 ? Number(((winningTrades.length / closedTrades.length) * 100).toFixed(1)) : 0;
  const expectancyUsd =
    closedTrades.length > 0 ? Number((totalReturnUsd / closedTrades.length).toFixed(2)) : 0;
  const avgWinUsd =
    winningTrades.length > 0 ? Number((grossWin / winningTrades.length).toFixed(2)) : 0;
  const avgLossUsd =
    losingTrades.length > 0 ? Number((grossLoss / losingTrades.length).toFixed(2)) : 0;
  const payoffRatio = avgLossUsd > 0 ? Number((avgWinUsd / avgLossUsd).toFixed(2)) : avgWinUsd > 0 ? 99.9 : null;

  let maxConsecutiveWins = 0;
  let maxConsecutiveLosses = 0;
  let curWins = 0;
  let curLosses = 0;
  for (const t of closedTrades) {
    if (t.netPnlUsd > 0) {
      curWins += 1;
      curLosses = 0;
      if (curWins > maxConsecutiveWins) maxConsecutiveWins = curWins;
    } else {
      curLosses += 1;
      curWins = 0;
      if (curLosses > maxConsecutiveLosses) maxConsecutiveLosses = curLosses;
    }
  }

  const volatilityRegimes: Array<'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME'> = [
    'LOW',
    'NORMAL',
    'ELEVATED',
    'EXTREME',
  ];
  const volatilityBreakdown: BacktestVolatilityBucket[] = volatilityRegimes.map((regime) => {
    const bucket = closedTrades.filter((t) => (t.volatilityRegimeAtEntry ?? 'NORMAL') === regime);
    const wins = bucket.filter((t) => t.netPnlUsd > 0).length;
    const net = bucket.reduce((acc, t) => acc + t.netPnlUsd, 0);
    const avgRet =
      bucket.length > 0 ? bucket.reduce((acc, t) => acc + t.returnPct, 0) / bucket.length : 0;
    return {
      regime,
      trades: bucket.length,
      winRatePct: bucket.length > 0 ? Number(((wins / bucket.length) * 100).toFixed(1)) : 0,
      netPnlUsd: Number(net.toFixed(2)),
      avgReturnPct: Number(avgRet.toFixed(2)),
    };
  });

  const longList = closedTrades.filter((t) => t.side === 'LONG');
  const shortList = closedTrades.filter((t) => t.side === 'SHORT');
  const longWinRatePct =
    longList.length > 0
      ? Number(((longList.filter((t) => t.netPnlUsd > 0).length / longList.length) * 100).toFixed(1))
      : 0;
  const shortWinRatePct =
    shortList.length > 0
      ? Number(((shortList.filter((t) => t.netPnlUsd > 0).length / shortList.length) * 100).toFixed(1))
      : 0;

  const avgBarsHeld =
    closedTrades.length > 0
      ? Number((closedTrades.reduce((s, t) => s + t.barsHeld, 0) / closedTrades.length).toFixed(1))
      : 0;

  // Annualized Sharpe, Sortino (downside deviation), and Calmar ratios from equity curve
  let sharpeRatio: number | null = null;
  let sortinoRatio: number | null = null;
  if (equityCurve.length >= 10) {
    const returns: number[] = [];
    for (let i = 1; i < equityCurve.length; i++) {
      const prev = equityCurve[i - 1].equityUsd;
      if (prev > 0) returns.push((equityCurve[i].equityUsd - prev) / prev);
    }
    if (returns.length >= 5) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
      const std = Math.sqrt(variance);
      if (std > 1e-8) {
        sharpeRatio = Number(((mean / std) * Math.sqrt(barsPerYear)).toFixed(2));
      }
      const downsideSquares = returns
        .filter((r) => r < 0)
        .reduce((acc, r) => acc + r * r, 0);
      const downsideDev = Math.sqrt(downsideSquares / returns.length);
      if (downsideDev > 1e-8) {
        sortinoRatio = Number(((mean / downsideDev) * Math.sqrt(barsPerYear)).toFixed(2));
      }
    }
  }
  const periodYears = Math.max(1 / 365, (equityCurve.length * hoursPerBar) / (365 * 24));
  const annualizedReturnPct = totalReturnPct / periodYears;
  const calmarRatio =
    maxDrawdownPct > 0.05 ? Number((annualizedReturnPct / maxDrawdownPct).toFixed(2)) : null;

  // Downsample curve cleanly if > 160 points
  const step = Math.max(1, Math.ceil(equityCurve.length / 160));
  const sampledCurve = equityCurve.filter((_, i) => i % step === 0 || i === equityCurve.length - 1);

  return {
    id: `bt-${crypto.randomBytes(4).toString('hex')}`,
    createdAt: Date.now(),
    strategyMode,
    assets: dataByAsset.map((d) => d.asset),
    timeframe,
    lookbackBars,
    dateRangeStart: timestamps.length > 0 ? timestamps[Math.min(warmupBars, timestamps.length - 1)] : null,
    dateRangeEnd: timestamps.length > 0 ? timestamps[timestamps.length - 1] : null,
    initialCapitalUsd,
    finalEquityUsd,
    totalReturnUsd,
    totalReturnPct: Number(totalReturnPct.toFixed(2)),
    benchmarkReturnPct,
    winRatePct,
    totalTrades: closedTrades.length,
    winningTrades: winningTrades.length,
    losingTrades: losingTrades.length,
    longTrades: longList.length,
    longWinRatePct,
    shortTrades: shortList.length,
    shortWinRatePct,
    profitFactor,
    expectancyUsd,
    avgWinUsd,
    avgLossUsd,
    payoffRatio,
    maxConsecutiveWins,
    maxConsecutiveLosses,
    maxDrawdownPct: Number(maxDrawdownPct.toFixed(2)),
    sharpeRatio,
    sortinoRatio,
    calmarRatio,
    avgAnnualizedVolPct: globalVolCount > 0 ? Number((globalVolSum / globalVolCount).toFixed(1)) : 0,
    peakAnnualizedVolPct: Number(peakAnnualizedVolPct.toFixed(1)),
    totalFundingPaidUsd: Number(totalFundingPaidUsd.toFixed(2)),
    totalFeesUsd: Number(capital.totalFeesPaidUsd.toFixed(2)),
    avgBarsHeld,
    signalsEvaluated,
    signalsRejected,
    aiFilteredSignals,
    rejectionBreakdown,
    volatilityBreakdown,
    assetSummaries,
    equityCurve: sampledCurve,
    trades: closedTrades.slice(-120).reverse(),
    riskConfigUsed: {
      defaultLeverage: risk.defaultLeverage,
      maxLeverageCap: risk.maxLeverageCap,
      experimentalX250Enabled: risk.experimentalX250Enabled,
      maxAccountDrawdownPct: risk.maxAccountDrawdownPct,
      maxDailyLossPct: risk.maxDailyLossPct,
      maxPositionExposurePct: risk.maxPositionExposurePct,
      maxConsecutiveLosses: risk.maxConsecutiveLosses,
      minConfidenceScore: risk.minConfidenceScore,
      reinvestRealizedProfitPct: risk.reinvestRealizedProfitPct,
    },
  };
}

async function generateAiBacktestReview(
  result: Omit<BacktestRunResult, 'aiReview'>,
  includeAiReview: boolean
): Promise<BacktestAIReview> {
  const deterministicSummary: BacktestAIReview = {
    engineSource: 'DETERMINISTIC_ONLY',
    model: null,
    error: null,
    summary:
      result.totalTrades === 0
        ? 'No trades met all signal and deterministic risk gates across the sampled historical window.'
        : `Simulated ${result.totalTrades} trades across ${result.assets.join(', ')} (${result.timeframe}): ${result.winRatePct}% win rate, ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return (vs ${result.benchmarkReturnPct >= 0 ? '+' : ''}${result.benchmarkReturnPct}% buy-and-hold), ${result.maxDrawdownPct}% max drawdown.`,
    strengths: [
      result.maxDrawdownPct <= result.riskConfigUsed.maxAccountDrawdownPct
        ? `Max drawdown (${result.maxDrawdownPct}%) remained inside the ${result.riskConfigUsed.maxAccountDrawdownPct}% risk cap.`
        : `Drawdown cap intervened to prevent deeper loss beyond ${result.riskConfigUsed.maxAccountDrawdownPct}%.`,
      result.signalsRejected > 0
        ? `Deterministic risk engine filtered out ${result.signalsRejected} of ${result.signalsEvaluated} candidate signals.`
        : 'All qualifying signals respected configured risk ceilings.',
    ],
    risks: [
      'Past historical candle performance does not guarantee future perpetuals returns.',
      result.totalFeesUsd > Math.abs(result.totalReturnUsd) * 0.25 && result.totalTrades > 0
        ? `Fees and borrow costs (${result.totalFeesUsd} USD) absorbed a meaningful share of gross results.`
        : 'Slippage spikes during liquidation cascades can exceed baseline 5–8 bps assumptions.',
    ],
    recommendations: [
      result.winRatePct < 45 && result.totalTrades >= 5
        ? 'Consider raising minConfidenceScore or testing the 1h/4h timeframe to filter chop.'
        : 'Compare results across 15m, 1h, and 4h windows before adjusting live paper defaults.',
      'Keep experimental X250 disabled unless stress-tested with strict tight stop-losses.',
    ],
  };

  if (!includeAiReview) return deterministicSummary;

  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return {
      ...deterministicSummary,
      error: 'GEMINI_API_KEY not configured on server; showing deterministic summary only.',
    };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction:
        'You are the quantitative risk reviewer for GODS PERPS AI. Analyze the JSON historical backtest metrics and return an objective, concise review grounded strictly in the provided figures. Never promise future profits or suggest disabling risk limits.',
      input: JSON.stringify({
        assets: result.assets,
        timeframe: result.timeframe,
        lookbackBars: result.lookbackBars,
        totalReturnPct: result.totalReturnPct,
        benchmarkReturnPct: result.benchmarkReturnPct,
        winRatePct: result.winRatePct,
        totalTrades: result.totalTrades,
        longWinRatePct: result.longWinRatePct,
        shortWinRatePct: result.shortWinRatePct,
        profitFactor: result.profitFactor,
        maxDrawdownPct: result.maxDrawdownPct,
        sharpeRatio: result.sharpeRatio,
        totalFeesUsd: result.totalFeesUsd,
        signalsEvaluated: result.signalsEvaluated,
        signalsRejected: result.signalsRejected,
        rejectionBreakdown: result.rejectionBreakdown,
        assetSummaries: result.assetSummaries,
        riskConfigUsed: result.riskConfigUsed,
      }),
      generation_config: { thinking_level: 'low' },
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            strengths: { type: 'array', items: { type: 'string' } },
            risks: { type: 'array', items: { type: 'string' } },
            recommendations: { type: 'array', items: { type: 'string' } },
          },
          required: ['summary', 'strengths', 'risks', 'recommendations'],
        },
      },
    });
    const raw = interaction.output_text?.trim();
    if (!raw) throw new Error('Gemini returned empty review');
    const parsed = JSON.parse(raw) as {
      summary: string;
      strengths: string[];
      risks: string[];
      recommendations: string[];
    };
    return {
      engineSource: 'HYBRID_GEMINI',
      model: 'gemini-helium',
      error: null,
      summary: parsed.summary || deterministicSummary.summary,
      strengths: Array.isArray(parsed.strengths) ? parsed.strengths.slice(0, 4) : deterministicSummary.strengths,
      risks: Array.isArray(parsed.risks) ? parsed.risks.slice(0, 4) : deterministicSummary.risks,
      recommendations: Array.isArray(parsed.recommendations)
        ? parsed.recommendations.slice(0, 4)
        : deterministicSummary.recommendations,
    };
  } catch (err) {
    return {
      ...deterministicSummary,
      error: err instanceof Error ? err.message : 'Gemini review request failed',
    };
  }
}

async function loadHistoricalDataset(params: BacktestParams): Promise<
  Array<{
    asset: AssetSymbol;
    candles: Candle[];
    source: string;
    fundingRates: FundingRatePoint[];
    fundingSource: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY';
  }>
> {
  const dataByAsset: Array<{
    asset: AssetSymbol;
    candles: Candle[];
    source: string;
    fundingRates: FundingRatePoint[];
    fundingSource: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY';
  }> = [];

  for (const asset of params.assets) {
    const pre = params.preloadedCandles?.[asset];
    const fetched = pre
      ? pre
      : await fetchHistoricalCandles(asset, params.timeframe, params.lookbackBars);

    const preFunding = params.preloadedFunding?.[asset];
    let fundingRates: FundingRatePoint[] = [];
    let fundingSource: 'LIVE_BINANCE_FUNDING' | 'MODELED_FROM_VOLATILITY' = 'MODELED_FROM_VOLATILITY';
    if (preFunding) {
      fundingRates = preFunding.rates;
      fundingSource = preFunding.source;
    } else if (!pre && fetched.candles.length > 0) {
      const fr = await fetchHistoricalFundingRates(
        asset,
        fetched.candles[0].timestamp,
        fetched.candles[fetched.candles.length - 1].timestamp
      );
      fundingRates = fr.rates;
      fundingSource = fr.source;
    }

    dataByAsset.push({ asset, candles: fetched.candles, source: fetched.source, fundingRates, fundingSource });
  }

  return dataByAsset;
}

export async function runHistoricalBacktest(
  params: BacktestParams
): Promise<BacktestRunResult> {
  const dataByAsset = await loadHistoricalDataset(params);
  const core = simulateBacktestFromCandles(params, dataByAsset);
  const aiReview = await generateAiBacktestReview(core, Boolean(params.includeAiReview));
  return { ...core, aiReview };
}

/**
 * Runs Deterministic and Hybrid AI strategy simulations over the exact same
 * historical SOL/BTC/ETH price, funding, and volatility series for direct comparison.
 */
export async function runBacktestComparison(
  params: Omit<BacktestParams, 'strategyMode'>
): Promise<BacktestComparisonResult> {
  const dataByAsset = await loadHistoricalDataset(params);
  const detCore = simulateBacktestFromCandles({ ...params, strategyMode: 'DETERMINISTIC' }, dataByAsset);
  const hybridCore = simulateBacktestFromCandles({ ...params, strategyMode: 'HYBRID_AI' }, dataByAsset);
  const [detReview, hybridReview] = await Promise.all([
    generateAiBacktestReview(detCore, false),
    generateAiBacktestReview(hybridCore, Boolean(params.includeAiReview)),
  ]);
  const deterministic: BacktestRunResult = { ...detCore, aiReview: detReview };
  const hybridAi: BacktestRunResult = { ...hybridCore, aiReview: hybridReview };
  return {
    createdAt: Date.now(),
    assets: hybridAi.assets,
    timeframe: hybridAi.timeframe,
    lookbackBars: hybridAi.lookbackBars,
    deterministic,
    hybridAi,
    deltas: {
      returnPctDelta: Number((hybridAi.totalReturnPct - deterministic.totalReturnPct).toFixed(2)),
      winRatePctDelta: Number((hybridAi.winRatePct - deterministic.winRatePct).toFixed(1)),
      maxDrawdownPctDelta: Number((hybridAi.maxDrawdownPct - deterministic.maxDrawdownPct).toFixed(2)),
      sharpeDelta:
        hybridAi.sharpeRatio !== null && deterministic.sharpeRatio !== null
          ? Number((hybridAi.sharpeRatio - deterministic.sharpeRatio).toFixed(2))
          : null,
      tradesDelta: hybridAi.totalTrades - deterministic.totalTrades,
    },
  };
}
