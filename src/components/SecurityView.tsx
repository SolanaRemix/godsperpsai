import { useEffect, useState } from 'react';
import {
  Database,
  FileText,
  KeyRound,
  Lock,
  Radio,
  ShieldAlert,
} from 'lucide-react';
import { api, fmtDateTime } from '../lib/api';
import { DashboardState, DbHealthStatus, NetworkMode } from '../types';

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
  const [dbHealth, setDbHealth] = useState<DbHealthStatus | null>(state.db ?? null);
  const [rpcResult, setRpcResult] = useState<{
    network: NetworkMode;
    healthy: boolean;
    rpcSource?: 'ENV' | 'PUBLIC_DEFAULT';
    endpointMasked: string;
    latencyMs: number | null;
    slot: number | null;
    genesisHash?: string | null;
    networkIdentityVerified?: boolean;
    programAccountExists: boolean | null;
    programOwner?: string | null;
    error: string | null;
  } | null>(null);
  const [mainnetTestMsg, setMainnetTestMsg] = useState<string | null>(null);
  const [activeDoc, setActiveDoc] = useState<string | null>(null);
  const [docContent, setDocContent] = useState<string>('');

  const { releaseGates, signer, protocol, worker, config, network, env } = state;
  const blockedCount = releaseGates.filter((g) => g.status === 'BLOCKED').length;

  useEffect(() => {
    void api
      .getDbHealth()
      .then((h) => setDbHealth(h))
      .catch(() => {});
  }, []);

  async function handleCheckDb() {
    setBusy(true);
    try {
      const h = await api.getDbHealth();
      setDbHealth(h);
      onNotify(`Database status: ${h.status} (${h.mode}).`, h.postgresConnected ? 'info' : 'warn');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'DB health check failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckRpc(target: NetworkMode = 'MAINNET') {
    setBusy(true);
    try {
      const res = await api.checkRpc(target);
      setRpcResult({ network: target, ...res.health });
      onState(res.state);
      onNotify(
        res.health.healthy
          ? `${target} RPC healthy (${res.health.latencyMs}ms, program executable: ${res.health.programAccountExists}).`
          : `${target} RPC check failed: ${res.health.error}`,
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
            <Row k="KMS / HSM Provider" v={signer.kmsProvider} mono />
            <Row k="Mainnet Wallet Pubkey" v={signer.tradingWalletPubkeyMasked ?? 'Not provisioned'} mono />
            <Row k="Devnet Wallet Pubkey" v={signer.devnetWalletPubkeyMasked ?? 'Not provisioned'} mono />
            <Row k="Encrypted Key Ref" v={signer.encryptedKeyRefConfigured ? 'Configured' : 'Not configured'} />
            <Row k="Treasury Wallet Exposed" v="NO (strictly isolated)" />
            <Row k="Browser Private Keys" v="PROHIBITED" />
            <Row
              k="Daily Spending Limit"
              v={`$${signer.dailyNotionalUsedUsd.toLocaleString()} / $${signer.dailySpendingLimitUsd.toLocaleString()}`}
              mono
            />
            <Row
              k="Daily Tx Count Limit"
              v={`${signer.dailyTxCount ?? 0} / ${signer.dailyTxLimit ?? 25}`}
              mono
            />
            <Row k="Allowlisted Programs" v={`${(signer.allowedPrograms ?? []).length} verified IDs`} mono />
            <Row k="Revoked Status" v={signer.revoked ? 'REVOKED' : 'Active Policy Guard'} />
          </dl>
          <p className="text-xs text-slate-400 pt-2 border-t border-white/10">{signer.reason}</p>
        </section>

        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <Radio className="w-4 h-4 text-emerald-400" />
              <h3 className="text-base font-semibold text-white">Jupiter Protocol &amp; Worker</h3>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => handleCheckRpc('DEVNET')}
                className="min-h-[34px] px-2.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-sky-200 cursor-pointer whitespace-nowrap"
              >
                Check Devnet
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleCheckRpc('MAINNET')}
                className="min-h-[34px] px-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-white cursor-pointer whitespace-nowrap"
              >
                Check Mainnet
              </button>
            </div>
          </div>
          <dl className="space-y-2.5 text-xs">
            <Row k="Program ID" v={`${protocol.programId.slice(0, 12)}…${protocol.programId.slice(-8)}`} mono />
            <Row k="Jupiter Perps API" v={protocol.apiOrigin ?? network?.jupiterPerpsApiOrigin ?? 'https://perps-api.jup.ag'} mono />
            <Row k="Mainnet RPC" v={`${protocol.rpcEndpointMasked} (${protocol.rpcSource ?? 'PUBLIC_DEFAULT'})`} mono />
            <Row k="Devnet RPC" v={`${network?.devnetRpcMasked ?? 'https://api.devnet.solana.com'} (${network?.devnetRpcSource ?? 'PUBLIC_DEFAULT'})`} mono />
            <Row
              k="Devnet Program Executable"
              v={
                network?.devnetProgramExecutable === true
                  ? 'YES'
                  : network?.devnetProgramExecutable === false
                  ? 'NO (not deployed)'
                  : 'Checking…'
              }
              mono
            />
            <Row k="Worker ID" v={worker.workerId} mono />
            <Row k="Heartbeat / Ticks" v={`${fmtDateTime(worker.lastHeartbeatAt)} · ${worker.tickCount} ticks`} mono />
            <Row k="Restarts Recovered" v={`${worker.restartCount} (${worker.recoveredFromRestart ? 'recovered' : 'fresh'})`} mono />
            <Row k="Idempotency Keys" v={`${worker.processedIdempotencyKeysCount} stored`} mono />
          </dl>

          {rpcResult && (
            <div
              className={`p-3 rounded-xl border text-xs font-mono-tabular ${
                rpcResult.healthy
                  ? rpcResult.programAccountExists === false
                    ? 'bg-amber-500/10 border-amber-400/30 text-amber-200'
                    : 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200'
                  : 'bg-red-500/10 border-red-400/30 text-red-200'
              }`}
            >
              {rpcResult.healthy
                ? `${rpcResult.network} OK (${rpcResult.rpcSource ?? 'PUBLIC_DEFAULT'}) · ${rpcResult.latencyMs}ms · Slot ${rpcResult.slot} · Cluster Verified: ${rpcResult.networkIdentityVerified ? 'YES' : 'NO'}${rpcResult.genesisHash ? ` (${rpcResult.genesisHash.slice(0, 8)}…)` : ''} · Executable: ${rpcResult.programAccountExists}${rpcResult.programOwner ? ` · Owner ${rpcResult.programOwner.slice(0, 10)}…` : ''}`
                : `${rpcResult.network} DEGRADED · ${rpcResult.error}`}
            </div>
          )}
        </section>
      </div>

      {/* Persistence / PostgreSQL Migration Status */}
      <section className="glass-panel rounded-2xl p-5 space-y-3">
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Database className="w-4 h-4 text-sky-400" />
            <h3 className="text-base font-semibold text-white">Database &amp; Audit Durability</h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={handleCheckDb}
            className="min-h-[34px] px-3 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white cursor-pointer"
          >
            Refresh DB Health
          </button>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
          <div>
            <dt className="text-slate-400">Active Storage Mode</dt>
            <dd className="font-mono-tabular font-semibold text-white mt-0.5">
              {dbHealth?.mode ?? 'JSON_WAL'}
            </dd>
          </div>
          <div>
            <dt className="text-slate-400">Connection Status</dt>
            <dd
              className={`font-mono-tabular font-semibold mt-0.5 ${
                dbHealth?.postgresConnected ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {dbHealth?.status ?? 'FALLBACK_JSON_WAL'}
            </dd>
          </div>
          <div>
            <dt className="text-slate-400">Schema Migration</dt>
            <dd className="font-mono-tabular text-slate-200 mt-0.5">
              {dbHealth?.migrationFile ?? 'migrations/001_init.sql'}
            </dd>
          </div>
          <div>
            <dt className="text-slate-400">Tables Verified</dt>
            <dd className="font-mono-tabular text-slate-200 mt-0.5">
              {dbHealth?.verifiedTables !== null && dbHealth?.verifiedTables !== undefined
                ? `${dbHealth.verifiedTables} / ${dbHealth.expectedTables}`
                : `0 / ${dbHealth?.expectedTables ?? 21} (DDL ready)`}
            </dd>
          </div>
        </dl>
        {dbHealth?.error && (
          <p className="text-xs text-amber-200/90 font-mono-tabular">{dbHealth.error}</p>
        )}
        {!dbHealth?.postgresConfigured && (
          <p className="text-xs text-slate-400">
            PostgreSQL credentials (SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME) are not configured
            in this environment; operating safely on durable JSON WAL with SHA-256 hash-chained audit logs.
          </p>
        )}
      </section>

      {/* Environment & Credential Readiness */}
      {env && (
        <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-sky-400" />
              <h3 className="text-base font-semibold text-white">
                Environment &amp; Credential Readiness
              </h3>
            </div>
            <span
              className={`text-xs font-mono-tabular font-semibold ${
                env.paperReady ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              PAPER READY: {env.paperReady ? 'YES (no paid services required)' : 'NO'}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Variable</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium">Active / Effective</th>
                  <th className="py-2 font-medium">Requirement</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {env.items.map((item) => (
                  <tr key={item.key} className="align-top">
                    <td className="py-2.5 pr-3 font-mono-tabular text-slate-100 whitespace-nowrap">
                      {item.key}
                    </td>
                    <td
                      className={`py-2.5 pr-3 font-mono-tabular font-semibold whitespace-nowrap ${
                        item.status === 'CONFIGURED'
                          ? 'text-emerald-400'
                          : item.status === 'PUBLIC_DEFAULT'
                          ? 'text-sky-300'
                          : item.status === 'OPTIONAL_UNSET'
                          ? 'text-slate-400'
                          : item.status === 'REQUIRED_FOR_LIVE_MISSING'
                          ? 'text-amber-300'
                          : 'text-red-400'
                      }`}
                    >
                      {item.status}
                    </td>
                    <td className="py-2.5 pr-3 font-mono-tabular text-slate-300 whitespace-nowrap">
                      {item.effectiveValueMasked ?? 'Unset'}
                    </td>
                    <td className="py-2.5 text-slate-400 max-w-md">
                      <span className="text-slate-200">{item.requiredFor}.</span> {item.note}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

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
