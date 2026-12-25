import {
  AlertChannelType,
  AlertEventKey,
  AlertStatusPublic,
  AssetSymbol,
  BacktestRunResult,
  BacktestTimeframe,
  DashboardState,
  DirectionMode,
  RiskConfig,
  TradeSide,
} from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data && (data.error || data.reason || (Array.isArray(data.reasons) ? data.reasons.join(' | ') : ''))) ||
      `Request failed (HTTP ${res.status})`;
    const err = new Error(msg) as Error & { status?: number; payload?: unknown };
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export const api = {
  getState: () => requestJson<DashboardState>('/api/state'),

  patchConfig: (body: {
    status?: 'RUNNING' | 'PAUSED' | 'STOPPED';
    directionMode?: 'LONG' | 'SHORT' | 'BOTH';
    selectedAssets?: AssetSymbol[];
    useGeminiAnalysis?: boolean;
    risk?: Partial<RiskConfig>;
  }) =>
    requestJson<DashboardState>('/api/config', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  setKillSwitch: (active: boolean, reason?: string) =>
    requestJson<{ ok: boolean; state: DashboardState; closedCount?: number }>('/api/kill-switch', {
      method: 'POST',
      body: JSON.stringify({ active, reason }),
    }),

  setSignerRevoked: (revoked: boolean) =>
    requestJson<DashboardState>('/api/signer/revoke', {
      method: 'POST',
      body: JSON.stringify({ revoked }),
    }),

  resetCooldown: () =>
    requestJson<DashboardState>('/api/risk/reset-cooldown', {
      method: 'POST',
    }),

  refreshMarket: () =>
    requestJson<DashboardState>('/api/market/refresh', {
      method: 'POST',
    }),

  runAnalysis: (asset?: AssetSymbol) =>
    requestJson<{ ok: boolean; state: DashboardState }>('/api/ai/analyze', {
      method: 'POST',
      body: JSON.stringify(asset ? { asset } : {}),
    }),

  openPaperOrder: (body: {
    asset: AssetSymbol;
    side: TradeSide;
    collateralUsd: number;
    leverage: number;
    stopLossPrice?: number;
    takeProfitPrice?: number;
    idempotencyKey?: string;
  }) =>
    requestJson<{ ok: boolean; state: DashboardState }>('/api/positions/paper-open', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateTpSl: (id: string, stopLossPrice: number, takeProfitPrice: number) =>
    requestJson<{ ok: boolean; state: DashboardState }>(`/api/positions/${encodeURIComponent(id)}/tpsl`, {
      method: 'PATCH',
      body: JSON.stringify({ stopLossPrice, takeProfitPrice }),
    }),

  closePosition: (id: string) =>
    requestJson<{ ok: boolean; state: DashboardState }>(`/api/positions/${encodeURIComponent(id)}/close`, {
      method: 'POST',
    }),

  attemptMainnetOrder: (asset: AssetSymbol, side: TradeSide, sizeUsd: number) =>
    fetch('/api/mainnet/attempt-order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset, side, sizeUsd }),
    }).then(async (r) => ({
      status: r.status,
      data: (await r.json()) as {
        status: string;
        reason: string;
        state: DashboardState;
      },
    })),

  checkRpc: () =>
    requestJson<{
      ok: boolean;
      health: {
        configured: boolean;
        endpointMasked: string;
        healthy: boolean;
        latencyMs: number | null;
        slot: number | null;
        programAccountExists: boolean | null;
        error: string | null;
      };
      onChain: {
        verified: boolean;
        positionsFound: number;
        checkedPdas: Array<{ asset: AssetSymbol; side: TradeSide; pda: string; exists: boolean }>;
        error: string | null;
      };
      state: DashboardState;
    }>('/api/jupiter/rpc-check', { method: 'POST' }),

  verifyAuditChain: () =>
    requestJson<{
      valid: boolean;
      checkedCount: number;
      brokenAtSeq: number | null;
      reason: string | null;
    }>('/api/audit/verify'),

  resetPaperAccount: (initialCapitalUsd: number) =>
    requestJson<DashboardState>('/api/paper/reset', {
      method: 'POST',
      body: JSON.stringify({ initialCapitalUsd }),
    }),

  getDoc: (name: string) =>
    requestJson<{ name: string; content: string }>(`/api/docs/${encodeURIComponent(name)}`),

  runBacktest: (body: {
    assets: AssetSymbol[];
    timeframe: BacktestTimeframe;
    lookbackBars: number;
    initialCapitalUsd: number;
    directionMode?: DirectionMode;
    includeAiReview?: boolean;
    riskOverrides?: Partial<RiskConfig>;
  }) =>
    requestJson<{ ok: boolean; result: BacktestRunResult; state: DashboardState }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateAlertPreferences: (body: {
    discordEnabled?: boolean;
    telegramEnabled?: boolean;
    events?: Partial<Record<AlertEventKey, boolean>>;
  }) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/preferences', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  setDiscordWebhook: (webhookUrl: string | null) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/discord', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl }),
    }),

  setTelegramCredentials: (botToken: string | null, chatId: string | null) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/telegram', {
      method: 'POST',
      body: JSON.stringify({ botToken, chatId }),
    }),

  testAlert: (channel?: AlertChannelType) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState; records: Array<{ channel: string; status: string; error: string | null }> }>('/api/alerts/test', {
      method: 'POST',
      body: JSON.stringify(channel ? { channel } : {}),
    }),
};

export function fmtUsd(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);
}

export function fmtPrice(n: number | null | undefined, asset?: AssetSymbol): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '—';
  const digits = asset === 'BTC' ? 1 : asset === 'ETH' ? 2 : n >= 100 ? 2 : 3;
  return `$${n.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

export function fmtTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function fmtDateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
