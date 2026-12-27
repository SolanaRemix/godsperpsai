import { useEffect, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Clock,
  ListChecks,
  Lock,
  OctagonAlert,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Zap,
} from 'lucide-react';
import { api, fmtPrice, fmtTime, fmtUsd } from '../lib/api';
import { RiskProtectionGauges } from './LiveTickerAndRiskBar';
import {
  AssetSymbol,
  AutomationDurationHours,
  DashboardState,
  DirectionMode,
  NavTab,
  SessionExpirationPolicy,
} from '../types';

interface OverviewViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNavigate: (tab: NavTab, asset?: AssetSymbol) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
  onOpenWizard?: () => void;
}

function fmtCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.floor(msRemaining / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function OverviewView({
  state,
  onState,
  onNavigate,
  onNotify,
  onOpenWizard,
}: OverviewViewProps) {
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selectedDuration, setSelectedDuration] = useState<AutomationDurationHours>(4);
  const [selectedExpPolicy, setSelectedExpPolicy] = useState<SessionExpirationPolicy>(
    'STOP_NEW_ENTRIES_MANAGE_OPEN'
  );

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const { config, capital, markets, positions, decisions, worker, smartMoney } = state;
  const openPositions = positions.filter((p) => p.status !== 'CLOSED');
  const totalEquity =
    capital.availableCollateralUsd +
    capital.lockedCollateralUsd +
    capital.unrealizedPnlUsd;
  const netReturnPct =
    capital.initialCapitalUsd > 0
      ? ((totalEquity - capital.initialCapitalUsd) / capital.initialCapitalUsd) * 100
      : 0;
  const nextEvalSec =
    worker.nextEvaluationAt && worker.nextEvaluationAt > nowMs
      ? Math.ceil((worker.nextEvaluationAt - nowMs) / 1000)
      : 0;
  const targetNotionalUsd = config.risk.targetNotionalUsd ?? 10000;
  const maxNotionalUsd = config.risk.maxNotionalUsd ?? 10000;
  const riskPerTradeUsd = Number(((totalEquity * (config.risk.riskPerTradePct ?? 0.25)) / 100).toFixed(2));
  const maxOpenRiskUsd = Number(((totalEquity * (config.risk.maxAggregateOpenRiskPct ?? 0.5)) / 100).toFixed(2));
  const autoSession = state.automationSession ?? null;
  const sessionActive = autoSession?.status === 'ACTIVE';
  const sessionRemainingMs =
    autoSession && autoSession.status === 'ACTIVE'
      ? Math.max(0, autoSession.expiresAt - nowMs)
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

  async function handleEmergencyStopAll() {
    setBusy(true);
    try {
      const res = await api.setKillSwitch(true, 'Operator activated Emergency STOP ALL');
      onState(res.state);
      onNotify(
        `Emergency STOP ALL engaged. Closed ${res.closedCount ?? 0} position(s) and halted Autopilot.`,
        'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Emergency STOP ALL failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleStartTimedSession() {
    setBusy(true);
    try {
      const res = await api.startAutomationSession({
        durationHours: selectedDuration,
        directionMode: config.directionMode,
        expirationPolicy: selectedExpPolicy,
        maxNotionalUsd,
        maxLeverage: config.risk.maxLeverageCap,
      });
      onState(res.state);
      onNotify(
        `Started ${selectedDuration}h timed automation session (${selectedExpPolicy === 'CLOSE_AT_EXPIRATION' ? 'Close positions at expiry' : 'Stop new entries & manage open positions'}).`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to start timed session.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleStopTimedSession() {
    setBusy(true);
    try {
      const res = await api.stopAutomationSession();
      onState(res.state);
      onNotify('Timed automation session stopped.', 'warn');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to stop session.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleChangeSessionPolicy(policy: SessionExpirationPolicy) {
    setSelectedExpPolicy(policy);
    if (!sessionActive) return;
    setBusy(true);
    try {
      const res = await api.updateAutomationPolicy(policy);
      onState(res.state);
      onNotify(`Active session expiration policy updated to ${policy}.`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to update session policy.', 'error');
    } finally {
      setBusy(false);
    }
  }

  const cooldownActive = Boolean(capital.cooldownUntil && capital.cooldownUntil > nowMs);
  const cooldownMins = cooldownActive
    ? Math.ceil(((capital.cooldownUntil as number) - nowMs) / 60_000)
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
              <span className="font-medium text-amber-300">
                {state.activeNetwork === 'PAPER'
                  ? 'PAPER SIMULATED'
                  : state.activeNetwork === 'DEVNET'
                  ? 'DEVNET (READ-ONLY)'
                  : 'MAINNET BLOCKED'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-slate-300">
                <Lock className="w-3 h-3 text-amber-400" />
                Mainnet Locked
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                State: {worker.lifecycleState.replaceAll('_', ' ')}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular text-slate-300">
                Feed: {worker.wsConnected ? 'WS Live' : 'REST Fallback'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular text-amber-200/90">
                Next Eval: {nextEvalSec > 0 ? `${nextEvalSec}s` : 'Running'}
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
              Dynamic LONG/SHORT monitoring across Jupiter Perpetuals SOL, BTC, and ETH with up to{' '}
              {fmtUsd(targetNotionalUsd, 0)} risk-capped maximum notional ceiling (derived from realized equity &amp; collateral — never guaranteed borrowed capital).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onOpenWizard && (
              <button
                type="button"
                onClick={onOpenWizard}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-amber-400/30 text-amber-200 font-medium text-xs whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <ListChecks className="w-4 h-4" />
                13-Step Setup
              </button>
            )}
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
            <button
              type="button"
              disabled={busy}
              onClick={handleEmergencyStopAll}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-500/20 hover:bg-red-500/35 disabled:opacity-40 border border-red-400/50 text-red-100 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              title="Immediately close all open positions and halt automated trading."
            >
              <OctagonAlert className="w-4 h-4 text-red-400" />
              STOP ALL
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
                    {mode === 'BOTH' ? 'DYNAMIC' : mode}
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
                    { risk: { defaultLeverage: 2, maxLeverageCap: 5, experimentalX250Enabled: false } },
                    'Reset to V1.0 safety profile (2x default, 5x hard max).'
                  )
                }
                className="min-h-[40px] flex-1 px-3 rounded-xl text-xs font-medium border cursor-pointer transition-colors whitespace-nowrap bg-emerald-500/15 border-emerald-400/35 text-emerald-200 hover:bg-emerald-500/20"
              >
                2x / 5x Safety Profile
              </button>
              <div
                className="min-h-[40px] flex-1 inline-flex items-center justify-center gap-1.5 px-3 rounded-xl text-xs font-medium border bg-black/40 border-white/10 text-slate-400 whitespace-nowrap"
                title="Universal GODS V1.0 hard ceiling: X250 is permanently disabled."
              >
                <Zap className="w-3.5 h-3.5 text-slate-500" />
                X250 Disabled (Max 5x)
              </div>
            </div>
          </div>
        </div>

        {/* V1.4 Timed Automation Duration & Safe Expiration Policy */}
        <div className="mt-5 pt-5 border-t border-white/10 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Clock className="w-3.5 h-3.5 text-amber-300" />
              <span className="font-semibold text-white">Timed Automation Session</span>
              {autoSession && (
                <span
                  className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                    autoSession.status === 'ACTIVE'
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/35'
                      : autoSession.status === 'EXPIRED'
                      ? 'bg-amber-500/15 text-amber-200 border-amber-400/35'
                      : 'bg-white/5 text-slate-300 border-white/15'
                  }`}
                >
                  {autoSession.status} · {autoSession.durationHours}H
                </span>
              )}
              {sessionActive && (
                <span className="font-mono-tabular text-amber-200 font-semibold">
                  {fmtCountdown(sessionRemainingMs)} remaining
                </span>
              )}
              {autoSession && (
                <span className="font-mono-tabular text-slate-400">
                  Trades: {autoSession.tradeCount} · Session PnL:{' '}
                  <strong className={autoSession.sessionPnlUsd >= 0 ? 'text-emerald-300' : 'text-red-300'}>
                    {autoSession.sessionPnlUsd >= 0 ? '+' : ''}
                    {fmtUsd(autoSession.sessionPnlUsd)}
                  </strong>
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-xl bg-black/40 border border-white/10 p-0.5">
                {([1, 4, 8, 24] as AutomationDurationHours[]).map((hrs) => (
                  <button
                    key={hrs}
                    type="button"
                    disabled={busy}
                    onClick={() => setSelectedDuration(hrs)}
                    className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-mono-tabular font-semibold cursor-pointer ${
                      selectedDuration === hrs
                        ? 'bg-amber-500 text-slate-950'
                        : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    {hrs}H
                  </button>
                ))}
              </div>

              <div className="inline-flex flex-wrap rounded-xl bg-black/40 border border-white/10 p-0.5 gap-0.5">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleChangeSessionPolicy('STOP_NEW_ENTRIES_MANAGE_OPEN')}
                  className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium cursor-pointer ${
                    (sessionActive ? autoSession?.expirationPolicy : selectedExpPolicy) ===
                    'STOP_NEW_ENTRIES_MANAGE_OPEN'
                      ? 'bg-sky-500/25 text-sky-200 border border-sky-400/35'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Expiry: Stop New Entries &amp; Keep SL/TP Active
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleChangeSessionPolicy('CLOSE_AT_EXPIRATION')}
                  className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-medium cursor-pointer ${
                    (sessionActive ? autoSession?.expirationPolicy : selectedExpPolicy) ===
                    'CLOSE_AT_EXPIRATION'
                      ? 'bg-amber-500/25 text-amber-200 border border-amber-400/35'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  Expiry: Close Positions Automatically
                </button>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busy || config.killSwitchActive || config.signerRevoked}
              onClick={() => void handleStartTimedSession()}
              className="min-h-[40px] px-4 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-40 border border-emerald-400/40 text-xs font-semibold text-emerald-200 whitespace-nowrap cursor-pointer"
            >
              {sessionActive ? `Restart ${selectedDuration}H Session` : `Start ${selectedDuration}H Session`}
            </button>
            {sessionActive && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleStopTimedSession()}
                className="min-h-[40px] px-3.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-xs font-medium text-slate-200 whitespace-nowrap cursor-pointer"
              >
                End Session
              </button>
            )}
          </div>
        </div>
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
          <div className="text-xs text-slate-400">Risk Budget &amp; Capacity</div>
          <div
            className={`text-2xl font-semibold font-mono-tabular mt-1 ${
              capital.currentDrawdownPct >= config.risk.maxAccountDrawdownPct * 0.7
                ? 'text-red-400'
                : 'text-white'
            }`}
          >
            {fmtUsd(targetNotionalUsd, 0)}
            <span className="text-xs font-normal text-slate-400 ml-1.5">
              max {fmtUsd(maxNotionalUsd, 0)}
            </span>
          </div>
          <div className="text-xs font-mono-tabular text-slate-400 mt-1">
            Risk {fmtUsd(riskPerTradeUsd)} ({config.risk.riskPerTradePct ?? 0.25}%) · Open cap {fmtUsd(maxOpenRiskUsd)} · DD {capital.currentDrawdownPct.toFixed(1)}%/{config.risk.maxAccountDrawdownPct}%
          </div>
        </div>
      </section>

      <RiskProtectionGauges
        state={state}
        onState={onState}
        onNotify={onNotify}
        onNavigate={(tab) => onNavigate(tab)}
      />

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
            const smSig = smartMoney?.signals?.[asset];
            const positive = (snap?.change24hPct ?? 0) >= 0;
            const mtf = snap?.multiTimeframe;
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

                {/* Independent LONG / SHORT Score & Confidence */}
                <div className="grid grid-cols-2 gap-2 mt-3">
                  <div className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-1.5">
                    <div className="text-[10px] uppercase tracking-wide text-slate-400">LONG Score</div>
                    <div className="text-xs font-semibold font-mono-tabular text-emerald-300">
                      {latestDecision?.longScore !== undefined ? `${latestDecision.longScore}/100` : '—'}
                    </div>
                  </div>
                  <div className="rounded-lg bg-black/35 border border-white/10 px-2.5 py-1.5">
                    <div className="text-[10px] uppercase tracking-wide text-slate-400">SHORT Score</div>
                    <div className="text-xs font-semibold font-mono-tabular text-red-300">
                      {latestDecision?.shortScore !== undefined ? `${latestDecision.shortScore}/100` : '—'}
                    </div>
                  </div>
                </div>

                {/* Multi-Timeframe Agreement (1m / 5m / 15m / 1h / 4h) */}
                {mtf && mtf.timeframes.length > 0 && (
                  <div className="flex items-center justify-between gap-1.5 mt-2.5">
                    <div className="flex items-center gap-1">
                      {mtf.timeframes.map((tf) => (
                        <span
                          key={tf.timeframe}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-mono-tabular border ${
                            tf.bias === 'BULLISH'
                              ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                              : tf.bias === 'BEARISH'
                              ? 'bg-red-500/15 border-red-400/30 text-red-300'
                              : 'bg-white/5 border-white/10 text-slate-400'
                          }`}
                        >
                          {tf.timeframe}
                        </span>
                      ))}
                    </div>
                    <span className="text-[10px] font-mono-tabular text-slate-400">
                      MTF {mtf.agreementPct}%
                    </span>
                  </div>
                )}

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
                    Signal:{' '}
                    {latestDecision
                      ? `${latestDecision.action} ${latestDecision.confidence}%`
                      : 'Pending'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular">
                    SM:{' '}
                    {smartMoney?.status === 'ACTIVE' && smSig && !smSig.stale && smSig.side !== 'NEUTRAL'
                      ? `${smSig.side} (${smSig.supportingWallets})`
                      : smartMoney?.status ?? 'NOT_CONFIGURED'}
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
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span
                        className={`font-semibold ${
                          pos.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {pos.side}
                      </span>
                      <span className="font-semibold text-white">{pos.asset}-PERP</span>
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/30 text-[10px] font-mono-tabular text-amber-200">
                        PAPER SIMULATED
                      </span>
                      {pos.breakEvenActivated && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/30 text-[10px] font-mono-tabular text-emerald-200">
                          BE
                        </span>
                      )}
                      {pos.trailingStopActive && (
                        <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/30 text-[10px] font-mono-tabular text-cyan-200">
                          TRAILING
                        </span>
                      )}
                      {pos.partialTpTaken && (
                        <span className="px-1.5 py-0.5 rounded bg-white/10 border border-white/15 text-[10px] font-mono-tabular text-slate-200">
                          PARTIAL TP
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-mono-tabular text-slate-400 mt-1">
                      {pos.leverage}x · Size {fmtUsd(pos.sizeUsd)} · Entry {fmtPrice(pos.entryPrice, pos.asset)} · Mark{' '}
                      {fmtPrice(pos.markPrice, pos.asset)} · SL {fmtPrice(pos.stopLossPrice, pos.asset)} · Liq{' '}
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

        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-4 pt-4">
          <RiskNumberField
            label="Target Notional $"
            value={targetNotionalUsd}
            disabled={busy}
            min={50}
            max={10000}
            step={250}
            onCommit={(v) =>
              updateConfig(
                { risk: { targetNotionalUsd: Math.min(10000, Math.max(50, v)) } },
                `Target notional ceiling set to $${Math.min(10000, Math.max(50, v)).toLocaleString()}.`
              )
            }
          />
          <RiskNumberField
            label="Max Notional $"
            value={maxNotionalUsd}
            disabled={busy}
            min={50}
            max={10000}
            step={250}
            onCommit={(v) =>
              updateConfig(
                { risk: { maxNotionalUsd: Math.min(10000, Math.max(50, v)) } },
                `Max notional ceiling set to $${Math.min(10000, Math.max(50, v)).toLocaleString()}.`
              )
            }
          />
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
            max={5}
            step={0.5}
            onCommit={(v) => updateConfig({ risk: { maxLeverageCap: Math.min(5, v) } }, `Max leverage cap set to ${Math.min(5, v)}x.`)}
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
