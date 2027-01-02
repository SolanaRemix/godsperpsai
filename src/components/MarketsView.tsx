import { useMemo, useState } from 'react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertCircle, Cpu, RefreshCw } from 'lucide-react';
import { api, fmtPrice, fmtTime, fmtUsd } from '../lib/api';
import { AssetSymbol, DashboardState, TradeSide } from '../types';

interface MarketsViewProps {
  state: DashboardState;
  selectedAsset: AssetSymbol;
  onSelectAsset: (asset: AssetSymbol) => void;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

function calcEmaOverlay(closes: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (closes.length < period) return out;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = ema;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

export function MarketsView({
  state,
  selectedAsset,
  onSelectAsset,
  onState,
  onNotify,
}: MarketsViewProps) {
  const [busy, setBusy] = useState(false);
  const [side, setSide] = useState<TradeSide>('LONG');
  const [collateralUsd, setCollateralUsd] = useState('500');
  const [leverage, setLeverage] = useState(String(state.config.risk.defaultLeverage));

  const snap = state.markets.find((m) => m.asset === selectedAsset);
  const latestDecision = state.decisions.find((d) => d.asset === selectedAsset);
  const canOperateTrading = Boolean(state.auth.capabilities?.canOperateTrading);

  const chartData = useMemo(() => {
    if (!snap || snap.candles.length === 0) return [];
    const closes = snap.candles.map((c) => c.close);
    const e9 = calcEmaOverlay(closes, 9);
    const e21 = calcEmaOverlay(closes, 21);
    const e50 = calcEmaOverlay(closes, 50);
    return snap.candles.slice(-80).map((c, idx, arr) => {
      const origIdx = snap.candles.length - arr.length + idx;
      return {
        time: new Date(c.timestamp).toLocaleTimeString('en-US', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
        }),
        price: Number(c.close.toFixed(selectedAsset === 'BTC' ? 1 : 2)),
        ema9: e9[origIdx] ? Number((e9[origIdx] as number).toFixed(2)) : null,
        ema21: e21[origIdx] ? Number((e21[origIdx] as number).toFixed(2)) : null,
        ema50: e50[origIdx] ? Number((e50[origIdx] as number).toFixed(2)) : null,
      };
    });
  }, [snap, selectedAsset]);

  const parsedCollateral = Math.max(0, Number(collateralUsd) || 0);
  const parsedLeverage = Math.max(1.1, Number(leverage) || state.config.risk.defaultLeverage);
  const estNotional = parsedCollateral * parsedLeverage;
  const estLiqPrice =
    snap && snap.price > 0
      ? side === 'LONG'
        ? snap.price * (1 - Math.max(0.001, 1 / parsedLeverage - 0.005))
        : snap.price * (1 + Math.max(0.001, 1 / parsedLeverage - 0.005))
      : 0;

  async function handleAnalyze() {
    setBusy(true);
    try {
      const res = await api.runAnalysis(selectedAsset);
      onState(res.state);
      onNotify(`Analysis updated for ${selectedAsset}.`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Analysis failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitPaperOrder(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.openPaperOrder({
        asset: selectedAsset,
        side,
        collateralUsd: parsedCollateral,
        leverage: parsedLeverage,
      });
      onState(res.state);
      onNotify(
        `Paper ${side} ${selectedAsset} opened ($${estNotional.toFixed(0)} notional).`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Order rejected by risk engine', 'error');
    } finally {
      setBusy(false);
    }
  }

  const maxSliderLev = Math.min(state.config.risk.maxLeverageCap, 5);

  return (
    <div className="space-y-6">
      {/* Asset selector + header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-black/40 border border-white/10 w-fit">
          {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => (
            <button
              key={asset}
              type="button"
              onClick={() => onSelectAsset(asset)}
              className={`min-h-[40px] px-5 rounded-lg text-sm font-medium cursor-pointer transition-colors whitespace-nowrap ${
                selectedAsset === asset
                  ? 'bg-amber-500 text-slate-950 font-semibold'
                  : 'text-slate-300 hover:bg-white/5'
              }`}
            >
              {asset}-PERP
            </button>
          ))}
        </div>

        {canOperateTrading && (
          <button
            type="button"
            disabled={busy}
            onClick={handleAnalyze}
            className="min-h-[42px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer transition-colors whitespace-nowrap"
          >
            {busy ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Cpu className="w-4 h-4" />}
            Analyze {selectedAsset} Now
          </button>
        )}
      </div>

      {/* Main 2-column chart + order ticket */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 items-stretch">
        <div className="xl:col-span-2 glass-panel rounded-2xl p-5 flex flex-col">
          <div className="flex flex-wrap items-baseline justify-between gap-3 pb-4 border-b border-white/10">
            <div>
              <div className="text-2xl font-semibold font-mono-tabular text-white">
                {snap && snap.price > 0 ? fmtPrice(snap.price, selectedAsset) : 'Unavailable'}
              </div>
              <div className="text-xs text-slate-400 mt-0.5">
                {snap?.source ?? 'Connecting…'} · 15m candles
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono-tabular text-slate-300">
              <span>24h H {fmtPrice(snap?.high24h, selectedAsset)}</span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span>24h L {fmtPrice(snap?.low24h, selectedAsset)}</span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span>Funding {snap?.fundingRateHourlyBps ?? 0} bps/h</span>
            </div>
          </div>

          <div className="h-[300px] sm:h-[340px] w-full mt-4">
            {chartData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="priceFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid stroke="rgba(148,163,184,0.08)" vertical={false} />
                  <XAxis
                    dataKey="time"
                    tick={{ fill: '#64748b', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    minTickGap={28}
                  />
                  <YAxis
                    domain={['auto', 'auto']}
                    tick={{ fill: '#64748b', fontSize: 11 }}
                    axisLine={false}
                    tickLine={false}
                    width={64}
                    tickFormatter={(v) => `$${v}`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'rgba(10, 14, 22, 0.96)',
                      borderColor: 'rgba(245, 158, 11, 0.3)',
                      borderRadius: '12px',
                      fontSize: '12px',
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="price"
                    stroke="#f59e0b"
                    strokeWidth={2}
                    fill="url(#priceFill)"
                    name="Price"
                  />
                  <Line type="monotone" dataKey="ema9" stroke="#10b981" dot={false} strokeWidth={1.3} name="EMA 9" />
                  <Line type="monotone" dataKey="ema21" stroke="#38bdf8" dot={false} strokeWidth={1.3} name="EMA 21" />
                  <Line type="monotone" dataKey="ema50" stroke="#94a3b8" dot={false} strokeWidth={1.2} strokeDasharray="4 4" name="EMA 50" />
                </ComposedChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex flex-col items-center justify-center text-center text-sm text-slate-400">
                <AlertCircle className="w-5 h-5 text-amber-400 mb-2" />
                <p>No live candles available for {selectedAsset}.</p>
                {snap?.error && <p className="text-xs text-slate-500 mt-1">{snap.error}</p>}
              </div>
            )}
          </div>

          {/* Indicator strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-4 mt-4 border-t border-white/10 text-xs">
            <div>
              <span className="text-slate-400 block">RSI (14)</span>
              <span className="font-mono-tabular text-sm font-medium text-white">
                {snap?.indicators.rsi14 !== null && snap?.indicators.rsi14 !== undefined
                  ? snap.indicators.rsi14.toFixed(1)
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">MACD Histogram</span>
              <span
                className={`font-mono-tabular text-sm font-medium ${
                  (snap?.indicators.macd.histogram ?? 0) >= 0 ? 'text-emerald-400' : 'text-red-400'
                }`}
              >
                {snap?.indicators.macd.histogram !== null && snap?.indicators.macd.histogram !== undefined
                  ? snap.indicators.macd.histogram.toFixed(3)
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">ATR (14) %</span>
              <span className="font-mono-tabular text-sm font-medium text-white">
                {snap?.indicators.atrPct !== null && snap?.indicators.atrPct !== undefined
                  ? `${snap.indicators.atrPct.toFixed(2)}%`
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block">Est. Slippage / Borrow</span>
              <span className="font-mono-tabular text-sm font-medium text-white">
                {snap ? `${snap.estimatedSlippageBps} bps · ${snap.borrowRateHourlyBps} bps/h` : '—'}
              </span>
            </div>
          </div>

          {snap?.poolInfo && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-3 mt-3 border-t border-white/10 text-xs">
              <div>
                <span className="text-slate-500 block">JLP Long Liquidity</span>
                <span className="font-mono-tabular text-emerald-300 font-medium">
                  {fmtUsd(snap.poolInfo.longAvailableLiquidityUsd, 0)}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">JLP Short Liquidity</span>
                <span className="font-mono-tabular text-red-300 font-medium">
                  {fmtUsd(snap.poolInfo.shortAvailableLiquidityUsd, 0)}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">Jup Open Fee / Util</span>
                <span className="font-mono-tabular text-slate-200">
                  {snap.poolInfo.openFeePercent.toFixed(2)}% · {snap.poolInfo.longUtilizationPercent.toFixed(1)}% L
                </span>
              </div>
              <div>
                <span className="text-slate-500 block">Oracle Divergence</span>
                <span
                  className={`font-mono-tabular font-medium ${
                    Math.abs(snap.priceDivergencePct ?? 0) > 1.5 ? 'text-amber-300' : 'text-slate-200'
                  }`}
                >
                  {snap.priceDivergencePct !== null && snap.priceDivergencePct !== undefined
                    ? `${snap.priceDivergencePct >= 0 ? '+' : ''}${snap.priceDivergencePct.toFixed(2)}%`
                    : '—'}{' '}
                  <span className="text-[10px] text-slate-500">
                    ({snap.rateSource === 'JUPITER_POOL_INFO' ? 'v1' : 'est'})
                  </span>
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Manual Paper Order Ticket (still strictly checked by deterministic risk engine) */}
        <form onSubmit={handleSubmitPaperOrder} className="glass-panel rounded-2xl p-5 flex flex-col justify-between gap-4">
          <div className="space-y-4">
            <div className="border-b border-white/10 pb-3">
              <h3 className="text-base font-semibold text-white">Paper Order Ticket</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Passes the exact same risk, cooldown, and tier checks as Autopilot.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              <button
                type="button"
                onClick={() => setSide('LONG')}
                className={`min-h-[42px] rounded-lg text-sm font-semibold cursor-pointer transition-colors ${
                  side === 'LONG'
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-300 hover:bg-white/5'
                }`}
              >
                LONG
              </button>
              <button
                type="button"
                onClick={() => setSide('SHORT')}
                className={`min-h-[42px] rounded-lg text-sm font-semibold cursor-pointer transition-colors ${
                  side === 'SHORT'
                    ? 'bg-red-500 text-white'
                    : 'text-slate-300 hover:bg-white/5'
                }`}
              >
                SHORT
              </button>
            </div>

            <label className="block space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Collateral (USD)</span>
                <span className="font-mono-tabular text-slate-300">
                  Avail {fmtUsd(state.capital.availableCollateralUsd)}
                </span>
              </div>
              <input
                type="number"
                min={25}
                max={100000}
                step={25}
                value={collateralUsd}
                onChange={(e) => setCollateralUsd(e.target.value)}
                className="w-full min-h-[44px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none font-mono-tabular text-white"
              />
            </label>

            <label className="block space-y-1.5">
              <div className="flex justify-between text-xs">
                <span className="text-slate-400">Leverage (Max {maxSliderLev}x)</span>
                <span className="font-mono-tabular text-amber-300">{parsedLeverage.toFixed(1)}x</span>
              </div>
              <input
                type="range"
                min={1.1}
                max={maxSliderLev}
                step={0.5}
                value={Math.min(maxSliderLev, parsedLeverage)}
                onChange={(e) => setLeverage(e.target.value)}
                className="w-full accent-amber-500"
              />
            </label>

            <div className="space-y-2 pt-3 border-t border-white/10 text-xs font-mono-tabular">
              <div className="flex justify-between">
                <span className="text-slate-400">Estimated Size</span>
                <span className="text-white">{fmtUsd(estNotional)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">
                  Est. Open Fee ({snap?.poolInfo ? `${Math.round(snap.poolInfo.openFeePercent * 100)} bps` : '6 bps'})
                </span>
                <span className="text-white">
                  {fmtUsd(estNotional * ((snap?.poolInfo?.openFeePercent ?? 0.06) / 100))}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Est. Liquidation</span>
                <span className="text-amber-300">{fmtPrice(estLiqPrice, selectedAsset)}</span>
              </div>
            </div>

            {state.riskTelemetry?.anyRiskBrakeActive && (
              <div className="rounded-xl bg-red-500/10 border border-red-400/35 p-3 text-xs space-y-1">
                <div className="font-semibold text-red-200">
                  Risk Brake Active — New Entries Blocked
                </div>
                <p className="text-red-200/85 font-mono-tabular">
                  {state.riskTelemetry.activeBlockers.join(' · ')}
                </p>
              </div>
            )}
          </div>

          {canOperateTrading ? (
            <button
              type="submit"
              disabled={busy || !snap || snap.price <= 0 || Boolean(state.riskTelemetry?.anyRiskBrakeActive)}
              className={`w-full min-h-[46px] rounded-xl font-semibold text-sm cursor-pointer disabled:opacity-40 transition-colors ${
                side === 'LONG'
                  ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                  : 'bg-red-500 hover:bg-red-400 text-white'
              }`}
            >
              {state.riskTelemetry?.anyRiskBrakeActive
                ? 'Entry Blocked by Risk Engine'
                : `Submit Paper ${side} ${selectedAsset}`}
            </button>
          ) : (
            <div className="rounded-xl bg-white/[0.04] border border-white/10 p-3 text-center text-xs text-slate-400">
              Sign in with OPERATOR or Set-Admin authority to place orders.
            </div>
          )}
        </form>
      </div>

      {/* Latest AI Engine Decision Output */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-white/10">
          <h3 className="text-base font-semibold text-white">
            Latest {selectedAsset} Hybrid AI Evaluation
          </h3>
          {latestDecision && (
            <span className="text-xs font-mono-tabular text-slate-400">
              {latestDecision.engineSource === 'HYBRID_GEMINI'
                ? `Model: ${latestDecision.aiModel}`
                : 'Deterministic Engine'}{' '}
              · {fmtTime(latestDecision.timestamp)}
            </span>
          )}
        </div>

        {!latestDecision ? (
          <p className="text-sm text-slate-400 py-6">
            No evaluation yet for {selectedAsset}. Click &ldquo;Analyze {selectedAsset} Now&rdquo;.
          </p>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 pt-4">
            <div className="space-y-2 lg:col-span-2">
              <div className="flex flex-wrap items-center gap-3">
                <span
                  className={`text-xl font-semibold ${
                    latestDecision.action === 'LONG'
                      ? 'text-emerald-400'
                      : latestDecision.action === 'SHORT'
                      ? 'text-red-400'
                      : latestDecision.action === 'CLOSE'
                      ? 'text-amber-300'
                      : 'text-slate-200'
                  }`}
                >
                  {latestDecision.action}
                </span>
                <span className="text-sm font-mono-tabular text-slate-300">
                  Confidence {latestDecision.confidence}%
                </span>
                <span className="text-xs font-mono-tabular text-slate-400">
                  Quant Score {latestDecision.deterministicScore}
                </span>
                <span
                  className={`text-xs font-medium ${
                    latestDecision.riskApproved ? 'text-emerald-300' : 'text-amber-300'
                  }`}
                >
                  {latestDecision.riskApproved ? 'Risk Approved' : 'Held / Blocked'}
                </span>
              </div>
              <p className="text-sm text-slate-200 leading-relaxed">{latestDecision.reason}</p>
              <p className="text-xs text-slate-400">
                Entry Conditions: {latestDecision.entryConditions}
              </p>
              {latestDecision.aiError && (
                <p className="text-xs text-amber-300/90">
                  AI notice: {latestDecision.aiError}
                </p>
              )}
              {latestDecision.riskRejectionReasons.length > 0 && (
                <ul className="space-y-1 text-xs text-red-300 pt-1">
                  {latestDecision.riskRejectionReasons.map((r, i) => (
                    <li key={i}>• {r}</li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-2 text-xs font-mono-tabular pt-2 lg:pt-0 lg:border-l lg:border-white/10 lg:pl-5">
              <div className="flex justify-between">
                <span className="text-slate-400">Stop Loss</span>
                <span className="text-red-300">{fmtPrice(latestDecision.stopLossPrice, selectedAsset)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Take Profit</span>
                <span className="text-emerald-300">{fmtPrice(latestDecision.takeProfitPrice, selectedAsset)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Est. Liquidation</span>
                <span className="text-amber-300">{fmtPrice(latestDecision.estimatedLiquidationPrice, selectedAsset)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Max Size Allowed</span>
                <span className="text-white">{fmtUsd(latestDecision.maxPermittedPositionUsd)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Est. Round-trip Fee</span>
                <span className="text-white">
                  {fmtUsd(latestDecision.expectedFeeUsd)} ({latestDecision.expectedFeeBps} bps)
                </span>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
