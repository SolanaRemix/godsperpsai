import { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { api, fmtPrice, fmtTime, fmtUsd } from '../lib/api';
import { AssetSymbol, DashboardState, NavTab } from '../types';

interface LiveMarketRiskTickerProps {
  state: DashboardState;
  onSelectMarket: (asset: AssetSymbol) => void;
  onNavigate: (tab: NavTab) => void;
}

function fmtShortCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function LiveMarketRiskTicker({
  state,
  onSelectMarket,
  onNavigate,
}: LiveMarketRiskTickerProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { markets, worker, config, capital, riskTelemetry } = state;

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const cooldownMs =
    capital.cooldownUntil && capital.cooldownUntil > nowMs
      ? capital.cooldownUntil - nowMs
      : 0;

  const dailyLossPct = riskTelemetry?.dailyLossPct ?? 0;
  const maxDailyLossPct = riskTelemetry?.maxDailyLossPct ?? config.risk.maxDailyLossPct;
  const dailyBreached =
    riskTelemetry?.dailyLossBreached ?? dailyLossPct >= maxDailyLossPct;
  const rpcOpen =
    riskTelemetry?.rpcCircuitOpen ?? Boolean(worker.rpcCircuitOpen);
  const rpcEngaged =
    riskTelemetry?.rpcProtectionEngaged ?? rpcOpen;
  const anyBrake =
    riskTelemetry?.anyRiskBrakeActive ??
    (config.killSwitchActive ||
      config.signerRevoked ||
      dailyBreached ||
      cooldownMs > 0 ||
      capital.consecutiveLosses >= config.risk.maxConsecutiveLosses ||
      rpcEngaged);

  return (
    <div
      aria-label="Live market and risk ticker"
      className="border-b border-white/10 bg-[#090d14]/80 backdrop-blur-md px-4 sm:px-6 lg:px-8 py-2"
    >
      <div className="max-w-[1360px] mx-auto flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-xs">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
            const snap = markets.find((m) => m.asset === asset);
            const pos = (snap?.change24hPct ?? 0) >= 0;
            return (
              <button
                key={asset}
                type="button"
                onClick={() => onSelectMarket(asset)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.03] hover:bg-white/[0.08] border border-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <span className="font-semibold text-white">{asset}</span>
                <span className="font-mono-tabular text-slate-200">
                  {snap && snap.price > 0 ? fmtPrice(snap.price, asset) : '—'}
                </span>
                {snap && snap.price > 0 && (
                  <span
                    className={`inline-flex items-center font-mono-tabular text-[11px] ${
                      pos ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {pos ? (
                      <ArrowUpRight className="w-3 h-3" />
                    ) : (
                      <ArrowDownRight className="w-3 h-3" />
                    )}
                    {pos ? '+' : ''}
                    {snap.change24hPct.toFixed(2)}%
                  </span>
                )}
                {snap?.stale && (
                  <span className="text-[10px] font-mono-tabular text-amber-300">
                    STALE
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-tabular text-[11px] text-slate-300">
          <button
            type="button"
            onClick={() => onNavigate('overview')}
            className="inline-flex items-center gap-1.5 hover:text-white cursor-pointer whitespace-nowrap shrink-0"
          >
            <Activity className="w-3.5 h-3.5 text-amber-400" />
            <span>{worker.lifecycleState.replaceAll('_', ' ')}</span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <span className={worker.wsConnected ? 'text-emerald-400' : 'text-slate-400'}>
              {worker.wsConnected ? 'WS Live' : 'REST'}
            </span>
          </button>

          <span aria-hidden="true" className="text-slate-700">|</span>

          <button
            type="button"
            onClick={() => onNavigate('security')}
            className={`inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 ${
              rpcEngaged
                ? 'text-red-300'
                : worker.rpcHealthy
                ? 'text-emerald-300'
                : 'text-slate-300'
            }`}
          >
            <Radio className="w-3 h-3" />
            <span>
              RPC{' '}
              {rpcOpen
                ? 'TRIPPED'
                : worker.rpcHealthy
                ? `${worker.rpcLatencyMs ?? 0}ms`
                : 'UNCHECKED'}
            </span>
          </button>

          <span aria-hidden="true" className="text-slate-700">|</span>

          <span
            className={`whitespace-nowrap shrink-0 ${
              dailyBreached
                ? 'text-red-400 font-semibold'
                : dailyLossPct >= maxDailyLossPct * 0.7
                ? 'text-amber-300'
                : 'text-slate-300'
            }`}
          >
            Daily Loss {dailyLossPct.toFixed(2)}%/{maxDailyLossPct}%
          </span>

          <span aria-hidden="true" className="text-slate-700">|</span>

          <span
            className={`whitespace-nowrap shrink-0 ${
              capital.consecutiveLosses >= config.risk.maxConsecutiveLosses || cooldownMs > 0
                ? 'text-amber-300 font-semibold'
                : 'text-slate-300'
            }`}
          >
            Streak {capital.consecutiveLosses}/{config.risk.maxConsecutiveLosses}
            {cooldownMs > 0 ? ` (${fmtShortCountdown(cooldownMs)})` : ''}
          </span>

          <span aria-hidden="true" className="text-slate-700">|</span>

          <button
            type="button"
            onClick={() => onNavigate(config.killSwitchActive ? 'security' : 'overview')}
            className={`inline-flex items-center gap-1 font-semibold cursor-pointer whitespace-nowrap shrink-0 ${
              config.killSwitchActive
                ? 'text-red-400'
                : anyBrake
                ? 'text-amber-300'
                : 'text-emerald-400'
            }`}
          >
            {config.killSwitchActive ? (
              <ShieldAlert className="w-3.5 h-3.5" />
            ) : anyBrake ? (
              <AlertTriangle className="w-3.5 h-3.5" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5" />
            )}
            {config.killSwitchActive ? 'HALTED' : anyBrake ? 'BRAKE' : 'NOMINAL'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface RiskProtectionGaugesProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
  onNavigate: (tab: NavTab) => void;
}

function gaugeBarTone(ratio: number, breached: boolean): {
  bar: string;
  text: string;
  label: string;
} {
  if (breached || ratio >= 1) {
    return { bar: 'bg-red-500', text: 'text-red-400', label: 'BREACHED' };
  }
  if (ratio >= 0.7) {
    return { bar: 'bg-amber-400', text: 'text-amber-300', label: 'ELEVATED' };
  }
  return { bar: 'bg-emerald-500', text: 'text-emerald-400', label: 'OK' };
}

export function RiskProtectionGauges({
  state,
  onState,
  onNotify,
  onNavigate,
}: RiskProtectionGaugesProps) {
  const [busyAction, setBusyAction] = useState<'rpc' | 'reconcile' | 'reset' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const { capital, config, worker, riskTelemetry, activeNetwork } = state;

  const dailyLossUsd =
    riskTelemetry?.dailyLossUsd ??
    (capital.realizedProfitTodayUsd < 0 ? Math.abs(capital.realizedProfitTodayUsd) : 0);
  const maxDailyLossPct = riskTelemetry?.maxDailyLossPct ?? config.risk.maxDailyLossPct;
  const dailyLossPct =
    riskTelemetry?.dailyLossPct ??
    (capital.initialCapitalUsd > 0 ? (dailyLossUsd / capital.initialCapitalUsd) * 100 : 0);
  const dailyLossRatio = maxDailyLossPct > 0 ? dailyLossPct / maxDailyLossPct : 0;
  const dailyTone = gaugeBarTone(
    dailyLossRatio,
    riskTelemetry?.dailyLossBreached ?? dailyLossPct >= maxDailyLossPct
  );

  const drawdownPct = riskTelemetry?.drawdownPct ?? capital.currentDrawdownPct;
  const maxDrawdownPct = riskTelemetry?.maxDrawdownPct ?? config.risk.maxAccountDrawdownPct;
  const ddRatio = maxDrawdownPct > 0 ? drawdownPct / maxDrawdownPct : 0;
  const ddTone = gaugeBarTone(ddRatio, drawdownPct >= maxDrawdownPct);

  const consecLosses = riskTelemetry?.consecutiveLosses ?? capital.consecutiveLosses;
  const maxConsecLosses = riskTelemetry?.maxConsecutiveLosses ?? config.risk.maxConsecutiveLosses;
  const streakRatio = maxConsecLosses > 0 ? consecLosses / maxConsecLosses : 0;
  const cooldownMs =
    capital.cooldownUntil && capital.cooldownUntil > nowMs
      ? capital.cooldownUntil - nowMs
      : 0;
  const streakTone = gaugeBarTone(
    streakRatio,
    consecLosses >= maxConsecLosses || cooldownMs > 0
  );

  const rpcFails = riskTelemetry?.rpcConsecutiveFailures ?? worker.rpcConsecutiveFailures ?? 0;
  const rpcCircuitOpen = riskTelemetry?.rpcCircuitOpen ?? Boolean(worker.rpcCircuitOpen || rpcFails >= 3);
  const rpcProtectionEngaged =
    riskTelemetry?.rpcProtectionEngaged ??
    (rpcCircuitOpen || (activeNetwork !== 'PAPER' && !worker.rpcHealthy));
  const rpcRatio = rpcCircuitOpen ? 1 : Math.min(1, rpcFails / 3);
  const rpcTone = rpcCircuitOpen
    ? { bar: 'bg-red-500', text: 'text-red-400', label: 'CIRCUIT OPEN' }
    : rpcProtectionEngaged || !worker.rpcHealthy
    ? { bar: 'bg-amber-400', text: 'text-amber-300', label: worker.rpcLastCheckedAt ? 'DEGRADED' : 'UNCHECKED' }
    : { bar: 'bg-emerald-500', text: 'text-emerald-400', label: 'PROTECTED' };

  const notionalUsed = riskTelemetry?.dailyNotionalUsedUsd ?? capital.dailyNotionalUsedUsd;
  const notionalLimit = riskTelemetry?.dailySpendingLimitUsd ?? config.risk.dailySpendingLimitUsd;
  const spendRatio = notionalLimit > 0 ? notionalUsed / notionalLimit : 0;
  const spendTone = gaugeBarTone(spendRatio, notionalUsed >= notionalLimit);

  const blockers = riskTelemetry?.activeBlockers ?? [];

  async function handleRpcProbe() {
    setBusyAction('rpc');
    try {
      const target = activeNetwork === 'DEVNET' ? 'DEVNET' : 'MAINNET';
      const res = await api.checkRpc(target);
      onState(res.state);
      onNotify(
        res.health.healthy
          ? `${target} RPC verified (${res.health.latencyMs}ms).`
          : `${target} RPC probe failed: ${res.health.error}`,
        res.health.healthy ? 'info' : 'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'RPC check failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReconcile() {
    setBusyAction('reconcile');
    try {
      const res = await api.reconcileWorker();
      onState(res.state);
      onNotify(
        `Worker reconciled (${res.report.matchedCount} matched, ${res.report.discrepancies.length} discrepancies).`,
        res.report.discrepancies.length > 0 ? 'warn' : 'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Reconciliation failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResetBrake() {
    setBusyAction('reset');
    try {
      const next = await api.resetCooldown();
      onState(next);
      onNotify('Cooldown and consecutive loss counter reset.', 'warn');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Reset failed', 'error');
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <section className="glass-panel rounded-2xl p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-white/10">
        <div>
          <h3 className="text-base font-semibold text-white">
            Deterministic Risk Gauges &amp; Worker State
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Live server-enforced breakers · Heartbeat {fmtTime(worker.lastHeartbeatAt)} ·{' '}
            {worker.tickCount} ticks · Reconcile: {worker.reconciliationStatus ?? 'IDLE'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={handleRpcProbe}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
          >
            <Radio className="w-3.5 h-3.5 text-sky-400" />
            {busyAction === 'rpc' ? 'Probing RPC…' : 'Check RPC'}
          </button>
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={handleReconcile}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-amber-400 ${busyAction === 'reconcile' ? 'animate-spin' : ''}`} />
            {busyAction === 'reconcile' ? 'Reconciling…' : 'Reconcile Worker'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
        <GaugeCard
          title="Daily Realized Loss"
          value={`${dailyLossPct.toFixed(2)}% / ${maxDailyLossPct}%`}
          sub={`${fmtUsd(dailyLossUsd)} loss today`}
          ratio={dailyLossRatio}
          tone={dailyTone}
        />
        <GaugeCard
          title="Account Drawdown"
          value={`${drawdownPct.toFixed(2)}% / ${maxDrawdownPct}%`}
          sub={`Peak ${fmtUsd(capital.peakEquityUsd, 0)}`}
          ratio={ddRatio}
          tone={ddTone}
        />
        <GaugeCard
          title="Loss Streak & Cooldown"
          value={`${consecLosses} / ${maxConsecLosses}`}
          sub={
            cooldownMs > 0
              ? `Cooldown ${fmtShortCountdown(cooldownMs)}`
              : 'Ready for next signal'
          }
          ratio={streakRatio}
          tone={streakTone}
        />
        <GaugeCard
          title="RPC Failure Protection"
          value={
            rpcCircuitOpen
              ? `OPEN (${rpcFails}/3)`
              : worker.rpcHealthy
              ? `${worker.rpcLatencyMs ?? 0}ms`
              : `${rpcFails}/3 fails`
          }
          sub={
            worker.rpcIdentityVerified
              ? 'Cluster genesis verified'
              : worker.rpcError ?? 'Awaiting cluster probe'
          }
          ratio={rpcRatio}
          tone={rpcTone}
        />
        <GaugeCard
          title="Daily Spend & Tx Cap"
          value={`${fmtUsd(notionalUsed, 0)} / ${fmtUsd(notionalLimit, 0)}`}
          sub={`${riskTelemetry?.dailyTxCount ?? 0}/${riskTelemetry?.dailyTxLimit ?? 25} txs · ${worker.lifecycleState}`}
          ratio={spendRatio}
          tone={spendTone}
        />
      </div>

      {blockers.length > 0 && (
        <div className="rounded-xl bg-red-500/10 border border-red-400/30 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1 text-xs">
            <div className="font-semibold text-red-200">
              Active Risk Protection Blockers ({blockers.length})
            </div>
            <p className="text-red-200/85 font-mono-tabular">
              {blockers.join(' · ')}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {(cooldownMs > 0 || consecLosses >= maxConsecLosses) && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleResetBrake}
                className="min-h-[36px] px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
              >
                Reset Cooldown
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate('security')}
              className="min-h-[36px] px-3 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-400/35 text-xs font-medium text-red-100 cursor-pointer whitespace-nowrap"
            >
              Security Controls
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function GaugeCard({
  title,
  value,
  sub,
  ratio,
  tone,
}: {
  title: string;
  value: string;
  sub: string;
  ratio: number;
  tone: { bar: string; text: string; label: string };
}) {
  const pctWidth = Math.max(0, Math.min(100, Math.round(ratio * 100)));
  return (
    <div className="rounded-xl bg-black/35 border border-white/10 p-3.5 flex flex-col justify-between gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-slate-400">{title}</span>
        <span className={`text-[10px] font-mono-tabular font-semibold ${tone.text}`}>
          {tone.label}
        </span>
      </div>
      <div className="text-sm font-semibold font-mono-tabular text-white">{value}</div>
      <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${tone.bar}`}
          style={{ width: `${pctWidth}%` }}
        />
      </div>
      <div className="text-[11px] font-mono-tabular text-slate-400 truncate" title={sub}>
        {sub}
      </div>
    </div>
  );
}
