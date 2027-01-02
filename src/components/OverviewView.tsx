import { useEffect, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock,
  ListChecks,
  Lock,
  OctagonAlert,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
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

interface ProfitPreset {
  id: 'steady' | 'balanced' | 'turbo';
  label: string;
  summary: string;
  defaultLeverage: number;
  maxLeverageCap: number;
  minConfidenceScore: number;
  reinvestRealizedProfitPct: number;
}

const PROFIT_PRESETS: ProfitPreset[] = [
  {
    id: 'steady',
    label: 'Steady Compound · 2x',
    summary: 'Conservative entries · 75% profit compounding',
    defaultLeverage: 2,
    maxLeverageCap: 3,
    minConfidenceScore: 68,
    reinvestRealizedProfitPct: 75,
  },
  {
    id: 'balanced',
    label: 'Smart Profit · 3x',
    summary: 'Balanced Jupiter Perps edge · 85% compounding',
    defaultLeverage: 3,
    maxLeverageCap: 5,
    minConfidenceScore: 62,
    reinvestRealizedProfitPct: 85,
  },
  {
    id: 'turbo',
    label: 'Max Profit · 5x Cap',
    summary: 'High-conviction momentum · 100% compounding',
    defaultLeverage: 4,
    maxLeverageCap: 5,
    minConfidenceScore: 58,
    reinvestRealizedProfitPct: 100,
  },
];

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
  const [proOpen, setProOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selectedDuration, setSelectedDuration] = useState<AutomationDurationHours>(4);
  const [selectedExpPolicy, setSelectedExpPolicy] = useState<SessionExpirationPolicy>(
    'STOP_NEW_ENTRIES_MANAGE_OPEN'
  );

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const { config, capital, markets, positions, decisions, worker } = state;
  const caps = state.auth.capabilities;
  const canManageBot = Boolean(caps?.canManageBot);
  const canOperateTrading = Boolean(caps?.canOperateTrading);
  const canTriggerKillSwitch = Boolean(caps?.canTriggerKillSwitch);
  const canClearKillSwitch = Boolean(caps?.canClearKillSwitch);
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
  const autoSession = state.automationSession ?? null;
  const sessionActive = autoSession?.status === 'ACTIVE';
  const sessionRemainingMs =
    autoSession && autoSession.status === 'ACTIVE'
      ? Math.max(0, autoSession.expiresAt - nowMs)
      : 0;

  const activePresetId =
    PROFIT_PRESETS.find(
      (p) =>
        Math.abs(config.risk.defaultLeverage - p.defaultLeverage) < 0.25 &&
        Math.abs(config.risk.maxLeverageCap - p.maxLeverageCap) < 0.25
    )?.id ?? null;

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

  async function handleApplyPreset(preset: ProfitPreset) {
    await updateConfig(
      {
        directionMode: 'BOTH',
        risk: {
          defaultLeverage: preset.defaultLeverage,
          maxLeverageCap: preset.maxLeverageCap,
          minConfidenceScore: preset.minConfidenceScore,
          reinvestRealizedProfitPct: preset.reinvestRealizedProfitPct,
          experimentalX250Enabled: false,
        },
      },
      `Applied ${preset.label} smart profit profile.`
    );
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
      onNotify('Live Jupiter market prices refreshed.', 'info');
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
      onNotify('Native Jupiter Smart AI scan completed.', 'info');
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
      const res = await api.setKillSwitch(true, 'Operator activated Emergency Stop All');
      onState(res.state);
      onNotify(
        `Emergency Stop engaged. Closed ${res.closedCount ?? 0} position(s) and halted Smart Bot.`,
        'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Emergency Stop failed', 'error');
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
      onNotify(`Started ${selectedDuration}h timed automation session.`, 'info');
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
      onNotify('Active session expiration policy updated.', 'info');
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
      {/* Kill Switch Banner */}
      {config.killSwitchActive && (
        <div className="glass-panel-crimson rounded-3xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-[#F43F9E] shrink-0 mt-0.5" />
            <div>
              <h2 className="text-sm font-semibold text-pink-100">
                Global Kill Switch Active
              </h2>
              <p className="text-xs text-pink-200/80 mt-0.5">
                {config.killSwitchReason ?? 'Emergency halt engaged.'} All automated entries are paused.
              </p>
            </div>
          </div>
          {canClearKillSwitch && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await api.setKillSwitch(false);
                  onState(res.state);
                  onNotify('Kill switch cleared. Smart Bot ready to resume.', 'warn');
                } catch (err) {
                  onNotify(err instanceof Error ? err.message : 'Failed to clear kill switch', 'error');
                } finally {
                  setBusy(false);
                }
              }}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#F43F9E]/25 hover:bg-[#F43F9E]/35 border border-[#F43F9E]/45 text-xs font-semibold text-pink-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              Clear Kill Switch
            </button>
          )}
        </div>
      )}

      {/* Hero: Simple Smart Profit Bot Command Deck */}
      <section className="glass-panel-quantum solana-border-glow rounded-3xl p-5 sm:p-7">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6 pb-6 border-b border-white/10">
          <div className="space-y-2">
            {/* Clean Unboxed Metadata Line */}
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[#a8a3c4]">
              <span className="font-medium text-[#14F195]">
                {state.activeNetwork === 'PAPER'
                  ? 'Paper Mode'
                  : state.activeNetwork === 'DEVNET'
                  ? 'Solana Devnet'
                  : 'Solana Mainnet'}
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-[#d9d4f7]">
                {state.mainnetLock ? (
                  <>
                    <Lock className="w-3 h-3 text-[#F43F9E]" />
                    Mainnet Locked
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-3 h-3 text-[#14F195]" />
                    Mainnet Ready
                  </>
                )}
              </span>
              <span aria-hidden="true">·</span>
              <span>Native Jupiter Smart AI</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular text-[#D8B4FE]">
                {nextEvalSec > 0 ? `Next scan ${nextEvalSec}s` : 'Scanning live'}
              </span>
              {sessionActive && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-tabular text-[#14F195]">
                    Session {fmtCountdown(sessionRemainingMs)}
                  </span>
                </>
              )}
            </div>

            <h2 className="text-2xl sm:text-4xl font-semibold tracking-tight text-white">
              Smart Profit Bot is{' '}
              <span
                className={
                  config.status === 'RUNNING'
                    ? 'solana-text-gradient'
                    : config.status === 'PAUSED'
                    ? 'text-[#D8B4FE]'
                    : 'text-[#F43F9E]'
                }
              >
                {config.status === 'RUNNING'
                  ? 'Running'
                  : config.status === 'PAUSED'
                  ? 'Paused'
                  : 'Stopped'}
              </span>
            </h2>

            <p className="text-sm text-[#b6b1d1] max-w-2xl leading-relaxed">
              Autonomous Solana Jupiter Perpetuals trading across {config.selectedAssets.join(', ')} with automatic
              stop-loss, take-profit, profit compounding ({config.risk.reinvestRealizedProfitPct}%), and a strict{' '}
              {config.risk.maxLeverageCap}x safety ceiling.
            </p>
          </div>

          {/* Primary Action Controls (Gated by Server Capabilities) */}
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {canManageBot && (
              <>
                <button
                  type="button"
                  disabled={busy || config.status === 'RUNNING' || config.killSwitchActive || config.signerRevoked}
                  onClick={() => updateConfig({ status: 'RUNNING' }, `Smart Profit Bot started on ${state.activeNetwork}.`)}
                  className="solana-cta-btn min-h-[46px] inline-flex items-center gap-2 px-6 py-2.5 rounded-2xl disabled:opacity-40 disabled:cursor-not-allowed font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="w-4 h-4 fill-current" />
                  Start Bot
                </button>

                <button
                  type="button"
                  disabled={busy || config.status === 'PAUSED'}
                  onClick={() => updateConfig({ status: 'PAUSED' }, 'Smart Bot paused.')}
                  className="min-h-[46px] inline-flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-white/[0.06] hover:bg-[#9945FF]/20 disabled:opacity-40 disabled:cursor-not-allowed border border-white/12 hover:border-[#9945FF]/40 text-white font-medium text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <Pause className="w-4 h-4 text-[#D8B4FE]" />
                  Pause
                </button>

                <button
                  type="button"
                  disabled={busy || config.status === 'STOPPED'}
                  onClick={() => updateConfig({ status: 'STOPPED' }, 'Smart Bot stopped.')}
                  className="min-h-[46px] inline-flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-white/[0.05] hover:bg-white/[0.1] disabled:opacity-40 disabled:cursor-not-allowed border border-white/12 text-[#d9d4f7] font-medium text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <Square className="w-4 h-4" />
                  Stop
                </button>
              </>
            )}

            {canTriggerKillSwitch && (
              <button
                type="button"
                disabled={busy}
                onClick={handleEmergencyStopAll}
                className="min-h-[46px] inline-flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-[#F43F9E]/18 hover:bg-[#F43F9E]/32 disabled:opacity-40 border border-[#F43F9E]/45 text-pink-100 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                title="Immediately close all open positions and halt automated trading."
              >
                <OctagonAlert className="w-4 h-4 text-[#F43F9E]" />
                Stop All
              </button>
            )}

            {!canManageBot && !canTriggerKillSwitch && (
              <div className="min-h-[42px] inline-flex items-center gap-2 px-4 rounded-2xl bg-white/[0.04] border border-white/10 text-xs text-[#a8a3c4]">
                <Lock className="w-3.5 h-3.5 text-[#D8B4FE]" />
                <span>Bot controls managed by Set-Admin</span>
              </div>
            )}
          </div>
        </div>

        {/* Simple One-Click Smart Profit Profiles */}
        <div className="pt-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[#c7c2e2]">
              {canManageBot ? 'One-Click Profit Mode' : 'Active Profit Profile (Read-Only)'}
            </span>
            <span className="text-xs font-mono-tabular text-[#a8a3c4]">
              Active: {config.risk.defaultLeverage}x default · {config.risk.maxLeverageCap}x cap · {config.directionMode === 'BOTH' ? 'Auto Long/Short' : config.directionMode}
            </span>
          </div>

          {canManageBot && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {PROFIT_PRESETS.map((preset) => {
                const selected = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleApplyPreset(preset)}
                    className={`text-left rounded-2xl px-4 py-3.5 border transition-all duration-150 cursor-pointer ${
                      selected
                        ? 'bg-gradient-to-r from-[#14F195]/14 via-[#9945FF]/16 to-[#F43F9E]/12 border-[#14F195]/50 shadow-[0_8px_24px_-12px_rgba(20,241,149,0.45)]'
                        : 'bg-white/[0.03] hover:bg-white/[0.06] border-white/10 hover:border-[#9945FF]/35'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-white">{preset.label}</span>
                      <span
                        className={`text-[11px] font-mono-tabular font-medium ${
                          selected ? 'text-[#14F195]' : 'text-[#8f89b0]'
                        }`}
                      >
                        {selected ? 'Active' : 'Select'}
                      </span>
                    </div>
                    <p className="text-xs text-[#a8a3c4] mt-1">{preset.summary}</p>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 4-Column Quantum Glass Equity & Profit Metrics */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="glass-panel rounded-2xl p-5">
          <div className="text-xs text-[#a8a3c4]">
            Account Equity ({state.activeNetwork === 'PAPER' ? 'Paper' : state.activeNetwork === 'DEVNET' ? 'Devnet' : 'Mainnet'})
          </div>
          <div className="text-2xl sm:text-3xl font-semibold font-mono-tabular text-white mt-1.5">
            {fmtUsd(totalEquity)}
          </div>
          <div
            className={`text-xs font-mono-tabular mt-1.5 ${
              netReturnPct >= 0 ? 'text-[#14F195]' : 'text-[#F43F9E]'
            }`}
          >
            {netReturnPct >= 0 ? '+' : ''}
            {netReturnPct.toFixed(2)}% vs {fmtUsd(capital.initialCapitalUsd, 0)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="text-xs text-[#a8a3c4]">Realized Profit</div>
          <div
            className={`text-2xl sm:text-3xl font-semibold font-mono-tabular mt-1.5 ${
              capital.realizedProfitTotalUsd >= 0 ? 'text-[#14F195]' : 'text-[#F43F9E]'
            }`}
          >
            {capital.realizedProfitTotalUsd >= 0 ? '+' : ''}
            {fmtUsd(capital.realizedProfitTotalUsd)}
          </div>
          <div className="text-xs font-mono-tabular text-[#a8a3c4] mt-1.5">
            Open PnL{' '}
            <span className={capital.unrealizedPnlUsd >= 0 ? 'text-[#14F195]' : 'text-[#F43F9E]'}>
              {capital.unrealizedPnlUsd >= 0 ? '+' : ''}
              {fmtUsd(capital.unrealizedPnlUsd)}
            </span>
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="text-xs text-[#a8a3c4]">Available Collateral</div>
          <div className="text-2xl sm:text-3xl font-semibold font-mono-tabular text-white mt-1.5">
            {fmtUsd(capital.availableCollateralUsd)}
          </div>
          <div className="text-xs font-mono-tabular text-[#a8a3c4] mt-1.5">
            In trades {fmtUsd(capital.lockedCollateralUsd)}
          </div>
        </div>

        <div className="glass-panel rounded-2xl p-5">
          <div className="text-xs text-[#a8a3c4]">Trade Capacity</div>
          <div className="text-2xl sm:text-3xl font-semibold font-mono-tabular text-white mt-1.5">
            {fmtUsd(targetNotionalUsd, 0)}
          </div>
          <div className="text-xs font-mono-tabular text-[#a8a3c4] mt-1.5">
            Risk {fmtUsd(riskPerTradeUsd)}/trade · Cap {fmtUsd(maxNotionalUsd, 0)}
          </div>
        </div>
      </section>

      {/* Precision SVG Radial Quantum Gauges */}
      <RiskProtectionGauges
        state={state}
        onState={onState}
        onNotify={onNotify}
        onNavigate={(tab) => onNavigate(tab)}
      />

      {/* Cooldown Notice (only when triggered) */}
      {(cooldownActive || capital.consecutiveLosses >= config.risk.maxConsecutiveLosses) && (
        <div className="glass-panel-crimson rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-pink-100">
            Protection pause active: {cooldownActive ? `${cooldownMins}m cooldown remaining` : 'Consecutive loss limit reached'}.
            New entries resume automatically once cleared.
          </div>
          {canManageBot && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  onState(await api.resetCooldown());
                  onNotify('Cooldown and loss streak reset.', 'warn');
                } catch (err) {
                  onNotify(err instanceof Error ? err.message : 'Reset failed', 'error');
                } finally {
                  setBusy(false);
                }
              }}
              className="min-h-[38px] px-4 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
            >
              Reset Cooldown
            </button>
          )}
        </div>
      )}

      {/* Live Jupiter Perpetual Markets (SOL / BTC / ETH) */}
      <section className="space-y-3.5">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-base font-semibold text-white">Live Solana Perpetual Markets</h3>
          {canOperateTrading && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={handleAnalyzeNow}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-[#9945FF]/20 hover:bg-[#9945FF]/32 border border-[#9945FF]/40 text-xs font-medium text-[#e9ddff] whitespace-nowrap cursor-pointer transition-colors"
              >
                <Zap className="w-3.5 h-3.5 text-[#14F195]" />
                Scan AI Signals
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleRefreshMarkets}
                className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center rounded-xl bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-[#c7c2e2] cursor-pointer transition-colors"
                aria-label="Refresh market prices"
              >
                <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
              </button>
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
            const snap = markets.find((m) => m.asset === asset);
            const latestDecision = decisions.find((d) => d.asset === asset);
            const positive = (snap?.change24hPct ?? 0) >= 0;
            const longScore = latestDecision?.longScore ?? 50;
            const shortScore = latestDecision?.shortScore ?? 50;
            const totalScore = Math.max(1, longScore + shortScore);
            const longPct = Math.round((longScore / totalScore) * 100);
            const mtf = snap?.multiTimeframe;

            return (
              <button
                key={asset}
                type="button"
                onClick={() => onNavigate('markets', asset)}
                className="glass-panel hover:border-[#9945FF]/45 text-left rounded-2xl p-5 cursor-pointer transition-all duration-150 hover:-translate-y-0.5"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="text-base font-semibold text-white">{asset}-PERP</div>
                  <div
                    className={`inline-flex items-center text-xs font-mono-tabular font-medium ${
                      positive ? 'text-[#14F195]' : 'text-[#F43F9E]'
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

                <div className="text-2xl sm:text-3xl font-semibold font-mono-tabular text-white mt-2">
                  {snap && snap.price > 0 ? fmtPrice(snap.price, asset) : 'Unavailable'}
                </div>

                {/* Clean Long vs Short Pressure Bar */}
                <div className="mt-4 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-mono-tabular">
                    <span className="text-[#14F195]">Long {longScore}</span>
                    <span className="text-[#a8a3c4]">
                      {latestDecision ? `${latestDecision.action} · ${latestDecision.confidence}%` : 'Scanning'}
                    </span>
                    <span className="text-[#F43F9E]">Short {shortScore}</span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden flex">
                    <div
                      className="h-full bg-gradient-to-r from-[#14F195] to-[#9945FF]"
                      style={{ width: `${longPct}%` }}
                    />
                    <div
                      className="h-full bg-gradient-to-r from-[#9945FF] to-[#F43F9E]"
                      style={{ width: `${100 - longPct}%` }}
                    />
                  </div>
                </div>

                {/* Unboxed clean metadata */}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#a8a3c4] mt-3.5 pt-3 border-t border-white/10">
                  <span>
                    Trend{' '}
                    <strong
                      className={
                        snap?.indicators.trendBias === 'BULLISH'
                          ? 'text-[#14F195] font-medium'
                          : snap?.indicators.trendBias === 'BEARISH'
                          ? 'text-[#F43F9E] font-medium'
                          : 'text-white font-medium'
                      }
                    >
                      {snap?.indicators.trendBias ?? 'Neutral'}
                    </strong>
                  </span>
                  {mtf && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-tabular">MTF {mtf.agreementPct}%</span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span className="text-[#D8B4FE]">Open chart</span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Open Positions & Recent Smart AI Decisions */}
      <section className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <div className="glass-panel rounded-3xl p-5 sm:p-6 flex flex-col">
          <div className="flex items-center justify-between pb-3.5 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">
              Open Positions ({openPositions.length}/{config.risk.maxOpenPositions})
            </h3>
            <button
              type="button"
              onClick={() => onNavigate('positions')}
              className="text-xs font-medium text-[#14F195] hover:underline cursor-pointer"
            >
              Manage all
            </button>
          </div>
          {openPositions.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm text-[#d9d4f7]">No open positions right now</p>
              <p className="text-xs text-[#8f89b0]">
                Smart Bot monitors SOL, BTC, and ETH continuously and enters automatically on high-confidence signals.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/[0.08] mt-1">
              {openPositions.map((pos) => (
                <div
                  key={pos.id}
                  className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span
                        className={`font-semibold ${
                          pos.side === 'LONG' ? 'text-[#14F195]' : 'text-[#F43F9E]'
                        }`}
                      >
                        {pos.side}
                      </span>
                      <span className="font-semibold text-white">{pos.asset}-PERP</span>
                      <span className="text-xs font-mono-tabular text-[#D8B4FE]">
                        {pos.leverage}x
                      </span>
                      {pos.trailingStopActive && (
                        <span className="text-xs text-[#14F195]">· Trailing</span>
                      )}
                      {pos.breakEvenActivated && (
                        <span className="text-xs text-[#a8a3c4]">· Break-Even</span>
                      )}
                    </div>
                    <div className="text-xs font-mono-tabular text-[#a8a3c4] mt-1">
                      Size {fmtUsd(pos.sizeUsd)} · Entry {fmtPrice(pos.entryPrice, pos.asset)} · Mark{' '}
                      {fmtPrice(pos.markPrice, pos.asset)} · SL {fmtPrice(pos.stopLossPrice, pos.asset)}
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <div
                      className={`text-sm font-semibold font-mono-tabular ${
                        pos.unrealizedPnlUsd >= 0 ? 'text-[#14F195]' : 'text-[#F43F9E]'
                      }`}
                    >
                      {pos.unrealizedPnlUsd >= 0 ? '+' : ''}
                      {fmtUsd(pos.unrealizedPnlUsd)}
                    </div>
                    {canOperateTrading && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleClosePosition(pos.id)}
                        className="min-h-[36px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-[#F43F9E]/22 border border-white/12 hover:border-[#F43F9E]/45 text-xs font-medium text-white cursor-pointer transition-colors"
                      >
                        Close
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="glass-panel rounded-3xl p-5 sm:p-6 flex flex-col">
          <div className="flex items-center justify-between pb-3.5 border-b border-white/10">
            <h3 className="text-base font-semibold text-white">Recent Smart AI Signals</h3>
            <button
              type="button"
              onClick={() => onNavigate('activity')}
              className="text-xs font-medium text-[#D8B4FE] hover:underline cursor-pointer"
            >
              View audit log
            </button>
          </div>
          {decisions.length === 0 ? (
            <div className="py-10 text-center space-y-2">
              <p className="text-sm text-[#d9d4f7]">No AI signals recorded yet</p>
              <p className="text-xs text-[#8f89b0]">
                Click &ldquo;Scan AI Signals&rdquo; to evaluate SOL, BTC, and ETH right now.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-white/[0.08] mt-1">
              {decisions.slice(0, 5).map((dec) => (
                <div key={dec.id} className="py-3 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span
                        className={`font-semibold ${
                          dec.action === 'LONG'
                            ? 'text-[#14F195]'
                            : dec.action === 'SHORT'
                            ? 'text-[#F43F9E]'
                            : dec.action === 'CLOSE'
                            ? 'text-[#D8B4FE]'
                            : 'text-[#c7c2e2]'
                        }`}
                      >
                        {dec.action}
                      </span>
                      <span className="font-medium text-white">{dec.asset}</span>
                      <span className="font-mono-tabular text-[#a8a3c4]">
                        {dec.confidence}% conf
                      </span>
                    </div>
                    <span className="font-mono-tabular text-[#7a7498]">
                      {fmtTime(dec.timestamp)}
                    </span>
                  </div>
                  <p className="text-xs text-[#a8a3c4] leading-relaxed">{dec.reason}</p>
                  {dec.riskRejectionReasons.length > 0 && (
                    <p className="text-[11px] text-[#F9A8D4]">
                      Shield blocked: {dec.riskRejectionReasons[0]}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Collapsible "Under the Hood · Pro Controls" — Visible only to server-verified Set-Admin */}
      {canManageBot && (
      <section className="glass-panel rounded-3xl overflow-hidden">
        <button
          type="button"
          onClick={() => setProOpen((v) => !v)}
          aria-expanded={proOpen}
          className="w-full px-5 sm:px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
        >
          <div className="flex items-center gap-3">
            <SlidersHorizontal className="w-4 h-4 text-[#9945FF] shrink-0" />
            <div>
              <h3 className="text-sm sm:text-base font-semibold text-white">
                Under the Hood · Pro Automation &amp; Risk Controls
              </h3>
              <p className="text-xs text-[#a8a3c4]">
                Timed sessions, market filters, direction overrides, and all 8 deterministic risk limits
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D8B4FE] whitespace-nowrap shrink-0">
            {proOpen ? 'Hide' : 'Configure'}
            {proOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </span>
        </button>

        {proOpen && (
          <div className="px-5 sm:px-6 pb-6 pt-4 border-t border-white/10 space-y-6">
            {/* Direction & Active Markets */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-2">
                <label className="text-xs font-medium text-[#a8a3c4] block">
                  Direction Permission
                </label>
                <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/35 border border-white/10">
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
                            ? 'bg-[#9945FF] text-white font-semibold'
                            : 'text-[#a8a3c4] hover:text-white'
                        }`}
                      >
                        {mode === 'BOTH' ? 'Auto Both' : mode}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-xs font-medium text-[#a8a3c4] block">
                  Active Perpetual Markets
                </label>
                <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-black/35 border border-white/10">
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
                            ? 'bg-[#14F195]/20 text-[#14F195] border border-[#14F195]/40'
                            : 'text-[#8f89b0] hover:text-white border border-transparent'
                        }`}
                      >
                        {asset}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Timed Automation Session */}
            <div className="pt-5 border-t border-white/10 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Clock className="w-3.5 h-3.5 text-[#14F195]" />
                  <span className="font-semibold text-white">Timed Automation Session</span>
                  {sessionActive && (
                    <span className="font-mono-tabular text-[#14F195]">
                      {fmtCountdown(sessionRemainingMs)} remaining
                    </span>
                  )}
                  {autoSession && (
                    <span className="font-mono-tabular text-[#a8a3c4]">
                      · {autoSession.tradeCount} trades · PnL{' '}
                      <strong className={autoSession.sessionPnlUsd >= 0 ? 'text-[#14F195]' : 'text-[#F43F9E]'}>
                        {autoSession.sessionPnlUsd >= 0 ? '+' : ''}
                        {fmtUsd(autoSession.sessionPnlUsd)}
                      </strong>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-xl bg-black/35 border border-white/10 p-0.5">
                    {([1, 4, 8, 24] as AutomationDurationHours[]).map((hrs) => (
                      <button
                        key={hrs}
                        type="button"
                        disabled={busy}
                        onClick={() => setSelectedDuration(hrs)}
                        className={`min-h-[34px] px-3 rounded-lg text-[11px] font-mono-tabular font-semibold cursor-pointer ${
                          selectedDuration === hrs
                            ? 'bg-[#9945FF] text-white'
                            : 'text-[#a8a3c4] hover:text-white'
                        }`}
                      >
                        {hrs}H
                      </button>
                    ))}
                  </div>

                  <div className="inline-flex flex-wrap rounded-xl bg-black/35 border border-white/10 p-0.5 gap-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleChangeSessionPolicy('STOP_NEW_ENTRIES_MANAGE_OPEN')}
                      className={`min-h-[34px] px-3 rounded-lg text-[11px] font-medium cursor-pointer ${
                        (sessionActive ? autoSession?.expirationPolicy : selectedExpPolicy) ===
                        'STOP_NEW_ENTRIES_MANAGE_OPEN'
                          ? 'bg-[#14F195]/20 text-[#14F195]'
                          : 'text-[#a8a3c4] hover:text-white'
                      }`}
                    >
                      Keep SL/TP on Expiry
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleChangeSessionPolicy('CLOSE_AT_EXPIRATION')}
                      className={`min-h-[34px] px-3 rounded-lg text-[11px] font-medium cursor-pointer ${
                        (sessionActive ? autoSession?.expirationPolicy : selectedExpPolicy) ===
                        'CLOSE_AT_EXPIRATION'
                          ? 'bg-[#F43F9E]/22 text-pink-100'
                          : 'text-[#a8a3c4] hover:text-white'
                      }`}
                    >
                      Auto-Close on Expiry
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={busy || config.killSwitchActive || config.signerRevoked}
                  onClick={() => void handleStartTimedSession()}
                  className="min-h-[40px] px-4 rounded-xl bg-[#14F195]/20 hover:bg-[#14F195]/30 disabled:opacity-40 border border-[#14F195]/40 text-xs font-semibold text-[#14F195] whitespace-nowrap cursor-pointer"
                >
                  {sessionActive ? `Restart ${selectedDuration}H` : `Start ${selectedDuration}H Session`}
                </button>
                {sessionActive && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleStopTimedSession()}
                    className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
                  >
                    End Session
                  </button>
                )}
              </div>
            </div>

            {/* 8 Deterministic Risk Controls */}
            <div className="pt-5 border-t border-white/10 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-white">Deterministic Risk Parameters</h4>
                  <p className="text-xs text-[#a8a3c4]">
                    Enforced server-side before every trade. AI signals cannot override these limits.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  {onOpenWizard && (
                    <button
                      type="button"
                      onClick={onOpenWizard}
                      className="min-h-[36px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/12 text-xs text-[#e9ddff] cursor-pointer"
                    >
                      <ListChecks className="w-3.5 h-3.5 text-[#14F195]" />
                      Setup Wizard
                    </button>
                  )}
                  <label className="inline-flex items-center gap-2 text-xs text-[#d9d4f7] cursor-pointer min-h-[36px]">
                    <input
                      type="checkbox"
                      checked={config.useGeminiAnalysis}
                      onChange={(e) =>
                        updateConfig(
                          { useGeminiAnalysis: e.target.checked },
                          e.target.checked
                            ? 'Native Smart AI + Hybrid analysis enabled.'
                            : 'Switched to pure Native Quant engine.'
                        )
                      }
                      className="accent-[#14F195] w-4 h-4"
                    />
                    Smart AI Engine
                  </label>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3.5">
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
                      `Target notional set to $${Math.min(10000, Math.max(50, v)).toLocaleString()}.`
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
                      `Max notional set to $${Math.min(10000, Math.max(50, v)).toLocaleString()}.`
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
                  label="Compound Profit %"
                  value={config.risk.reinvestRealizedProfitPct}
                  disabled={busy}
                  min={0}
                  max={100}
                  step={5}
                  onCommit={(v) => updateConfig({ risk: { reinvestRealizedProfitPct: v } }, `Profit compounding set to ${v}%.`)}
                />
              </div>
            </div>
          </div>
        )}
      </section>
      )}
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
      <span className="text-[11px] text-[#a8a3c4]">{label}</span>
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
        className="w-full min-h-[40px] px-3 rounded-xl bg-black/40 border border-white/12 focus:border-[#14F195]/70 focus:outline-none text-sm font-mono-tabular text-white"
      />
    </label>
  );
}
