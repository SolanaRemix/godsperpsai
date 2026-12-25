import { useState } from 'react';
import { Bell, Send, ShieldCheck, Trash2 } from 'lucide-react';
import { api, fmtDateTime } from '../lib/api';
import { AlertEventKey, DashboardState } from '../types';

interface AlertsViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
}

const EVENT_ROWS: Array<{ key: AlertEventKey; label: string; desc: string }> = [
  { key: 'positionOpened', label: 'Position Opened', desc: 'Entry price, leverage, collateral, and SL/TP levels.' },
  { key: 'stopLossOrTakeProfit', label: 'SL / TP / Liquidation Triggers', desc: 'Automatic exit or liquidation protection alerts.' },
  { key: 'positionClosed', label: 'Position Closed', desc: 'Manual or trend-reversal closures with realized PnL.' },
  { key: 'riskBreach', label: 'Risk Limit Breaches', desc: 'Rejected trades, cooldowns, drawdown, and loss brakes.' },
  { key: 'emergencyShutdown', label: 'Emergency Shutdowns', desc: 'Global kill switch activation and signer revocations.' },
  { key: 'mainnetBlocked', label: 'Blocked Mainnet Attempts', desc: 'Any live order attempt stopped by the mainnet lock.' },
  { key: 'backtestComplete', label: 'Backtest Completed', desc: 'Summary broadcast when a historical simulation finishes.' },
];

export function AlertsView({ state, onState, onNotify }: AlertsViewProps) {
  const [discordUrl, setDiscordUrl] = useState('');
  const [tgToken, setTgToken] = useState('');
  const [tgChatId, setTgChatId] = useState('');
  const [busy, setBusy] = useState(false);

  const alerts = state.alerts;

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

  async function handleTest(channel?: 'DISCORD' | 'TELEGRAM') {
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
        onNotify('No webhook channel configured yet.', 'warn');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Test alert failed', 'error');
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

  async function toggleChannel(channel: 'discordEnabled' | 'telegramEnabled', nextVal: boolean) {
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
      {/* Header security notice */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-300">
            <ShieldCheck className="w-3.5 h-3.5" />
            HTTPS Host Allowlist · Secret Masking Active
          </div>
          <h2 className="text-xl font-semibold text-white">Alerting Webhooks (Discord &amp; Telegram)</h2>
          <p className="text-xs text-slate-400 max-w-2xl">
            Only official <span className="font-mono-tabular text-slate-300">discord.com</span> and{' '}
            <span className="font-mono-tabular text-slate-300">api.telegram.org</span> endpoints are permitted.
            Runtime entries stay in server memory only; set <span className="font-mono-tabular text-slate-300">DISCORD_WEBHOOK_URL</span> or{' '}
            <span className="font-mono-tabular text-slate-300">TELEGRAM_BOT_TOKEN</span> /{' '}
            <span className="font-mono-tabular text-slate-300">TELEGRAM_CHAT_ID</span> in Settings &gt; Secrets to persist across restarts.
          </p>
        </div>
        <button
          type="button"
          disabled={busy || (!alerts.discordConfigured && !alerts.telegramConfigured)}
          onClick={() => handleTest()}
          className="min-h-[44px] inline-flex items-center justify-center gap-2 px-5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 font-semibold text-sm whitespace-nowrap shrink-0 cursor-pointer transition-colors"
        >
          <Send className="w-4 h-4" />
          Test All Channels
        </button>
      </section>

      {/* Channel Configuration Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Discord */}
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div>
              <h3 className="text-base font-semibold text-white">Discord Channel Webhook</h3>
              <p className="text-xs font-mono-tabular text-slate-400 mt-0.5">
                {alerts.discordConfigured
                  ? `Connected (${alerts.discordSource}) · ${alerts.discordMasked}`
                  : 'Not configured'}
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={alerts.preferences.discordEnabled}
                onChange={(e) => toggleChannel('discordEnabled', e.target.checked)}
                className="accent-amber-500 w-4 h-4"
              />
              Enabled
            </label>
          </div>

          <form onSubmit={saveDiscord} className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-xs text-slate-400">Discord Webhook URL</span>
              <input
                type="password"
                value={discordUrl}
                onChange={(e) => setDiscordUrl(e.target.value)}
                placeholder="https://discord.com/api/webhooks/..."
                autoComplete="off"
                className="w-full min-h-[44px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !discordUrl.trim()}
                className="min-h-[40px] px-4 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer"
              >
                Save Discord
              </button>
              <button
                type="button"
                disabled={busy || !alerts.discordConfigured}
                onClick={() => handleTest('DISCORD')}
                className="min-h-[40px] px-4 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-400/30 text-xs font-medium text-amber-200 cursor-pointer"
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
                  className="min-h-[40px] px-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              )}
            </div>
          </form>
        </section>

        {/* Telegram */}
        <section className="glass-panel rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div>
              <h3 className="text-base font-semibold text-white">Telegram Bot Channel</h3>
              <p className="text-xs font-mono-tabular text-slate-400 mt-0.5">
                {alerts.telegramConfigured
                  ? `Connected (${alerts.telegramSource}) · ${alerts.telegramBotMasked} → ${alerts.telegramChatMasked}`
                  : 'Not configured'}
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={alerts.preferences.telegramEnabled}
                onChange={(e) => toggleChannel('telegramEnabled', e.target.checked)}
                className="accent-amber-500 w-4 h-4"
              />
              Enabled
            </label>
          </div>

          <form onSubmit={saveTelegram} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="text-xs text-slate-400">Bot Token</span>
                <input
                  type="password"
                  value={tgToken}
                  onChange={(e) => setTgToken(e.target.value)}
                  placeholder="123456789:AA..."
                  autoComplete="off"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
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
                  className="w-full min-h-[44px] px-3 rounded-xl bg-black/40 border border-white/10 focus:border-amber-400/60 focus:outline-none text-xs font-mono-tabular text-white"
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={busy || !tgToken.trim() || !tgChatId.trim()}
                className="min-h-[40px] px-4 rounded-xl bg-white/10 hover:bg-white/15 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer"
              >
                Save Telegram
              </button>
              <button
                type="button"
                disabled={busy || !alerts.telegramConfigured}
                onClick={() => handleTest('TELEGRAM')}
                className="min-h-[40px] px-4 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-40 border border-amber-400/30 text-xs font-medium text-amber-200 cursor-pointer"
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
                  className="min-h-[40px] px-3 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Clear
                </button>
              )}
            </div>
          </form>
        </section>
      </div>

      {/* Event Routing Toggles */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <div className="flex items-center gap-2 pb-3 border-b border-white/10">
          <Bell className="w-4 h-4 text-amber-400" />
          <h3 className="text-base font-semibold text-white">Event Broadcast Rules</h3>
        </div>
        <div className="divide-y divide-white/10 mt-1">
          {EVENT_ROWS.map((row) => (
            <label
              key={row.key}
              className="py-3.5 flex items-center justify-between gap-4 cursor-pointer"
            >
              <div>
                <div className="text-sm font-medium text-white">{row.label}</div>
                <div className="text-xs text-slate-400 mt-0.5">{row.desc}</div>
              </div>
              <input
                type="checkbox"
                checked={alerts.preferences.events[row.key]}
                disabled={busy}
                onChange={(e) => toggleEvent(row.key, e.target.checked)}
                className="accent-amber-500 w-5 h-5 shrink-0"
              />
            </label>
          ))}
        </div>
      </section>

      {/* Delivery Log */}
      <section className="glass-panel rounded-2xl p-5 sm:p-6">
        <h3 className="text-base font-semibold text-white pb-3 border-b border-white/10">
          Delivery History ({alerts.history.length})
        </h3>
        {alerts.history.length === 0 ? (
          <p className="text-sm text-slate-400 py-8 text-center">
            No webhook deliveries recorded yet.
          </p>
        ) : (
          <div className="divide-y divide-white/10 max-h-[360px] overflow-y-auto mt-1">
            {alerts.history.map((rec) => (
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
                    <span className="text-white font-medium">{rec.title}</span>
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
