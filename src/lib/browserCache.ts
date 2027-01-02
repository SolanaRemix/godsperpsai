import { AssetSymbol, DashboardState, NavTab } from '../types';

export const DASHBOARD_CACHE_KEY = 'gods_perps_dashboard_cache_v1';
export const UI_PREFS_CACHE_KEY = 'gods_perps_ui_prefs_v1';
export const CACHE_SCHEMA_VERSION = 1;
const MAX_CACHE_AGE_MS = 24 * 60 * 60 * 1000; // 24h

export interface CachedUiPrefs {
  version: number;
  activeTab: NavTab;
  selectedAsset: AssetSymbol;
  savedAt: number;
}

export interface CachedDashboardEnvelope {
  version: number;
  savedAt: number;
  state: DashboardState;
}

export interface BrowserCacheStats {
  hasDashboardCache: boolean;
  savedAt: number | null;
  approxBytes: number;
}

const VALID_TABS = new Set<NavTab>([
  'overview',
  'wallet',
  'markets',
  'positions',
  'backtest',
  'alerts',
  'activity',
  'security',
]);

const VALID_ASSETS = new Set<AssetSymbol>(['SOL', 'BTC', 'ETH']);

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Strips authentication/session state and trims heavy arrays so browser cache
 * stores zero secrets/credentials and stays fast & compact within storage quota.
 */
export function sanitizeDashboardForCache(state: DashboardState): DashboardState {
  return {
    ...state,
    auth: {
      setupRequired: state.auth.setupRequired,
      authenticated: false,
      user: null,
      isSetAdmin: false,
      setAdminEmail: state.auth.setAdminEmail ?? 'gxqstudio@gmail.com',
      capabilities: {
        canManageBot: false,
        canManageUsers: false,
        canSwitchNetwork: false,
        canConfigureAlerts: false,
        canManageInfra: false,
        canOperateTrading: false,
        canTriggerKillSwitch: false,
        canClearKillSwitch: false,
        canExportAudit: false,
      },
      envOwnerConfigured: state.auth.envOwnerConfigured,
      enforcementActive: state.auth.enforcementActive,
    },
    positions: (state.positions ?? []).slice(0, 40),
    positionRequests: (state.positionRequests ?? []).slice(0, 30),
    decisions: (state.decisions ?? []).slice(0, 40),
    compoundingHistory: (state.compoundingHistory ?? []).slice(0, 40),
    auditLog: (state.auditLog ?? []).slice(0, 40),
    backtestRuns: (state.backtestRuns ?? []).slice(0, 6),
    markets: (state.markets ?? []).map((m) => ({
      ...m,
      candles: (m.candles ?? []).slice(-48),
    })),
  };
}

export function serializeDashboardCache(state: DashboardState, now = Date.now()): string {
  const envelope: CachedDashboardEnvelope = {
    version: CACHE_SCHEMA_VERSION,
    savedAt: now,
    state: sanitizeDashboardForCache(state),
  };
  return JSON.stringify(envelope);
}

export function parseDashboardCache(raw: string | null, now = Date.now()): CachedDashboardEnvelope | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CachedDashboardEnvelope>;
    if (
      parsed.version !== CACHE_SCHEMA_VERSION ||
      typeof parsed.savedAt !== 'number' ||
      !parsed.state ||
      typeof parsed.state !== 'object'
    ) {
      return null;
    }
    if (now - parsed.savedAt > MAX_CACHE_AGE_MS) {
      return null;
    }
    return parsed as CachedDashboardEnvelope;
  } catch {
    return null;
  }
}

export function loadCachedDashboardState(): DashboardState | null {
  const storage = getStorage();
  if (!storage) return null;
  const parsed = parseDashboardCache(storage.getItem(DASHBOARD_CACHE_KEY));
  return parsed ? parsed.state : null;
}

export function saveCachedDashboardState(state: DashboardState): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    storage.setItem(DASHBOARD_CACHE_KEY, serializeDashboardCache(state));
    return true;
  } catch {
    // Quota exceeded or private browsing restriction — fail gracefully without breaking UI
    try {
      storage.removeItem(DASHBOARD_CACHE_KEY);
    } catch {
      // Ignore cleanup errors
    }
    return false;
  }
}

export function loadUiPrefs(): { activeTab: NavTab; selectedAsset: AssetSymbol } {
  const fallback = { activeTab: 'overview' as NavTab, selectedAsset: 'SOL' as AssetSymbol };
  const storage = getStorage();
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(UI_PREFS_CACHE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<CachedUiPrefs>;
    return {
      activeTab: parsed.activeTab && VALID_TABS.has(parsed.activeTab) ? parsed.activeTab : fallback.activeTab,
      selectedAsset:
        parsed.selectedAsset && VALID_ASSETS.has(parsed.selectedAsset)
          ? parsed.selectedAsset
          : fallback.selectedAsset,
    };
  } catch {
    return fallback;
  }
}

export function saveUiPrefs(prefs: { activeTab: NavTab; selectedAsset: AssetSymbol }): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const payload: CachedUiPrefs = {
      version: CACHE_SCHEMA_VERSION,
      activeTab: prefs.activeTab,
      selectedAsset: prefs.selectedAsset,
      savedAt: Date.now(),
    };
    storage.setItem(UI_PREFS_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage restriction errors
  }
}

export function clearBrowserCache(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(DASHBOARD_CACHE_KEY);
    storage.removeItem(UI_PREFS_CACHE_KEY);
  } catch {
    // Ignore cleanup errors
  }
}

export function getBrowserCacheStats(): BrowserCacheStats {
  const storage = getStorage();
  if (!storage) {
    return { hasDashboardCache: false, savedAt: null, approxBytes: 0 };
  }
  try {
    const dashRaw = storage.getItem(DASHBOARD_CACHE_KEY) ?? '';
    const prefsRaw = storage.getItem(UI_PREFS_CACHE_KEY) ?? '';
    const parsed = parseDashboardCache(dashRaw || null);
    return {
      hasDashboardCache: Boolean(parsed),
      savedAt: parsed?.savedAt ?? null,
      approxBytes: dashRaw.length + prefsRaw.length,
    };
  } catch {
    return { hasDashboardCache: false, savedAt: null, approxBytes: 0 };
  }
}
