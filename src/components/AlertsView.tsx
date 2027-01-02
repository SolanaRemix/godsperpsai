import { useMemo, useState } from 'react';
import { Bell, CalendarClock, RefreshCw, Send, ShieldCheck, Trash2 } from 'lucide-react';
import { api, fmtDateTime } from '../lib/api';
import { AlertChannelType, AlertEventKey, DashboardState } from '../types';

interface AlertsViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

const EVENT_ROWS: Array<{ key: AlertEventKey; label: string; desc: string }> = [
  { key: 'positionOpened', label: 'Position Opened', desc: 'Entry price, leverage, collateral, and SL/TP levels.' },
  { key: 'stopLossOrTakeProfit', label: 'SL / TP / Protection Triggers', desc: 'Stop-loss exits, take-profit hits, break-even, and trailing stop updates.' },
  { key: 'positionClosed', label: 'Position Closed', desc: 'Manual or trend-reversal closures with realized PnL.' },
  { key: 'riskBreach', label: 'Risk Interventions & Breaches', desc: 'Rejected trades, RPC circuit breakers, cooldowns, and reconciliation discrepancies.' },
  { key: 'emergencyShutdown', label: 'Emergency Shutdowns', desc: 'Global kill switch activation and signer revocations.' },
  { key: 'dailyPnlSummary', label: 'Daily PnL Summary', desc: 'Automated UTC day-rollover recap with realized PnL, equity, W/L count, and fees.' },
  { key: 'mainnetBlocked', label: 'Blocked Mainnet Attempts', desc: 'Any live order attempt stopped by the mainnet lock.' },
  { key: 'backtestComplete', label: 'Backtest Completed', desc: 'Summary broadcast when a historical simulation finishes.' },
];

export function AlertsView({ state, onState, onNotify }: AlertsViewProps) {
  const [discordUrl, setDiscordUrl] = useState('');
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [channelFilter, setChannelFilter] = useState<'ALL' | AlertChannelType>('ALL');
  const [busy, setBusy] = useState(false);

  const alerts = state.alerts;
  const worker = alerts.worker;
  const canConfigureAlerts = Boolean(state.auth.capabilities?.canConfigureAlerts);
  const anyConfigured = Boolean(
    alerts.discordConfigured || alerts.telegramConfigured || alerts.webhookConfigured
  );

  const filteredHistory = useMemo(() => {
    if (channelFilter === 'ALL') return alerts.history;
    return alerts.history.filter((r) => r.channel === channelFilter);
  }, [alerts.history, channelFilter]);

  async function saveDiscord(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.setDiscordWebhook(discordUrl.trim());
      onState(res.state);
      setDiscordUrl('');
      onNotify('Discord webhook saved securely in server memory.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Invalid Discord webhook URL', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveTelegram(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.setTelegramCredentials(tgToken.trim(), tgChatId.trim());
      onState(res.state);
      setTgToken('');
      setTgChatId('');
      onNotify('Telegram bot credentials saved securely in server memory.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Invalid Telegram credentials', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveWebhook(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.setGenericWebhook(
        webhookUrl.trim(),
        webhookSecret.trim() ? webhookSecret.trim() : null
      );
      onState(res.state);
      setWebhookUrl('');
      setWebhookSecret('');
      onNotify('Custom HTTPS webhook saved securely in server memory.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Invalid custom webhook URL', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleTest(channel?: AlertChannelType) {
    setBusy(true);
    try {
      const res = await api.testAlert(channel);
      onState(res.state);
      const sent = res.records.filter((r) => r.status === 'SENT').length;
      const failed = res.records.filter((r) => r.status === 'FAILED').length;
      if (sent > 0 && failed === 0) {
        onNotify(`Test alert delivered (${sent} channel${sent > 1 ? 's' : ''}).`, 'info');
      } else if (failed > 0) {
        onNotify('One or more alert deliveries failed. Check delivery log below.', 'error');
      } else {
        onNotify('No notification channel configured yet.', 'warn');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Test alert failed', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDailySummary() {
    setBusy(true);
    try {
      const res = await api.sendDailyPnlSummary();
      onState(res.state);
      const sent = res.records.filter((r) => r.status === 'SENT').length;
      const retrying = res.records.filter((r) => r.status === 'RETRYING').length;
      if (sent > 0 || retrying > 0) {
        onNotify(
          `Daily PnL summary dispatched (${sent} sent${retrying > 0 ? `, ${retrying} queued for retry` : ''}).`,
          'info'
        );
      } else {
        onNotify('Configure at least one channel to send daily summaries.', 'warn');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed sending daily summary', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleFlushQueue() {
    setBusy(true);
    try {
      const res = await api.flushAlertQueue();
      onState(res.state);
      onNotify(
        `Flushed queue: ${res.flush.processed} processed (${res.flush.sent} sent, ${res.flush.requeued} requeued).`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed flushing queue', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function toggleEvent(key: AlertEventKey, nextVal: boolean) {
    setBusy(true);
    try {
      const res = await api.updateAlertPreferences({ events: { [key]: nextVal } });
      onState(res.state);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed updating alert rule', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function toggleChannel(
    channel: 'discordEnabled' | 'telegramEnabled' | 'webhookEnabled',
    nextVal: boolean
  ) {
    setBusy(true);
    try {
      const res = await api.updateAlertPreferences({ [channel]: nextVal });
      onState(res.state);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed updating channel', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header security & action bar */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-300">
              <ShieldCheck className="w-3.5 h-3.5" />
              HTTPS Only · Private Network Blocking · HMAC Signing &amp; Retry Queue
            </div>
            <h2 className="text-xl font-semibold text-white">Real-Time Notification Worker</h2>
            <p className="text-xs text-slate-400 max-w-2xl">
              Dispatches real-time alerts for trade executions, stop-loss triggers, risk interventions,
              and UTC daily PnL summaries via Telegram, signed HTTPS webhooks, and Discord. Runtime
              credentials remain in server memory only and are never exposed unmasked.
            </p>
          </div>
          {canConfigureAlerts ? (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={busy || !anyConfigured}
                onClick={handleDailySummary}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-slate-200 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <CalendarClock className="w-3.5 h-3.5" />
                Send Daily Summary
              </button>
              <button
                type="button"
                disabled={busy || (worker?.queueDepth ?? 0) === 0}
                onClick={handleFlushQueue}
                className="min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-slate-200 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Flush Queue
              </button>
              <button
                type="button"
                disabled={busy || !anyConfigured}
                onClick={() => handleTest()}
                className="min-h-[42px] inline-flex items-center justify-center gap-2 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <Send className="w-4 h-4" />
                Test All
              </button>
            </div>
          ) : (
            <div className="min-h-[38px] inline-flex items-center px-3.5 rounded-xl bg-white/[0.04] border border-white/10 text-xs text-slate-400 shrink-0">
              Read-only · Alert channels managed by Set-Admin
            </div>
          )}
        </div>

        {/* Worker delivery counters */}
        {worker && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 pt-4 border-t border-white/10 text-xs font-mono-tabular">
            <WorkerStat
              label="Worker State"
              value={worker.workerRunning ? 'ACTIVE' : 'PAUSED'}
              tone={worker.workerRunning ? 'emerald' : 'amber'}
            />
            <WorkerStat label="Queue Depth" value={String(worker.queueDepth)} />
            <WorkerStat label="Sent" value={String(worker.sentCount)} tone="emerald" />
            <WorkerStat label="Retried" value={String(worker.retriedCount)} tone={worker.retriedCount > 0 ? 'amber' : 'default'} />
            <WorkerStat label="Failed" value={String(worker.failedCount)} tone={worker.failedCount > 0 ? 'red' : 'default'} />
            <WorkerStat label="Deduplicated" value={String(worker.dedupedCount)} />
          </div>
        )}
      </section>

      {/* Channel Configuration Cards */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        {/* Telegram */}
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-white">Telegram Bot Channel</h3>
              <p className="text-xs font-mono-tabular text-slate-400 mt-0.5 truncate">
                {alerts.telegramConfigured
                  ? `Connected (${alerts.telegramSource}) · ${alerts.telegramBotMasked} → ${alerts.telegramChatMasked}`
                  : 'Not configured'}
              </p>
            </div>
            {canConfigureAlerts ? (
              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={alerts.preferences.telegramEnabled}
                  onChange={(e) => toggleChannel('telegramEnabled', e.target.checked)}
                  className="accent-amber-500 w-4 h-4"
                />
                On
              </label>
            ) : (
              <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
                {alerts.preferences.telegramEnabled ? 'ENABLED' : 'OFF'}
              </span>
            )}
          </div>

          {canConfigureAlerts && (
          <form onSubmit={saveTelegram} className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">Bot Token</span>
              <input
                type="password"
                value={tgToken}
                onChange={(e) => setTgToken(e.target.value)}
                placeholder="123456789:AA..."
                autoComplete="off"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">Chat ID / @handle</span>
              <input
                type="text"
                value={tgChatId}
                onChange={(e) => setTgChatId(e.target.value)}
                placeholder="-1001234567890"
                autoComplete="off"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !tgToken.trim() || !tgChatId.trim()}
                className="min-h-[38px] px-3.5 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer whitespace-nowrap"
              >
                Save Telegram
              </button>
              <button
                type="button"
                disabled={busy || !alerts.telegramConfigured}
                onClick={() => handleTest('TELEGRAM')}
                className="min-h-[38px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-400/30 text-xs font-medium text-amber-200 cursor-pointer whitespace-nowrap"
              >
                Send Test
              </button>
              {alerts.telegramSource === 'MEMORY' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await api.setTelegramCredentials(null, null);
                      onState(res.state);
                      onNotify('Runtime Telegram credentials cleared.', 'warn');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-[38px] px-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              )}
            </div>
          </form>
          )}
        </section>

        {/* Custom Signed Webhook */}
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-white">Signed HTTPS Webhook</h3>
              <p className="text-xs font-mono-tabular text-slate-400 mt-0.5 truncate">
                {alerts.webhookConfigured
                  ? `Connected (${alerts.webhookSource}) · ${alerts.webhookSigningEnabled ? 'HMAC-SHA256' : 'Unsigned'} · ${alerts.webhookMasked}`
                  : 'Not configured'}
              </p>
            </div>
            {canConfigureAlerts ? (
              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={alerts.preferences.webhookEnabled ?? true}
                  onChange={(e) => toggleChannel('webhookEnabled', e.target.checked)}
                  className="accent-amber-500 w-4 h-4"
                />
                On
              </label>
            ) : (
              <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
                {alerts.preferences.webhookEnabled ?? true ? 'ENABLED' : 'OFF'}
              </span>
            )}
          </div>

          {canConfigureAlerts && (
          <form onSubmit={saveWebhook} className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">HTTPS Endpoint URL</span>
              <input
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder="https://alerts.example.com/gods-perps"
                autoComplete="off"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">HMAC Signing Secret (optional, min 12 chars)</span>
              <input
                type="password"
                value={webhookSecret}
                onChange={(e) => setWebhookSecret(e.target.value)}
                placeholder="whsec_..."
                autoComplete="off"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !webhookUrl.trim()}
                className="min-h-[38px] px-3.5 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer whitespace-nowrap"
              >
                Save Webhook
              </button>
              <button
                type="button"
                disabled={busy || !alerts.webhookConfigured}
                onClick={() => handleTest('WEBHOOK')}
                className="min-h-[38px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-400/30 text-xs font-medium text-amber-200 cursor-pointer whitespace-nowrap"
              >
                Send Test
              </button>
              {alerts.webhookSource === 'MEMORY' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await api.setGenericWebhook(null, null);
                      onState(res.state);
                      onNotify('Runtime custom webhook cleared.', 'warn');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-[38px] px-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              )}
            </div>
          </form>
          )}
        </section>

        {/* Discord */}
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-white">Discord Channel Webhook</h3>
              <p className="text-xs font-mono-tabular text-slate-400 mt-0.5 truncate">
                {alerts.discordConfigured
                  ? `Connected (${alerts.discordSource}) · ${alerts.discordMasked}`
                  : 'Not configured'}
              </p>
            </div>
            {canConfigureAlerts ? (
              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={alerts.preferences.discordEnabled}
                  onChange={(e) => toggleChannel('discordEnabled', e.target.checked)}
                  className="accent-amber-500 w-4 h-4"
                />
                On
              </label>
            ) : (
              <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
                {alerts.preferences.discordEnabled ? 'ENABLED' : 'OFF'}
              </span>
            )}
          </div>

          {canConfigureAlerts && (
          <form onSubmit={saveDiscord} className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">Discord Webhook URL</span>
              <input
                type="password"
                value={discordUrl}
                onChange={(e) => setDiscordUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/..."
                autoComplete="off"
                className="w-full min-h-[42px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <p className="text-[11px] text-slate-500">
              To persist across restarts, configure{' '}
              <span className="font-mono-tabular text-slate-400">TELEGRAM_BOT_TOKEN</span>,{' '}
              <span className="font-mono-tabular text-slate-400">TELEGRAM_CHAT_ID</span>,{' '}
              <span className="font-mono-tabular text-slate-400">GENERIC_WEBHOOK_URL</span>,{' '}
              <span className="font-mono-tabular text-slate-400">GENERIC_WEBHOOK_SECRET</span>, or{' '}
              <span className="font-mono-tabular text-slate-400">DISCORD_WEBHOOK_URL</span> in server secrets.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !discordUrl.trim()}
                className="min-h-[38px] px-3.5 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer whitespace-nowrap"
              >
                Save Discord
              </button>
              <button
                type="button"
                disabled={busy || !alerts.discordConfigured}
                onClick={() => handleTest('DISCORD')}
                className="min-h-[38px] px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-400/30 text-xs font-medium text-amber-200 cursor-pointer whitespace-nowrap"
              >
                Send Test
              </button>
              {alerts.discordSource === 'MEMORY' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await api.setDiscordWebhook(null);
                      onState(res.state);
                      onNotify('Runtime Discord webhook cleared.', 'warn');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-[38px] px-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              )}
            </div>
          </form>
          )}
        </section>
      </div>

      {/* Event Routing Toggles */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex items-center gap-2 pb-3 border-b border-white/10">
          <Bell className="w-4 h-4 text-amber-400" />
          <h3 className="text-base font-semibold text-white">Event Routing Rules</h3>
        </div>
        <div className="divide-y divide-white/10 mt-1">
          {EVENT_ROWS.map((row) => (
            <label
              key={row.key}
              className={`py-3.5 flex items-center justify-between gap-4 ${canConfigureAlerts ? 'cursor-pointer' : ''}`}
            >
              <div>
                <div className="text-sm font-medium text-white">{row.label}</div>
                <div className="text-xs text-slate-400 mt-0.5">{row.desc}</div>
              </div>
              {canConfigureAlerts ? (
                <input
                  type="checkbox"
                  checked={alerts.preferences.events[row.key] ?? false}
                  disabled={busy}
                  onChange={(e) => toggleEvent(row.key, e.target.checked)}
                  className="accent-amber-500 w-5 h-5 shrink-0"
                />
              ) : (
                <span className="text-[11px] font-mono-tabular text-slate-400 shrink-0">
                  {alerts.preferences.events[row.key] ? 'ON' : 'OFF'}
                </span>
              )}
            </label>
          ))}
        </div>
      </section>

      {/* Delivery Log */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
          <h3 className="text-base font-semibold text-white">
            Delivery History ({filteredHistory.length})
          </h3>
          <div className="flex items-center gap-1 p-1 rounded-xl bg-black/40 border border-white/10">
            {(['ALL', 'TELEGRAM', 'WEBHOOK', 'DISCORD'] as const).map((ch) => (
              <button
                key={ch}
                type="button"
                onClick={() => setChannelFilter(ch)}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                  channelFilter === ch
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {ch === 'ALL' ? 'All' : ch.charAt(0) + ch.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>
        {filteredHistory.length === 0 ? (
          <p className="text-sm text-slate-400 py-8 text-center">
            No notification deliveries recorded for this filter yet.
          </p>
        ) : (
          <div className="divide-y divide-white/10 max-h-[380px] overflow-y-auto mt-1">
            {filteredHistory.map((rec) => (
              <div key={rec.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`font-semibold ${
                        rec.status === 'SENT'
                          ? 'text-emerald-400'
                          : rec.status === 'FAILED'
                          ? 'text-red-400'
                          : 'text-amber-300'
                      }`}
                    >
                      {rec.status}
                    </span>
                    <span className="font-mono-tabular text-slate-300">{rec.channel}</span>
                    <span className="text-slate-500">·</span>
                    <span className="text-white font-medium">{rec.title}</span>
                    {rec.attempts !== undefined && rec.maxAttempts !== undefined && rec.attempts > 0 && (
                      <span className="font-mono-tabular text-slate-500">
                        · attempt {rec.attempts}/{rec.maxAttempts}
                      </span>
                    )}
                  </div>
                  {rec.error && <p className="text-red-300 mt-0.5">{rec.error}</p>}
                </div>
                <div className="font-mono-tabular text-slate-500 shrink-0">
                  {rec.httpStatus ? `HTTP ${rec.httpStatus} · ` : ''}
                  {rec.latencyMs !== null ? `${rec.latencyMs}ms · ` : ''}
                  {fmtDateTime(rec.timestamp)}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function WorkerStat({
  label,
  value,
  tone = 'default',
}: {
  label: string;
  value: string;
  tone?: 'emerald' | 'amber' | 'red' | 'default';
}) {
  const color =
    tone === 'emerald'
      ? 'text-emerald-400'
      : tone === 'amber'
      ? 'text-amber-300'
      : tone === 'red'
      ? 'text-red-400'
      : 'text-white';
  return (
    <div className="rounded-xl bg-black/30 border border-white/10 px-3 py-2.5">
      <div className="text-[11px] font-sans text-slate-500">{label}</div>
      <div className={`text-sm font-semibold mt-0.5 ${color}`}>{value}</div>
    </div>
  );
}
