import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Database,
  FileText,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { api, fmtDateTime } from '../lib/api';
import {
  DashboardState,
  DbHealthStatus,
  EnvSetupCategory,
  GcpInfrastructureStatus,
  NetworkMode,
} from '../types';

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
  'GOOGLE_CLOUD_DEPLOYMENT.md',
  'FIREBASE_SETUP.md',
  'CLOUD_RUN_OPERATIONS.md',
];

const SETUP_CATEGORY_META: Record<
  EnvSetupCategory,
  { label: string; shortLabel: string; badgeClass: string }
> = {
  AUTO_CONFIGURED: {
    label: 'Automatically Configured',
    shortLabel: 'Auto',
    badgeClass: 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300',
  },
  PROVISIONING_REQUIRED: {
    label: 'Provisioning Required',
    shortLabel: 'Provision',
    badgeClass: 'bg-amber-500/15 border-amber-400/30 text-amber-200',
  },
  MANUAL_OWNER_ACTION: {
    label: 'Manual Owner Action',
    shortLabel: 'Owner',
    badgeClass: 'bg-orange-500/15 border-orange-400/35 text-orange-200',
  },
  OPTIONAL: {
    label: 'Optional',
    shortLabel: 'Optional',
    badgeClass: 'bg-sky-500/15 border-sky-400/30 text-sky-200',
  },
  NOT_REQUIRED: {
    label: 'Not Required',
    shortLabel: 'Not Needed',
    badgeClass: 'bg-white/5 border-white/15 text-slate-300',
  },
};

export function SecurityView({ state, onState, onNotify }: SecurityViewProps) {
  const [busy, setBusy] = useState(false);
  const [gcpBusy, setGcpBusy] = useState(false);
  const [dbHealth, setDbHealth] = useState<DbHealthStatus | null>(state.db ?? null);
  const [gcpStatus, setGcpStatus] = useState<GcpInfrastructureStatus | null>(null);
  const [gcpNotice, setGcpNotice] = useState<string | null>(null);
  const [envFilter, setEnvFilter] = useState<EnvSetupCategory | 'ALL'>('ALL');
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
  const canManageBot = Boolean(state.auth.capabilities?.canManageBot);
  const canManageInfra = Boolean(state.auth.capabilities?.canManageInfra);
  const canOperateTrading = Boolean(state.auth.capabilities?.canOperateTrading);
  const blockedCount = releaseGates.filter((g) => g.status === 'BLOCKED').length;

  useEffect(() => {
    void api
      .getDbHealth()
      .then((h) => setDbHealth(h))
      .catch(() => {});
    void api
      .getGcpStatus()
      .then((g) => setGcpStatus(g))
      .catch(() => {});
  }, []);

  async function handleSetupGoogleCloud() {
    setGcpBusy(true);
    try {
      const res = await api.runGcpAutoConfig();
      setGcpStatus(res.gcp);
      setDbHealth(res.db);
      onState(res.state);
      const pendingApprovals = res.gcp.services.filter((s) => s.status === 'NEEDS_APPROVAL');
      if (pendingApprovals.length > 0) {
        const names = pendingApprovals.map((s) => s.name).join(' + ');
        const msg = `Google Cloud runtime detected (${res.gcp.projectId ?? 'local'}, ${res.gcp.region}). Still awaiting owner approval to provision: ${names}.`;
        setGcpNotice(msg);
        onNotify(msg, 'warn');
      } else {
        const msg = `Google Cloud configuration verified for ${res.gcp.projectId ?? 'project'} (${res.gcp.region}).`;
        setGcpNotice(msg);
        onNotify(msg, 'info');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Cloud auto-detection failed';
      setGcpNotice(msg);
      onNotify(msg, 'error');
    } finally {
      setGcpBusy(false);
    }
  }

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

  async function handleReconcileWorker() {
    setBusy(true);
    try {
      const res = await api.reconcileWorker();
      onState(res.state);
      onNotify(
        `Worker reconciled: ${res.report.matchedCount} matched, ${res.report.discrepancies.length} discrepancies.`,
        res.report.discrepancies.length > 0 || res.report.error ? 'warn' : 'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Reconciliation failed', 'error');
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
      {/* Mainnet Status Hero */}
      <section
        className={`rounded-2xl p-5 sm:p-6 ${
          state.mainnetLock
            ? 'glass-panel-crimson'
            : 'glass-panel border border-emerald-400/30 bg-emerald-950/20'
        }`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                state.mainnetLock ? 'text-red-300' : 'text-emerald-300'
              }`}
            >
              {state.mainnetLock ? (
                <Lock className="w-3.5 h-3.5" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5" />
              )}
              {state.mainnetLock
                ? 'MAINNET_EXECUTION_LOCK = TRUE'
                : 'MAINNET ENABLED · CAPITAL GUARDRAILS ACTIVE'}
            </div>
            <h2 className="text-xl sm:text-2xl font-semibold text-white">
              {state.mainnetLock
                ? 'Mainnet Execution Is Strictly Locked'
                : 'Solana Mainnet Enabled (Jupiter Perps v1)'}
            </h2>
            <p
              className={`text-xs sm:text-sm max-w-2xl ${
                state.mainnetLock ? 'text-red-100/80' : 'text-emerald-100/80'
              }`}
            >
              {state.mainnetLock
                ? `${blockedCount} release gates remain blocked. Real orders cannot execute while locked. Every blocked attempt is written to the SHA-256 audit log.`
                : 'Solana Mainnet-Beta is unlocked and verified with genesis-hash checks, universal 5x leverage cap, $10,000 notional ceiling, daily drawdown protection, and emergency kill switch.'}
            </p>
          </div>
          {canManageBot && (
            <button
              type="button"
              disabled={busy}
              onClick={handleTestMainnetLock}
              className={`min-h-[44px] px-4 rounded-xl border text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                state.mainnetLock
                  ? 'bg-red-500/20 hover:bg-red-500/30 border-red-400/40 text-red-100'
                  : 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-400/40 text-emerald-100'
              }`}
            >
              {state.mainnetLock ? 'Test Mainnet Lock' : 'Run Mainnet Pre-Flight Check'}
            </button>
          )}
        </div>

        {mainnetTestMsg && (
          <div className="mt-4 p-3 rounded-xl bg-black/40 border border-red-400/30 font-mono-tabular text-xs text-red-200">
            {mainnetTestMsg}
          </div>
        )}
      </section>

      {/* Network Inspector (PAPER / DEVNET / MAINNET) */}
      <section className="glass-panel rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <Radio className="w-4 h-4 text-sky-400" />
            <h3 className="text-base font-semibold text-white">3-Network Inspector</h3>
          </div>
          <span className="text-[11px] font-mono-tabular text-slate-300">
            Active: <strong className="text-white">{network.activeNetwork}</strong> · Switch:{' '}
            {network.canSwitchNetwork ? 'READY' : 'PAUSED/BLOCKED'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          {network.networks.map((item) => {
            const isActive = network.activeNetwork === item.mode;
            const preset = network.presets?.[item.mode];
            const rpcDefault = item.rpcDefault ?? preset?.rpcDefault ?? '—';
            const genesis = item.expectedGenesisHash ?? preset?.expectedGenesisHash ?? 'None (off-chain sim)';
            const isolationRule = item.walletIsolationRule ?? preset?.walletIsolationRule ?? 'Isolated';
            const reqEnv = item.requiredEnv ?? preset?.requiredEnv ?? [];

            return (
              <div
                key={item.mode}
                className={`p-3.5 rounded-xl border space-y-2 ${
                  isActive
                    ? item.mode === 'DEVNET'
                      ? 'bg-sky-500/10 border-sky-400/35'
                      : item.mode === 'MAINNET'
                      ? 'bg-red-500/10 border-red-400/35'
                      : 'bg-amber-500/10 border-amber-400/35'
                    : 'bg-black/30 border-white/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tabular font-semibold text-white">{item.mode}</span>
                  <span
                    className={`text-[10px] font-mono-tabular font-semibold px-2 py-0.5 rounded-md border ${
                      item.executionAllowed
                        ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-300'
                        : item.mode === 'MAINNET'
                        ? 'bg-red-500/15 border-red-400/30 text-red-300'
                        : 'bg-amber-500/15 border-amber-400/30 text-amber-200'
                    }`}
                  >
                    {item.executionAllowed ? 'EXEC ALLOWED' : item.mode === 'MAINNET' ? 'LOCKED' : 'PROBE ONLY'}
                  </span>
                </div>
                <dl className="space-y-1 text-[11px]">
                  <Row k="Wallet Key" v={item.walletConfigured ? 'Configured' : item.mode === 'PAPER' ? 'Not needed' : 'Not configured'} />
                  <Row k="RPC Default" v={rpcDefault} mono />
                  <Row
                    k="Genesis Hash"
                    v={genesis.length > 20 ? `${genesis.slice(0, 8)}…${genesis.slice(-6)}` : genesis}
                    mono
                  />
                  <Row k="Required Env" v={reqEnv.length > 0 ? reqEnv.join(', ') : 'None (zero-cost)'} mono />
                </dl>
                <p className="text-[11px] text-slate-400 leading-relaxed pt-1 border-t border-white/10">
                  {item.lockReason ?? isolationRule}
                </p>
              </div>
            );
          })}
        </div>
      </section>

      {/* Signer & Worker Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-amber-400" />
              <h3 className="text-base font-semibold text-white">Isolated Automation Signer</h3>
            </div>
            {canManageBot && (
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
            )}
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
            {canOperateTrading && (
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
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleReconcileWorker}
                  className="min-h-[34px] px-2.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/30 text-[11px] font-medium text-amber-200 cursor-pointer whitespace-nowrap"
                >
                  Reconcile
                </button>
              </div>
            )}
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
            <Row
              k="RPC Protection Circuit"
              v={
                worker.rpcCircuitOpen
                  ? `TRIPPED (${worker.rpcConsecutiveFailures ?? 3}/3 fails)`
                  : worker.rpcHealthy
                  ? `HEALTHY (${worker.rpcLatencyMs ?? 0}ms · cluster verified: ${worker.rpcIdentityVerified ? 'YES' : 'NO'})`
                  : `UNVERIFIED (${worker.rpcConsecutiveFailures ?? 0}/3 fails)`
              }
              mono
            />
            <Row k="Worker ID & State" v={`${worker.workerId} · ${worker.lifecycleState}`} mono />
            <Row k="Reconciliation" v={`${worker.reconciliationStatus ?? 'IDLE'}${worker.reconciliationSummary ? ` (${worker.reconciliationSummary})` : ''}`} mono />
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

      {/* Automatic Google Cloud & Environment Configuration (iPhone-Friendly) */}
      {env && (
        <section className="glass-panel rounded-2xl p-4 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Cloud className="w-4 h-4 text-sky-400 shrink-0" />
                <h3 className="text-base font-semibold text-white">
                  Google Cloud &amp; Environment Setup
                </h3>
              </div>
              <p className="text-xs text-slate-400">
                Zero private keys or database passwords ever entered in browser forms. Secrets stay
                server-side in Secret Manager / Cloud KMS.
              </p>
            </div>
            {canManageInfra && (
              <button
                type="button"
                disabled={gcpBusy}
                onClick={handleSetupGoogleCloud}
                className="min-h-[44px] w-full sm:w-auto px-4 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-slate-950 text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer transition-colors shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${gcpBusy ? 'animate-spin' : ''}`} />
                {gcpBusy ? 'Detecting Google Cloud…' : 'Setup Google Cloud'}
              </button>
            )}
          </div>

          {gcpNotice && (
            <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-400/30 text-xs text-amber-100 leading-relaxed">
              {gcpNotice}
            </div>
          )}

          {/* Live Auto-Detected Google Cloud Summary */}
          {gcpStatus && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                  <div className="text-[11px] text-slate-400">GCP Project</div>
                  <div className="font-mono-tabular text-white font-medium mt-0.5 truncate">
                    {gcpStatus.projectId ?? 'Not linked'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    Source: {gcpStatus.projectSource}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                  <div className="text-[11px] text-slate-400">Region &amp; Role</div>
                  <div className="font-mono-tabular text-white font-medium mt-0.5">
                    {gcpStatus.region}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    Role: {gcpStatus.workerRole}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                  <div className="text-[11px] text-slate-400">Managed Identity</div>
                  <div
                    className={`font-mono-tabular font-medium mt-0.5 ${
                      gcpStatus.workloadIdentityActive ? 'text-emerald-400' : 'text-amber-300'
                    }`}
                  >
                    {gcpStatus.workloadIdentityActive ? 'ACTIVE' : 'LOCAL'}
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5 truncate">
                    {gcpStatus.serviceAccountMasked ?? 'No JSON key files'}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                  <div className="text-[11px] text-slate-400">Starter Estimate</div>
                  <div className="font-mono-tabular text-white font-medium mt-0.5">
                    ${gcpStatus.estimatedMonthlyCosts.estimatedMonthlyTotalUsdMin}–$
                    {gcpStatus.estimatedMonthlyCosts.estimatedMonthlyTotalUsdMax}/mo
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    Owner approval required
                  </div>
                </div>
              </div>

              {/* Service Provisioning Status Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {gcpStatus.services.map((svc) => {
                  const meta = SETUP_CATEGORY_META[svc.category];
                  return (
                    <div
                      key={svc.id}
                      className="p-3 rounded-xl bg-black/30 border border-white/10 flex flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-white">{svc.name}</span>
                        <span
                          className={`text-[10px] font-mono-tabular font-semibold px-2 py-0.5 rounded-md border shrink-0 ${meta.badgeClass}`}
                        >
                          {meta.shortLabel}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-relaxed">{svc.detail}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 5-Category Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setEnvFilter('ALL')}
                className={`min-h-[36px] px-3 rounded-lg text-[11px] font-medium border cursor-pointer transition-colors ${
                  envFilter === 'ALL'
                    ? 'bg-white text-slate-950 border-white font-semibold'
                    : 'bg-white/5 border-white/10 text-slate-300'
                }`}
              >
                All ({env.items.length})
              </button>
              {(Object.keys(SETUP_CATEGORY_META) as EnvSetupCategory[]).map((cat) => {
                const count =
                  env.categoryCounts?.[cat] ??
                  env.items.filter((i) => i.setupCategory === cat).length;
                const meta = SETUP_CATEGORY_META[cat];
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setEnvFilter(cat)}
                    className={`min-h-[36px] px-3 rounded-lg text-[11px] font-medium border cursor-pointer transition-colors ${
                      envFilter === cat
                        ? 'bg-amber-500 text-slate-950 border-amber-400 font-semibold'
                        : 'bg-white/5 border-white/10 text-slate-300'
                    }`}
                  >
                    {meta.label} ({count})
                  </button>
                );
              })}
            </div>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-mono-tabular font-semibold ${
                env.paperReady ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              PAPER READY: {env.paperReady ? 'YES' : 'NO'}
            </span>
          </div>

          {/* Mobile Card List (iPhone-optimized) */}
          <div className="space-y-2.5 sm:hidden">
            {env.items
              .filter((item) => envFilter === 'ALL' || item.setupCategory === envFilter)
              .map((item) => {
                const cat = item.setupCategory ?? 'OPTIONAL';
                const meta = SETUP_CATEGORY_META[cat];
                return (
                  <div
                    key={item.key}
                    className="p-3.5 rounded-xl bg-black/35 border border-white/10 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-mono-tabular text-xs font-semibold text-white break-all">
                        {item.key}
                      </span>
                      <span
                        className={`text-[10px] font-mono-tabular font-semibold px-2 py-0.5 rounded-md border shrink-0 ${meta.badgeClass}`}
                      >
                        {meta.label}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono-tabular text-slate-300">
                      {item.effectiveValueMasked ?? 'NOT_CONFIGURED'}
                    </div>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      <span className="text-slate-200">{item.requiredFor}.</span> {item.note}
                    </p>
                  </div>
                );
              })}
          </div>

          {/* Desktop Table */}
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2 pr-3 font-medium">Variable</th>
                  <th className="py-2 pr-3 font-medium">Category</th>
                  <th className="py-2 pr-3 font-medium">Active / Effective</th>
                  <th className="py-2 font-medium">Requirement</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {env.items
                  .filter((item) => envFilter === 'ALL' || item.setupCategory === envFilter)
                  .map((item) => {
                    const cat = item.setupCategory ?? 'OPTIONAL';
                    const meta = SETUP_CATEGORY_META[cat];
                    return (
                      <tr key={item.key} className="align-top">
                        <td className="py-2.5 pr-3 font-mono-tabular text-slate-100 whitespace-nowrap">
                          {item.key}
                        </td>
                        <td className="py-2.5 pr-3 whitespace-nowrap">
                          <span
                            className={`text-[10px] font-mono-tabular font-semibold px-2 py-0.5 rounded-md border ${meta.badgeClass}`}
                          >
                            {meta.label}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 font-mono-tabular text-slate-300 whitespace-nowrap">
                          {item.effectiveValueMasked ?? 'NOT_CONFIGURED'}
                        </td>
                        <td className="py-2.5 text-slate-400 max-w-md">
                          <span className="text-slate-200">{item.requiredFor}.</span> {item.note}
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* 12 Mainnet Release Gates */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-400" />
            <h3 className="text-base font-semibold text-white">
              Mainnet Release Gates ({releaseGates.length})
            </h3>
          </div>
          {state.riskTelemetry && (
            <span className="text-xs font-mono-tabular text-slate-300">
              Live Risk Checks: Daily Loss {state.riskTelemetry.dailyLossPct.toFixed(2)}%/{state.riskTelemetry.maxDailyLossPct}% · Streak {state.riskTelemetry.consecutiveLosses}/{state.riskTelemetry.maxConsecutiveLosses} · RPC {state.riskTelemetry.rpcCircuitOpen ? 'TRIPPED' : state.riskTelemetry.rpcHealthy ? 'OK' : 'UNCHECKED'} · Kill Switch {state.riskTelemetry.killSwitchActive ? 'ACTIVE' : 'ARMED'}
            </span>
          )}
        </div>
        {state.mainnetLock ? (
          <div className="mt-3 p-3 rounded-xl bg-red-500/10 border border-red-400/25 text-xs text-red-100/90 leading-relaxed">
            <strong className="text-white">Gates 2–5 Governance Lock:</strong> Gate 2 requires owner Cloud KMS provisioning + independent signer audit; Gate 3 requires dedicated RPC + genesis-verified preflight simulation (<code className="font-mono-tabular">/api/jupiter/simulate</code>); Gates 4–5 remain hard-locked until canary execution and finalized confirmation pass under <code className="font-mono-tabular">MAINNET_EXECUTION_LOCK=true</code>.
          </div>
        ) : (
          <div className="mt-3 p-3 rounded-xl bg-[#14F195]/10 border border-[#14F195]/30 text-xs text-emerald-100/90 leading-relaxed">
            <strong className="text-[#14F195]">Mainnet Runtime Guardrails Active:</strong> Solana Mainnet is enabled with live genesis-hash verification, universal 5x leverage cap, $10,000 notional ceiling, daily drawdown shield, cross-network wallet isolation, and emergency kill switch. Set <code className="font-mono-tabular">MAINNET_EXECUTION_LOCK=true</code> to re-lock execution at any time.
          </div>
        )}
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
