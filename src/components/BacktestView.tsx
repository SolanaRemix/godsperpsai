import { useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Cpu, Download, GitCompareArrows, Layers, Play, RefreshCw } from 'lucide-react';
import { api, fmtDateTime, fmtPrice, fmtUsd } from '../lib/api';
import {
  AssetSymbol,
  BacktestComparisonResult,
  BacktestRunResult,
  BacktestStrategyMode,
  BacktestTimeframe,
  DashboardState,
  DirectionMode,
  WalkForwardValidationResult,
} from '../types';

interface BacktestViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

export function BacktestView({ state, onState, onNotify }: BacktestViewProps) {
  const [assets, setAssets] = useState<AssetSymbol[]>(['SOL', 'BTC', 'ETH']);
  const [timeframe, setTimeframe] = useState<BacktestTimeframe>('1h');
  const [lookbackBars, setLookbackBars] = useState(360);
  const [initialCapital, setInitialCapital] = useState('10000');
  const [directionMode, setDirectionMode] = useState<DirectionMode>(state.config.directionMode);
  const [strategyMode, setStrategyMode] = useState<BacktestStrategyMode>('HYBRID_AI');
  const [defaultLeverage, setDefaultLeverage] = useState(String(state.config.risk.defaultLeverage));
  const [minConfidence, setMinConfidence] = useState(String(state.config.risk.minConfidenceScore));
  const [includeAiReview, setIncludeAiReview] = useState(true);
  const [busyAction, setBusyAction] = useState<'run' | 'compare' | 'wf' | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    state.backtestRuns[0]?.id ?? null
  );
  const [comparison, setComparison] = useState<BacktestComparisonResult | null>(null);
  const [walkForward, setWalkForward] = useState<WalkForwardValidationResult | null>(null);

  const runs = state.backtestRuns ?? [];
  const canOperateTrading = Boolean(state.auth.capabilities?.canOperateTrading);
  const activeRun: BacktestRunResult | null =
    runs.find((r) => r.id === selectedRunId) ?? runs[0] ?? null;

  const busy = busyAction !== null;

  const chartSeries = useMemo(() => {
    if (!activeRun) return [];
    return activeRun.equityCurve.map((pt) => ({
      time: new Date(pt.timestamp).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      }),
      equity: pt.equityUsd,
      benchmark: pt.benchmarkEquityUsd,
      drawdown: -Math.abs(pt.drawdownPct),
      volatility: pt.volatilityPct ?? 0,
      funding: pt.fundingBps8h ?? 0,
    }));
  }, [activeRun]);

  function toggleAsset(a: AssetSymbol) {
    setAssets((prev) => {
      if (prev.includes(a)) {
        return prev.length > 1 ? prev.filter((x) => x !== a) : prev;
      }
      return [...prev, a];
    });
  }

  function buildCommonParams() {
    return {
      assets,
      timeframe,
      lookbackBars,
      initialCapitalUsd: Math.max(100, Number(initialCapital) || 10000),
      directionMode,
      includeAiReview,
      riskOverrides: {
        defaultLeverage: Math.max(1.1, Math.min(5, Number(defaultLeverage) || 2)),
        minConfidenceScore: Math.max(30, Math.min(95, Number(minConfidence) || 65)),
      },
    };
  }

  async function handleRun(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('run');
    try {
      const res = await api.runBacktest({
        ...buildCommonParams(),
        strategyMode,
      });
      onState(res.state);
      setSelectedRunId(res.result.id);
      onNotify(
        `${strategyMode === 'HYBRID_AI' ? 'Hybrid AI' : 'Deterministic'} backtest finished: ${res.result.totalTrades} trades, ${res.result.winRatePct}% win rate, Sharpe ${res.result.sharpeRatio ?? '—'}.`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Backtest failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCompare() {
    setBusyAction('compare');
    try {
      const res = await api.compareBacktest({
        ...buildCommonParams(),
        includeAiReview: false,
      });
      onState(res.state);
      setComparison(res.comparison);
      setSelectedRunId(res.comparison.hybridAi.id);
      onNotify('Completed side-by-side Deterministic vs Hybrid AI comparison.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Comparison failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleWalkForward() {
    setBusyAction('wf');
    try {
      const res = await api.runWalkForward({
        assets,
        timeframe,
        lookbackBars: Math.max(180, lookbackBars),
        initialCapitalUsd: Math.max(500, Math.min(100_000, Number(initialCapital) || 10000)),
        directionMode,
        folds: 3,
      });
      setWalkForward(res.validation);
      onNotify(
        res.validation.passedValidation
          ? 'Walk-forward out-of-sample validation passed.'
          : 'Walk-forward validation finished with risk cautions.',
        res.validation.passedValidation ? 'info' : 'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Walk-forward validation failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  function exportTradesCsv() {
    if (!activeRun || activeRun.trades.length === 0) return;
    const headers = [
      'id',
      'asset',
      'side',
      'entryTime',
      'exitTime',
      'entryPrice',
      'exitPrice',
      'leverage',
      'collateralUsd',
      'sizeUsd',
      'feesUsd',
      'fundingPaidUsd',
      'slippageBps',
      'volatilityPctAtEntry',
      'volatilityRegime',
      'fundingBps8hAtEntry',
      'netPnlUsd',
      'returnPct',
      'closeReason',
    ];
    const rows = activeRun.trades.map((t) =>
      [
        t.id,
        t.asset,
        t.side,
        new Date(t.entryTimestamp).toISOString(),
        new Date(t.exitTimestamp).toISOString(),
        t.entryPrice,
        t.exitPrice,
        t.leverage,
        t.collateralUsd,
        t.sizeUsd,
        t.feesUsd,
        t.fundingPaidUsd ?? 0,
        t.slippageBpsApplied ?? 0,
        t.volatilityPctAtEntry ?? 0,
        t.volatilityRegimeAtEntry ?? 'NORMAL',
        t.fundingBps8hAtEntry ?? 0,
        t.netPnlUsd,
        t.returnPct,
        t.closeReason,
      ]
        .map((v) => {
          const str = String(v);
          const safe = typeof v === 'string' && /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
          return `"${safe.replaceAll('"', '""')}"`;
        })
        .join(',')
    );
    const blob = new Blob([[headers.join(','), ...rows].join('\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `gods-perps-backtest-${activeRun.id}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      {/* Configuration Form */}
      <form onSubmit={handleRun} className="glass-panel-amber rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <h2 className="text-lg font-semibold text-white">Historical Backtesting Simulator</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Simulates the Hybrid AI and deterministic strategy engine against historical SOL, BTC, and ETH
              price, perpetual funding, and realized volatility series with zero look-ahead bias.
            </p>
          </div>
          {canOperateTrading ? (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={busy}
                onClick={handleCompare}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-50 border border-white/10 text-slate-200 font-medium text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                {busyAction === 'compare' ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <GitCompareArrows className="w-3.5 h-3.5" />
                )}
                Compare Modes
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleWalkForward}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-50 border border-white/10 text-slate-200 font-medium text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                {busyAction === 'wf' ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Layers className="w-3.5 h-3.5" />
                )}
                Walk-Forward
              </button>
              <button
                type="submit"
                disabled={busy}
                className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                {busyAction === 'run' ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4 fill-current" />
                )}
                {busyAction === 'run' ? 'Simulating…' : 'Run Backtest'}
              </button>
            </div>
          ) : (
            <div className="min-h-[38px] inline-flex items-center px-3.5 rounded-xl bg-white/[0.04] border border-white/10 text-xs text-slate-400 shrink-0">
              Read-only · Sign in as OPERATOR or Set-Admin to run backtests
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
          <div className="space-y-1.5">
            <span className="text-xs text-slate-400 block">Markets</span>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((a) => (
                <button
                  key={a}
                  type="button"
                  onClick={() => toggleAsset(a)}
                  className={`min-h-[34px] rounded-lg text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    assets.includes(a)
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/35'
                      : 'text-slate-400 hover:bg-white/5 border border-transparent'
                  }`}
                >
                  {a}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs text-slate-400 block">Strategy Mode</span>
            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              <button
                type="button"
                onClick={() => setStrategyMode('HYBRID_AI')}
                className={`min-h-[34px] rounded-lg text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                  strategyMode === 'HYBRID_AI'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-300 hover:bg-white/5'
                }`}
              >
                Hybrid AI
              </button>
              <button
                type="button"
                onClick={() => setStrategyMode('DETERMINISTIC')}
                className={`min-h-[34px] rounded-lg text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                  strategyMode === 'DETERMINISTIC'
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-300 hover:bg-white/5'
                }`}
              >
                Deterministic
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs text-slate-400 block">Timeframe</span>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              {(['15m', '1h', '4h'] as BacktestTimeframe[]).map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setTimeframe(tf)}
                  className={`min-h-[34px] rounded-lg text-xs font-mono-tabular font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    timeframe === tf
                      ? 'bg-amber-500 text-slate-950 font-semibold'
                      : 'text-slate-300 hover:bg-white/5'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>

          <label className="space-y-1.5 block">
            <span className="text-xs text-slate-400 block">Lookback Bars</span>
            <select
              value={lookbackBars}
              onChange={(e) => setLookbackBars(Number(e.target.value))}
              className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs font-mono-tabular text-white focus:border-amber-400/60 focus:outline-none"
            >
              <option value={240} className="bg-slate-900">240 bars</option>
              <option value={360} className="bg-slate-900">360 bars</option>
              <option value={500} className="bg-slate-900">500 bars</option>
              <option value={720} className="bg-slate-900">720 bars</option>
            </select>
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs text-slate-400 block">Initial Capital ($)</span>
            <input
              type="number"
              min={100}
              max={1000000}
              step={100}
              value={initialCapital}
              onChange={(e) => setInitialCapital(e.target.value)}
              className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs font-mono-tabular text-white focus:border-amber-400/60 focus:outline-none"
            />
          </label>

          <label className="space-y-1.5 block">
            <span className="text-xs text-slate-400 block">Direction</span>
            <select
              value={directionMode}
              onChange={(e) => setDirectionMode(e.target.value as DirectionMode)}
              className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 text-xs text-white focus:border-amber-400/60 focus:outline-none"
            >
              <option value="BOTH" className="bg-slate-900">LONG &amp; SHORT</option>
              <option value="LONG" className="bg-slate-900">LONG only</option>
              <option value="SHORT" className="bg-slate-900">SHORT only</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-5 pt-1 text-xs">
          <label className="flex items-center gap-2 text-slate-300">
            <span>Default Lev:</span>
            <input
              type="number"
              min={1.1}
              max={5}
              step={0.5}
              value={defaultLeverage}
              onChange={(e) => setDefaultLeverage(e.target.value)}
              className="w-20 min-h-[34px] px-2 rounded-lg bg-black/40 border border-white/10 font-mono-tabular text-white"
            />
          </label>
          <label className="flex items-center gap-2 text-slate-300">
            <span>Min Confidence %:</span>
            <input
              type="number"
              min={30}
              max={95}
              step={1}
              value={minConfidence}
              onChange={(e) => setMinConfidence(e.target.value)}
              className="w-20 min-h-[34px] px-2 rounded-lg bg-black/40 border border-white/10 font-mono-tabular text-white"
            />
          </label>
          <label className="inline-flex items-center gap-2 text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={includeAiReview}
              onChange={(e) => setIncludeAiReview(e.target.checked)}
              className="accent-amber-500 w-4 h-4"
            />
            Include Gemini Strategy Review
          </label>
        </div>
      </form>

      {/* Side-by-side Strategy Comparison Panel */}
      {comparison && (
        <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">
              Strategy Comparison · Deterministic vs Hybrid AI
            </h3>
            <span className="text-xs font-mono-tabular text-slate-400">
              {comparison.assets.join(' / ')} · {comparison.timeframe} · {comparison.lookbackBars} bars
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs min-w-[600px]">
              <thead className="text-slate-400 border-b border-white/10">
                <tr>
                  <th className="py-2 pr-3 font-medium">Metric</th>
                  <th className="py-2 px-3 font-medium text-right">Deterministic</th>
                  <th className="py-2 px-3 font-medium text-right">Hybrid AI</th>
                  <th className="py-2 pl-3 font-medium text-right">Delta (AI − Det)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 font-mono-tabular">
                <CompareRow
                  label="Total Return"
                  det={`${comparison.deterministic.totalReturnPct >= 0 ? '+' : ''}${comparison.deterministic.totalReturnPct}%`}
                  hyb={`${comparison.hybridAi.totalReturnPct >= 0 ? '+' : ''}${comparison.hybridAi.totalReturnPct}%`}
                  delta={`${comparison.deltas.returnPctDelta >= 0 ? '+' : ''}${comparison.deltas.returnPctDelta}%`}
                  deltaPositive={comparison.deltas.returnPctDelta >= 0}
                />
                <CompareRow
                  label="Win Rate"
                  det={`${comparison.deterministic.winRatePct}%`}
                  hyb={`${comparison.hybridAi.winRatePct}%`}
                  delta={`${comparison.deltas.winRatePctDelta >= 0 ? '+' : ''}${comparison.deltas.winRatePctDelta}%`}
                  deltaPositive={comparison.deltas.winRatePctDelta >= 0}
                />
                <CompareRow
                  label="Max Drawdown"
                  det={`${comparison.deterministic.maxDrawdownPct}%`}
                  hyb={`${comparison.hybridAi.maxDrawdownPct}%`}
                  delta={`${comparison.deltas.maxDrawdownPctDelta >= 0 ? '+' : ''}${comparison.deltas.maxDrawdownPctDelta}%`}
                  deltaPositive={comparison.deltas.maxDrawdownPctDelta <= 0}
                />
                <CompareRow
                  label="Sharpe Ratio"
                  det={comparison.deterministic.sharpeRatio !== null ? String(comparison.deterministic.sharpeRatio) : '—'}
                  hyb={comparison.hybridAi.sharpeRatio !== null ? String(comparison.hybridAi.sharpeRatio) : '—'}
                  delta={
                    comparison.deltas.sharpeDelta !== null
                      ? `${comparison.deltas.sharpeDelta >= 0 ? '+' : ''}${comparison.deltas.sharpeDelta}`
                      : '—'
                  }
                  deltaPositive={(comparison.deltas.sharpeDelta ?? 0) >= 0}
                />
                <CompareRow
                  label="Executed Trades"
                  det={String(comparison.deterministic.totalTrades)}
                  hyb={String(comparison.hybridAi.totalTrades)}
                  delta={`${comparison.deltas.tradesDelta >= 0 ? '+' : ''}${comparison.deltas.tradesDelta}`}
                  deltaPositive={true}
                />
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Walk-Forward Out-of-Sample Validation Panel */}
      {walkForward && (
        <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">Walk-Forward Out-of-Sample Validation</h3>
            <span
              className={`text-xs font-medium ${
                walkForward.passedValidation ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {walkForward.passedValidation ? 'PASSED' : 'REVIEW'} · OOS Return{' '}
              {walkForward.aggregateOosReturnPct >= 0 ? '+' : ''}
              {walkForward.aggregateOosReturnPct}% · Max OOS DD {walkForward.aggregateOosMaxDrawdownPct}%
            </span>
          </div>
          {walkForward.folds.length === 0 ? (
            <p className="text-xs text-slate-400">{walkForward.notes.join(' ')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[680px]">
                <thead className="text-slate-400 border-b border-white/10">
                  <tr>
                    <th className="py-2 pr-3 font-medium">Fold</th>
                    <th className="py-2 px-3 font-medium text-right">Train / Test Bars</th>
                    <th className="py-2 px-3 font-medium text-right">In-Sample Ret</th>
                    <th className="py-2 px-3 font-medium text-right">OOS Ret</th>
                    <th className="py-2 px-3 font-medium text-right">OOS Win Rate</th>
                    <th className="py-2 px-3 font-medium text-right">OOS Trades</th>
                    <th className="py-2 px-3 font-medium text-right">OOS Max DD</th>
                    <th className="py-2 pl-3 font-medium text-right">OOS Sharpe</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10 font-mono-tabular">
                  {walkForward.folds.map((f) => (
                    <tr key={f.foldIndex}>
                      <td className="py-2 pr-3 text-white">Fold {f.foldIndex}</td>
                      <td className="py-2 px-3 text-right text-slate-400">
                        {f.trainBars} / {f.testBars}
                      </td>
                      <td className="py-2 px-3 text-right text-slate-300">
                        {f.inSampleReturnPct >= 0 ? '+' : ''}
                        {f.inSampleReturnPct}%
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-semibold ${
                          f.outOfSampleReturnPct >= 0 ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {f.outOfSampleReturnPct >= 0 ? '+' : ''}
                        {f.outOfSampleReturnPct}%
                      </td>
                      <td className="py-2 px-3 text-right text-slate-200">{f.outOfSampleWinRatePct}%</td>
                      <td className="py-2 px-3 text-right text-slate-300">{f.outOfSampleTrades}</td>
                      <td className="py-2 px-3 text-right text-slate-300">{f.outOfSampleMaxDrawdownPct}%</td>
                      <td className="py-2 pl-3 text-right text-slate-200">{f.outOfSampleSharpe ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Saved run selector */}
      {runs.length > 1 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          {runs.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelectedRunId(r.id)}
              className={`min-h-[38px] px-3.5 rounded-xl text-xs font-mono-tabular border whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                activeRun?.id === r.id
                  ? 'bg-amber-500/20 border-amber-400/45 text-amber-200'
                  : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
              }`}
            >
              {r.strategyMode === 'HYBRID_AI' ? 'AI' : 'DET'} · {r.assets.join('/')} · {r.timeframe} ·{' '}
              {r.totalReturnPct >= 0 ? '+' : ''}
              {r.totalReturnPct}%
            </button>
          ))}
        </div>
      )}

      {!activeRun ? (
        <div className="glass-panel rounded-2xl p-10 text-center space-y-2">
          <p className="text-sm text-slate-200">No historical backtests executed yet</p>
          <p className="text-xs text-slate-500">
            Select SOL, BTC, or ETH and a timeframe above, then run a simulation using live-fetched
            historical price candles, funding rates, and volatility regimes.
          </p>
        </div>
      ) : (
        <>
          {/* Headline KPI strip */}
          <section className="grid grid-cols-2 lg:grid-cols-6 gap-4">
            <Stat
              label="Total Return"
              value={`${activeRun.totalReturnPct >= 0 ? '+' : ''}${activeRun.totalReturnPct}%`}
              sub={`${fmtUsd(activeRun.totalReturnUsd)} vs ${activeRun.benchmarkReturnPct >= 0 ? '+' : ''}${activeRun.benchmarkReturnPct}% BH`}
              tone={activeRun.totalReturnUsd >= 0 ? 'emerald' : 'red'}
            />
            <Stat
              label="Win Rate"
              value={`${activeRun.winRatePct}%`}
              sub={`${activeRun.winningTrades}W / ${activeRun.losingTrades}L · L${activeRun.longWinRatePct}% / S${activeRun.shortWinRatePct}%`}
            />
            <Stat
              label="Max Drawdown"
              value={`${activeRun.maxDrawdownPct}%`}
              sub={`Max streak ${activeRun.maxConsecutiveLosses ?? 0}L`}
              tone={activeRun.maxDrawdownPct > 15 ? 'red' : 'default'}
            />
            <Stat
              label="Sharpe / Sortino"
              value={`${activeRun.sharpeRatio ?? '—'} / ${activeRun.sortinoRatio ?? '—'}`}
              sub={`Calmar ${activeRun.calmarRatio ?? '—'}`}
            />
            <Stat
              label="Profit Factor"
              value={activeRun.profitFactor !== null ? `${activeRun.profitFactor}` : '—'}
              sub={`Payoff ${activeRun.payoffRatio ?? '—'} · Exp ${fmtUsd(activeRun.expectancyUsd)}`}
            />
            <Stat
              label="Vol / Net Funding"
              value={`${activeRun.avgAnnualizedVolPct ?? 0}%`}
              sub={`Fund ${fmtUsd(activeRun.totalFundingPaidUsd ?? 0)} · Fees ${fmtUsd(activeRun.totalFeesUsd)}`}
            />
          </section>

          {/* Equity Curve + Drawdown */}
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
            <section className="xl:col-span-2 glass-panel rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
                <h3 className="text-base font-semibold text-white">
                  Equity Curve vs Buy &amp; Hold
                </h3>
                <span className="text-xs font-mono-tabular text-slate-400">
                  {activeRun.strategyMode === 'HYBRID_AI' ? 'Hybrid AI' : 'Deterministic'} ·{' '}
                  {activeRun.timeframe} · {activeRun.lookbackBars} bars · Final{' '}
                  {fmtUsd(activeRun.finalEquityUsd)}
                </span>
              </div>
              <div className="h-[280px] mt-4">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={chartSeries} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="btEqFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#10b981" stopOpacity={0.28} />
                        <stop offset="95%" stopColor="#10b981" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke="rgba(148,163,184,0.08)" vertical={false} />
                    <XAxis dataKey="time" tick={{ fill: '#64748b', fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={30} />
                    <YAxis domain={['auto', 'auto']} tick={{ fill: '#64748b', fontSize: 11 }} axisLine={false} tickLine={false} width={66} tickFormatter={(v) => `$${v}`} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(10, 14, 22, 0.96)',
                        borderColor: 'rgba(245, 158, 11, 0.3)',
                        borderRadius: '12px',
                        fontSize: '12px',
                      }}
                    />
                    <Area type="monotone" dataKey="equity" stroke="#10b981" strokeWidth={2} fill="url(#btEqFill)" name="Strategy Equity" />
                    <Line type="monotone" dataKey="benchmark" stroke="#94a3b8" strokeDasharray="4 4" dot={false} strokeWidth={1.5} name="Buy & Hold" />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="glass-panel rounded-2xl p-5 flex flex-col">
              <div className="pb-3 border-b border-white/10">
                <h3 className="text-base font-semibold text-white">Underwater Drawdown</h3>
              </div>
              <div className="h-[180px] mt-4">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartSeries} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="rgba(148,163,184,0.08)" vertical={false} />
                    <XAxis dataKey="time" hide />
                    <YAxis tick={{ fill: '#64748b', fontSize: 11 }} axisLine={false} tickLine={false} width={44} tickFormatter={(v) => `${v}%`} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(10, 14, 22, 0.96)',
                        borderColor: 'rgba(239, 68, 68, 0.35)',
                        borderRadius: '12px',
                        fontSize: '12px',
                      }}
                    />
                    <Area type="monotone" dataKey="drawdown" stroke="#ef4444" fill="rgba(239,68,68,0.2)" name="Drawdown %" />
                  </AreaChart>
                </ResponsiveContainer>
              </div>

              {/* Per-asset breakdown with funding & vol */}
              <div className="pt-4 mt-auto border-t border-white/10 space-y-2.5 text-xs font-mono-tabular">
                {activeRun.assetSummaries.map((a) => (
                  <div key={a.asset} className="space-y-0.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-200 font-semibold">
                        {a.asset} · {a.trades}t · {a.winRatePct}% W
                      </span>
                      <span className={a.netPnlUsd >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                        {a.netPnlUsd >= 0 ? '+' : ''}
                        {fmtUsd(a.netPnlUsd)}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Vol {a.avgAnnualizedVolPct ?? 0}% · Fund {a.avgFundingBps8h ?? 0} bps/8h ·{' '}
                      {a.fundingSource === 'LIVE_BINANCE_FUNDING' ? 'Live funding' : 'Vol-modeled funding'}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Volatility & Funding Chart + Regime Breakdown */}
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
            <section className="xl:col-span-2 glass-panel rounded-2xl p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
                <h3 className="text-base font-semibold text-white">
                  Realized Volatility &amp; Perpetual Funding
                </h3>
                <span className="text-xs font-mono-tabular text-slate-400">
                  Peak Vol {activeRun.peakAnnualizedVolPct ?? 0}% · Blocked {activeRun.signalsRejected}/{activeRun.signalsEvaluated}
                  {activeRun.aiFilteredSignals ? ` (${activeRun.aiFilteredSignals} AI)` : ''}
                </span>
              </div>
              <div className="h-[220px] mt-4">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={chartSeries} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="rgba(148,163,184,0.08)" vertical={false} />
                    <XAxis dataKey="time" tick={{ fill: '#64748b', fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={30} />
                    <YAxis yAxisId="vol" tick={{ fill: '#94a3b8', fontSize: 11 }} axisLine={false} tickLine={false} width={48} tickFormatter={(v) => `${v}%`} />
                    <YAxis yAxisId="fund" orientation="right" tick={{ fill: '#f59e0b', fontSize: 11 }} axisLine={false} tickLine={false} width={52} tickFormatter={(v) => `${v}bp`} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(10, 14, 22, 0.96)',
                        borderColor: 'rgba(148, 163, 184, 0.25)',
                        borderRadius: '12px',
                        fontSize: '12px',
                      }}
                    />
                    <Bar yAxisId="fund" dataKey="funding" fill="rgba(245, 158, 11, 0.45)" name="Funding (bps/8h)" />
                    <Line yAxisId="vol" type="monotone" dataKey="volatility" stroke="#38bdf8" dot={false} strokeWidth={2} name="Ann. Volatility %" />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="glass-panel rounded-2xl p-5 space-y-3">
              <div className="pb-3 border-b border-white/10">
                <h3 className="text-base font-semibold text-white">Performance by Volatility Regime</h3>
              </div>
              <div className="divide-y divide-white/10 text-xs font-mono-tabular">
                {(activeRun.volatilityBreakdown ?? []).map((b) => (
                  <div key={b.regime} className="py-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="text-slate-200 font-sans font-medium">{b.regime}</div>
                      <div className="text-[11px] text-slate-500">
                        {b.trades} trades · {b.winRatePct}% win
                      </div>
                    </div>
                    <div className="text-right">
                      <div className={b.netPnlUsd >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                        {b.netPnlUsd >= 0 ? '+' : ''}
                        {fmtUsd(b.netPnlUsd)}
                      </div>
                      <div className="text-[11px] text-slate-500">Avg {b.avgReturnPct}%</div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {/* Hybrid AI Strategy Review */}
          <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
              <div className="flex items-center gap-2">
                <Cpu className="w-4 h-4 text-amber-400" />
                <h3 className="text-base font-semibold text-white">Strategy &amp; Risk Review</h3>
              </div>
              <span className="text-xs font-mono-tabular text-slate-400">
                {activeRun.aiReview.engineSource === 'HYBRID_GEMINI'
                  ? `Model: ${activeRun.aiReview.model}`
                  : 'Deterministic Analysis'}
              </span>
            </div>
            <p className="text-sm text-slate-200 leading-relaxed">{activeRun.aiReview.summary}</p>
            {activeRun.aiReview.error && (
              <p className="text-xs text-amber-300/90">AI notice: {activeRun.aiReview.error}</p>
            )}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs pt-2">
              <ReviewList title="Strengths" items={activeRun.aiReview.strengths} tone="emerald" />
              <ReviewList title="Risks Observed" items={activeRun.aiReview.risks} tone="red" />
              <ReviewList title="Recommendations" items={activeRun.aiReview.recommendations} tone="amber" />
            </div>
          </section>

          {/* Simulated Trades Table */}
          <section className="glass-panel rounded-2xl p-5 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
              <h3 className="text-base font-semibold text-white">
                Simulated Trade Ledger ({activeRun.trades.length})
              </h3>
              {activeRun.trades.length > 0 && (
                <button
                  type="button"
                  onClick={exportTradesCsv}
                  className="min-h-[36px] inline-flex items-center gap-1.5 px-3 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export CSV
                </button>
              )}
            </div>
            {activeRun.trades.length === 0 ? (
              <p className="text-sm text-slate-400 py-8 text-center">
                No simulated trades executed under these rules.
              </p>
            ) : (
              <div className="overflow-x-auto mt-2">
                <table className="w-full text-left text-xs min-w-[860px]">
                  <thead className="text-slate-400 border-b border-white/10">
                    <tr>
                      <th className="py-2 pr-3 font-medium">Market</th>
                      <th className="py-2 px-3 font-medium">Entry Time</th>
                      <th className="py-2 px-3 font-medium text-right">Entry / Exit</th>
                      <th className="py-2 px-3 font-medium text-right">Lev</th>
                      <th className="py-2 px-3 font-medium text-right">Vol / Fund</th>
                      <th className="py-2 px-3 font-medium text-right">Fees / Fund $</th>
                      <th className="py-2 px-3 font-medium">Reason</th>
                      <th className="py-2 pl-3 font-medium text-right">Net PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10 font-mono-tabular">
                    {activeRun.trades.slice(0, 50).map((t) => (
                      <tr key={t.id} className="hover:bg-white/[0.02]">
                        <td className="py-2.5 pr-3 font-sans">
                          <span className={`font-semibold mr-1.5 ${t.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'}`}>
                            {t.side}
                          </span>
                          <span className="text-white">{t.asset}</span>
                        </td>
                        <td className="py-2.5 px-3 text-slate-400">{fmtDateTime(t.entryTimestamp)}</td>
                        <td className="py-2.5 px-3 text-right text-slate-200">
                          {fmtPrice(t.entryPrice, t.asset)} → {fmtPrice(t.exitPrice, t.asset)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-300">{t.leverage}x</td>
                        <td className="py-2.5 px-3 text-right text-slate-400">
                          {t.volatilityPctAtEntry ?? 0}% · {t.fundingBps8hAtEntry ?? 0}bp
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-400">
                          {fmtUsd(t.feesUsd)} / {fmtUsd(t.fundingPaidUsd ?? 0)}
                        </td>
                        <td className="py-2.5 px-3 font-sans text-slate-400">
                          {t.closeReason.replaceAll('_', ' ')}
                        </td>
                        <td className={`py-2.5 pl-3 text-right font-semibold ${t.netPnlUsd >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                          {t.netPnlUsd >= 0 ? '+' : ''}
                          {fmtUsd(t.netPnlUsd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function CompareRow({
  label,
  det,
  hyb,
  delta,
  deltaPositive,
}: {
  label: string;
  det: string;
  hyb: string;
  delta: string;
  deltaPositive: boolean;
}) {
  return (
    <tr>
      <td className="py-2 pr-3 font-sans text-slate-300">{label}</td>
      <td className="py-2 px-3 text-right text-slate-200">{det}</td>
      <td className="py-2 px-3 text-right text-white font-semibold">{hyb}</td>
      <td className={`py-2 pl-3 text-right font-semibold ${deltaPositive ? 'text-emerald-400' : 'text-red-400'}`}>
        {delta}
      </td>
    </tr>
  );
}

function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub: string;
  tone?: 'emerald' | 'red' | 'default';
}) {
  return (
    <div className="glass-panel rounded-2xl p-4">
      <div className="text-xs text-slate-400">{label}</div>
      <div
        className={`text-xl font-semibold font-mono-tabular mt-1 ${
          tone === 'emerald' ? 'text-emerald-400' : tone === 'red' ? 'text-red-400' : 'text-white'
        }`}
      >
        {value}
      </div>
      <div className="text-[11px] font-mono-tabular text-slate-500 mt-0.5 truncate">{sub}</div>
    </div>
  );
}

function ReviewList({
  title,
  items,
  tone,
}: {
  title: string;
  items: string[];
  tone: 'emerald' | 'red' | 'amber';
}) {
  const color =
    tone === 'emerald' ? 'text-emerald-300' : tone === 'red' ? 'text-red-300' : 'text-amber-300';
  return (
    <div className="space-y-1.5">
      <div className={`font-semibold ${color}`}>{title}</div>
      <ul className="space-y-1 text-slate-300 leading-relaxed">
        {items.map((item, idx) => (
          <li key={idx}>• {item}</li>
        ))}
      </ul>
    </div>
  );
}
