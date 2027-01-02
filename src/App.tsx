import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  CandlestickChart,
  History,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Lock,
  MoreHorizontal,
  Power,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import { api, setUnauthorizedHandler } from './lib/api';
import {
  clearBrowserCache,
  loadCachedDashboardState,
  loadUiPrefs,
  saveCachedDashboardState,
  saveUiPrefs,
} from './lib/browserCache';
import { AssetSymbol, DashboardState, NavTab, NetworkMode, UserWalletDashboard } from './types';
import { OverviewView } from './components/OverviewView';
import { MarketsView } from './components/MarketsView';
import { PositionsView } from './components/PositionsView';
import { BacktestView } from './components/BacktestView';
import { AlertsView } from './components/AlertsView';
import { ActivityView } from './components/ActivityView';
import { SecurityView } from './components/SecurityView';
import { SmartWalletView } from './components/SmartWalletView';
import { AuthModal } from './components/AuthModal';
import { OnboardingWizard } from './components/OnboardingWizard';
import { NetworkBadge } from './components/NetworkBadge';
import { LiveMarketRiskTicker } from './components/LiveTickerAndRiskBar';

const NAV_ITEMS: Array<{ id: NavTab; label: string; shortLabel: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Smart Bot', shortLabel: 'Bot', icon: LayoutDashboard },
  { id: 'markets', label: 'Markets & AI', shortLabel: 'Markets', icon: CandlestickChart },
  { id: 'positions', label: 'Positions', shortLabel: 'Positions', icon: KeyRound },
  { id: 'wallet', label: 'Smart Wallet', shortLabel: 'Wallet', icon: Wallet },
  { id: 'backtest', label: 'Backtest Lab', shortLabel: 'Backtest', icon: History },
  { id: 'alerts', label: 'Alerts', shortLabel: 'Alerts', icon: Bell },
  { id: 'activity', label: 'Audit Log', shortLabel: 'Audit', icon: Activity },
  { id: 'security', label: 'Safety & Gates', shortLabel: 'Safety', icon: ShieldCheck },
];

const MOBILE_PRIMARY_IDS: NavTab[] = ['overview', 'markets', 'positions', 'wallet'];
const MOBILE_SECONDARY_IDS: NavTab[] = ['backtest', 'alerts', 'activity', 'security'];

export default function App() {
  const [state, setState] = useState<DashboardState | null>(() => loadCachedDashboardState());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>(() => loadUiPrefs().activeTab);
  const [selectedAsset, setSelectedAsset] = useState<AssetSymbol>(() => loadUiPrefs().selectedAsset);
  const [moreOpen, setMoreOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; tone: 'info' | 'error' | 'warn' } | null>(null);
  const [killBusy, setKillBusy] = useState(false);
  const [netBusy, setNetBusy] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [authPrompt, setAuthPrompt] = useState<string | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardWallet, setWizardWallet] = useState<UserWalletDashboard | null>(null);

  const notify = useCallback((msg: string, tone: 'info' | 'error' | 'warn' = 'info') => {
    setToast({ msg, tone });
    window.setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev));
    }, 4500);
  }, []);

  const applyDashboardState = useCallback((next: DashboardState) => {
    setState(next);
    saveCachedDashboardState(next);
  }, []);

  const fetchLatest = useCallback(async () => {
    try {
      const next = await api.getState();
      applyDashboardState(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach trading backend.');
    }
  }, [applyDashboardState]);

  useEffect(() => {
    saveUiPrefs({ activeTab, selectedAsset });
  }, [activeTab, selectedAsset]);

  useEffect(() => {
    setUnauthorizedHandler((msg) => {
      setAuthPrompt(msg || 'Sign in with an authorized operator role to perform this action.');
      setAuthOpen(true);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    void fetchLatest();
    const es = new EventSource('/api/stream');
    es.onmessage = () => {
      void fetchLatest();
    };
    const fallbackPoll = window.setInterval(() => {
      void fetchLatest();
    }, 30_000);
    return () => {
      es.close();
      window.clearInterval(fallbackPoll);
    };
  }, [fetchLatest]);

  useEffect(() => {
    if (!wizardOpen || !state?.auth.authenticated) {
      if (!state?.auth.authenticated) setWizardWallet(null);
      return;
    }
    void api
      .getMyWallet(state.activeNetwork)
      .then((d) => setWizardWallet(d))
      .catch(() => setWizardWallet(null));
  }, [wizardOpen, state?.auth.authenticated, state?.activeNetwork]);

  async function handleSwitchNetwork(network: NetworkMode) {
    if (!state || network === state.activeNetwork) return;
    const wasRunning = state.config.status === 'RUNNING';
    setNetBusy(true);
    try {
      const res = await api.switchNetwork(network);
      applyDashboardState(res.state);
      notify(
        wasRunning
          ? `Switched to ${res.activeNetwork}. Autopilot paused safely for the new network.`
          : `Switched active network to ${res.activeNetwork}.`,
        'info'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Network switch blocked.', 'warn');
    } finally {
      setNetBusy(false);
    }
  }

  async function handleKillSwitch() {
    if (!state) return;
    setKillBusy(true);
    try {
      const res = await api.setKillSwitch(
        true,
        'Operator activated emergency kill switch from header'
      );
      applyDashboardState(res.state);
      notify(
        `Emergency kill switch activated. Closed ${res.closedCount ?? 0} open position(s).`,
        'warn'
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Kill switch failed', 'error');
    } finally {
      setKillBusy(false);
    }
  }

  function handleNavigate(tab: NavTab, asset?: AssetSymbol) {
    if (asset) setSelectedAsset(asset);
    setActiveTab(tab);
    setMoreOpen(false);
  }

  const activeNav = NAV_ITEMS.find((n) => n.id === activeTab)!;
  const secondaryActive = MOBILE_SECONDARY_IDS.includes(activeTab);

  return (
    <div className="min-h-screen bg-[#06060d] text-[#f4f3ff] flex flex-col lg:flex-row">
      {/* Ambient Quantum Solana Nebula Field (Purple · Green · Pink) */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-44 left-[12%] w-[680px] h-[460px] rounded-full bg-[#9945FF]/[0.11] blur-[140px]" />
        <div className="absolute top-[18%] -right-32 w-[560px] h-[420px] rounded-full bg-[#14F195]/[0.08] blur-[135px]" />
        <div className="absolute -bottom-36 left-[38%] w-[620px] h-[380px] rounded-full bg-[#F43F9E]/[0.09] blur-[145px]" />
      </div>

      {/* Desktop Frosted Glass Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen border-r border-[#b9abff]/12 bg-[#0a0918]/75 backdrop-blur-2xl relative z-20">
        <div className="px-6 h-16 flex items-center border-b border-[#b9abff]/12">
          <span className="font-display text-lg font-bold tracking-tight solana-text-gradient whitespace-nowrap">
            GODS PERPS
          </span>
        </div>

        <nav className="flex-1 px-3 py-5 space-y-1" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 rounded-xl text-sm font-medium transition-all duration-150 cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-gradient-to-r from-[#9945FF]/22 via-[#F43F9E]/14 to-[#14F195]/10 text-white border border-[#c084fc]/35 shadow-[0_8px_24px_-12px_rgba(153,69,255,0.65)]'
                    : 'text-[#a8a3c4] hover:text-white hover:bg-white/[0.04] border border-transparent'
                }`}
              >
                <Icon
                  className={`w-4 h-4 shrink-0 ${
                    active ? 'text-[#14F195]' : 'text-[#8f89b0]'
                  }`}
                />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#b9abff]/12 text-xs text-[#a8a3c4] space-y-3">
          <button
            type="button"
            onClick={() => setWizardOpen(true)}
            className="w-full min-h-[38px] inline-flex items-center justify-center gap-2 rounded-xl bg-[#9945FF]/15 hover:bg-[#9945FF]/25 border border-[#9945FF]/35 text-[#e9ddff] font-medium text-xs cursor-pointer transition-colors"
          >
            <ListChecks className="w-3.5 h-3.5 text-[#14F195]" />
            Setup Checklist
          </button>

          <div
            className={`flex items-center gap-1.5 font-medium ${
              state?.mainnetLock ? 'text-[#F9A8D4]' : 'text-[#14F195]'
            }`}
          >
            {state?.mainnetLock ? (
              <Lock className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{state?.mainnetLock ? 'Mainnet Locked' : 'Mainnet Enabled · 5x Cap'}</span>
          </div>

          <p className="text-[11px] text-[#7a7498] leading-relaxed">
            Jupiter Perpetuals Smart AI · Browser Cache
          </p>

          <button
            type="button"
            onClick={() => {
              clearBrowserCache();
              notify('Browser cache cleared. Live Jupiter state refreshed.', 'info');
              void fetchLatest();
            }}
            className="w-full min-h-[34px] rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-[11px] text-[#c7c2e2] cursor-pointer transition-colors"
          >
            Clear Local Cache
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col relative z-10">
        <header className="sticky top-0 z-30 h-14 lg:h-16 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4 border-b border-[#b9abff]/12 bg-[#06060d]/78 backdrop-blur-2xl">
          <div className="min-w-0 flex items-center gap-3">
            <span className="lg:hidden font-display font-bold text-base solana-text-gradient whitespace-nowrap shrink-0">
              GODS PERPS
            </span>
            <h1 className="hidden lg:block font-display text-lg font-semibold text-white truncate">
              {activeNav.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {state && (
              <NetworkBadge
                activeNetwork={state.activeNetwork}
                networkStatus={state.network}
                busy={netBusy}
                canSwitchNetwork={Boolean(state.auth.capabilities?.canSwitchNetwork)}
                onSelectNetwork={handleSwitchNetwork}
              />
            )}

            {state && (
              <button
                type="button"
                onClick={() => {
                  setAuthPrompt(null);
                  setAuthOpen(true);
                }}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 sm:px-3.5 rounded-xl border text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  state.auth.authenticated
                    ? 'bg-[#14F195]/15 border-[#14F195]/35 text-[#14F195]'
                    : state.auth.setupRequired
                    ? 'bg-[#9945FF]/20 border-[#9945FF]/40 text-[#e9ddff]'
                    : 'bg-white/[0.05] hover:bg-white/[0.1] border-white/12 text-[#e9e6ff]'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {state.auth.authenticated
                    ? state.auth.isSetAdmin
                      ? 'Set-Admin'
                      : state.auth.user?.role
                    : state.auth.setupRequired
                    ? 'Setup Admin'
                    : 'Sign In'}
                </span>
              </button>
            )}

            {state?.auth.capabilities?.canTriggerKillSwitch && (
              <button
                type="button"
                disabled={killBusy || !state || state.config.killSwitchActive}
                onClick={handleKillSwitch}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 sm:px-4 rounded-xl bg-[#F43F9E]/15 hover:bg-[#F43F9E]/28 disabled:opacity-45 border border-[#F43F9E]/40 text-xs font-semibold text-pink-100 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <Power className="w-3.5 h-3.5 text-[#F43F9E]" />
                <span className="hidden sm:inline">
                  {state?.config.killSwitchActive ? 'Halted' : 'Kill Switch'}
                </span>
              </button>
            )}
          </div>
        </header>

        {state && (
          <LiveMarketRiskTicker
            state={state}
            onSelectMarket={(asset) => handleNavigate('markets', asset)}
            onNavigate={(tab) => handleNavigate(tab)}
          />
        )}

        <main className="flex-1 w-full max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-7 pb-24 lg:pb-12">
          {loadError && !state ? (
            <div className="glass-panel-crimson rounded-3xl p-8 text-center space-y-3">
              <p className="text-sm font-medium text-pink-100">{loadError}</p>
              <button
                type="button"
                onClick={fetchLatest}
                className="min-h-[40px] px-4 rounded-xl bg-white/10 text-xs font-medium text-white cursor-pointer"
              >
                Retry Connection
              </button>
            </div>
          ) : !state ? (
            <div className="space-y-5">
              <div className="glass-panel-quantum rounded-3xl h-52 animate-pulse" />
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="glass-panel rounded-2xl h-28 animate-pulse" />
                ))}
              </div>
            </div>
          ) : activeTab === 'overview' ? (
            <OverviewView
              state={state}
              onState={applyDashboardState}
              onNavigate={handleNavigate}
              onNotify={notify}
              onOpenWizard={() => setWizardOpen(true)}
            />
          ) : activeTab === 'wallet' ? (
            <SmartWalletView
              state={state}
              onState={applyDashboardState}
              onNotify={notify}
              onOpenAuth={() => {
                setAuthPrompt('Sign in to access your isolated Smart Wallet.');
                setAuthOpen(true);
              }}
            />
          ) : activeTab === 'markets' ? (
            <MarketsView
              state={state}
              selectedAsset={selectedAsset}
              onSelectAsset={setSelectedAsset}
              onState={applyDashboardState}
              onNotify={notify}
            />
          ) : activeTab === 'positions' ? (
            <PositionsView state={state} onState={applyDashboardState} onNotify={notify} />
          ) : activeTab === 'backtest' ? (
            <BacktestView state={state} onState={applyDashboardState} onNotify={notify} />
          ) : activeTab === 'alerts' ? (
            <AlertsView state={state} onState={applyDashboardState} onNotify={notify} />
          ) : activeTab === 'activity' ? (
            <ActivityView state={state} onNotify={notify} />
          ) : (
            <SecurityView state={state} onState={applyDashboardState} onNotify={notify} />
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-[#b9abff]/14 bg-[#0a0918]/92 backdrop-blur-2xl pb-safe"
      >
        <div className="grid grid-cols-5 h-14">
          {MOBILE_PRIMARY_IDS.map((id) => {
            const item = NAV_ITEMS.find((n) => n.id === id)!;
            const Icon = item.icon;
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => handleNavigate(id)}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
                  active ? 'text-[#14F195]' : 'text-[#8f89b0]'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="text-[10px] font-medium whitespace-nowrap">{item.shortLabel}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 cursor-pointer transition-colors ${
              secondaryActive || moreOpen ? 'text-[#C084FC]' : 'text-[#8f89b0]'
            }`}
          >
            <MoreHorizontal className="w-5 h-5" />
            <span className="text-[10px] font-medium whitespace-nowrap">More</span>
          </button>
        </div>
      </nav>

      {/* Mobile More Bottom Sheet */}
      {moreOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 bg-black/65 backdrop-blur-md flex items-end"
          onClick={() => setMoreOpen(false)}
        >
          <div
            className="w-full rounded-t-3xl bg-[#0e0c20]/95 border-t border-[#b9abff]/20 p-5 pb-8 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2 border-b border-white/10">
              <span className="text-sm font-semibold text-white">More Controls</span>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl text-[#a8a3c4]"
                aria-label="Close menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {MOBILE_SECONDARY_IDS.map((id) => {
              const item = NAV_ITEMS.find((n) => n.id === id)!;
              const Icon = item.icon;
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleNavigate(id)}
                  className={`w-full min-h-[48px] flex items-center gap-3 px-4 rounded-xl text-sm font-medium ${
                    active
                      ? 'bg-[#9945FF]/20 text-white border border-[#9945FF]/40'
                      : 'text-[#d9d4f7] bg-white/[0.03] border border-white/10'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0 text-[#14F195]" />
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Auth Modal */}
      {state && (
        <AuthModal
          open={authOpen}
          onClose={() => setAuthOpen(false)}
          authStatus={state.auth}
          promptReason={authPrompt}
          onAuthenticated={fetchLatest}
          onNotify={notify}
        />
      )}

      {/* Setup Wizard */}
      {state && (
        <OnboardingWizard
          open={wizardOpen}
          onClose={() => setWizardOpen(false)}
          state={state}
          walletDashboard={wizardWallet}
          onNavigate={(tab) => handleNavigate(tab)}
          onOpenAuth={() => {
            setAuthPrompt(null);
            setAuthOpen(true);
          }}
        />
      )}

      {/* Notification Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-20 lg:bottom-6 right-4 left-4 sm:left-auto sm:max-w-sm z-50 rounded-2xl px-4 py-3 text-xs font-medium border backdrop-blur-2xl shadow-2xl ${
            toast.tone === 'error'
              ? 'bg-[#250b1c]/95 border-[#F43F9E]/45 text-pink-100'
              : toast.tone === 'warn'
              ? 'bg-[#1d1130]/95 border-[#9945FF]/45 text-purple-100'
              : 'bg-[#0e1920]/95 border-[#14F195]/40 text-emerald-100'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
