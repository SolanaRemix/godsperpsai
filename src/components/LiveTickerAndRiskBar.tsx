import { useEffect, useId, useState } from 'react';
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

export type QuantumGaugePalette = 'solana' | 'mint' | 'purple' | 'pink';

export interface QuantumRadialGaugeProps {
  title: string;
  value: string;
  sublabel: string;
  statusText: string;
  /** 0..1 fill ratio */
  ratio: number;
  palette: QuantumGaugePalette;
  size?: number;
}

const PALETTE_STOPS: Record<
  QuantumGaugePalette,
  { from: string; mid: string; to: string; textClass: string; glow: string }
> = {
  solana: {
    from: '#14F195',
    mid: '#9945FF',
    to: '#F43F9E',
    textClass: 'text-[#14F195]',
    glow: 'rgba(20, 241, 149, 0.35)',
  },
  mint: {
    from: '#14F195',
    mid: '#34D399',
    to: '#9945FF',
    textClass: 'text-[#14F195]',
    glow: 'rgba(20, 241, 149, 0.3)',
  },
  purple: {
    from: '#9945FF',
    mid: '#C084FC',
    to: '#F43F9E',
    textClass: 'text-[#D8B4FE]',
    glow: 'rgba(153, 69, 255, 0.35)',
  },
  pink: {
    from: '#F43F9E',
    mid: '#FB7185',
    to: '#F43F5E',
    textClass: 'text-[#F9A8D4]',
    glow: 'rgba(244, 63, 158, 0.4)',
  },
};

export function QuantumRadialGauge({
  title,
  value,
  sublabel,
  statusText,
  ratio,
  palette,
  size = 132,
}: QuantumRadialGaugeProps) {
  const gradId = useId();
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  const strokeWidth = 9;
  const radius = (size - strokeWidth * 2) / 2;
  const cx = size / 2;
  const cy = size / 2;

  // 240-degree sweep gauge (starts at 150deg, ends at 390deg)
  const startAngle = 150;
  const sweepAngle = 240;
  const circumference = 2 * Math.PI * radius;
  const arcLength = (sweepAngle / 360) * circumference;
  const filledLength = Math.max(clamped > 0 ? 4 : 0, arcLength * clamped);

  const stops = PALETTE_STOPS[palette];

  // Calculate active needle/tip dot coordinate
  const tipAngleDeg = startAngle + sweepAngle * clamped;
  const tipRad = (tipAngleDeg * Math.PI) / 180;
  const tipX = cx + radius * Math.cos(tipRad);
  const tipY = cy + radius * Math.sin(tipRad);

  return (
    <div className="flex flex-col items-center text-center px-2 py-2">
      <div className="relative flex items-center justify-center" style={{ width: size, height: size * 0.84 }}>
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="overflow-visible -mt-1"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradId} x1="0%" y1="100%" x2="100%" y2="0%">
              <stop offset="0%" stopColor={stops.from} />
              <stop offset="55%" stopColor={stops.mid} />
              <stop offset="100%" stopColor={stops.to} />
            </linearGradient>
          </defs>

          {/* Subtle tick ring */}
          {[0, 0.25, 0.5, 0.75, 1].map((t) => {
            const a = ((startAngle + sweepAngle * t) * Math.PI) / 180;
            const rInner = radius - 10;
            const rOuter = radius - 7;
            return (
              <line
                key={t}
                x1={cx + rInner * Math.cos(a)}
                y1={cy + rInner * Math.sin(a)}
                x2={cx + rOuter * Math.cos(a)}
                y2={cy + rOuter * Math.sin(a)}
                stroke="rgba(226, 222, 255, 0.24)"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            );
          })}

          {/* Track arc */}
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill="none"
            stroke="rgba(255, 255, 255, 0.08)"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={`${arcLength} ${circumference}`}
            transform={`rotate(${startAngle} ${cx} ${cy})`}
          />

          {/* Active luminous arc */}
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill="none"
            stroke={`url(#${gradId})`}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={`${filledLength} ${circumference}`}
            transform={`rotate(${startAngle} ${cx} ${cy})`}
            style={{
              filter: `drop-shadow(0 0 8px ${stops.glow})`,
              transition: 'stroke-dasharray 320ms cubic-bezier(0.16, 1, 0.3, 1)',
            }}
          />

          {/* Tip marker */}
          {clamped > 0.01 && (
            <circle
              cx={tipX}
              cy={tipY}
              r={4}
              fill="#f4f3ff"
              style={{ filter: `drop-shadow(0 0 6px ${stops.to})` }}
            />
          )}
        </svg>

        {/* Center tabular readout */}
        <div className="absolute inset-0 flex flex-col items-center justify-center pt-3">
          <span className="text-base font-semibold font-mono-tabular text-white tracking-tight leading-none">
            {value}
          </span>
          <span className={`text-[11px] font-medium mt-1.5 ${stops.textClass}`}>
            {statusText}
          </span>
        </div>
      </div>

      <div className="mt-1 space-y-0.5 max-w-[168px]">
        <div className="text-xs font-medium text-[#e9e6ff]">{title}</div>
        <div className="text-[11px] font-mono-tabular text-[#8f89b0] truncate" title={sublabel}>
          {sublabel}
        </div>
      </div>
    </div>
  );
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
      className="border-b border-[#b9abff]/12 bg-[#090814]/75 backdrop-blur-xl px-4 sm:px-6 lg:px-8 py-2"
    >
      <div className="max-w-[1360px] mx-auto flex flex-wrap items-center justify-between gap-x-5 gap-y-2 text-xs">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar">
          {(['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
            const snap = markets.find((m) => m.asset === asset);
            const pos = (snap?.change24hPct ?? 0) >= 0;
            return (
              <button
                key={asset}
                type="button"
                onClick={() => onSelectMarket(asset)}
                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/[0.03] hover:bg-[#9945FF]/15 border border-white/[0.08] hover:border-[#9945FF]/35 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <span className="font-semibold text-white">{asset}</span>
                <span className="font-mono-tabular text-[#d9d4f7]">
                  {snap && snap.price > 0 ? fmtPrice(snap.price, asset) : '—'}
                </span>
                {snap && snap.price > 0 && (
                  <span
                    className={`inline-flex items-center font-mono-tabular text-[11px] ${
                      pos ? 'text-[#14F195]' : 'text-[#F43F9E]'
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
                  <span className="text-[10px] font-mono-tabular text-[#F43F9E]">
                    Stale
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono-tabular text-[11px] text-[#a8a3c4]">
          <button
            type="button"
            onClick={() => onNavigate('overview')}
            className="inline-flex items-center gap-1.5 hover:text-white cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            <Activity className="w-3.5 h-3.5 text-[#9945FF]" />
            <span>{worker.wsConnected ? 'Live Stream' : 'Jupiter Feed'}</span>
          </button>

          <span aria-hidden="true" className="text-white/20">·</span>

          <button
            type="button"
            onClick={() => onNavigate('security')}
            className={`inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
              rpcEngaged
                ? 'text-[#F43F9E]'
                : worker.rpcHealthy
                ? 'text-[#14F195]'
                : 'text-[#a8a3c4]'
            }`}
          >
            <Radio className="w-3 h-3" />
            <span>
              RPC{' '}
              {rpcOpen
                ? 'Tripped'
                : worker.rpcHealthy
                ? `${worker.rpcLatencyMs ?? 0}ms`
                : 'Ready'}
            </span>
          </button>

          <span aria-hidden="true" className="text-white/20">·</span>

          <span
            className={`whitespace-nowrap shrink-0 ${
              dailyBreached
                ? 'text-[#F43F9E] font-semibold'
                : dailyLossPct >= maxDailyLossPct * 0.7
                ? 'text-[#D8B4FE]'
                : 'text-[#a8a3c4]'
            }`}
          >
            Daily Shield {dailyLossPct.toFixed(1)}%/{maxDailyLossPct}%
          </span>

          {cooldownMs > 0 && (
            <>
              <span aria-hidden="true" className="text-white/20">·</span>
              <span className="text-[#F43F9E] whitespace-nowrap shrink-0">
                Cooldown {fmtShortCountdown(cooldownMs)}
              </span>
            </>
          )}

          <span aria-hidden="true" className="text-white/20">·</span>

          <button
            type="button"
            onClick={() => onNavigate(config.killSwitchActive ? 'security' : 'overview')}
            className={`inline-flex items-center gap-1 font-medium cursor-pointer whitespace-nowrap shrink-0 ${
              config.killSwitchActive
                ? 'text-[#FB7185]'
                : anyBrake
                ? 'text-[#F43F9E]'
                : 'text-[#14F195]'
            }`}
          >
            {config.killSwitchActive ? (
              <ShieldAlert className="w-3.5 h-3.5" />
            ) : anyBrake ? (
              <AlertTriangle className="w-3.5 h-3.5" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5" />
            )}
            {config.killSwitchActive ? 'Halted' : anyBrake ? 'Guarded' : 'Optimal'}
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

  const { capital, config, worker, riskTelemetry, activeNetwork, decisions } = state;
  const canManageBot = Boolean(state.auth.capabilities?.canManageBot);
  const canOperateTrading = Boolean(state.auth.capabilities?.canOperateTrading);

  // 1. AI Signal Strength (average confidence of latest decisions across SOL/BTC/ETH)
  const latestPerAsset = (['SOL', 'BTC', 'ETH'] as AssetSymbol[])
    .map((a) => decisions.find((d) => d.asset === a))
    .filter(Boolean);
  const avgConfidence =
    latestPerAsset.length > 0
      ? Math.round(
          latestPerAsset.reduce((sum, d) => sum + (d?.confidence ?? 0), 0) /
            latestPerAsset.length
        )
      : 0;

  // 2. Daily Loss Shield (remaining daily safety capacity)
  const dailyLossUsd =
    riskTelemetry?.dailyLossUsd ??
    (capital.realizedProfitTodayUsd < 0 ? Math.abs(capital.realizedProfitTodayUsd) : 0);
  const maxDailyLossPct = riskTelemetry?.maxDailyLossPct ?? config.risk.maxDailyLossPct;
  const dailyLossPct =
    riskTelemetry?.dailyLossPct ??
    (capital.initialCapitalUsd > 0 ? (dailyLossUsd / capital.initialCapitalUsd) * 100 : 0);
  const dailyLossRatio = maxDailyLossPct > 0 ? dailyLossPct / maxDailyLossPct : 0;
  const dailyBreached = riskTelemetry?.dailyLossBreached ?? dailyLossPct >= maxDailyLossPct;
  const dailyPalette: QuantumGaugePalette = dailyBreached
    ? 'pink'
    : dailyLossRatio >= 0.7
    ? 'purple'
    : 'mint';

  // 3. Drawdown Protection
  const drawdownPct = riskTelemetry?.drawdownPct ?? capital.currentDrawdownPct;
  const maxDrawdownPct = riskTelemetry?.maxDrawdownPct ?? config.risk.maxAccountDrawdownPct;
  const ddRatio = maxDrawdownPct > 0 ? drawdownPct / maxDrawdownPct : 0;
  const ddBreached = drawdownPct >= maxDrawdownPct;
  const ddPalette: QuantumGaugePalette = ddBreached
    ? 'pink'
    : ddRatio >= 0.7
    ? 'purple'
    : 'solana';

  // 4. Loss Streak & Cooldown
  const consecLosses = riskTelemetry?.consecutiveLosses ?? capital.consecutiveLosses;
  const maxConsecLosses = riskTelemetry?.maxConsecutiveLosses ?? config.risk.maxConsecutiveLosses;
  const streakRatio = maxConsecLosses > 0 ? consecLosses / maxConsecLosses : 0;
  const cooldownMs =
    capital.cooldownUntil && capital.cooldownUntil > nowMs
      ? capital.cooldownUntil - nowMs
      : 0;
  const streakBreached = consecLosses >= maxConsecLosses || cooldownMs > 0;
  const streakPalette: QuantumGaugePalette = streakBreached
    ? 'pink'
    : streakRatio >= 0.65
    ? 'purple'
    : 'mint';

  // 5. Capital Deployment & RPC Health
  const notionalUsed = riskTelemetry?.dailyNotionalUsedUsd ?? capital.dailyNotionalUsedUsd;
  const notionalLimit = riskTelemetry?.dailySpendingLimitUsd ?? config.risk.dailySpendingLimitUsd;
  const spendRatio = notionalLimit > 0 ? notionalUsed / notionalLimit : 0;
  const rpcFails = riskTelemetry?.rpcConsecutiveFailures ?? worker.rpcConsecutiveFailures ?? 0;
  const rpcCircuitOpen = riskTelemetry?.rpcCircuitOpen ?? Boolean(worker.rpcCircuitOpen || rpcFails >= 3);
  const spendPalette: QuantumGaugePalette =
    rpcCircuitOpen || spendRatio >= 1 ? 'pink' : spendRatio >= 0.7 ? 'purple' : 'solana';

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
    <section className="glass-panel rounded-3xl p-5 sm:p-6 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-white/10">
        <div>
          <h3 className="text-base font-semibold text-white">
            Quantum Profit &amp; Protection Gauges
          </h3>
          <p className="text-xs text-[#a8a3c4] mt-0.5">
            Live Native AI strength and deterministic capital shields · Synced {fmtTime(worker.lastHeartbeatAt)}
          </p>
        </div>
        {canOperateTrading && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={handleRpcProbe}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-white/[0.04] hover:bg-[#9945FF]/15 border border-white/10 hover:border-[#9945FF]/40 text-xs font-medium text-[#e9e6ff] cursor-pointer whitespace-nowrap transition-colors"
            >
              <Radio className="w-3.5 h-3.5 text-[#14F195]" />
              {busyAction === 'rpc' ? 'Checking RPC…' : 'Verify Solana RPC'}
            </button>
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={handleReconcile}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-white/[0.04] hover:bg-[#F43F9E]/15 border border-white/10 hover:border-[#F43F9E]/40 text-xs font-medium text-[#e9e6ff] cursor-pointer whitespace-nowrap transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-[#C084FC] ${busyAction === 'reconcile' ? 'animate-spin' : ''}`} />
              {busyAction === 'reconcile' ? 'Syncing…' : 'Sync Positions'}
            </button>
          </div>
        )}
      </div>

      {/* 5 Precision Radial Arc Gauges (Single-elevation layout, no nested boxes) */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4 divide-y md:divide-y-0 md:divide-x divide-white/[0.07]">
        <QuantumRadialGauge
          title="Smart AI Edge"
          value={avgConfidence > 0 ? `${avgConfidence}%` : '—'}
          statusText={avgConfidence >= config.risk.minConfidenceScore ? 'Actionable' : 'Scanning'}
          sublabel={`Min trigger ${config.risk.minConfidenceScore}%`}
          ratio={avgConfidence / 100}
          palette="solana"
        />
        <QuantumRadialGauge
          title="Daily Loss Shield"
          value={`${dailyLossPct.toFixed(1)}%`}
          statusText={dailyBreached ? 'Limit Hit' : dailyLossRatio >= 0.7 ? 'Caution' : 'Protected'}
          sublabel={`Cap ${maxDailyLossPct}% · ${fmtUsd(dailyLossUsd)} used`}
          ratio={Math.max(0.06, 1 - Math.min(1, dailyLossRatio))}
          palette={dailyPalette}
        />
        <QuantumRadialGauge
          title="Drawdown Guard"
          value={`${drawdownPct.toFixed(1)}%`}
          statusText={ddBreached ? 'Breached' : ddRatio >= 0.7 ? 'Elevated' : 'Healthy'}
          sublabel={`Max ${maxDrawdownPct}% · Peak ${fmtUsd(capital.peakEquityUsd, 0)}`}
          ratio={Math.max(0.06, 1 - Math.min(1, ddRatio))}
          palette={ddPalette}
        />
        <QuantumRadialGauge
          title="Win Stability"
          value={`${consecLosses}/${maxConsecLosses}`}
          statusText={cooldownMs > 0 ? fmtShortCountdown(cooldownMs) : streakBreached ? 'Paused' : 'Ready'}
          sublabel="Consecutive loss brake"
          ratio={Math.max(0.06, 1 - Math.min(1, streakRatio))}
          palette={streakPalette}
        />
        <QuantumRadialGauge
          title="Daily Spend & RPC"
          value={worker.rpcHealthy ? `${worker.rpcLatencyMs ?? 0}ms` : `${Math.round(spendRatio * 100)}%`}
          statusText={rpcCircuitOpen ? 'Circuit Open' : worker.rpcHealthy ? 'Solana Live' : 'Active'}
          sublabel={`${fmtUsd(notionalUsed, 0)} / ${fmtUsd(notionalLimit, 0)}`}
          ratio={rpcCircuitOpen ? 0.1 : Math.max(0.15, Math.min(1, spendRatio > 0 ? spendRatio : 0.85))}
          palette={spendPalette}
        />
      </div>

      {blockers.length > 0 && (
        <div className="pt-4 border-t border-[#F43F9E]/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1 text-xs">
            <div className="font-semibold text-[#F9A8D4]">
              Active Protection Brakes ({blockers.length})
            </div>
            <p className="text-[#f4d0e5]/85 font-mono-tabular">
              {blockers.join(' · ')}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {canManageBot && (cooldownMs > 0 || consecLosses >= maxConsecLosses) && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleResetBrake}
                className="min-h-[38px] px-3.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer whitespace-nowrap"
              >
                Reset Cooldown
              </button>
            )}
            <button
              type="button"
              onClick={() => onNavigate('security')}
              className="min-h-[38px] px-3.5 rounded-xl bg-[#F43F9E]/20 hover:bg-[#F43F9E]/30 border border-[#F43F9E]/40 text-xs font-medium text-pink-100 cursor-pointer whitespace-nowrap"
            >
              Safety Controls
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
