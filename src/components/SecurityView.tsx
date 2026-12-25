import { useState } from 'react';
import {
  FileText,
  KeyRound,
  Lock,
  Radio,
  ShieldAlert,
} from 'lucide-react';
import { api, fmtDateTime } from '../lib/api';
import { DashboardState } from '../types';

interface SecurityViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

const DOC_FILES = [
  'MASTER_SPEC.md',
  'IMPLEMENTATION_STATUS.md',
  'API_SPEC.md',
  'DATABASE_SPEC.md',
  'SECURITY.md',
  'ACCEPTANCE_EVIDENCE.md',
];

export function SecurityView({ state, onState, onNotify }: SecurityViewProps) {
  const [busy, setBusy] = useState(false);
  const [rpcResult, setRpcResult] = useState<{
    healthy: boolean;
    endpointMasked: string;
    latencyMs: number | null;
    slot: number | null;
    programAccountExists: boolean | null;
    error: string | null;
  } | null>(null);
  const [mainnetTestMsg, setMainnetTestMsg] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<string | null>(null);
  const [docContent, setDocContent] = useState<string>('');

  const { releaseGates, signer, protocol, worker, config } = state;
  const blockedCount = releaseGates.filter((g) => g.status === 'BLOCKED').length;

  async function handleCheckRpc() {
    setBusy(true);
    try {
      const res = await api.checkRpc();
      setRpcResult(res.health);
      onState(res.state);
      onNotify(
        res.health.healthy
          ? `Solana RPC healthy (${res.health.latencyMs}ms, slot ${res.health.slot}).`
          : `RPC check failed: ${res.health.error}`,
        res.health.healthy ? 'info' : 'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'RPC check error', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleTestMainnetLock() {
    setBusy(true);
    try {
      const res = await api.attemptMainnetOrder('SOL', 'LONG', 100);
      setMainnetTestMsg(`HTTP ${res.status} (${res.data.status}): ${res.data.reason}`);
      onState(res.data.state);
      onNotify('Mainnet lock verified: order blocked and audited.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Lock test failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleRevoke() {
    setBusy(true);
    try {
      const next = await api.setSignerRevoked(!config.signerRevoked);
      onState(next);
      onNotify(
        !config.signerRevoked
          ? 'Emergency revocation engaged. Autopilot halted.'
          : 'Revocation lifted (mainnet lock remains active).',
        'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Revocation toggle failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function openDoc(name: string) {
    if (activeDoc === name) {
      setActiveDoc(null);
      return;
    }
    try {
      const res = await api.getDoc(name);
      setActiveDoc(res.name);
      setDocContent(res.content);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed loading doc', 'error');
    }
  }

  return (
    <div className="space-y-6">
      {/* Mainnet Lock Hero */}
      <section className="glass-panel-crimson rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-red-300">
              <Lock className="w-3.5 h-3.5" />
              MAINNET_EXECUTION_LOCK = TRUE
            </div>
            <h2 className="text-xl sm:text-2xl font-semibold text-white">
              Mainnet Execution Is Strictly Locked
            </h2>
            <p className="text-xs sm:text-sm text-red-100/80 max-w-2xl">
              {blockedCount} release gates remain blocked. Real orders cannot execute and are never
              silently simulated as live. Every blocked attempt is written to the SHA-256 audit log.
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleTestMainnetLock}
            className="min-h-[44px] px-4 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-xs font-semibold text-red-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            Test Mainnet Lock
          </button>
        </div>

        {mainnetTestMsg && (
          <div className="mt-4 p-3 rounded-xl bg-black/40 border border-red-400/30 font-mono-tabular text-xs text-red-200">
            {mainnetTestMsg}
          </div>
        )}
      </section>

      {/* Signer & Worker Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-amber-400" />
              <h3 className="text-base font-semibold text-white">Isolated Automation Signer</h3>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={handleToggleRevoke}
              className={`min-h-[36px] px-3 rounded-lg text-xs font-medium border cursor-pointer transition-colors ${
                config.signerRevoked
                  ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
                  : 'bg-red-500/15 border-red-400/30 text-red-200'
              }`}
            >
              {config.signerRevoked ? 'Lift Revocation' : 'Emergency Revoke'}
            </button>
          </div>
          <dl className="space-y-2.5 text-xs">
            <Row k="Trading Wallet Pubkey" v={signer.tradingWalletPubkeyMasked ?? 'Not provisioned'} mono />
            <Row k="Encrypted Key Ref (KMS/HSM)" v={signer.encryptedKeyRefConfigured ? 'Configured' : 'Not configured'} />
            <Row k="Treasury Wallet Exposed" v="NO (strictly isolated)" />
            <Row k="Browser Private Keys" v="PROHIBITED" />
            <Row
              k="Daily Spending Limit"
              v={`$${signer.dailyNotionalUsedUsd.toLocaleString()} / $${signer.dailySpendingLimitUsd.toLocaleString()}`}
              mono
            />
            <Row k="Revoked Status" v={signer.revoked ? 'REVOKED' : 'Active Policy Guard'} />
          </dl>
          <p className="text-xs text-slate-400 pt-2 border-t border-white/10">{signer.reason}</p>
        </section>

        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <Radio className="w-4 h-4 text-emerald-400" />
              <h3 className="text-base font-semibold text-white">Jupiter Protocol &amp; Worker</h3>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={handleCheckRpc}
              className="min-h-[36px] px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer"
            >
              Check Solana RPC
            </button>
          </div>
          <dl className="space-y-2.5 text-xs">
            <Row k="Program ID" v={`${protocol.programId.slice(0, 12)}…${protocol.programId.slice(-8)}`} mono />
            <Row k="RPC Endpoint" v={protocol.rpcEndpointMasked} mono />
            <Row k="Worker ID" v={worker.workerId} mono />
            <Row k="Heartbeat / Ticks" v={`${fmtDateTime(worker.lastHeartbeatAt)} · ${worker.tickCount} ticks`} mono />
            <Row k="Restarts Recovered" v={`${worker.restartCount} (${worker.recoveredFromRestart ? 'recovered' : 'fresh'})`} mono />
            <Row k="Idempotency Keys" v={`${worker.processedIdempotencyKeysCount} stored`} mono />
          </dl>

          {rpcResult && (
            <div
              className={`p-3 rounded-xl border text-xs font-mono-tabular ${
                rpcResult.healthy
                  ? 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200'
                  : 'bg-amber-500/10 border-amber-400/30 text-amber-200'
              }`}
            >
              {rpcResult.healthy
                ? `RPC OK · ${rpcResult.latencyMs}ms · Slot ${rpcResult.slot} · Program executable: ${rpcResult.programAccountExists}`
                : `RPC DEGRADED · ${rpcResult.error}`}
            </div>
          )}
        </section>
      </div>

      {/* 12 Mainnet Release Gates */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex items-center gap-2 pb-3 border-b border-white/10">
          <ShieldAlert className="w-4 h-4 text-amber-400" />
          <h3 className="text-base font-semibold text-white">
            Mainnet Release Gates ({releaseGates.length})
          </h3>
        </div>
        <div className="divide-y divide-white/10 mt-1">
          {releaseGates.map((gate) => (
            <div
              key={gate.id}
              className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
            >
              <div className="space-y-0.5 max-w-3xl">
                <div className="text-sm font-medium text-white">
                  {gate.id}. {gate.title}
                </div>
                <p className="text-xs text-slate-400">{gate.evidence}</p>
              </div>
              <span
                className={`text-xs font-mono-tabular font-semibold shrink-0 ${
                  gate.status === 'VERIFIED'
                    ? 'text-emerald-400'
                    : gate.status === 'TESTED' || gate.status === 'INTEGRATED'
                    ? 'text-sky-300'
                    : gate.status === 'IMPLEMENTED'
                    ? 'text-amber-300'
                    : 'text-red-400'
                }`}
              >
                {gate.status}
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* Single Source of Truth Docs Viewer */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex items-center gap-2 border-b border-white/10 pb-3">
          <FileText className="w-4 h-4 text-slate-300" />
          <h3 className="text-base font-semibold text-white">Single Source of Truth Specifications</h3>
        </div>
        <div className="flex flex-wrap gap-2">
          {DOC_FILES.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => openDoc(name)}
              className={`min-h-[38px] px-3.5 rounded-xl text-xs font-mono-tabular border cursor-pointer transition-colors ${
                activeDoc === name
                  ? 'bg-amber-500 text-slate-950 border-amber-400 font-semibold'
                  : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-200'
              }`}
            >
              {name}
            </button>
          ))}
        </div>
        {activeDoc && (
          <pre className="p-4 rounded-xl bg-black/50 border border-white/10 text-xs font-mono-tabular text-slate-300 overflow-x-auto max-h-[420px] whitespace-pre-wrap leading-relaxed">
            {docContent}
          </pre>
        )}
      </section>
    </div>
  );
}

function Row({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <dt className="text-slate-400">{k}</dt>
      <dd className={`text-slate-200 text-right ${mono ? 'font-mono-tabular' : ''}`}>{v}</dd>
    </div>
  );
}
