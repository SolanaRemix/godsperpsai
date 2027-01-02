import { useState } from 'react';
import { Check, Pencil, RefreshCw, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { api, fmtDateTime, fmtPrice, fmtUsd } from '../lib/api';
import { DashboardState, Position } from '../types';

interface PositionsViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

export function PositionsView({ state, onState, onNotify }: PositionsViewProps) {
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSl, setEditSl] = useState('');
  const [editTp, setEditTp] = useState('');
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetCapital, setResetCapital] = useState('10000');

  const { capital, positions, compoundingHistory } = state;
  const canManageBot = Boolean(state.auth.capabilities?.canManageBot);
  const canOperateTrading = Boolean(state.auth.capabilities?.canOperateTrading);
  const openPositions = positions.filter((p) => p.status !== 'CLOSED');
  const closedPositions = positions.filter((p) => p.status === 'CLOSED');
  const totalEquity =
    capital.availableCollateralUsd +
    capital.lockedCollateralUsd +
    capital.unrealizedPnlUsd;

  function startEdit(pos: Position) {
    setEditingId(pos.id);
    setEditSl(pos.stopLossPrice.toFixed(2));
    setEditTp(pos.takeProfitPrice.toFixed(2));
  }

  async function saveTpSl(pos: Position) {
    const sl = Number(editSl);
    const tp = Number(editTp);
    if (!Number.isFinite(sl) || !Number.isFinite(tp) || sl <= 0 || tp <= 0) {
      onNotify('Enter valid positive stop-loss and take-profit prices.', 'warn');
      return;
    }
    setBusy(true);
    try {
      const res = await api.updateTpSl(pos.id, sl, tp);
      onState(res.state);
      setEditingId(null);
      onNotify(`Updated TP/SL for ${pos.asset}.`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Update failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handlePartialClose(id: string, fraction = 0.5) {
    setBusy(true);
    try {
      const res = await api.partialClosePosition(id, fraction);
      onState(res.state);
      onNotify(
        `Closed ${Math.round(fraction * 100)}% of position (Realized ${res.realizedPnlUsd >= 0 ? '+' : ''}${fmtUsd(res.realizedPnlUsd)}).`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Partial close failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleClose(id: string) {
    setBusy(true);
    try {
      const res = await api.closePosition(id);
      onState(res.state);
      onNotify('Position closed and recorded.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Close failed', 'error');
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
        `Jupiter reconciliation ${res.report.error ? 'errored' : 'complete'}: ${res.report.matchedCount} matched, ${res.report.discrepancies.length} discrepancies.`,
        res.report.discrepancies.length > 0 || res.report.error ? 'warn' : 'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Reconciliation failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Capital Accounting Summary */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-white/10">
          <div>
            <h2 className="text-lg font-semibold text-white">Capital &amp; Compounding Accounting</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Compounding uses strictly verified realized profits — never unrealized equity.
            </p>
          </div>
          {canManageBot && (
            <button
              type="button"
              onClick={() => setResetConfirmOpen((v) => !v)}
              className="min-h-[40px] inline-flex items-center justify-center gap-2 px-4 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reset Paper Account
            </button>
          )}
        </div>

        {canManageBot && resetConfirmOpen && (
          <div className="mt-4 p-4 rounded-xl bg-amber-500/10 border border-amber-400/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 text-xs text-amber-100">
              <span>Reset paper collateral (USD):</span>
              <input
                type="number"
                min={100}
                max={1000000}
                value={resetCapital}
                onChange={(e) => setResetCapital(e.target.value)}
                className="w-28 min-h-[36px] px-2.5 rounded-lg bg-black/50 border border-white/15 font-mono-tabular text-white"
              />
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setResetConfirmOpen(false)}
                className="min-h-[36px] px-3 rounded-lg bg-white/10 text-xs text-slate-200 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const next = await api.resetPaperAccount(Number(resetCapital) || 10000);
                    onState(next);
                    setResetConfirmOpen(false);
                    onNotify('Paper account reset. Audit hash chain preserved.', 'warn');
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Reset failed', 'error');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="min-h-[36px] px-3 rounded-lg bg-amber-500 text-slate-950 font-semibold text-xs cursor-pointer"
              >
                Confirm Reset
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pt-4">
          <Metric label="Initial Capital" value={fmtUsd(capital.initialCapitalUsd)} />
          <Metric label="Total Equity" value={fmtUsd(totalEquity)} />
          <Metric label="Available" value={fmtUsd(capital.availableCollateralUsd)} />
          <Metric
            label="Realized Profit"
            value={`${capital.realizedProfitTotalUsd >= 0 ? '+' : ''}${fmtUsd(capital.realizedProfitTotalUsd)}`}
            tone={capital.realizedProfitTotalUsd >= 0 ? 'emerald' : 'red'}
          />
          <Metric
            label="Unrealized PnL"
            value={`${capital.unrealizedPnlUsd >= 0 ? '+' : ''}${fmtUsd(capital.unrealizedPnlUsd)}`}
            tone={capital.unrealizedPnlUsd >= 0 ? 'emerald' : 'red'}
          />
          <Metric label="Fees Paid" value={fmtUsd(capital.totalFeesPaidUsd)} />
        </div>
      </section>

      {/* Open Positions */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-white/10">
          <div>
            <h3 className="text-base font-semibold text-white">
              Open Positions ({openPositions.length})
            </h3>
            <p className="text-xs font-mono-tabular text-slate-400 mt-0.5">
              Worker State: {state.worker.lifecycleState} · Reconcile: {state.worker.reconciliationStatus ?? 'IDLE'}
              {state.worker.reconciliationSummary ? ` (${state.worker.reconciliationSummary})` : ''}
            </p>
          </div>
          {canOperateTrading && (
            <button
              type="button"
              disabled={busy}
              onClick={handleReconcileWorker}
              className="min-h-[36px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 cursor-pointer whitespace-nowrap self-start sm:self-auto"
            >
              <RefreshCw className={`w-3.5 h-3.5 text-amber-400 ${busy ? 'animate-spin' : ''}`} />
              Reconcile On-Chain
            </button>
          )}
        </div>

        {openPositions.length === 0 ? (
          <p className="text-sm text-slate-400 py-8 text-center">
            No open positions right now.
          </p>
        ) : (
          <div className="overflow-x-auto mt-2">
            <table className="w-full text-left text-xs min-w-[780px]">
              <thead className="text-slate-400 border-b border-white/10">
                <tr>
                  <th className="py-2.5 pr-3 font-medium">Market</th>
                  <th className="py-2.5 px-3 font-medium">Mode</th>
                  <th className="py-2.5 px-3 font-medium text-right">Entry</th>
                  <th className="py-2.5 px-3 font-medium text-right">Mark</th>
                  <th className="py-2.5 px-3 font-medium text-right">Lev / Collat</th>
                  <th className="py-2.5 px-3 font-medium text-right">Liq Price</th>
                  <th className="py-2.5 px-3 font-medium text-right">SL / TP</th>
                  <th className="py-2.5 px-3 font-medium text-right">Unrealized</th>
                  {canOperateTrading && <th className="py-2.5 pl-3 font-medium text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 font-mono-tabular">
                {openPositions.map((pos) => {
                  const isEditing = editingId === pos.id;
                  return (
                    <tr key={pos.id} className="hover:bg-white/[0.02]">
                      <td className="py-3 pr-3 font-sans">
                        <span
                          className={`font-semibold mr-1.5 ${
                            pos.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'
                          }`}
                        >
                          {pos.side}
                        </span>
                        <span className="text-white font-medium">{pos.asset}</span>
                      </td>
                      <td className="py-3 px-3 text-slate-400">
                        <div>{pos.mode}</div>
                        <div className="inline-flex items-center gap-1 text-[10px] text-slate-500">
                          <ShieldCheck className={`w-3 h-3 ${pos.onChainVerified ? 'text-emerald-400' : 'text-slate-500'}`} />
                          {pos.onChainVerified ? 'On-Chain Readback' : pos.lifecycleState}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right text-slate-200">
                        {fmtPrice(pos.entryPrice, pos.asset)}
                      </td>
                      <td className="py-3 px-3 text-right text-white">
                        {fmtPrice(pos.markPrice, pos.asset)}
                      </td>
                      <td className="py-3 px-3 text-right text-slate-200">
                        {pos.leverage}x · {fmtUsd(pos.collateralUsd, 0)}
                      </td>
                      <td className="py-3 px-3 text-right text-amber-300">
                        {fmtPrice(pos.liquidationPrice, pos.asset)}
                      </td>
                      <td className="py-3 px-3 text-right">
                        {isEditing ? (
                          <div className="inline-flex items-center gap-1">
                            <input
                              type="number"
                              value={editSl}
                              onChange={(e) => setEditSl(e.target.value)}
                              className="w-20 px-1.5 py-1 rounded bg-black/60 border border-red-400/40 text-red-200 text-xs"
                              aria-label="Stop loss price"
                            />
                            <input
                              type="number"
                              value={editTp}
                              onChange={(e) => setEditTp(e.target.value)}
                              className="w-20 px-1.5 py-1 rounded bg-black/60 border border-emerald-400/40 text-emerald-200 text-xs"
                              aria-label="Take profit price"
                            />
                          </div>
                        ) : (
                          <span className="text-slate-300">
                            <span className="text-red-300">{fmtPrice(pos.stopLossPrice, pos.asset)}</span>
                            {' / '}
                            <span className="text-emerald-300">{fmtPrice(pos.takeProfitPrice, pos.asset)}</span>
                          </span>
                        )}
                      </td>
                      <td
                        className={`py-3 px-3 text-right font-semibold ${
                          pos.unrealizedPnlUsd >= 0 ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {pos.unrealizedPnlUsd >= 0 ? '+' : ''}
                        {fmtUsd(pos.unrealizedPnlUsd)}
                      </td>
                      {canOperateTrading && (
                        <td className="py-3 pl-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            {isEditing ? (
                              <>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => saveTpSl(pos)}
                                  className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-300 cursor-pointer"
                                  aria-label="Save TP and SL"
                                >
                                  <Check className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingId(null)}
                                  className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-lg bg-white/10 text-slate-300 cursor-pointer"
                                  aria-label="Cancel TP/SL edit"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => startEdit(pos)}
                                className="min-h-[32px] min-w-[32px] inline-flex items-center justify-center rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
                                aria-label="Edit TP and SL"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handlePartialClose(pos.id, 0.5)}
                              className="min-h-[32px] px-2.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/25 text-xs font-sans font-medium text-amber-200 cursor-pointer whitespace-nowrap"
                            >
                              50%
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleClose(pos.id)}
                              className="min-h-[32px] px-2.5 rounded-lg bg-white/10 hover:bg-red-500/25 text-xs font-sans font-medium text-white cursor-pointer"
                            >
                              Close
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Closed History & Compounding Ledger */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <section className="glass-panel rounded-2xl p-5">
          <h3 className="text-base font-semibold text-white pb-3 border-b border-white/10">
            Closed Trades ({closedPositions.length})
          </h3>
          {closedPositions.length === 0 ? (
            <p className="text-sm text-slate-400 py-8 text-center">No closed trades yet.</p>
          ) : (
            <div className="divide-y divide-white/10 max-h-[360px] overflow-y-auto">
              {closedPositions.map((pos) => (
                <div key={pos.id} className="py-3 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`font-semibold ${
                          pos.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'
                        }`}
                      >
                        {pos.side}
                      </span>
                      <span className="font-medium text-white">{pos.asset}</span>
                      <span className="font-mono-tabular text-slate-400">{pos.leverage}x</span>
                    </div>
                    <div className="text-slate-500 mt-0.5 font-mono-tabular">
                      {pos.closeReason ?? 'CLOSED'} · {fmtDateTime(pos.closedAt)}
                    </div>
                  </div>
                  <div
                    className={`font-mono-tabular font-semibold ${
                      (pos.realizedPnlUsd ?? 0) >= 0 ? 'text-emerald-400' : 'text-red-400'
                    }`}
                  >
                    {(pos.realizedPnlUsd ?? 0) >= 0 ? '+' : ''}
                    {fmtUsd(pos.realizedPnlUsd)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="glass-panel rounded-2xl p-5">
          <h3 className="text-base font-semibold text-white pb-3 border-b border-white/10">
            Compounding Ledger ({compoundingHistory.length})
          </h3>
          {compoundingHistory.length === 0 ? (
            <p className="text-sm text-slate-400 py-8 text-center">
              Only positive verified realized profits appear here.
            </p>
          ) : (
            <div className="divide-y divide-white/10 max-h-[360px] overflow-y-auto">
              {compoundingHistory.map((entry) => (
                <div key={entry.id} className="py-3 flex items-center justify-between gap-3 text-xs font-mono-tabular">
                  <div>
                    <div className="text-emerald-300 font-semibold">
                      +{fmtUsd(entry.realizedPnlUsd)} realized
                    </div>
                    <div className="text-slate-400 mt-0.5">
                      Reinvested {fmtUsd(entry.reinvestedUsd)} ({entry.reinvestPct}%) · Reserved{' '}
                      {fmtUsd(entry.reservedUsd)}
                    </div>
                  </div>
                  <div className="text-right text-slate-500">
                    <div>{fmtDateTime(entry.timestamp)}</div>
                    <div>{fmtUsd(entry.capitalAfterUsd)} base</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Position Requests Lifecycle */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <h3 className="text-base font-semibold text-white pb-3 border-b border-white/10">
          Position Request Lifecycle ({(state.positionRequests ?? []).length})
        </h3>
        {(state.positionRequests ?? []).length === 0 ? (
          <p className="text-sm text-slate-400 py-6 text-center">
            No order/TP/SL requests recorded in this network bucket yet.
          </p>
        ) : (
          <div className="overflow-x-auto mt-2">
            <table className="w-full text-left text-xs min-w-[680px]">
              <thead className="text-slate-400 border-b border-white/10">
                <tr>
                  <th className="py-2 pr-3 font-medium">Type</th>
                  <th className="py-2 px-3 font-medium">Market</th>
                  <th className="py-2 px-3 font-medium">Network</th>
                  <th className="py-2 px-3 font-medium text-right">Size Delta</th>
                  <th className="py-2 px-3 font-medium text-right">Trigger</th>
                  <th className="py-2 px-3 font-medium">Status</th>
                  <th className="py-2 pl-3 font-medium text-right">Updated</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10 font-mono-tabular">
                {(state.positionRequests ?? []).slice(0, 25).map((r) => (
                  <tr key={r.id}>
                    <td className="py-2.5 pr-3 text-slate-200 font-semibold">{r.requestType}</td>
                    <td className="py-2.5 px-3 text-white">
                      <span className={r.side === 'LONG' ? 'text-emerald-400' : 'text-red-400'}>{r.side}</span>{' '}
                      {r.asset}
                    </td>
                    <td className="py-2.5 px-3 text-slate-400">{r.network}</td>
                    <td className="py-2.5 px-3 text-right text-slate-200">
                      {r.sizeUsdDelta > 0 ? fmtUsd(r.sizeUsdDelta) : '—'}
                    </td>
                    <td className="py-2.5 px-3 text-right text-slate-300">
                      {r.triggerPriceUsd ? fmtPrice(r.triggerPriceUsd, r.asset) : '—'}
                    </td>
                    <td
                      className={`py-2.5 px-3 font-semibold ${
                        r.status === 'CONFIRMED'
                          ? 'text-emerald-400'
                          : r.status === 'FAILED' || r.status === 'BLOCKED'
                          ? 'text-red-400'
                          : 'text-amber-300'
                      }`}
                    >
                      {r.status}
                    </td>
                    <td className="py-2.5 pl-3 text-right text-slate-500">{fmtDateTime(r.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: 'emerald' | 'red';
}) {
  return (
    <div>
      <div className="text-xs text-slate-400">{label}</div>
      <div
        className={`text-lg font-semibold font-mono-tabular mt-0.5 ${
          tone === 'emerald'
            ? 'text-emerald-400'
            : tone === 'red'
            ? 'text-red-400'
            : 'text-white'
        }`}
      >
        {value}
      </div>
    </div>
  );
}
