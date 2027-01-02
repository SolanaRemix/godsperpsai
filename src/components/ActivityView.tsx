import { useMemo, useState } from 'react';
import { Download, Search, ShieldCheck, ShieldX } from 'lucide-react';
import { api, fmtDateTime, getAuthToken } from '../lib/api';
import { DashboardState } from '../types';

interface ActivityViewProps {
  state: DashboardState;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

const CATEGORIES = [
  'ALL',
  'AI_DECISION',
  'TRADE_REJECTED',
  'ORDER_CONFIRMED',
  'POSITION_CLOSED',
  'MAINNET_BLOCKED',
  'RISK_INTERVENTION',
  'STATE_TRANSITION',
  'SECURITY',
  'SYSTEM',
];

export function ActivityView({ state, onNotify }: ActivityViewProps) {
  const [category, setCategory] = useState('ALL');
  const [query, setQuery] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [chainResult, setChainResult] = useState<{
    valid: boolean;
    checkedCount: number;
    brokenAtSeq: number | null;
    reason: string | null;
  } | null>(null);
  const canExportAudit = Boolean(state.auth.capabilities?.canExportAudit);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return state.auditLog.filter((evt) => {
      if (category !== 'ALL' && evt.category !== category) return false;
      if (!q) return true;
      return (
        evt.message.toLowerCase().includes(q) ||
        evt.category.toLowerCase().includes(q) ||
        (evt.asset?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [state.auditLog, category, query]);

  async function handleVerifyChain() {
    setVerifying(true);
    try {
      const res = await api.verifyAuditChain();
      setChainResult(res);
      onNotify(
        res.valid
          ? `Audit chain verified (${res.checkedCount} events intact).`
          : `Integrity failure at seq #${res.brokenAtSeq}.`,
        res.valid ? 'info' : 'error'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Verification failed', 'error');
    } finally {
      setVerifying(false);
    }
  }

  async function handleExportAudit() {
    try {
      const token = getAuthToken();
      const res = await fetch('/api/audit/export', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        onNotify(data.error || `Export denied (HTTP ${res.status}). Sign in as Set-Admin.`, 'warn');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'gods-perps-audit-log.json';
      a.click();
      URL.revokeObjectURL(url);
      onNotify('Exported SHA-256 audit log JSON.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Export failed', 'error');
    }
  }

  return (
    <div className="space-y-6">
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-4 border-b border-white/10">
          <div>
            <h2 className="text-lg font-semibold text-white">Autonomous Activity &amp; Audit Log</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              SHA-256 hash-chained ledger showing recent {state.auditLog.length} of{' '}
              {state.auditTotalCount} persisted events.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={verifying}
              onClick={handleVerifyChain}
              className="min-h-[40px] inline-flex items-center gap-2 px-4 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-xs font-medium text-emerald-200 cursor-pointer whitespace-nowrap"
            >
              <ShieldCheck className="w-4 h-4" />
              {verifying ? 'Verifying…' : 'Verify Hash Chain'}
            </button>
            {canExportAudit && (
              <button
                type="button"
                onClick={handleExportAudit}
                className="min-h-[40px] inline-flex items-center gap-2 px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 whitespace-nowrap cursor-pointer"
              >
                <Download className="w-4 h-4" />
                Export JSON
              </button>
            )}
          </div>
        </div>

        {chainResult && (
          <div
            className={`mt-4 p-3.5 rounded-xl border text-xs flex items-center gap-2.5 ${
              chainResult.valid
                ? 'bg-emerald-500/10 border-emerald-400/30 text-emerald-200'
                : 'bg-red-500/10 border-red-400/30 text-red-200'
            }`}
          >
            {chainResult.valid ? (
              <ShieldCheck className="w-4 h-4 shrink-0" />
            ) : (
              <ShieldX className="w-4 h-4 shrink-0" />
            )}
            <span className="font-mono-tabular">
              {chainResult.valid
                ? `VERIFIED · ${chainResult.checkedCount} consecutive SHA-256 links validated from GENESIS.`
                : `TAMPER DETECTED at seq #${chainResult.brokenAtSeq}: ${chainResult.reason}`}
            </span>
          </div>
        )}

        {/* Filter bar */}
        <div className="flex flex-col sm:flex-row gap-3 mt-4">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search decisions, rejections, assets, or events…"
              className="w-full min-h-[42px] pl-9 pr-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs text-white"
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs text-slate-200"
            aria-label="Filter audit category"
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c} className="bg-slate-900">
                {c === 'ALL' ? 'All Categories' : c.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </div>

        {/* Event list */}
        <div className="divide-y divide-white/10 mt-4">
          {filtered.length === 0 ? (
            <p className="text-sm text-slate-400 py-10 text-center">
              No matching audit events found.
            </p>
          ) : (
            filtered.map((evt) => (
              <div key={evt.id} className="py-3.5 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono-tabular text-slate-500">#{evt.seq}</span>
                    <span
                      className={`font-semibold ${
                        evt.severity === 'BLOCKED' || evt.severity === 'CRITICAL'
                          ? 'text-red-400'
                          : evt.severity === 'RISK' || evt.severity === 'WARN'
                          ? 'text-amber-300'
                          : 'text-emerald-300'
                      }`}
                    >
                      {evt.severity}
                    </span>
                    <span className="text-slate-300 font-medium">
                      {evt.category.replaceAll('_', ' ')}
                    </span>
                    {evt.asset && (
                      <span className="font-mono-tabular text-slate-400">· {evt.asset}</span>
                    )}
                  </div>
                  <span className="font-mono-tabular text-slate-500">
                    {fmtDateTime(evt.timestamp)}
                  </span>
                </div>
                <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">
                  {evt.message}
                </p>
                <p className="text-[11px] font-mono-tabular text-slate-500 truncate">
                  hash {evt.hash.slice(0, 18)}… · prev {evt.prevHash === 'GENESIS' ? 'GENESIS' : `${evt.prevHash.slice(0, 12)}…`}
                </p>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
