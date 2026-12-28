import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { DurableStore } from './store.ts';
import {
  AlertChannelType,
  AlertDeliveryRecord,
  AlertEventKey,
  AlertPreferences,
  AlertStatusPublic,
  AuditSeverity,
  NotificationWorkerStats,
} from './types.ts';

const ALLOWED_DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'canary.discord.com',
  'ptb.discord.com',
]);

const BLOCKED_WEBHOOK_HOST_SUFFIXES = [
  '.local',
  '.internal',
  '.localhost',
  '.localdomain',
];

const BLOCKED_WEBHOOK_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

const DISCORD_PATH_RE = /^\/api\/webhooks\/(\d{10,25})\/([A-Za-z0-9_-]{20,140})$/;
const TELEGRAM_TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{20,80}$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d{5,20}|@[A-Za-z0-9_]{5,40})$/;

const MAX_DELIVERY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [2_000, 8_000, 24_000];
const DEFAULT_DEDUPE_TTL_MS = 15_000;
const MAX_QUEUE_SIZE = 200;

export interface AlertDispatchPayload {
  eventKey: AlertEventKey | 'test';
  severity: AuditSeverity;
  title: string;
  body: string;
  fields?: Array<{ name: string; value: string }>;
  dedupeKey?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface DailyPnlSummaryInput {
  dayKey: string;
  network: string;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  totalEquityUsd: number;
  drawdownPct: number;
  openPositionsCount: number;
  tradesClosedToday: number;
  winsToday: number;
  lossesToday: number;
  feesPaidTotalUsd: number;
  consecutiveLosses: number;
}

interface QueuedNotificationJob {
  recordId: string;
  channel: AlertChannelType;
  payload: AlertDispatchPayload;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  createdAt: number;
  targetUrl?: string;
  signingSecret?: string | null;
  telegramToken?: string;
  telegramChatId?: string;
}

export function isPrivateOrBlockedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::' || norm === '0:0:0:0:0:0:0:1') return true;
    if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true;
    if (norm.startsWith('ff')) return true;
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrBlockedIp(norm.slice(7));
    }
    return false;
  }
  return true;
}

export function validateGenericWebhookUrl(rawUrl: string): {
  valid: boolean;
  normalized?: string;
  masked?: string;
  hostname?: string;
  error?: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { valid: false, error: 'Webhook URL is empty.' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'Invalid webhook URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Custom webhook URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Credentials embedded in webhook URL are not permitted.' };
  }
  if (parsed.hash) {
    return { valid: false, error: 'URL fragments are not permitted in webhook URLs.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_WEBHOOK_HOSTNAMES.has(host)) {
    return { valid: false, error: 'Webhook host is blocked (loopback or metadata endpoint).' };
  }
  if (BLOCKED_WEBHOOK_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return { valid: false, error: 'Internal/private webhook hostnames are not permitted.' };
  }
  if (net.isIP(host) && isPrivateOrBlockedIp(host)) {
    return { valid: false, error: 'Private, loopback, or reserved IP webhook targets are blocked.' };
  }
  const pathPreview = parsed.pathname.length > 16 ? `${parsed.pathname.slice(0, 12)}…` : parsed.pathname;
  return {
    valid: true,
    hostname: host,
    normalized: parsed.toString(),
    masked: `https://${host}${pathPreview}`,
  };
}

async function assertHostnameResolvesPublic(hostname: string): Promise<void> {
  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname)) {
      throw new Error('Blocked private/loopback webhook destination IP.');
    }
    return;
  }
  const results = await dns.lookup(hostname, { all: true });
  if (!results || results.length === 0) {
    throw new Error(`Unable to resolve webhook hostname: ${hostname}`);
  }
  for (const r of results) {
    if (isPrivateOrBlockedIp(r.address)) {
      throw new Error(`Webhook hostname resolved to blocked private/internal IP (${hostname}).`);
    }
  }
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
    chatMasked: c.startsWith('@') ? c : `${c.slice(0, 3)}•••${c.slice(-2)}`,
  };
}

export function signWebhookPayload(
  secret: string,
  timestampIso: string,
  rawBody: string
): string {
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampIso}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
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
    webhookEnabled: true,
    events: {
      positionOpened: true,
      positionClosed: true,
      stopLossOrTakeProfit: true,
      riskBreach: true,
      emergencyShutdown: true,
      mainnetBlocked: true,
      dailyPnlSummary: true,
      backtestComplete: false,
    },
  };
}

/**
 * Production Notification Worker with strict SSRF protection, HMAC-SHA256 webhook signing,
 * deduplication, and exponential-backoff retry queue.
 * - Credentials from env vars (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, GENERIC_WEBHOOK_URL,
 *   GENERIC_WEBHOOK_SECRET, DISCORD_WEBHOOK_URL) take priority over runtime memory.
 * - Runtime credentials are NEVER written plaintext to disk JSON or returned unmasked.
 * - Redirects are strictly disabled on every outbound call.
 */
export class AlertWebhookService {
  private store: DurableStore;
  private memoryDiscordUrl: string | null = null;
  private memoryTelegramToken: string | null = null;
  private memoryTelegramChatId: string | null = null;
  private memoryWebhookUrl: string | null = null;
  private memoryWebhookSecret: string | null = null;
  private lastRiskAlertAt = new Map<string, number>();
  private dedupeCache = new Map<string, number>();
  private retryQueue: QueuedNotificationJob[] = [];
  private workerTimer: ReturnType<typeof setInterval> | null = null;
  private workerRunning = false;
  private flushing = false;
  private sentCount = 0;
  private retriedCount = 0;
  private failedCount = 0;
  private skippedCount = 0;
  private dedupedCount = 0;
  private lastDispatchAt: number | null = null;
  private lastDailySummaryDayKey: string | null = null;

  constructor(store: DurableStore) {
    this.store = store;
  }

  startWorker(intervalMs = 2_000): void {
    if (this.workerRunning) return;
    this.workerRunning = true;
    this.workerTimer = setInterval(() => {
      void this.flushQueue();
    }, intervalMs);
    this.workerTimer.unref?.();
  }

  stopWorker(): void {
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = null;
    }
    this.workerRunning = false;
  }

  getWorkerStats(): NotificationWorkerStats {
    return {
      workerRunning: this.workerRunning,
      queueDepth: this.retryQueue.length,
      sentCount: this.sentCount,
      retriedCount: this.retriedCount,
      failedCount: this.failedCount,
      skippedCount: this.skippedCount,
      dedupedCount: this.dedupedCount,
      lastDispatchAt: this.lastDispatchAt,
      lastDailySummaryDayKey: this.lastDailySummaryDayKey,
    };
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

  private resolveGenericWebhook(): {
    url: string | null;
    secret: string | null;
    source: 'ENV' | 'MEMORY' | 'NONE';
    masked: string | null;
  } {
    const envUrl = (process.env.GENERIC_WEBHOOK_URL ?? '').trim();
    const envSecret = (process.env.GENERIC_WEBHOOK_SECRET ?? '').trim() || null;
    if (envUrl) {
      const check = validateGenericWebhookUrl(envUrl);
      if (check.valid && check.normalized) {
        return {
          url: check.normalized,
          secret: envSecret,
          source: 'ENV',
          masked: check.masked ?? null,
        };
      }
    }
    if (this.memoryWebhookUrl) {
      const check = validateGenericWebhookUrl(this.memoryWebhookUrl);
      if (check.valid && check.normalized) {
        return {
          url: check.normalized,
          secret: this.memoryWebhookSecret ?? envSecret,
          source: 'MEMORY',
          masked: check.masked ?? null,
        };
      }
    }
    return { url: null, secret: null, source: 'NONE', masked: null };
  }

  getPreferences(): AlertPreferences {
    const saved = this.store.getState().alertPreferences;
    const defaults = getDefaultAlertPreferences();
    if (!saved) return defaults;
    return {
      discordEnabled: saved.discordEnabled ?? defaults.discordEnabled,
      telegramEnabled: saved.telegramEnabled ?? defaults.telegramEnabled,
      webhookEnabled: saved.webhookEnabled ?? defaults.webhookEnabled,
      events: {
        ...defaults.events,
        ...(saved.events ?? {}),
      },
    };
  }

  getPublicStatus(): AlertStatusPublic {
    const discord = this.resolveDiscord();
    const telegram = this.resolveTelegram();
    const webhook = this.resolveGenericWebhook();
    return {
      preferences: this.getPreferences(),
      discordConfigured: Boolean(discord.url),
      discordSource: discord.source,
      discordMasked: discord.masked,
      telegramConfigured: Boolean(telegram.token && telegram.chatId),
      telegramSource: telegram.source,
      telegramBotMasked: telegram.botMasked,
      telegramChatMasked: telegram.chatMasked,
      webhookConfigured: Boolean(webhook.url),
      webhookSource: webhook.source,
      webhookMasked: webhook.masked,
      webhookSigningEnabled: Boolean(webhook.secret),
      worker: this.getWorkerStats(),
      history: (this.store.getState().alertHistory ?? []).slice(0, 80),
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

  setMemoryGenericWebhook(
    rawUrl: string | null,
    signingSecret?: string | null
  ): { ok: boolean; error?: string } {
    if (rawUrl === null || rawUrl.trim() === '') {
      this.memoryWebhookUrl = null;
      this.memoryWebhookSecret = null;
      this.store.appendAudit({
        category: 'SECURITY',
        severity: 'INFO',
        message: 'Cleared runtime custom webhook credential.',
      });
      return { ok: true };
    }
    const check = validateGenericWebhookUrl(rawUrl);
    if (!check.valid || !check.normalized) {
      return { ok: false, error: check.error ?? 'Invalid custom webhook URL.' };
    }
    const secret = signingSecret?.trim() || null;
    if (secret !== null && secret.length < 12) {
      return {
        ok: false,
        error: 'Webhook signing secret must be at least 12 characters long.',
      };
    }
    this.memoryWebhookUrl = check.normalized;
    this.memoryWebhookSecret = secret;
    this.store.appendAudit({
      category: 'SECURITY',
      severity: 'INFO',
      message: `Configured runtime signed HTTPS webhook (${check.masked}, signing=${secret ? 'HMAC-SHA256' : 'OFF'}).`,
    });
    return { ok: true };
  }

  updatePreferences(patch: {
    discordEnabled?: boolean;
    telegramEnabled?: boolean;
    webhookEnabled?: boolean;
    events?: Partial<Record<AlertEventKey, boolean>>;
  }): AlertPreferences {
    const current = this.getPreferences();
    const next: AlertPreferences = {
      discordEnabled: patch.discordEnabled ?? current.discordEnabled,
      telegramEnabled: patch.telegramEnabled ?? current.telegramEnabled,
      webhookEnabled: patch.webhookEnabled ?? current.webhookEnabled ?? true,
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
      message: 'Updated notification worker preferences.',
    });
    return next;
  }

  private recordDelivery(rec: AlertDeliveryRecord) {
    this.store.mutate((s) => {
      const list = s.alertHistory ?? [];
      const existingIdx = list.findIndex((r) => r.id === rec.id);
      if (existingIdx >= 0) {
        list[existingIdx] = rec;
      } else {
        list.unshift(rec);
      }
      s.alertHistory = list.slice(0, 120);
    });
  }

  private shouldRetryHttpStatus(status: number | null): boolean {
    if (status === null) return true; // network/timeout
    return status === 408 || status === 429 || status >= 500;
  }

  private async executeJob(job: QueuedNotificationJob): Promise<{
    record: AlertDeliveryRecord;
    retryable: boolean;
  }> {
    if (job.channel === 'DISCORD' && job.targetUrl) {
      return this.sendDiscord(job);
    }
    if (job.channel === 'TELEGRAM' && job.telegramToken && job.telegramChatId) {
      return this.sendTelegram(job);
    }
    if (job.channel === 'WEBHOOK' && job.targetUrl) {
      return this.sendGenericWebhook(job);
    }
    return {
      retryable: false,
      record: {
        id: job.recordId,
        timestamp: Date.now(),
        channel: job.channel,
        eventKey: job.payload.eventKey,
        severity: job.payload.severity,
        title: job.payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        error: `${job.channel} credentials missing.`,
      },
    };
  }

  private async sendDiscord(job: QueuedNotificationJob): Promise<{
    record: AlertDeliveryRecord;
    retryable: boolean;
  }> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(job.targetUrl!, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'GODS PERPS AI',
          embeds: [
            {
              title: `[${job.payload.severity}] ${job.payload.title}`,
              description: job.payload.body.slice(0, 1800),
              color: severityColor(job.payload.severity),
              fields: (job.payload.fields ?? []).slice(0, 8).map((f) => ({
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
        retryable: !res.ok && this.shouldRetryHttpStatus(res.status),
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'DISCORD',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: res.ok ? 'SENT' : 'FAILED',
          httpStatus: res.status,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: res.ok ? null : `Discord returned HTTP ${res.status}`,
        },
      };
    } catch (err) {
      return {
        retryable: true,
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'DISCORD',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: 'FAILED',
          httpStatus: null,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: err instanceof Error ? err.message : 'Discord dispatch failed',
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendTelegram(job: QueuedNotificationJob): Promise<{
    record: AlertDeliveryRecord;
    retryable: boolean;
  }> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const lines = [
      `[${job.payload.severity}] ${job.payload.title}`,
      job.payload.body,
      ...(job.payload.fields ?? []).map((f) => `${f.name}: ${f.value}`),
      `Time: ${new Date().toISOString()}`,
    ];
    try {
      const endpoint = `https://api.telegram.org/bot${job.telegramToken!}/sendMessage`;
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: job.telegramChatId!,
          text: lines.join('\n').slice(0, 3900),
          disable_web_page_preview: true,
        }),
      });
      return {
        retryable: !res.ok && this.shouldRetryHttpStatus(res.status),
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'TELEGRAM',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: res.ok ? 'SENT' : 'FAILED',
          httpStatus: res.status,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: res.ok ? null : `Telegram returned HTTP ${res.status}`,
        },
      };
    } catch (err) {
      return {
        retryable: true,
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'TELEGRAM',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: 'FAILED',
          httpStatus: null,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: err instanceof Error ? err.message : 'Telegram dispatch failed',
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendGenericWebhook(job: QueuedNotificationJob): Promise<{
    record: AlertDeliveryRecord;
    retryable: boolean;
  }> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const check = validateGenericWebhookUrl(job.targetUrl!);
      if (!check.valid || !check.hostname || !check.normalized) {
        return {
          retryable: false,
          record: {
            id: job.recordId,
            timestamp: Date.now(),
            channel: 'WEBHOOK',
            eventKey: job.payload.eventKey,
            severity: job.payload.severity,
            title: job.payload.title,
            status: 'FAILED',
            httpStatus: null,
            latencyMs: Date.now() - started,
            attempts: job.attempts,
            maxAttempts: job.maxAttempts,
            error: check.error ?? 'Webhook URL blocked by security policy.',
          },
        };
      }
      // Guard against DNS rebinding to loopback / RFC1918 / link-local metadata IPs
      await assertHostnameResolvesPublic(check.hostname);

      const timestampIso = new Date().toISOString();
      const rawBody = JSON.stringify({
        id: job.recordId,
        service: 'gods-perps-ai',
        event: job.payload.eventKey,
        severity: job.payload.severity,
        title: job.payload.title,
        body: job.payload.body.slice(0, 2000),
        fields: (job.payload.fields ?? []).slice(0, 12).map((f) => ({
          name: f.name.slice(0, 100),
          value: f.value.slice(0, 300),
        })),
        metadata: job.payload.metadata ?? null,
        timestamp: timestampIso,
        mainnetLock: true,
      });

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'GODS-PERPS-AI-NotificationWorker/1.6',
        'X-GodsPerps-Event': job.payload.eventKey,
        'X-GodsPerps-Delivery-Id': job.recordId,
        'X-GodsPerps-Timestamp': timestampIso,
      };
      if (job.signingSecret) {
        headers['X-GodsPerps-Signature'] = signWebhookPayload(
          job.signingSecret,
          timestampIso,
          rawBody
        );
      }

      const res = await fetch(check.normalized, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers,
        body: rawBody,
      });
      return {
        retryable: !res.ok && this.shouldRetryHttpStatus(res.status),
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'WEBHOOK',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: res.ok ? 'SENT' : 'FAILED',
          httpStatus: res.status,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: res.ok ? null : `Webhook returned HTTP ${res.status}`,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook dispatch failed';
      const isPolicyBlock = msg.toLowerCase().includes('blocked');
      return {
        retryable: !isPolicyBlock,
        record: {
          id: job.recordId,
          timestamp: Date.now(),
          channel: 'WEBHOOK',
          eventKey: job.payload.eventKey,
          severity: job.payload.severity,
          title: job.payload.title,
          status: 'FAILED',
          httpStatus: null,
          latencyMs: Date.now() - started,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: msg,
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async processJobWithRetryScheduling(
    job: QueuedNotificationJob,
    allowQueueRetry: boolean
  ): Promise<AlertDeliveryRecord> {
    job.attempts += 1;
    this.lastDispatchAt = Date.now();
    const { record, retryable } = await this.executeJob(job);

    if (record.status === 'SENT') {
      this.sentCount += 1;
      this.recordDelivery(record);
      return record;
    }

    if (allowQueueRetry && retryable && job.attempts < job.maxAttempts) {
      const delay = RETRY_BACKOFF_MS[Math.min(job.attempts - 1, RETRY_BACKOFF_MS.length - 1)];
      job.nextAttemptAt = Date.now() + delay;
      if (this.retryQueue.length < MAX_QUEUE_SIZE) {
        this.retryQueue.push(job);
      }
      this.retriedCount += 1;
      const retryingRecord: AlertDeliveryRecord = {
        ...record,
        status: 'RETRYING',
        error: `${record.error ?? 'Transient error'} (retry ${job.attempts}/${job.maxAttempts} scheduled in ${Math.round(delay / 1000)}s)`,
      };
      this.recordDelivery(retryingRecord);
      return retryingRecord;
    }

    this.failedCount += 1;
    this.recordDelivery(record);
    return record;
  }

  async flushQueue(opts?: { ignoreBackoff?: boolean }): Promise<{
    processed: number;
    sent: number;
    requeued: number;
    failed: number;
  }> {
    if (this.flushing) return { processed: 0, sent: 0, requeued: 0, failed: 0 };
    this.flushing = true;
    let processed = 0;
    let sent = 0;
    let requeued = 0;
    let failed = 0;
    try {
      const now = Date.now();
      const ready: QueuedNotificationJob[] = [];
      const waiting: QueuedNotificationJob[] = [];
      for (const job of this.retryQueue) {
        if (opts?.ignoreBackoff || job.nextAttemptAt <= now) {
          ready.push(job);
        } else {
          waiting.push(job);
        }
      }
      this.retryQueue = waiting;
      for (const job of ready) {
        processed += 1;
        const rec = await this.processJobWithRetryScheduling(job, true);
        if (rec.status === 'SENT') sent += 1;
        else if (rec.status === 'RETRYING') requeued += 1;
        else failed += 1;
      }
    } finally {
      this.flushing = false;
    }
    return { processed, sent, requeued, failed };
  }

  private isDuplicate(key: string, ttlMs = DEFAULT_DEDUPE_TTL_MS): boolean {
    const now = Date.now();
    // Periodically prune expired keys
    if (this.dedupeCache.size > 300) {
      for (const [k, exp] of this.dedupeCache.entries()) {
        if (exp <= now) this.dedupeCache.delete(k);
      }
    }
    const expiresAt = this.dedupeCache.get(key) ?? 0;
    if (expiresAt > now) {
      this.dedupedCount += 1;
      return true;
    }
    this.dedupeCache.set(key, now + ttlMs);
    return false;
  }

  async dispatch(
    payload: AlertDispatchPayload,
    opts?: { force?: boolean; channel?: AlertChannelType; disableRetry?: boolean }
  ): Promise<AlertDeliveryRecord[]> {
    const prefs = this.getPreferences();
    if (!opts?.force && payload.eventKey !== 'test') {
      if (!prefs.events[payload.eventKey]) return [];
    }

    // Deduplicate bursts when dedupeKey is provided or throttle noisy risk rejections (30s)
    if (!opts?.force) {
      if (payload.dedupeKey && this.isDuplicate(payload.dedupeKey, DEFAULT_DEDUPE_TTL_MS)) {
        return [];
      }
      if (payload.eventKey === 'riskBreach') {
        const key = `${payload.eventKey}:${payload.title}`;
        const prev = this.lastRiskAlertAt.get(key) ?? 0;
        if (Date.now() - prev < 30_000) {
          this.dedupedCount += 1;
          return [];
        }
        this.lastRiskAlertAt.set(key, Date.now());
      }
    }

    const discord = this.resolveDiscord();
    const telegram = this.resolveTelegram();
    const webhook = this.resolveGenericWebhook();
    const records: AlertDeliveryRecord[] = [];
    const jobs: QueuedNotificationJob[] = [];

    const wantDiscord =
      (!opts?.channel || opts.channel === 'DISCORD') &&
      (opts?.force || prefs.discordEnabled);
    const wantTelegram =
      (!opts?.channel || opts.channel === 'TELEGRAM') &&
      (opts?.force || prefs.telegramEnabled);
    const wantWebhook =
      (!opts?.channel || opts.channel === 'WEBHOOK') &&
      (opts?.force || (prefs.webhookEnabled ?? true));

    if (wantDiscord && discord.url) {
      jobs.push({
        recordId: `alt-${crypto.randomBytes(4).toString('hex')}`,
        channel: 'DISCORD',
        payload,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
        targetUrl: discord.url,
      });
    } else if (opts?.channel === 'DISCORD') {
      const skipped: AlertDeliveryRecord = {
        id: `alt-${crypto.randomBytes(4).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'DISCORD',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        error: 'Discord webhook not configured.',
      };
      this.skippedCount += 1;
      this.recordDelivery(skipped);
      records.push(skipped);
    }

    if (wantTelegram && telegram.token && telegram.chatId) {
      jobs.push({
        recordId: `alt-${crypto.randomBytes(4).toString('hex')}`,
        channel: 'TELEGRAM',
        payload,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
        telegramToken: telegram.token,
        telegramChatId: telegram.chatId,
      });
    } else if (opts?.channel === 'TELEGRAM') {
      const skipped: AlertDeliveryRecord = {
        id: `alt-${crypto.randomBytes(4).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'TELEGRAM',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        error: 'Telegram bot token / chat ID not configured.',
      };
      this.skippedCount += 1;
      this.recordDelivery(skipped);
      records.push(skipped);
    }

    if (wantWebhook && webhook.url) {
      jobs.push({
        recordId: `alt-${crypto.randomBytes(4).toString('hex')}`,
        channel: 'WEBHOOK',
        payload,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        nextAttemptAt: Date.now(),
        createdAt: Date.now(),
        targetUrl: webhook.url,
        signingSecret: webhook.secret,
      });
    } else if (opts?.channel === 'WEBHOOK') {
      const skipped: AlertDeliveryRecord = {
        id: `alt-${crypto.randomBytes(4).toString('hex')}`,
        timestamp: Date.now(),
        channel: 'WEBHOOK',
        eventKey: payload.eventKey,
        severity: payload.severity,
        title: payload.title,
        status: 'SKIPPED',
        httpStatus: null,
        latencyMs: null,
        attempts: 0,
        maxAttempts: MAX_DELIVERY_ATTEMPTS,
        error: 'Custom HTTPS webhook URL not configured.',
      };
      this.skippedCount += 1;
      this.recordDelivery(skipped);
      records.push(skipped);
    }

    if (jobs.length > 0) {
      const allowRetry = !opts?.disableRetry;
      const results = await Promise.all(
        jobs.map((j) => this.processJobWithRetryScheduling(j, allowRetry))
      );
      records.push(...results);
    }
    return records;
  }

  async sendDailyPnlSummary(
    summary: DailyPnlSummaryInput,
    opts?: { force?: boolean; channel?: AlertChannelType }
  ): Promise<AlertDeliveryRecord[]> {
    if (!opts?.force && this.lastDailySummaryDayKey === summary.dayKey) {
      return [];
    }
    this.lastDailySummaryDayKey = summary.dayKey;
    const pnlSign = summary.realizedPnlUsd >= 0 ? '+' : '';
    const unrealSign = summary.unrealizedPnlUsd >= 0 ? '+' : '';
    const severity: AuditSeverity =
      summary.realizedPnlUsd < 0 && Math.abs(summary.realizedPnlUsd) > summary.totalEquityUsd * 0.01
        ? 'WARN'
        : 'INFO';
    return this.dispatch(
      {
        eventKey: 'dailyPnlSummary',
        severity,
        title: `Daily PnL Summary · ${summary.dayKey} (${summary.network})`,
        body: `Realized PnL: ${pnlSign}$${summary.realizedPnlUsd.toFixed(2)} | Unrealized: ${unrealSign}$${summary.unrealizedPnlUsd.toFixed(2)} | Equity: $${summary.totalEquityUsd.toFixed(2)} | Drawdown: ${summary.drawdownPct.toFixed(2)}%.`,
        dedupeKey: `daily-pnl:${summary.network}:${summary.dayKey}`,
        fields: [
          { name: 'Realized PnL', value: `${pnlSign}$${summary.realizedPnlUsd.toFixed(2)}` },
          { name: 'Unrealized PnL', value: `${unrealSign}$${summary.unrealizedPnlUsd.toFixed(2)}` },
          { name: 'Total Equity', value: `$${summary.totalEquityUsd.toFixed(2)}` },
          { name: 'Trades (W/L)', value: `${summary.tradesClosedToday} (${summary.winsToday}W / ${summary.lossesToday}L)` },
          { name: 'Open Positions', value: String(summary.openPositionsCount) },
          { name: 'Fees Paid', value: `$${summary.feesPaidTotalUsd.toFixed(2)}` },
        ],
        metadata: {
          dayKey: summary.dayKey,
          network: summary.network,
          realizedPnlUsd: summary.realizedPnlUsd,
          unrealizedPnlUsd: summary.unrealizedPnlUsd,
          totalEquityUsd: summary.totalEquityUsd,
          drawdownPct: summary.drawdownPct,
          tradesClosedToday: summary.tradesClosedToday,
          winsToday: summary.winsToday,
          lossesToday: summary.lossesToday,
          openPositionsCount: summary.openPositionsCount,
          consecutiveLosses: summary.consecutiveLosses,
        },
      },
      { force: opts?.force, channel: opts?.channel }
    );
  }

  async sendTest(channel?: AlertChannelType) {
    return this.dispatch(
      {
        eventKey: 'test',
        severity: 'INFO',
        title: 'Notification Worker Verification',
        body: 'Test notification from GODS PERPS AI Notification Worker. HTTPS SSRF guards, HMAC signing (when configured), and MAINNET_EXECUTION_LOCK remain enabled.',
        fields: [
          { name: 'Mode', value: 'PAPER (Mainnet Locked)' },
          { name: 'Channel', value: channel ?? 'ALL CONFIGURED' },
          { name: 'Queue Depth', value: String(this.retryQueue.length) },
        ],
      },
      { force: true, channel, disableRetry: true }
    );
  }
}
