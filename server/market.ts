import { fetchJupiterMarketStats, fetchJupiterPoolInfo } from './jupiter.ts';
import { AssetSymbol, Candle, JupiterPoolInfo, MarketSnapshot, TechnicalIndicators } from './types.ts';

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

// Fallback hourly borrow/funding estimates (bps/hr) ONLY used when Jupiter /v1/pool-info is temporarily unreachable
const BASELINE_RATES_BPS: Record<AssetSymbol, { borrow: number; funding: number; slippage: number }> = {
  SOL: { borrow: 0.72, funding: 0.48, slippage: 8 },
  BTC: { borrow: 0.45, funding: 0.35, slippage: 5 },
  ETH: { borrow: 0.55, funding: 0.40, slippage: 6 },
};

function emaSeries(values: number[], period: number): Array<number | null> {
  const result: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period) return result;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let ema = sum / period;
  result[period - 1] = ema;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }
  return result;
}

function calcRSI(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calcATR(candles: Candle[], period = 14): number | null {
  if (candles.length <= period) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    );
    trs.push(tr);
  }
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

export function computeIndicators(candles: Candle[]): TechnicalIndicators {
  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);
  const lastClose = closes[closes.length - 1] ?? 0;

  const ema9Arr = emaSeries(closes, 9);
  const ema21Arr = emaSeries(closes, 21);
  const ema50Arr = emaSeries(closes, 50);
  const ema200Arr = emaSeries(closes, 200);

  const ema9 = ema9Arr[ema9Arr.length - 1] ?? null;
  const ema21 = ema21Arr[ema21Arr.length - 1] ?? null;
  const ema50 = ema50Arr[ema50Arr.length - 1] ?? null;
  const ema200 = ema200Arr[ema200Arr.length - 1] ?? null;

  const ema12Arr = emaSeries(closes, 12);
  const ema26Arr = emaSeries(closes, 26);
  const macdSeries: number[] = [];
  for (let i = 0; i < closes.length; i++) {
    if (ema12Arr[i] !== null && ema26Arr[i] !== null) {
      macdSeries.push((ema12Arr[i] as number) - (ema26Arr[i] as number));
    }
  }
  const macdSignalArr = emaSeries(macdSeries, 9);
  const macdLine = macdSeries.length > 0 ? macdSeries[macdSeries.length - 1] : null;
  const macdSignal =
    macdSignalArr.length > 0 ? macdSignalArr[macdSignalArr.length - 1] : null;
  const macdHistogram =
    macdLine !== null && macdSignal !== null ? macdLine - macdSignal : null;

  const rsi14 = calcRSI(closes, 14);
  const atr14 = calcATR(candles, 14);
  const atrPct = atr14 !== null && lastClose > 0 ? (atr14 / lastClose) * 100 : null;

  let volumeRatio20: number | null = null;
  if (volumes.length >= 21) {
    const avgVol =
      volumes.slice(volumes.length - 21, volumes.length - 1).reduce((a, b) => a + b, 0) / 20;
    if (avgVol > 0) volumeRatio20 = volumes[volumes.length - 1] / avgVol;
  }

  let trendBias: TechnicalIndicators['trendBias'] = 'NEUTRAL';
  if (ema9 !== null && ema21 !== null) {
    const aboveSlow = ema50 === null || ema21 >= ema50;
    const belowSlow = ema50 === null || ema21 <= ema50;
    if (ema9 > ema21 && aboveSlow) trendBias = 'BULLISH';
    else if (ema9 < ema21 && belowSlow) trendBias = 'BEARISH';
  }

  let volatilityRegime: TechnicalIndicators['volatilityRegime'] = 'NORMAL';
  if (atrPct !== null) {
    if (atrPct < 0.35) volatilityRegime = 'LOW';
    else if (atrPct < 1.1) volatilityRegime = 'NORMAL';
    else if (atrPct < 2.2) volatilityRegime = 'ELEVATED';
    else volatilityRegime = 'EXTREME';
  }

  const prevHist =
    macdSeries.length >= 2 && macdSignalArr.length >= 2 && macdSignalArr[macdSignalArr.length - 2] !== null
      ? macdSeries[macdSeries.length - 2] - (macdSignalArr[macdSignalArr.length - 2] as number)
      : null;
  const histFlip =
    prevHist !== null &&
    macdHistogram !== null &&
    ((prevHist > 0 && macdHistogram < 0) || (prevHist < 0 && macdHistogram > 0));
  const rsiExtreme = rsi14 !== null && (rsi14 >= 72 || rsi14 <= 28);
  const reversalWarning = Boolean(histFlip || rsiExtreme);

  return {
    ema9,
    ema21,
    ema50,
    ema200,
    rsi14,
    macd: {
      line: macdLine,
      signal: macdSignal,
      histogram: macdHistogram,
    },
    atr14,
    atrPct,
    volumeRatio20,
    trendBias,
    volatilityRegime,
    reversalWarning,
  };
}

async function fetchWithTimeout(url: string, timeoutMs = 6000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'GODS-PERPS-AI/1.0',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBinanceKlines(asset: AssetSymbol): Promise<{
  candles: Candle[];
  source: string;
}> {
  const symbol = BINANCE_SYMBOLS[asset];
  const res = await fetchWithTimeout(
    `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=15m&limit=220`
  );
  if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
  const rows = (await res.json()) as Array<Array<string | number>>;
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error('Binance returned insufficient candles');
  }
  const candles: Candle[] = rows.map((r) => ({
    timestamp: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
  }));
  return { candles, source: 'Binance Public Klines (15m)' };
}

async function fetchCoinbaseCandles(asset: AssetSymbol): Promise<{
  candles: Candle[];
  source: string;
}> {
  const product = COINBASE_PRODUCTS[asset];
  const res = await fetchWithTimeout(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=900`
  );
  if (!res.ok) throw new Error(`Coinbase HTTP ${res.status}`);
  const rows = (await res.json()) as Array<number[]>;
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error('Coinbase returned insufficient candles');
  }
  const candles: Candle[] = rows
    .slice(0, 220)
    .reverse()
    .map((r) => ({
      timestamp: Number(r[0]) * 1000,
      low: Number(r[1]),
      high: Number(r[2]),
      open: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
  return { candles, source: 'Coinbase Exchange (15m)' };
}

export class LiveMarketFeed {
  private snapshots = new Map<AssetSymbol, MarketSnapshot>();
  private maxStaleMs: number;

  constructor(maxStaleMs = 120_000) {
    this.maxStaleMs = maxStaleMs;
  }

  setMaxStaleMs(ms: number) {
    this.maxStaleMs = ms;
  }

  getSnapshot(asset: AssetSymbol): MarketSnapshot | undefined {
    const snap = this.snapshots.get(asset);
    if (!snap) return undefined;
    return {
      ...snap,
      stale: Date.now() - snap.timestamp > this.maxStaleMs || Boolean(snap.error),
    };
  }

  getAllSnapshots(): MarketSnapshot[] {
    const assets: AssetSymbol[] = ['SOL', 'BTC', 'ETH'];
    return assets
      .map((a) => this.getSnapshot(a))
      .filter((s): s is MarketSnapshot => Boolean(s));
  }

  async refreshAsset(asset: AssetSymbol): Promise<MarketSnapshot> {
    const now = Date.now();
    try {
      let candleData: { candles: Candle[]; source: string };
      try {
        candleData = await fetchCoinbaseCandles(asset);
      } catch {
        candleData = await fetchBinanceKlines(asset);
      }

      // Fetch authoritative Jupiter Perps v1 market-stats and pool-info in parallel
      const [jupStatsRes, jupPoolRes] = await Promise.allSettled([
        fetchJupiterMarketStats(asset),
        fetchJupiterPoolInfo(asset),
      ]);

      const jupStats = jupStatsRes.status === 'fulfilled' ? jupStatsRes.value : null;
      const poolInfo: JupiterPoolInfo | null =
        jupPoolRes.status === 'fulfilled' ? jupPoolRes.value : null;

      const candles = candleData.candles;
      const lastCandle = candles[candles.length - 1];
      const analyticalPrice = lastCandle.close;
      const jupiterPrice = jupStats?.price ?? null;
      const livePrice = jupiterPrice ?? analyticalPrice;
      const priceDivergencePct =
        jupiterPrice && analyticalPrice > 0
          ? Number((((jupiterPrice - analyticalPrice) / analyticalPrice) * 100).toFixed(3))
          : null;

      const sourceLabel = jupStats
        ? `Jupiter Perps v1 + ${candleData.source}`
        : candleData.source;

      const window24h = candles.slice(-96);
      const open24h = window24h[0]?.open ?? livePrice;
      const change24hPct =
        jupStats?.priceChange24hPct ??
        (open24h > 0 ? ((livePrice - open24h) / open24h) * 100 : 0);
      const high24h = jupStats?.priceHigh24h ?? Math.max(...window24h.map((c) => c.high), livePrice);
      const low24h = jupStats?.priceLow24h ?? Math.min(...window24h.map((c) => c.low), livePrice);
      const volume24hBase = window24h.reduce((sum, c) => sum + c.volume, 0);
      const volume24hUsd = jupStats?.volume24hUsd || volume24hBase * livePrice;

      // Keep analytical candle history aligned with exchange candles (avoid distorting RSI/EMA if oracle diverges)
      const adjustedCandles = candles.slice();
      if (jupiterPrice && (priceDivergencePct === null || Math.abs(priceDivergencePct) < 5)) {
        adjustedCandles[adjustedCandles.length - 1] = {
          ...lastCandle,
          close: jupiterPrice,
          high: Math.max(lastCandle.high, jupiterPrice),
          low: Math.min(lastCandle.low, jupiterPrice),
        };
      }

      const indicators = computeIndicators(adjustedCandles);
      const rates = BASELINE_RATES_BPS[asset];
      const volMult =
        indicators.volatilityRegime === 'EXTREME'
          ? 2.4
          : indicators.volatilityRegime === 'ELEVATED'
          ? 1.5
          : 1.0;

      // Prefer live borrow rate from Jupiter /v1/pool-info (percent/hr * 100 = bps/hr)
      const borrowRateHourlyBps = poolInfo
        ? Number((Math.max(poolInfo.longBorrowRatePercentPerHour, poolInfo.shortBorrowRatePercentPerHour) * 100).toFixed(3))
        : rates.borrow;
      const rateSource: MarketSnapshot['rateSource'] = poolInfo
        ? 'JUPITER_POOL_INFO'
        : 'BASELINE_ESTIMATE';

      const minPoolLiquidity = poolInfo
        ? Math.min(poolInfo.longAvailableLiquidityUsd, poolInfo.shortAvailableLiquidityUsd)
        : volume24hUsd;
      const liquidityTier: MarketSnapshot['liquidityTier'] =
        minPoolLiquidity >= 5_000_000
          ? 'DEEP'
          : minPoolLiquidity >= 500_000
          ? 'NORMAL'
          : 'THIN';

      const snapshot: MarketSnapshot = {
        asset,
        price: livePrice,
        change24hPct,
        high24h,
        low24h,
        volume24hUsd,
        source: sourceLabel,
        fundingRateHourlyBps: Number((rates.funding * volMult).toFixed(2)),
        borrowRateHourlyBps,
        liquidityTier,
        estimatedSlippageBps: Math.round(rates.slippage * volMult),
        timestamp: now,
        stale: false,
        error: null,
        indicators,
        candles: adjustedCandles.slice(-120),
        jupiterPrice,
        analyticalPrice,
        priceDivergencePct,
        poolInfo,
        rateSource,
        slippageVerified: Boolean(poolInfo),
      };

      this.snapshots.set(asset, snapshot);
      return snapshot;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Market feed unreachable';
      const prev = this.snapshots.get(asset);
      if (prev) {
        const degraded: MarketSnapshot = {
          ...prev,
          stale: true,
          error: msg,
        };
        this.snapshots.set(asset, degraded);
        return degraded;
      }
      const empty: MarketSnapshot = {
        asset,
        price: 0,
        change24hPct: 0,
        high24h: 0,
        low24h: 0,
        volume24hUsd: 0,
        source: 'UNAVAILABLE',
        fundingRateHourlyBps: BASELINE_RATES_BPS[asset].funding,
        borrowRateHourlyBps: BASELINE_RATES_BPS[asset].borrow,
        liquidityTier: 'THIN',
        estimatedSlippageBps: 999,
        timestamp: 0,
        stale: true,
        error: msg,
        indicators: {
          ema9: null,
          ema21: null,
          ema50: null,
          ema200: null,
          rsi14: null,
          macd: { line: null, signal: null, histogram: null },
          atr14: null,
          atrPct: null,
          volumeRatio20: null,
          trendBias: 'NEUTRAL',
          volatilityRegime: 'NORMAL',
          reversalWarning: false,
        },
        candles: [],
        jupiterPrice: null,
        analyticalPrice: null,
        priceDivergencePct: null,
        poolInfo: null,
        rateSource: 'BASELINE_ESTIMATE',
        slippageVerified: false,
      };
      this.snapshots.set(asset, empty);
      return empty;
    }
  }

  async refreshAll(): Promise<MarketSnapshot[]> {
    const assets: AssetSymbol[] = ['SOL', 'BTC', 'ETH'];
    return Promise.all(assets.map((a) => this.refreshAsset(a)));
  }
}
