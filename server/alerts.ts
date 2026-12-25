import crypto from 'node:crypto';
import { DurableStore } from './store.ts';
import {
  AlertChannelType,
  AlertDeliveryRecord,
  AlertEventKey,
  AlertPreferences,
  AlertStatusPublic,
  AuditSeverity,
} from './types.ts';

const ALLOWED_DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
]);

const DISCORD_PATH_RE = /^\/api\/webhooks\/(\d{10,25})\/([A-Za-z0-9_-]{20,140})$/;
const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,80}$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d{5,20}|@[A-Za-z0-9_]{5,40})$/;

export interface AlertDispatchPayload {
  eventKey: AlertEventKey | 'test';
  severity: AuditSeverity;
  title: string;
  body: string;
  fields?: Array<{ name: string; value: string }>;
}

export function validateDiscordWebhookUrl(rawUrl: string): {
  valid: boolean;
  normalized?: string;
  masked?: string;
  error?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { valid: false, error: 'Discord webhook URL is empty.' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Discord webhook URL must use HTTPS.' };
  }
  if (!ALLOWED_DISCORD_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      valid: false,
      error: 'Host not permitted. Only official discord.com / discordapp.com webhooks are allowed.',
    };
  }
  const match = DISCORD_PATH_RE.exec(parsed.pathname);
  if (!match) {
    return {
      valid: false,
      error: 'Path must match /api/webhooks/<id>/<token>.',
    };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      valid: false,
      error: 'Unexpected query parameters or credentials in webhook URL.',
    };
  }
  const webhookId = match[1];
  const token = match[2];
  return {
    valid: true,
    normalized: `https://${parsed.hostname.toLowerCase()}${parsed.pathname}`,
    masked: `${parsed.hostname.toLowerCase()}/api/webhooks/${webhookId.slice(0, 4)}…/${token.slice(0, 4)}…${token.slice(-4)}`,
  };
}

export function validateTelegramCredentials(
  botToken: string,
  chatId: string
): {
  valid: boolean;
  token?: string;
  chatId?: string;
  botMasked?: string;
  chatMasked?: string;
  error?: string;
} {
  const t = botToken.trim();
  const c = chatId.trim();
  if (!TELEGRAM_TOKEN_RE.test(t)) {
    return {
      valid: false,
      error: 'Invalid Telegram bot token format (expected <digits>:<token>).',
    };
  }
  if (!TELEGRAM_CHAT_ID_RE.test(c)) {
    return {
      valid: false,
      error: 'Invalid Telegram chat ID (expected numeric ID, negative group/channel ID, or @handle).',
    };
  }
  const [botId, secret] = t.split(':');
  return {
    valid: true,
    token: t,
    chatId: c,
    botMasked: `${botId}:•••${secret.slice(-4)}`,
    chatMasked: c.startsWith('@')
      ? c
      : `${c.slice(0, 3)}•••${c.slice(-2)}`,
  };
}

function severityColor(severity: AuditSeverity): number {
  switch (severity) {
    case 'CRITICAL':
    case 'BLOCKED':
      return 0xef4444;
    case 'RISK':
    case 'WARN':
      return 0xf59e0b;
    default:
      return 0x10b981;
  }
}

export function getDefaultAlertPreferences(): AlertPreferences {
  return {
    discordEnabled: true,
    telegramEnabled: true,
    events: {
      positionOpened: true,
      positionClosed: true,
      stopLossOrTakeProfit: true,
      riskBreach: true,
      emergencyShutdown: true,
      mainnetBlocked: true,
      backtestComplete: false,
    },
  };
}

/**
 * Alerting Webhook Service with strict SSRF protection and secret isolation.
 * - Credentials from env vars (DISCORD_WEBHOOK_URL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID)
 *   take priority or fallback to runtime memory (never written plaintext to disk JSON).
 * - Only HTTPS requests to official Discord or api.telegram.org hosts with redirects disabled.
 */
export class AlertWebhookService {
  private store: DurableStore;
  private memoryDiscordUrl: string | null = null;
  private memoryTelegramToken: string | null = null;
  private memoryTelegramChatId: string | null = null;
  private lastRiskAlertAt = new Map<string, number>();

  constructor(store: DurableStore) {
    this.store = store;
  }

  private resolveDiscord(): {
    url: string | null;
    source: 'ENV' | 'MEMORY' | 'NONE';
    masked: string | null;
  } {
    const envRaw = (process.env.DISCORD_WEBHOOK_URL ?? '').trim();
    if (envRaw) {
      const check = validateDiscordWebhookUrl(envRaw);
      if (check.valid && check.normalized) {
        return { url: check.normalized, source: 'ENV', masked: check.masked ?? null };
      }
    }
    if (this.memoryDiscordUrl) {
      const check = validateDiscordWebhookUrl(this.memoryDiscordUrl);
      if (check.valid && check.normalized) {
        return { url: check.normalized, source: 'MEMORY', masked: check.masked ?? null };
      }
    }
    return { url: null, source: 'NONE', masked: null };
  }

  private resolveTelegram(): {
    token: string | null;
    chatId: string | null;
    source: 'ENV' | 'MEMORY' | 'NONE';
    botMasked: string | null;
    chatMasked: string | null;
  } {
    const envToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
    const envChat = (process.env.TELEGRAM_CHAT_ID ?? '').trim();
    if (envToken && envChat) {
      const check = validateTelegramCredentials(envToken, envChat);
      if (check.valid && check.token && check.chatId) {
        return {
          token: check.token,
          chatId: check.chatId,
          source: 'ENV',
          botMasked: check.botMasked ?? null,
          chatMasked: check.chatMasked ?? null,
        };
      }
    }
    if (this.memoryTelegramToken && this.memoryTelegramChatId) {
      const check = validateTelegramCredentials(
        this.memoryTelegramToken,
        this.memoryTelegramChatId
      );
      if (check.valid && check.token && check.chatId) {
        return {
          token: check.token,
          chatId: check.chatId,
          source: 'MEMORY',
          botMasked: check.botMasked ?? null,
          chatMasked: check.chatMasked ?? null,
        };
      }
    }
    return {
      token: null,
      chatId: null,
      source: 'NONE',
      botMasked: null,
      chatMasked: null,
    };
  }

  getPreferences(): AlertPreferences {
    return this.store.getState().alertPreferences ?? getDefaultAlertPreferences();
  }

  getPublicStatus(): AlertStatusPublic {
    const discord = this.resolveDiscord();
    const telegram = this.resolveTelegram();
    return {
      preferences: this.getPreferences(),
      discordConfigured: Boolean(discord.url),
      discordSource: discord.source,
      discordMasked: discord.masked,
      telegramConfigured: Boolean(telegram.token && telegram.chatId),
      telegramSource: telegram.source,
      telegramBotMasked: telegram.botMasked,
      telegramChatMasked: telegram.chatMasked,
      history: (this.store.getState().alertHistory ?? []).slice(0, 60),
    };
  }

  setMemoryDiscordWebhook(rawUrl: string | null): { ok: boolean; error?: string } {
    if (rawUrl === null || rawUrl.trim() === '') {
      this.memoryDiscordUrl = null;
      this.store.appendAudit({
        category: 'SECURITY',
        severity: 'INFO',
        message: 'Cleared runtime Discord webhook credential.',
      });
      return { ok: true };
    }
    const check = validateDiscordWebhookUrl(rawUrl);
    if (!check.valid || !check.normalized) {
      return { ok: false, error: check.error ?? 'Invalid Discord webhook URL.' };
    }
    this.memoryDiscordUrl = check.normalized;
    this.store.appendAudit({
      category: 'SECURITY',
      severity: 'INFO',
      message: `Configured runtime Discord webhook (${check.masked}).`,
    });
    return { ok: true };
  }

  setMemoryTelegram(
    botToken: string | null,
    chatId: string | null
  ): { ok: boolean; error?: string } {
    if (!botToken || !chatId || !botToken.trim() || !chatId.trim()) {
      this.memoryTelegramToken = null;
      this.memoryTelegramChatId = null;
      this.store.appendAudit({
        category: 'SECURITY',
        severity: 'INFO',
        message: 'Cleared runtime Telegram bot credentials.',
      });
      return { ok: true };
    }
    const check = validateTelegramCredentials(botToken, chatId);
    if (!check.valid || !check.token || !check.chatId) {
      return { ok: false, error: check.error ?? 'Invalid Telegram credentials.' };
    }
    this.memoryTelegramToken = check.token;
    this.memoryTelegramChatId = check.chatId;
    this.store.appendAudit({
      category: 'SECURITY',
      severity: 'INFO',
      message: `Configured runtime Telegram alert bot (${check.botMasked} -> ${check.chatMasked}).`,
    });
    return { ok: true };
  }

  updatePreferences(patch: {
    discordEnabled?: boolean;
    telegramEnabled?: boolean;
    events?: Partial<Record<AlertEventKey, boolean>>;
  }): AlertPreferences {
    const current = this.getPreferences();
    const next: AlertPreferences = {
      discordEnabled: patch.discordEnabled ?? current.discordEnabled,
      telegramEnabled: patch.telegramEnabled ?? current.telegramEnabled,
      events: {
        ...current.events,
        ...(patch.events ?? {}),
      },
    };
    this.store.mutate((s) => {
      s.alertPreferences = next;
    });
    this.store.appendAudit({
      category: 'SYSTEM',
      severity: 'INFO',
      message: 'Updated alerting webhook preferences.',
    });
    return next;
  }

  private recordDelivery(rec: AlertDeliveryRecord) {
    this.store.mutate((s) => {
      const list = s.alertHistory ?? [];
      list.unshift(rec);
      s.alertHistory = list.slice(0, 100);
    });
  }

  private async sendDiscord(
    url: string,
    payload: AlertDispatchPayload
  ): Promise<AlertDeliveryRecord> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'GODS PERPS AI',
          embeds: [
            {
              title: `[${payload.severity}] ${payload.title}`,
              description: payload.body.slice(0, 1800),
              color: severityColor(payload.severity),
              fields: (payload.fields ?? []).slice(0, 8).map((f) => ({
                name: f.name.slice(0, 100),
                value: f.value.slice(0, 300),
                inline: true,
              })),
              timestamp: new Date().toISOString(),
              footer: { text: 'GODS PERPS AI · Mainnet Lock Active' },
            },
          ],
        }),
      });
      return {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'DISCORD',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: res.ok ? 'SENT' : 'FAILED',
        httpStatus: res.status,
        latencyMs: Date.now() - started,
        error: res.ok ? null : `Discord returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'DISCORD',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'FAILED',
        httpStatus: null,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Discord dispatch failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendTelegram(
    token: string,
    chatId: string,
    payload: AlertDispatchPayload
  ): Promise<AlertDeliveryRecord> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const lines = [
      `[${payload.severity}] ${payload.title}`,
      payload.body,
      ...(payload.fields ?? []).map((f) => `${f.name}: ${f.value}`),
    ];
    try {
      const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: lines.join('\n').slice(0, 3900),
          disable_web_page_preview: true,
        }),
      });
      return {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'TELEGRAM',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: res.ok ? 'SENT' : 'FAILED',
        httpStatus: res.status,
        latencyMs: Date.now() - started,
        error: res.ok ? null : `Telegram returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'TELEGRAM',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'FAILED',
        httpStatus: null,
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Telegram dispatch failed',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async dispatch(
    payload: AlertDispatchPayload,
    opts?: { force?: boolean; channel?: AlertChannelType }
  ): Promise<AlertDeliveryRecord[]> {
    const prefs = this.getPreferences();
    if (!opts?.force && payload.eventKey !== 'test') {
      if (!prefs.events[payload.eventKey]) return [];
    }

    // Throttle noisy risk rejection bursts per title (30s window) unless forced
    if (!opts?.force && payload.eventKey === 'riskBreach') {
      const key = `${payload.eventKey}:${payload.title}`;
      const prev = this.lastRiskAlertAt.get(key) ?? 0;
      if (Date.now() - prev < 30_000) return [];
      this.lastRiskAlertAt.set(key, Date.now());
    }

    const discord = this.resolveDiscord();
    const telegram = this.resolveTelegram();
    const records: AlertDeliveryRecord[] = [];
    const tasks: Array<Promise<AlertDeliveryRecord>> = [];

    const wantDiscord =
      (!opts?.channel || opts.channel === 'DISCORD') &&
      (opts?.force || prefs.discordEnabled);
    const wantTelegram =
      (!opts?.channel || opts.channel === 'TELEGRAM') &&
      (opts?.force || prefs.telegramEnabled);

    if (wantDiscord && discord.url) {
      tasks.push(this.sendDiscord(discord.url, payload));
    } else if (opts?.channel === 'DISCORD') {
      const skipped: AlertDeliveryRecord = {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'DISCORD',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        error: 'Discord webhook not configured.',
      };
      this.recordDelivery(skipped);
      records.push(skipped);
    }

    if (wantTelegram && telegram.token && telegram.chatId) {
      tasks.push(this.sendTelegram(telegram.token, telegram.chatId, payload));
    } else if (opts?.channel === 'TELEGRAM') {
      const skipped: AlertDeliveryRecord = {
        id: `alt-${crypto.randomBytes(3).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'TELEGRAM',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        error: 'Telegram bot token / chat ID not configured.',
      };
      this.recordDelivery(skipped);
      records.push(skipped);
    }

    if (tasks.length > 0) {
      const results = await Promise.all(tasks);
      for (const r of results) {
        this.recordDelivery(r);
        records.push(r);
      }
    }
    return records;
  }

  async sendTest(channel?: AlertChannelType) {
    return this.dispatch(
      {
        eventKey: 'test',
        severity: 'INFO',
        title: 'Alert Channel Verification',
        body: 'Test notification from GODS PERPS AI Control Center. Webhook routing is active and MAINNET_EXECUTION_LOCK remains enabled.',
        fields: [
          { name: 'Mode', value: 'PAPER (Mainnet Locked)' },
          { name: 'Channel', value: channel ?? 'ALL CONFIGURED' },
        ],
      },
      { force: true, channel }
    );
  }
}
