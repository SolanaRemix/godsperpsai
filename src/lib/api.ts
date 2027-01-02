import {
  AlertChannelType,
  AlertEventKey,
  AlertStatusPublic,
  AssetSymbol,
  AuthenticatedRecoveryBundle,
  AuthStatusPublic,
  AuthUserPublic,
  AutomationDurationHours,
  AutomationSessionState,
  BacktestComparisonResult,
  BacktestRunResult,
  BacktestStrategyMode,
  BacktestTimeframe,
  CollateralValidationResult,
  WalkForwardValidationResult,
  DashboardState,
  DbHealthStatus,
  DirectionMode,
  GcpInfrastructureStatus,
  NetworkMode,
  NetworkStatusPublic,
  RiskConfig,
  SessionExpirationPolicy,
  SupportedCollateralSymbol,
  TradeSide,
  UserWalletDashboard,
  WalletProviderHealth,
  WithdrawalPreview,
} from '../types';

import { getFirebaseAppCheckToken } from './firebase';

// Strictly in-memory session token storage (never localStorage or sessionStorage)
let inMemoryAuthToken: string | null = null;
let unauthorizedHandler: ((message: string) => void) | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryAuthToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function setUnauthorizedHandler(fn: ((message: string) => void) | null): void {
  unauthorizedHandler = fn;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (inMemoryAuthToken) {
    headers.Authorization = `Bearer ${inMemoryAuthToken}`;
  }
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && url.startsWith('/api/') && !url.startsWith('/api/internal/')) {
    const appCheckToken = await getFirebaseAppCheckToken();
    if (appCheckToken) {
      headers['X-Firebase-AppCheck'] = appCheckToken;
    }
  }
  const res = await fetch(url, {
    ...init,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      (data && (data.error || data.reason || (Array.isArray(data.reasons) ? data.reasons.join(' | ') : ''))) ||
      `Request failed (HTTP ${res.status})`;
    if (res.status === 401 && unauthorizedHandler && !url.includes('/api/auth/')) {
      unauthorizedHandler(msg);
    }
    const err = new Error(msg) as Error & { status?: number; payload?: unknown };
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data as T;
}

export const api = {
  getState: () => requestJson<DashboardState>('/api/state'),

  getDbHealth: () => requestJson<DbHealthStatus>('/api/db/health'),

  getGcpStatus: () => requestJson<GcpInfrastructureStatus>('/api/gcp/status'),

  runGcpAutoConfig: () =>
    requestJson<{
      ok: boolean;
      gcp: GcpInfrastructureStatus;
      db: DbHealthStatus;
      state: DashboardState;
    }>('/api/gcp/autoconfig', {
      method: 'POST',
    }),

  getNetworkStatus: () => requestJson<NetworkStatusPublic>('/api/network/status'),

  switchNetwork: (network: NetworkMode) =>
    requestJson<{ ok: boolean; activeNetwork: NetworkMode; state: DashboardState }>('/api/network/switch', {
      method: 'POST',
      body: JSON.stringify({ network }),
    }),

  getAuthStatus: () => requestJson<AuthStatusPublic>('/api/auth/status'),

  claimOwner: (username: string, password: string) =>
    requestJson<{ ok: boolean; token: string; user: AuthUserPublic }>('/api/auth/claim-owner', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  login: (username: string, password: string) =>
    requestJson<{ ok: boolean; token: string; user: AuthUserPublic }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  register: (username: string, password: string, email?: string) =>
    requestJson<{ ok: boolean; token: string; user: AuthUserPublic }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(email ? { username, password, email } : { username, password }),
    }),

  changePassword: (currentPassword: string, newPassword: string) =>
    requestJson<{ ok: boolean; token: string; user: AuthUserPublic }>('/api/auth/password/change', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  revokeAllAuthSessions: () =>
    requestJson<{ ok: boolean; tokenVersion: number }>('/api/auth/sessions/revoke-all', {
      method: 'POST',
    }),

  requestPasswordReset: (identifier: string) =>
    requestJson<{
      ok: boolean;
      expiresAt?: number;
      deliveryMode?: 'LOCAL_DEV_PREVIEW' | 'SMTP_REQUIRED';
      devResetToken?: string;
      message: string;
    }>('/api/auth/password/reset-request', {
      method: 'POST',
      body: JSON.stringify({ identifier }),
    }),

  confirmPasswordReset: (identifier: string, resetToken: string, newPassword: string) =>
    requestJson<{ ok: boolean }>('/api/auth/password/reset-confirm', {
      method: 'POST',
      body: JSON.stringify({ identifier, resetToken, newPassword }),
    }),

  requestEmailVerification: (email?: string) =>
    requestJson<{
      ok: boolean;
      email?: string;
      expiresAt?: number;
      deliveryMode?: 'LOCAL_DEV_PREVIEW' | 'SMTP_REQUIRED';
      devVerificationCode?: string;
    }>('/api/auth/email/request-verification', {
      method: 'POST',
      body: JSON.stringify(email ? { email } : {}),
    }),

  verifyEmailCode: (code: string) =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>('/api/auth/email/verify', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  logout: () => {
    setAuthToken(null);
  },

  listUsers: () => requestJson<{ users: AuthUserPublic[] }>('/api/auth/users'),

  createUser: (username: string, password: string, role: 'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY') =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>('/api/auth/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, role }),
    }),

  updateUserRole: (userId: string, role: 'ADMIN' | 'OPERATOR' | 'USER' | 'READ_ONLY') =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>(
      `/api/auth/users/${encodeURIComponent(userId)}/role`,
      {
        method: 'PATCH',
        body: JSON.stringify({ role }),
      }
    ),

  suspendUser: (userId: string, reason?: string) =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>(
      `/api/auth/users/${encodeURIComponent(userId)}/suspend`,
      {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      }
    ),

  unsuspendUser: (userId: string) =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>(
      `/api/auth/users/${encodeURIComponent(userId)}/unsuspend`,
      {
        method: 'POST',
      }
    ),

  revokeUserSessions: (userId: string) =>
    requestJson<{ ok: boolean; user: AuthUserPublic }>(
      `/api/auth/users/${encodeURIComponent(userId)}/revoke-sessions`,
      {
        method: 'POST',
      }
    ),

  deleteUser: (userId: string) =>
    requestJson<{ ok: boolean; deletedUserId: string }>(
      `/api/auth/users/${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
      }
    ),

  startAutomationSession: (body: {
    durationHours: AutomationDurationHours;
    directionMode: DirectionMode;
    expirationPolicy: SessionExpirationPolicy;
    maxNotionalUsd?: number;
    maxLeverage?: number;
  }) =>
    requestJson<{ ok: boolean; session: AutomationSessionState; state: DashboardState }>(
      '/api/automation/session/start',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  stopAutomationSession: () =>
    requestJson<{ ok: boolean; session: AutomationSessionState | null; state: DashboardState }>(
      '/api/automation/session/stop',
      {
        method: 'POST',
      }
    ),

  updateAutomationPolicy: (expirationPolicy: SessionExpirationPolicy) =>
    requestJson<{ ok: boolean; session: AutomationSessionState; state: DashboardState }>(
      '/api/automation/session/policy',
      {
        method: 'PATCH',
        body: JSON.stringify({ expirationPolicy }),
      }
    ),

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

  partialClosePosition: (id: string, closeFraction: number) =>
    requestJson<{ ok: boolean; realizedPnlUsd: number; state: DashboardState }>(
      `/api/positions/${encodeURIComponent(id)}/partial-close`,
      {
        method: 'POST',
        body: JSON.stringify({ closeFraction }),
      }
    ),

  closePosition: (id: string) =>
    requestJson<{ ok: boolean; state: DashboardState }>(`/api/positions/${encodeURIComponent(id)}/close`, {
      method: 'POST',
    }),

  attemptMainnetOrder: async (asset: AssetSymbol, side: TradeSide, sizeUsd: number) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (inMemoryAuthToken) headers.Authorization = `Bearer ${inMemoryAuthToken}`;
    const appCheckToken = await getFirebaseAppCheckToken();
    if (appCheckToken) headers['X-Firebase-AppCheck'] = appCheckToken;
    return fetch('/api/mainnet/attempt-order', {
      method: 'POST',
      headers,
      body: JSON.stringify({ asset, side, sizeUsd }),
    }).then(async (r) => ({
      status: r.status,
      data: (await r.json()) as {
        status: string;
        reason: string;
        state: DashboardState;
      },
    }));
  },

  checkRpc: (network: NetworkMode = 'MAINNET') =>
    requestJson<{
      ok: boolean;
      health: {
        configured: boolean;
        endpointMasked: string;
        healthy: boolean;
        latencyMs: number | null;
        slot: number | null;
        programAccountExists: boolean | null;
        programOwner?: string | null;
        error: string | null;
      };
      onChain: {
        verified: boolean;
        positionsFound: number;
        checkedPdas: Array<{ asset: AssetSymbol; side: TradeSide; pda: string; exists: boolean }>;
        error: string | null;
      };
      state: DashboardState;
    }>('/api/jupiter/rpc-check', {
      method: 'POST',
      body: JSON.stringify({ network }),
    }),

  simulateTransaction: (body: { serializedTxBase64: string; network?: NetworkMode }) =>
    requestJson<{
      ok: boolean;
      mainnetLock: boolean;
      rpcSource: 'ENV' | 'PUBLIC_DEFAULT' | 'PAPER';
      simulation: {
        simulated: boolean;
        ok: boolean;
        network: NetworkMode;
        networkIdentityVerified: boolean;
        programIdsFound: string[];
        error: string | null;
        logs: string[];
        unitsConsumed: number | null;
      };
    }>('/api/jupiter/simulate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  reconcileWorker: () =>
    requestJson<{
      ok: boolean;
      report: {
        checkedAt: number;
        network: NetworkMode;
        walletPubkey: string | null;
        onChainVerified: boolean;
        apiVerified: boolean;
        pdaPositionsFound: number;
        apiPositionsFound: number;
        matchedCount: number;
        paperPositionsCount: number;
        discrepancies: Array<{ kind: string; detail: string }>;
        error: string | null;
      };
      state: DashboardState;
    }>('/api/worker/reconcile', {
      method: 'POST',
    }),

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
    strategyMode?: BacktestStrategyMode;
    includeAiReview?: boolean;
    riskOverrides?: Partial<RiskConfig>;
  }) =>
    requestJson<{ ok: boolean; result: BacktestRunResult; state: DashboardState }>('/api/backtest/run', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  compareBacktest: (body: {
    assets: AssetSymbol[];
    timeframe: BacktestTimeframe;
    lookbackBars: number;
    initialCapitalUsd: number;
    directionMode?: DirectionMode;
    includeAiReview?: boolean;
    riskOverrides?: Partial<RiskConfig>;
  }) =>
    requestJson<{ ok: boolean; comparison: BacktestComparisonResult; state: DashboardState }>('/api/backtest/compare', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  runWalkForward: (body: {
    assets: AssetSymbol[];
    timeframe: BacktestTimeframe;
    lookbackBars: number;
    initialCapitalUsd: number;
    directionMode?: DirectionMode;
    folds?: number;
  }) =>
    requestJson<{ ok: boolean; validation: WalkForwardValidationResult }>('/api/backtest/walk-forward', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateAlertPreferences: (body: {
    discordEnabled?: boolean;
    telegramEnabled?: boolean;
    webhookEnabled?: boolean;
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

  setGenericWebhook: (webhookUrl: string | null, signingSecret?: string | null) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/webhook', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl, signingSecret: signingSecret ?? null }),
    }),

  sendDailyPnlSummary: (channel?: AlertChannelType) =>
    requestJson<{ ok: boolean; records: Array<{ channel: string; status: string; error: string | null }>; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/daily-summary', {
      method: 'POST',
      body: JSON.stringify(channel ? { channel } : {}),
    }),

  flushAlertQueue: () =>
    requestJson<{ ok: boolean; flush: { processed: number; sent: number; requeued: number; failed: number }; alerts: AlertStatusPublic; state: DashboardState }>('/api/alerts/queue/flush', {
      method: 'POST',
    }),

  testAlert: (channel?: AlertChannelType) =>
    requestJson<{ ok: boolean; alerts: AlertStatusPublic; state: DashboardState; records: Array<{ channel: string; status: string; error: string | null }> }>('/api/alerts/test', {
      method: 'POST',
      body: JSON.stringify(channel ? { channel } : {}),
    }),

  // ===== V1.2 Multi-User Smart Wallet API =====
  getWalletProviderStatus: () =>
    requestJson<{ provider: WalletProviderHealth; activeNetwork: NetworkMode }>('/api/wallets/provider-status'),

  getMyWallet: (network?: NetworkMode) =>
    requestJson<UserWalletDashboard>(
      network ? `/api/wallets/me?network=${encodeURIComponent(network)}` : '/api/wallets/me'
    ),

  createSmartWallet: (network?: NetworkMode) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/create', {
      method: 'POST',
      body: JSON.stringify(network ? { network } : {}),
    }),

  syncSmartWalletBalances: (network?: NetworkMode) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/sync-balances', {
      method: 'POST',
      body: JSON.stringify(network ? { network } : {}),
    }),

  verifyWalletDeposit: (body: {
    network?: NetworkMode;
    txSignature: string;
    asset: SupportedCollateralSymbol;
    paperSimulatedAmount?: number;
  }) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/deposits/verify', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  validateWalletCollateral: (body: {
    network?: NetworkMode;
    asset: AssetSymbol;
    side: TradeSide;
    requiredCollateralUsd: number;
    maxSlippageBps?: number;
  }) =>
    requestJson<{ ok: boolean; validation: CollateralValidationResult }>('/api/wallets/collateral/validate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  createWalletSession: (body: { network?: NetworkMode; ttlMinutes?: number }) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/sessions', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  revokeWalletSession: (body: { network?: NetworkMode; reason?: string }) =>
    requestJson<{ ok: boolean; revokedCount: number; dashboard: UserWalletDashboard }>('/api/wallets/sessions/revoke', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateWalletSettings: (body: {
    network?: NetworkMode;
    minSolGasReserve?: number;
    autoReinvestProfits?: boolean;
    autopilotEnabled?: boolean;
    directionMode?: DirectionMode;
    targetNotionalUsd?: number;
    maxLeverage?: number;
    dailyTxLimit?: number;
    dailyNotionalLimitUsd?: number;
  }) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  previewWalletWithdrawal: (body: {
    network?: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    amount: number;
  }) =>
    requestJson<{ ok: boolean; preview: WithdrawalPreview }>('/api/wallets/withdrawals/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  executeWalletWithdrawal: (body: {
    network?: NetworkMode;
    recipientAddress: string;
    asset: SupportedCollateralSymbol;
    amount: number;
    password?: string;
    confirmPhrase?: string;
    confirmWithdrawal: boolean;
    idempotencyKey: string;
  }) =>
    requestJson<{ ok: boolean; withdrawal?: { txSignature?: string | null }; dashboard: UserWalletDashboard }>('/api/wallets/withdrawals/execute', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateWalletAllocation: (body: { network?: NetworkMode; allocatedTradingCapitalUsd: number }) =>
    requestJson<{ ok: boolean; allocatedTradingCapitalUsd: number; dashboard: UserWalletDashboard }>(
      '/api/wallets/allocation',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  initiateWalletRecovery: (body: {
    network?: NetworkMode;
    password?: string;
    recoveryPassphrase?: string;
    reason?: string;
  }) =>
    requestJson<{ ok: boolean; bundle?: AuthenticatedRecoveryBundle | null; dashboard: UserWalletDashboard }>(
      '/api/wallets/recovery',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  createWalletRecoveryBackup: (body: {
    network?: NetworkMode;
    password: string;
    recoveryPassphrase: string;
    reason?: string;
  }) =>
    requestJson<{ ok: boolean; bundle: AuthenticatedRecoveryBundle | null; dashboard: UserWalletDashboard }>(
      '/api/wallets/recovery/backup',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  restoreWalletRecoveryBackup: (body: {
    network?: NetworkMode;
    password: string;
    recoveryPassphrase: string;
    bundle: AuthenticatedRecoveryBundle;
  }) =>
    requestJson<{ ok: boolean; dashboard: UserWalletDashboard }>('/api/wallets/recovery/restore', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  emergencyStopWallet: (body: { network?: NetworkMode; reason?: string }) =>
    requestJson<{ ok: boolean; revokedSessions: number; dashboard: UserWalletDashboard; state: DashboardState }>(
      '/api/wallets/emergency-stop',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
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
