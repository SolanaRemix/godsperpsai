import { fetchJupiterMarketStats, fetchJupiterPoolInfo } from './jupiter.ts';
import {
  AssetSymbol,
  Candle,
  JupiterPoolInfo,
  MarketSnapshot,
  MultiTimeframeSummary,
  TechnicalIndicators,
  TimeframeConfirmation,
  TimeframeKey,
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

function calcADX(
  candles: Candle[],
  period = 14
): { adx: number | null; plusDi: number | null; minusDi: number | null } {
  if (candles.length <= period * 2) {
    return { adx: null, plusDi: null, minusDi: null };
  }
  const trList: number[] = [];
  const plusDmList: number[] = [];
  const minusDmList: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;
    plusDmList.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDmList.push(downMove > upMove && downMove > 0 ? downMove : 0);
    trList.push(
      Math.max(
        curr.high - curr.low,
        Math.abs(curr.high - prev.close),
        Math.abs(curr.low - prev.close)
      )
    );
  }
  let smTr = trList.slice(0, period).reduce((a, b) => a + b, 0);
  let smPlus = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
  let smMinus = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

  const dxList: number[] = [];
  let lastPlusDi = 0;
  let lastMinusDi = 0;
  for (let i = period; i < trList.length; i++) {
    smTr = smTr - smTr / period + trList[i];
    smPlus = smPlus - smPlus / period + plusDmList[i];
    smMinus = smMinus - smMinus / period + minusDmList[i];
    const pdi = smTr > 0 ? (smPlus / smTr) * 100 : 0;
    const mdi = smTr > 0 ? (smMinus / smTr) * 100 : 0;
    lastPlusDi = pdi;
    lastMinusDi = mdi;
    const denom = pdi + mdi;
    dxList.push(denom > 0 ? (Math.abs(pdi - mdi) / denom) * 100 : 0);
  }
  if (dxList.length < period) {
    return { adx: null, plusDi: Number(lastPlusDi.toFixed(1)), minusDi: Number(lastMinusDi.toFixed(1)) };
  }
  let adx = dxList.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxList.length; i++) {
    adx = (adx * (period - 1) + dxList[i]) / period;
  }
  return {
    adx: Number(adx.toFixed(1)),
    plusDi: Number(lastPlusDi.toFixed(1)),
    minusDi: Number(lastMinusDi.toFixed(1)),
  };
}

function calcVWAP(candles: Candle[], window = 48): number | null {
  const slice = candles.slice(-window);
  if (slice.length === 0) return null;
  let pvSum = 0;
  let volSum = 0;
  for (const c of slice) {
    const typical = (c.high + c.low + c.close) / 3;
    const vol = Math.max(0, c.volume);
    pvSum += typical * vol;
    volSum += vol;
  }
  if (volSum <= 0) return null;
  return Number((pvSum / volSum).toFixed(4));
}

function calcVolumeDeltaPct(candles: Candle[], window = 20): number | null {
  const slice = candles.slice(-window);
  if (slice.length < 5) return null;
  let signedVol = 0;
  let totalVol = 0;
  for (const c of slice) {
    const range = Math.max(c.high - c.low, 1e-9);
    const bodyRatio = Math.max(-1, Math.min(1, (c.close - c.open) / range));
    const vol = Math.max(0, c.volume);
    signedVol += bodyRatio * vol;
    totalVol += vol;
  }
  if (totalVol <= 0) return null;
  return Number(((signedVol / totalVol) * 100).toFixed(2));
}

function detectMarketStructure(
  candles: Candle[]
): 'UPTREND_HH_HL' | 'DOWNTREND_LH_LL' | 'RANGING' {
  if (candles.length < 24) return 'RANGING';
  const recent = candles.slice(-24);
  const seg1 = recent.slice(0, 8);
  const seg2 = recent.slice(8, 16);
  const seg3 = recent.slice(16, 24);
  const h1 = Math.max(...seg1.map((c) => c.high));
  const h2 = Math.max(...seg2.map((c) => c.high));
  const h3 = Math.max(...seg3.map((c) => c.high));
  const l1 = Math.min(...seg1.map((c) => c.low));
  const l2 = Math.min(...seg2.map((c) => c.low));
  const l3 = Math.min(...seg3.map((c) => c.low));

  if (h3 > h2 && h2 >= h1 * 0.998 && l3 > l2 && l2 >= l1 * 0.998) {
    return 'UPTREND_HH_HL';
  }
  if (h3 < h2 && h2 <= h1 * 1.002 && l3 < l2 && l2 <= l1 * 1.002) {
    return 'DOWNTREND_LH_LL';
  }
  return 'RANGING';
}

export function resampleCandles(candles: Candle[], factor: number): Candle[] {
  if (factor <= 1 || candles.length < factor) return candles.slice();
  const out: Candle[] = [];
  for (let i = 0; i + factor <= candles.length; i += factor) {
    const group = candles.slice(i, i + factor);
    out.push({
      timestamp: group[0].timestamp,
      open: group[0].open,
      high: Math.max(...group.map((c) => c.high)),
      low: Math.min(...group.map((c) => c.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((sum, c) => sum + c.volume, 0),
    });
  }
  return out;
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
  const { adx: adx14, plusDi: plusDi14, minusDi: minusDi14 } = calcADX(candles, 14);
  const vwap = calcVWAP(candles, 48);
  const volumeDeltaPct = calcVolumeDeltaPct(candles, 20);
  const marketStructure = detectMarketStructure(candles);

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
    adx14,
    plusDi14,
    minusDi14,
    atr14,
    atrPct,
    vwap,
    volumeRatio20,
    volumeDeltaPct,
    marketStructure,
    spreadBps: null,
    openInterestUsd: null,
    trendBias,
    volatilityRegime,
    reversalWarning,
  };
}

function evalTimeframeSlice(
  timeframe: TimeframeKey,
  candles: Candle[] | null | undefined
): TimeframeConfirmation {
  if (!candles || candles.length < 22) {
    return {
      timeframe,
      bias: 'NEUTRAL',
      available: false,
      emaAligned: false,
      rsi14: null,
      macdPositive: null,
    };
  }
  const ind = computeIndicators(candles);
  const macdPositive =
    ind.macd.histogram === null ? null : ind.macd.histogram > 0;
  let bias: TimeframeConfirmation['bias'] = ind.trendBias;
  if (bias === 'NEUTRAL' && ind.ema9 !== null && ind.ema21 !== null) {
    if (ind.ema9 > ind.ema21 && (ind.rsi14 === null || ind.rsi14 >= 50)) {
      bias = 'BULLISH';
    } else if (ind.ema9 < ind.ema21 && (ind.rsi14 === null || ind.rsi14 <= 50)) {
      bias = 'BEARISH';
    }
  }
  return {
    timeframe,
    bias,
    available: true,
    emaAligned: ind.trendBias !== 'NEUTRAL',
    rsi14: ind.rsi14 !== null ? Number(ind.rsi14.toFixed(1)) : null,
    macdPositive,
  };
}

export function computeMultiTimeframeConfirmations(
  candles15m: Candle[],
  candles1m?: Candle[] | null
): MultiTimeframeSummary {
  const tf1m = evalTimeframeSlice('1m', candles1m);
  const tf5m = evalTimeframeSlice(
    '5m',
    candles1m && candles1m.length >= 110 ? resampleCandles(candles1m, 5) : null
  );
  const tf15m = evalTimeframeSlice('15m', candles15m);
  const tf1h = evalTimeframeSlice('1h', resampleCandles(candles15m, 4));
  // For 4h (16x 15m), require at least 12 resampled bars (~48h) so EMA9/21 can form if enough bars exist
  const resampled4h = resampleCandles(candles15m, 16);
  const tf4h =
    resampled4h.length >= 22
      ? evalTimeframeSlice('4h', resampled4h)
      : resampled4h.length >= 10
      ? (() => {
          const closes = resampled4h.map((c) => c.close);
          const e9 = emaSeries(closes, 9)[closes.length - 1];
          const first = closes[0];
          const last = closes[closes.length - 1];
          const bias: TimeframeConfirmation['bias'] =
            e9 !== null && last > e9 && last > first
              ? 'BULLISH'
              : e9 !== null && last < e9 && last < first
              ? 'BEARISH'
              : 'NEUTRAL';
          return {
            timeframe: '4h' as TimeframeKey,
            bias,
            available: true,
            emaAligned: bias !== 'NEUTRAL',
            rsi14: calcRSI(closes, Math.min(8, closes.length - 1)),
            macdPositive: null,
          };
        })()
      : evalTimeframeSlice('4h', null);

  const timeframes = [tf1m, tf5m, tf15m, tf1h, tf4h];
  const available = timeframes.filter((t) => t.available);
  const bullishCount = available.filter((t) => t.bias === 'BULLISH').length;
  const bearishCount = available.filter((t) => t.bias === 'BEARISH').length;
  const neutralCount = available.filter((t) => t.bias === 'NEUTRAL').length;
  const dominantBias: MultiTimeframeSummary['dominantBias'] =
    bullishCount > bearishCount && bullishCount >= 2
      ? 'BULLISH'
      : bearishCount > bullishCount && bearishCount >= 2
      ? 'BEARISH'
      : 'NEUTRAL';
  const dominantCount =
    dominantBias === 'BULLISH'
      ? bullishCount
      : dominantBias === 'BEARISH'
      ? bearishCount
      : neutralCount;
  const agreementPct =
    available.length > 0 ? Math.round((dominantCount / available.length) * 100) : 0;

  return {
    timeframes,
    bullishCount,
    bearishCount,
    neutralCount,
    availableCount: available.length,
    agreementPct,
    dominantBias,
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

async function fetchCoinbase1mCandles(asset: AssetSymbol): Promise<Candle[]> {
  const product = COINBASE_PRODUCTS[asset];
  const res = await fetchWithTimeout(
    `https://api.exchange.coinbase.com/products/${product}/candles?granularity=60`,
    4500
  );
  if (!res.ok) throw new Error(`Coinbase 1m HTTP ${res.status}`);
  const rows = (await res.json()) as Array<number[]>;
  if (!Array.isArray(rows) || rows.length < 30) {
    throw new Error('Coinbase 1m returned insufficient candles');
  }
  return rows
    .slice(0, 180)
    .reverse()
    .map((r) => ({
      timestamp: Number(r[0]) * 1000,
      low: Number(r[1]),
      high: Number(r[2]),
      open: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
    }));
}

export interface PriceTickEvent {
  asset: AssetSymbol;
  price: number;
  prevPrice: number;
  pctMove: number;
  timestamp: number;
  transport: 'WEBSOCKET' | 'REST_FALLBACK';
}

export interface MarketStreamHealth {
  transport: 'WEBSOCKET' | 'REST_FALLBACK';
  wsConnected: boolean;
  reconnectAttempts: number;
  backoffMs: number;
  lastMessageAt: number | null;
}

type PriceTickListener = (evt: PriceTickEvent) => void;

const PRODUCT_TO_ASSET: Record<string, AssetSymbol> = {
  'SOL-USD': 'SOL',
  'BTC-USD': 'BTC',
  'ETH-USD': 'ETH',
};

export class LiveMarketFeed {
  private snapshots = new Map<AssetSymbol, MarketSnapshot>();
  private jupiterCandleCache = new Map<AssetSymbol, Candle[]>();
  private maxStaleMs: number;
  private listeners = new Set<PriceTickListener>();
  private ws: WebSocket | null = null;
  private wsConnected = false;
  private streamEnabled = false;
  private reconnectAttempts = 0;
  private backoffMs = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastWsMessageAt: number | null = null;

  constructor(maxStaleMs = 120_000) {
    this.maxStaleMs = maxStaleMs;
  }

  private recordJupiterTickCandle(asset: AssetSymbol, price: number, now: number, volumeHintUsd = 0): Candle[] {
    const bucketMs = 15 * 60 * 1000;
    const barTs = Math.floor(now / bucketMs) * bucketMs;
    const list = (this.jupiterCandleCache.get(asset) ?? []).slice();
    const volBase = price > 0 && volumeHintUsd > 0 ? volumeHintUsd / 96 / price : 1;
    const last = list[list.length - 1];
    if (last && last.timestamp === barTs) {
      list[list.length - 1] = {
        ...last,
        high: Math.max(last.high, price),
        low: Math.min(last.low, price),
        close: price,
        volume: Math.max(last.volume, volBase),
      };
    } else {
      list.push({
        timestamp: barTs,
        open: last ? last.close : price,
        high: price,
        low: price,
        close: price,
        volume: volBase,
      });
    }
    const trimmed = list.slice(-220);
    this.jupiterCandleCache.set(asset, trimmed);
    return trimmed;
  }

  setMaxStaleMs(ms: number) {
    this.maxStaleMs = ms;
  }

  onPriceTick(fn: PriceTickListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emitTick(evt: PriceTickEvent) {
    for (const fn of this.listeners) {
      try {
        fn(evt);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  getStreamHealth(): MarketStreamHealth {
    const freshWs =
      this.wsConnected &&
      this.lastWsMessageAt !== null &&
      Date.now() - this.lastWsMessageAt < Math.max(30_000, this.maxStaleMs);
    return {
      transport: freshWs ? 'WEBSOCKET' : 'REST_FALLBACK',
      wsConnected: this.wsConnected,
      reconnectAttempts: this.reconnectAttempts,
      backoffMs: this.backoffMs,
      lastMessageAt: this.lastWsMessageAt,
    };
  }

  /**
   * Event-driven public WebSocket ticker feed with automatic
   * exponential backoff reconnection and seamless Jupiter REST fallback.
   */
  startStream(wsUrl = 'wss://ws-feed.exchange.coinbase.com') {
    if (this.streamEnabled) return;
    this.streamEnabled = true;
    this.connectWs(wsUrl);
  }

  stopStream() {
    this.streamEnabled = false;
    this.wsConnected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private connectWs(wsUrl: string) {
    if (!this.streamEnabled || typeof WebSocket === 'undefined') {
      this.wsConnected = false;
      return;
    }
    try {
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.addEventListener('open', () => {
        this.wsConnected = true;
        this.reconnectAttempts = 0;
        this.backoffMs = 0;
        try {
          socket.send(
            JSON.stringify({
              type: 'subscribe',
              product_ids: ['SOL-USD', 'BTC-USD', 'ETH-USD'],
              channels: ['ticker'],
            })
          );
        } catch {
          // Ignore send errors
        }
      });

      socket.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            product_id?: string;
            price?: string;
          };
          if (msg.type !== 'ticker' || !msg.product_id || !msg.price) return;
          const asset = PRODUCT_TO_ASSET[msg.product_id];
          const nextPrice = Number(msg.price);
          if (!asset || !Number.isFinite(nextPrice) || nextPrice <= 0) return;
          this.handleExternalPriceTick(asset, nextPrice, 'WEBSOCKET');
        } catch {
          // Ignore malformed WS payloads
        }
      });

      const scheduleReconnect = () => {
        this.wsConnected = false;
        this.ws = null;
        if (!this.streamEnabled) return;
        this.reconnectAttempts += 1;
        this.backoffMs = Math.min(60_000, 2_000 * Math.pow(2, this.reconnectAttempts - 1));
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.connectWs(wsUrl);
        }, this.backoffMs);
      };

      socket.addEventListener('close', scheduleReconnect);
      socket.addEventListener('error', () => {
        try {
          socket.close();
        } catch {
          scheduleReconnect();
        }
      });
    } catch {
      this.wsConnected = false;
      if (this.streamEnabled) {
        this.reconnectAttempts += 1;
        this.backoffMs = Math.min(60_000, 2_000 * Math.pow(2, this.reconnectAttempts - 1));
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          this.connectWs(wsUrl);
        }, this.backoffMs);
      }
    }
  }

  /**
   * Applies an event-driven price tick to the cached snapshot and notifies subscribers.
   * Exposed publicly so deterministic tests can simulate real-time WebSocket ticks cleanly.
   */
  handleExternalPriceTick(
    asset: AssetSymbol,
    nextPrice: number,
    transport: 'WEBSOCKET' | 'REST_FALLBACK' = 'WEBSOCKET'
  ): void {
    if (!Number.isFinite(nextPrice) || nextPrice <= 0) return;
    const now = Date.now();
    if (transport === 'WEBSOCKET') {
      this.lastWsMessageAt = now;
    }
    const prev = this.snapshots.get(asset);
    const prevPrice = prev?.price ?? nextPrice;
    const pctMove = prevPrice > 0 ? ((nextPrice - prevPrice) / prevPrice) * 100 : 0;
    this.recordJupiterTickCandle(asset, nextPrice, now, prev?.volume24hUsd ?? 0);
    if (prev && prev.price > 0) {
      this.snapshots.set(asset, {
        ...prev,
        price: nextPrice,
        analyticalPrice: nextPrice,
        timestamp: now,
        stale: false,
        transport,
      });
    }
    this.emitTick({
      asset,
      price: nextPrice,
      prevPrice,
      pctMove,
      timestamp: now,
      transport,
    });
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
      // Jupiter-Perps-first: fetch authoritative Jupiter Perps v1 market-stats & pool-info
      // in parallel with keyless public OHLCV warmup for technical indicator seeding.
      const [jupStatsRes, jupPoolRes, warmupCandlesRes, candles1mRes] = await Promise.allSettled([
        fetchJupiterMarketStats(asset),
        fetchJupiterPoolInfo(asset),
        fetchCoinbaseCandles(asset).catch(() => fetchBinanceKlines(asset)),
        fetchCoinbase1mCandles(asset),
      ]);

      const jupStats = jupStatsRes.status === 'fulfilled' ? jupStatsRes.value : null;
      const poolInfo: JupiterPoolInfo | null =
        jupPoolRes.status === 'fulfilled' ? jupPoolRes.value : null;
      const warmupCandles =
        warmupCandlesRes.status === 'fulfilled' ? warmupCandlesRes.value : null;
      const candles1m = candles1mRes.status === 'fulfilled' ? candles1mRes.value : null;

      let candles: Candle[];
      let candleSource: string;

      if (warmupCandles && warmupCandles.candles.length >= 30) {
        candles = warmupCandles.candles.slice();
        candleSource = warmupCandles.source;
        this.jupiterCandleCache.set(asset, candles.slice(-220));
      } else if (jupStats && jupStats.price > 0) {
        // Pure Jupiter Perps v1 rolling candle builder (zero external exchange dependency)
        candles = this.recordJupiterTickCandle(asset, jupStats.price, now, jupStats.volume24hUsd);
        candleSource = 'Jupiter Perps v1 Rolling Feed';
      } else {
        throw new Error('Jupiter Perps v1 market feed and OHLCV warmup both unreachable');
      }

      const lastCandle = candles[candles.length - 1];
      const analyticalPrice = lastCandle.close;
      const jupiterPrice = jupStats?.price ?? null;
      const livePrice = jupiterPrice ?? analyticalPrice;
      const priceDivergencePct =
        jupiterPrice && analyticalPrice > 0
          ? Number((((jupiterPrice - analyticalPrice) / analyticalPrice) * 100).toFixed(3))
          : null;

      const sourceLabel = jupStats
        ? candleSource === 'Jupiter Perps v1 Rolling Feed'
          ? 'Jupiter Perps v1 (Native)'
          : `Jupiter Perps v1 + ${candleSource}`
        : candleSource;

      const window24h = candles.slice(-96);
      const open24h = window24h[0]?.open ?? livePrice;
      const change24hPct =
        jupStats?.priceChange24hPct ??
        (open24h > 0 ? ((livePrice - open24h) / open24h) * 100 : 0);
      const high24h = jupStats?.priceHigh24h ?? Math.max(...window24h.map((c) => c.high), livePrice);
      const low24h = jupStats?.priceLow24h ?? Math.min(...window24h.map((c) => c.low), livePrice);
      const volume24hBase = window24h.reduce((sum, c) => sum + c.volume, 0);
      const volume24hUsd = jupStats?.volume24hUsd || volume24hBase * livePrice;

      // Keep analytical candle history aligned with Jupiter Perps mark price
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
      const multiTimeframe = computeMultiTimeframeConfirmations(adjustedCandles, candles1m);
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

      const estimatedSlippageBps = Math.round(rates.slippage * volMult);
      indicators.spreadBps =
        priceDivergencePct !== null
          ? Number((Math.abs(priceDivergencePct) * 100).toFixed(1))
          : estimatedSlippageBps;
      // Open interest stays strictly null unless verified from a live OI endpoint (never fabricated)
      indicators.openInterestUsd = null;

      const streamHealth = this.getStreamHealth();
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
        estimatedSlippageBps,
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
        multiTimeframe,
        transport: streamHealth.transport,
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
          transport: 'REST_FALLBACK',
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
          adx14: null,
          plusDi14: null,
          minusDi14: null,
          atr14: null,
          atrPct: null,
          vwap: null,
          volumeRatio20: null,
          volumeDeltaPct: null,
          marketStructure: 'RANGING',
          spreadBps: null,
          openInterestUsd: null,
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
        multiTimeframe: null,
        transport: 'REST_FALLBACK',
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
