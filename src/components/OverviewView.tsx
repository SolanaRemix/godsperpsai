import { useState } from 'react';
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Lock,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Zap,
} from 'lucide-react';
import { api, fmtPrice, fmtTime, fmtUsd } from '../lib/api';
import { AssetSymbol, DashboardState, DirectionMode, NavTab } from '../types';

interface OverviewViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNavigate: (tab: NavTab, asset?: AssetSymbol) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

export function OverviewView({
  state,
  onState,
  onNavigate,
  onNotify,
}: OverviewViewProps) {
  const [busy, setBusy] = useState(false);
  const [x250ConfirmOpen, setX250ConfirmOpen] = useState(false);

  const { config, capital, markets, positions, decisions, worker } = state;
  const openPositions = positions.filter((p) => p.status !== 'CLOSED');
  const totalEquity =
    capital.availableCollateralUsd +
    capital.lockedCollateralUsd +
    capital.unrealizedPnlUsd;
  const netReturnPct =
    capital.initialCapitalUsd > 0
      ? ((totalEquity - capital.initialCapitalUsd) / capital.initialCapitalUsd) * 100
      : 0;

  async function updateConfig(patch: Parameters<typeof api.patchConfig>[0], label: string) {
    setBusy(true);
    try {
      const next = await api.patchConfig(patch);
      onState(next);
      onNotify(label, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Update failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleAsset(asset: AssetSymbol) {
    const exists = config.selectedAssets.includes(asset);
    if (exists && config.selectedAssets.length === 1) {
      onNotify('Keep at least one active market selected.', 'warn');
      return;
    }
    const nextAssets = exists
      ? config.selectedAssets.filter((a) => a !== asset)
      : [...config.selectedAssets, asset];
    await updateConfig(
      { selectedAssets: nextAssets },
      `Active markets updated: ${nextAssets.join(', ')}`
    );
  }

  async function handleRefreshMarkets() {
    setBusy(true);
    try {
      const next = await api.refreshMarket();
      onState(next);
      onNotify('Live market prices refreshed.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Refresh failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAnalyzeNow() {
    setBusy(true);
    try {
      const res = await api.runAnalysis();
      onState(res.state);
      onNotify('AI and risk analysis completed for active markets.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Analysis failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleClosePosition(id: string) {
    setBusy(true);
    try {
      const res = await api.closePosition(id);
      onState(res.state);
      onNotify('Position closed and realized PnL recorded.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Close failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  const cooldownActive = Boolean(capital.cooldownUntil && capital.cooldownUntil > Date.now());
  const cooldownMins = cooldownActive
    ? Math.ceil(((capital.cooldownUntil as number) - Date.now()) / 60_000)
    : 0;

  return (
    <div className="space-y-6">
      {/* Kill Switch / Mainnet Lock Notice */}
      {config.killSwitchActive && (
        <div className="glass-panel-crimson rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-red-200">
                Global Kill Switch Active
              </h2>
              <p className="text-xs text-red-300/80 mt-0.5">
                {config.killSwitchReason ?? 'Emergency halt engaged.'} All new entries are blocked.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await api.setKillSwitch(false);
                onState(res.state);
                onNotify('Kill switch cleared. Autopilot remains paused.', 'warn');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : 'Failed to clear kill switch', 'error');
              } finally {
                setBusy(false);
              }
            }}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-xs font-medium text-red-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            Clear Kill Switch
          </button>
        </div>
      )}

      {/* Primary Hero Panel: Autopilot Control Center */}
      <section className="glass-panel-amber rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5 pb-5 border-b border-white/10">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400">
              <span className="font-medium text-amber-300">Paper Execution</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-slate-300">
                <Lock className="w-3 h-3 text-amber-400" />
                Mainnet Locked
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                State: {worker.lifecycleState.replaceAll('_', ' ')}
              </span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              Autopilot is{' '}
              <span
                className={
                  config.status === 'RUNNING'
                    ? 'text-emerald-400'
                    : config.status === 'PAUSED'
                    ? 'text-amber-300'
                    : 'text-red-400'
                }
              >
                {config.status === 'RUNNING'
                  ? 'Running'
                  : config.status === 'PAUSED'
                  ? 'Paused'
                  : 'Stopped'}
              </span>
            </h2>
            <p className="text-sm text-slate-400 max-w-2xl">
              Autonomous monitoring across Jupiter Perpetuals SOL, BTC, and ETH markets.
              Server-side worker runs independently of this browser tab.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy || config.status === 'RUNNING' || config.killSwitchActive || config.signerRevoked}
              onClick={() => updateConfig({ status: 'RUNNING' }, 'Autopilot started in Paper mode.')}
              className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Play className="w-4 h-4 fill-current" />
              Start
            </button>
            <button
              type="button"
              disabled={busy || config.status === 'PAUSED'}
              onClick={() => updateConfig({ status: 'PAUSED' }, 'Autopilot paused.')}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed border border-white/10 text-slate-100 font-medium text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Pause className="w-4 h-4" />
              Pause
            </button>
            <button
              type="button"
              disabled={busy || config.status === 'STOPPED'}
              onClick={() => updateConfig({ status: 'STOPPED' }, 'Autopilot stopped.')}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed border border-white/10 text-slate-100 font-medium text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Square className="w-4 h-4" />
              Stop
            </button>
          </div>
        </div>

        {/* Control Grid: Direction / Assets / Leverage */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 pt-5">
          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-400 block">
              Direction Permission
            </label>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              {(['LONG', 'SHORT', 'BOTH'] as DirectionMode[]).map((mode) => {
                const active = config.directionMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      updateConfig({ directionMode: mode }, `Direction mode set to ${mode}.`)
                    }
                    className={`min-h-[38px] rounded-lg text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      active
                        ? 'bg-amber-500 text-slate-950 font-semibold'
                        : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    {mode}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-400 block">
              Active Perpetual Markets
            </label>
            <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
              {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
                const active = config.selectedAssets.includes(asset);
                return (
                  <button
                    key={asset}
                    type="button"
                    disabled={busy}
                    onClick={() => handleToggleAsset(asset)}
                    className={`min-h-[38px] rounded-lg text-xs font-medium whitespace-nowrap cursor-pointer transition-colors ${
                      active
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/30'
                        : 'text-slate-400 hover:bg-white/5 border border-transparent'
                    }`}
                  >
                    {asset}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-400">
                Leverage Ceiling
              </span>
              <span className="font-mono-tabular text-amber-300">
                Default {config.risk.defaultLeverage}x · Cap {config.risk.maxLeverageCap}x
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  updateConfig(
                    { risk: { defaultLeverage: 3, maxLeverageCap: 10, experimentalX250Enabled: false } },
                    'Reset to conservative leverage profile (3x default, 10x cap).'
                  )
                }
                className={`min-h-[40px] flex-1 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors whitespace-nowrap ${
                  !config.risk.experimentalX250Enabled && config.risk.maxLeverageCap <= 10
                    ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                    : 'bg-black/40 border-white/10 text-slate-300 hover:bg-white/5'
                }`}
              >
                Conservative
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (config.risk.experimentalX250Enabled) {
                    updateConfig(
                      {
                        risk: {
                          experimentalX250Enabled: false,
                          maxLeverageCap: Math.min(config.risk.maxLeverageCap, 50),
                          defaultLeverage: Math.min(config.risk.defaultLeverage, 5),
                        },
                      },
                      'Experimental X250 disabled.'
                    );
                  } else {
                    setX250ConfirmOpen(true);
                  }
                }}
                className={`min-h-[40px] flex-1 inline-flex items-center justify-center gap-1.5 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors whitespace-nowrap ${
                  config.risk.experimentalX250Enabled
                    ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                    : 'bg-black/40 border-white/10 text-slate-300 hover:bg-white/5'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                {config.risk.experimentalX250Enabled ? 'X250 Enabled' : 'Enable X250'}
              </button>
            </div>
          </div>
        </div>

        {/* Inline X250 confirmation */}
        {x250ConfirmOpen && (
          <div className="mt-4 p-4 rounded-xl bg-amber-500/10 border border-amber-400/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-xs text-amber-100">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <p>
                <strong>Experimental X250 warning:</strong> A 0.4% adverse price move at 250x
                leverage causes liquidation. Size-tier caps and tight stop-losses remain enforced.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setX250ConfirmOpen(false)}
                className="min-h-[38px] px-3 rounded-lg bg-white/10 text-xs text-slate-200 hover:bg-white/15 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setX250ConfirmOpen(false);
                  await updateConfig(
                    { risk: { experimentalX250Enabled: true, maxLeverageCap: 250 } },
                    'Experimental X250 cap enabled in Paper mode (default remains conservative).'
                  );
                }}
                className="min-h-[38px] px-3 rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-semibold text-slate-950 cursor-pointer"
              >
                Confirm Opt-In
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 4-Column Capital KPI Strip */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="glass-panel rounded-2xl p-4 sm:p-5">
          <div className="text-xs text-slate-400">Account Equity (Paper)</div>
          <div className="text-2xl font-semibold font-mono-tabular text-white mt-1">
            {fmtUsd(totalEquity)}
          </div>
          <div
            className={`text-xs font-mono-tabular mt-1 ${
              netReturnPct >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {netReturnPct >= 0 ? '+' : ''}
            {netReturnPct.toFixed(2)}% vs {fmtUsd(capital.initialCapitalUsd, 0)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4 sm:p-5">
          <div className="text-xs text-slate-400">Available Collateral</div>
          <div className="text-2xl font-semibold font-mono-tabular text-white mt-1">
            {fmtUsd(capital.availableCollateralUsd)}
          </div>
          <div className="text-xs font-mono-tabular text-slate-400 mt-1">
            Locked {fmtUsd(capital.lockedCollateralUsd)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4 sm:p-5">
          <div className="text-xs text-slate-400">Realized Profit Total</div>
          <div
            className={`text-2xl font-semibold font-mono-tabular mt-1 ${
              capital.realizedProfitTotalUsd >= 0 ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {capital.realizedProfitTotalUsd >= 0 ? '+' : ''}
            {fmtUsd(capital.realizedProfitTotalUsd)}
          </div>
          <div className="text-xs font-mono-tabular text-slate-400 mt-1">
            Unrealized {capital.unrealizedPnlUsd >= 0 ? '+' : ''}
            {fmtUsd(capital.unrealizedPnlUsd)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-4 sm:p-5">
          <div className="text-xs text-slate-400">Drawdown & Risk Brake</div>
          <div
            className={`text-2xl font-semibold font-mono-tabular mt-1 ${
              capital.currentDrawdownPct >= config.risk.maxAccountDrawdownPct * 0.7
                ? 'text-red-400'
                : 'text-white'
            }`}
          >
            {capital.currentDrawdownPct.toFixed(2)}%
          </div>
          <div className="text-xs font-mono-tabular text-slate-400 mt-1">
            Cap {config.risk.maxAccountDrawdownPct}% · Losses {capital.consecutiveLosses}/
            {config.risk.maxConsecutiveLosses}
          </div>
        </div>
      </section>

      {/* Cooldown notice if active */}
      {(cooldownActive || capital.consecutiveLosses >= config.risk.maxConsecutiveLosses) && (
        <div className="glass-panel rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-amber-200">
            Risk brake engaged: {cooldownActive ? `Cooldown ${cooldownMins}m remaining` : 'Consecutive loss limit reached'}.
            No new entries allowed until cleared or expired.
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                onState(await api.resetCooldown());
                onNotify('Cooldown and consecutive loss counter reset.', 'warn');
              } catch (err) {
                onNotify(err instanceof Error ? err.message : 'Reset failed', 'error');
              } finally {
                setBusy(false);
              }
            }}
            className="min-h-[38px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
          >
            Reset Risk Brake
          </button>
        </div>
      )}

      {/* Live Market Strip */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-base font-semibold text-white">Live Perpetual Markets</h3>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleAnalyzeNow}
              className="min-h-[38px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-xs font-medium text-amber-200 whitespace-nowrap cursor-pointer transition-colors"
            >
              Run AI Analysis
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={handleRefreshMarkets}
              className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 cursor-pointer transition-colors"
              aria-label="Refresh market prices"
            >
              <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
            const snap = markets.find((m) => m.asset === asset);
            const latestDecision = decisions.find((d) => d.asset === asset);
            const positive = (snap?.change24hPct ?? 0) >= 0;
            return (
              <button
                key={asset}
                type="button"
                onClick={() => onNavigate('markets', asset)}
                className="glass-panel hover:border-amber-400/40 text-left rounded-2xl p-5 cursor-pointer transition-colors"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="text-base font-semibold text-white">{asset}-PERP</div>
                  <div
                    className={`inline-flex items-center text-xs font-mono-tabular ${
                      positive ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {positive ? (
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    ) : (
                      <ArrowDownRight className="w-3.5 h-3.5" />
                    )}
                    {snap && snap.price > 0
                      ? `${positive ? '+' : ''}${snap.change24hPct.toFixed(2)}%`
                      : 'No data'}
                  </div>
                </div>

                <div className="text-2xl font-semibold font-mono-tabular text-white mt-2">
                  {snap && snap.price > 0 ? fmtPrice(snap.price, asset) : 'Unavailable'}
                </div>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400 mt-3 pt-3 border-t border-white/10">
                  <span>
                    Bias:{' '}
                    <strong
                      className={
                        snap?.indicators.trendBias === 'BULLISH'
                          ? 'text-emerald-300 font-medium'
                          : snap?.indicators.trendBias === 'BEARISH'
                          ? 'text-red-300 font-medium'
                          : 'text-slate-200 font-medium'
                      }
                    >
                      {snap?.indicators.trendBias ?? '—'}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    Vol: {snap?.indicators.volatilityRegime ?? '—'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    AI:{' '}
                    {latestDecision
                      ? `${latestDecision.action} ${latestDecision.confidence}%`
                      : 'Pending'}
                  </span>
                </div>

                {snap?.error && (
                  <p className="text-[11px] text-amber-300/90 mt-2 truncate">
                    Feed notice: {snap.error}
                  </p>
                )}
              </button>
            );
          })}
        </div>
      </section>

      {/* Bottom 2-column split: Open Positions & Recent Decisions */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <div className="glass-panel rounded-2xl p-5 flex flex-col">
          <div className="flex items-center justify-between pb-3 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">
              Open Positions ({openPositions.length}/{config.risk.maxOpenPositions})
            </h3>
            <button
              type="button"
              onClick={() => onNavigate('positions')}
              className="text-xs font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
            >
              Manage all
            </button>
          </div>
          {openPositions.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm text-slate-300">No open perpetual positions</p>
              <p className="text-xs text-slate-500">
                Start Autopilot or submit a risk-checked paper order in Markets &amp; AI.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/10 mt-1">
              {openPositions.map((pos) => (
                <div
                  key={pos.id}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex items-center gap-2 text-sm">
                      <span
                        className={`font-semibold ${
                          pos.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {pos.side}
                      </span>
                      <span className="font-semibold text-white">{pos.asset}-PERP</span>
                      <span className="text-xs font-mono-tabular text-slate-400">
                        {pos.leverage}x · {fmtUsd(pos.collateralUsd)} collat
                      </span>
                    </div>
                    <div className="text-xs font-mono-tabular text-slate-400 mt-1">
                      Entry {fmtPrice(pos.entryPrice, pos.asset)} · Mark{' '}
                      {fmtPrice(pos.markPrice, pos.asset)} · Liq{' '}
                      {fmtPrice(pos.liquidationPrice, pos.asset)}
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div
                      className={`text-sm font-semibold font-mono-tabular ${
                        pos.unrealizedPnlUsd >= 0 ? 'text-emerald-400' : 'text-red-400'
                      }`}
                    >
                      {pos.unrealizedPnlUsd >= 0 ? '+' : ''}
                      {fmtUsd(pos.unrealizedPnlUsd)}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleClosePosition(pos.id)}
                      className="min-h-[36px] px-3 rounded-lg bg-white/10 hover:bg-red-500/20 border border-white/10 hover:border-red-400/40 text-xs font-medium text-white cursor-pointer transition-colors"
                    >
                      Close
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="glass-panel rounded-2xl p-5 flex flex-col">
          <div className="flex items-center justify-between pb-3 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">Recent AI Decisions</h3>
            <button
              type="button"
              onClick={() => onNavigate('activity')}
              className="text-xs font-medium text-amber-300 hover:text-amber-200 cursor-pointer"
            >
              View audit log
            </button>
          </div>
          {decisions.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm text-slate-300">No AI evaluations recorded yet</p>
              <p className="text-xs text-slate-500">
                Click &ldquo;Run AI Analysis&rdquo; to evaluate SOL, BTC, and ETH right now.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/10 mt-1">
              {decisions.slice(0, 5).map((dec) => (
                <div key={dec.id} className="py-3 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span
                        className={`font-semibold ${
                          dec.action === 'LONG'
                            ? 'text-emerald-400'
                            : dec.action === 'SHORT'
                            ? 'text-red-400'
                            : dec.action === 'CLOSE'
                            ? 'text-amber-300'
                            : 'text-slate-300'
                        }`}
                      >
                        {dec.action}
                      </span>
                      <span className="font-medium text-white">{dec.asset}</span>
                      <span className="font-mono-tabular text-slate-400">
                        {dec.confidence}% conf · {dec.engineSource === 'HYBRID_GEMINI' ? 'Gemini Hybrid' : 'Deterministic'}
                      </span>
                    </div>
                    <span className="font-mono-tabular text-slate-500">
                      {fmtTime(dec.timestamp)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">{dec.reason}</p>
                  {dec.riskRejectionReasons.length > 0 && (
                    <p className="text-[11px] text-amber-300/90">
                      Risk rejected: {dec.riskRejectionReasons[0]}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Editable Deterministic Risk Rules Summary */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-white/10">
          <div>
            <h3 className="text-base font-semibold text-white">Deterministic Risk Parameters</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Enforced server-side before every trade. AI proposals cannot override these limits.
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer min-h-[38px]">
            <input
              type="checkbox"
              checked={config.useGeminiAnalysis}
              onChange={(e) =>
                updateConfig(
                  { useGeminiAnalysis: e.target.checked },
                  e.target.checked
                    ? 'Gemini hybrid market analysis enabled.'
                    : 'Switched to deterministic-only signal engine.'
                )
              }
              className="accent-amber-500 w-4 h-4"
            />
            Hybrid Gemini AI
            <span className="text-slate-500">
              ({state.geminiConfigured ? 'Key ready' : 'Deterministic fallback'})
            </span>
          </label>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-4">
          <RiskNumberField
            label="Max Drawdown %"
            value={config.risk.maxAccountDrawdownPct}
            disabled={busy}
            min={1}
            max={80}
            step={1}
            onCommit={(v) => updateConfig({ risk: { maxAccountDrawdownPct: v } }, `Max drawdown set to ${v}%.`)}
          />
          <RiskNumberField
            label="Max Daily Loss %"
            value={config.risk.maxDailyLossPct}
            disabled={busy}
            min={0.5}
            max={50}
            step={0.5}
            onCommit={(v) => updateConfig({ risk: { maxDailyLossPct: v } }, `Max daily loss set to ${v}%.`)}
          />
          <RiskNumberField
            label="Max Exposure %"
            value={config.risk.maxPositionExposurePct}
            disabled={busy}
            min={5}
            max={100}
            step={5}
            onCommit={(v) => updateConfig({ risk: { maxPositionExposurePct: v } }, `Max exposure set to ${v}%.`)}
          />
          <RiskNumberField
            label="Max Leverage"
            value={config.risk.maxLeverageCap}
            disabled={busy}
            min={1.1}
            max={config.risk.experimentalX250Enabled ? 250 : 50}
            step={1}
            onCommit={(v) => updateConfig({ risk: { maxLeverageCap: v } }, `Max leverage cap set to ${v}x.`)}
          />
          <RiskNumberField
            label="Min Confidence %"
            value={config.risk.minConfidenceScore}
            disabled={busy}
            min={30}
            max={95}
            step={1}
            onCommit={(v) => updateConfig({ risk: { minConfidenceScore: v } }, `Min confidence set to ${v}%.`)}
          />
          <RiskNumberField
            label="Reinvest Profits %"
            value={config.risk.reinvestRealizedProfitPct}
            disabled={busy}
            min={0}
            max={100}
            step={5}
            onCommit={(v) => updateConfig({ risk: { reinvestRealizedProfitPct: v } }, `Realized profit reinvestment set to ${v}%.`)}
          />
        </div>
      </section>
    </div>
  );
}

function RiskNumberField({
  label,
  value,
  min,
  max,
  step,
  disabled,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  onCommit: (next: number) => void;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs text-slate-400">{label}</span>
      <input
        type="number"
        disabled={disabled}
        min={min}
        max={max}
        step={step}
        defaultValue={value}
        key={value}
        onBlur={(e) => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max && parsed !== value) {
            onCommit(parsed);
          }
        }}
        className="w-full min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-sm font-mono-tabular text-white"
      />
    </label>
  );
}
