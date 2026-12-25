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

const NAV_ITEMS: Array<{ id: NavTab; label: string; shortLabel: string; icon: typeof LayoutDashboard }> = [
  { id: 'overview', label: 'Autopilot Overview', shortLabel: 'Overview', icon: LayoutDashboard },
  { id: 'wallet', label: 'Smart Wallet', shortLabel: 'Wallet', icon: Wallet },
  { id: 'markets', label: 'Markets & AI Engine', shortLabel: 'Markets', icon: CandlestickChart },
  { id: 'positions', label: 'Positions & Capital', shortLabel: 'Positions', icon: KeyRound },
  { id: 'backtest', label: 'Backtesting Simulator', shortLabel: 'Backtest', icon: History },
  { id: 'alerts', label: 'Alerting Webhooks', shortLabel: 'Alerts', icon: Bell },
  { id: 'activity', label: 'Activity & Audit', shortLabel: 'Audit', icon: Activity },
  { id: 'security', label: 'Security & Gates', shortLabel: 'Security', icon: ShieldCheck },
];

const MOBILE_PRIMARY_IDS: NavTab[] = ['overview', 'wallet', 'markets', 'backtest'];
const MOBILE_SECONDARY_IDS: NavTab[] = ['positions', 'alerts', 'activity', 'security'];

export default function App() {
  const [state, setState] = useState<DashboardState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [selectedAsset, setSelectedAsset] = useState<AssetSymbol>('SOL');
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

  const fetchLatest = useCallback(async () => {
    try {
      const next = await api.getState();
      setState(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach trading backend.');
    }
  }, []);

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
    setNetBusy(true);
    try {
      const res = await api.switchNetwork(network);
      setState(res.state);
      notify(`Switched active environment to ${res.activeNetwork}.`, 'info');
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
      setState(res.state);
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
    <div className="min-h-screen bg-[#07090d] text-[#f1f5f9] flex flex-col lg:flex-row">
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 overflow-hidden"
      >
        <div className="absolute -top-48 left-1/4 w-[640px] h-[420px] rounded-full bg-amber-500/[0.06] blur-[120px]" />
        <div className="absolute bottom-0 right-1/4 w-[520px] h-[360px] rounded-full bg-emerald-500/[0.04] blur-[120px]" />
      </div>

      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen border-r border-white/10 bg-[#090d14]/90 backdrop-blur-xl relative z-20">
        <div className="px-6 h-16 flex items-center border-b border-white/10">
          <span className="font-display text-lg font-semibold tracking-tight text-white whitespace-nowrap">
            GODS PERPS
          </span>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1" aria-label="Control Center navigation">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavigate(item.id)}
                className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 rounded-xl text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-amber-500/15 text-amber-200 border border-amber-400/25'
                    : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.04] border border-transparent'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-white/10 text-xs text-slate-400 space-y-2.5">
          <button
            type="button"
            onClick={() => setWizardOpen(true)}
            className="w-full min-h-[38px] inline-flex items-center justify-center gap-2 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 border border-amber-400/25 text-amber-200 font-medium text-xs cursor-pointer transition-colors"
          >
            <ListChecks className="w-3.5 h-3.5" />
            13-Step Setup Wizard
          </button>
          <div className="flex items-center gap-1.5 text-amber-300 font-medium">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            Mainnet Execution Locked
          </div>
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Jupiter Perpetuals Solana adapter running with V1.4 risk ceilings.
          </p>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col relative z-10">
        <header className="sticky top-0 z-30 h-14 lg:h-16 px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4 border-b border-white/10 bg-[#07090d]/85 backdrop-blur-xl">
          <div className="min-w-0 flex items-center gap-3">
            <span className="lg:hidden font-display font-semibold text-base text-white whitespace-nowrap shrink-0">
              GODS PERPS
            </span>
            <h1 className="hidden lg:block font-display text-lg font-semibold text-white truncate">
              {activeNav.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            {state && (
              <div
                className="inline-flex items-center rounded-xl bg-black/50 border border-white/10 p-0.5 shrink-0"
                role="group"
                aria-label="Active network mode"
              >
                {(['PAPER', 'DEVNET', 'MAINNET'] as NetworkMode[]).map((net) => {
                  const active = state.activeNetwork === net;
                  return (
                    <button
                      key={net}
                      type="button"
                      disabled={netBusy}
                      onClick={() => handleSwitchNetwork(net)}
                      className={`min-h-[34px] px-2 sm:px-2.5 rounded-lg text-[10px] sm:text-[11px] font-mono-tabular font-semibold cursor-pointer whitespace-nowrap transition-colors ${
                        active
                          ? net === 'MAINNET'
                            ? 'bg-red-500/30 text-red-200 border border-red-400/40'
                            : net === 'DEVNET'
                            ? 'bg-sky-500/25 text-sky-200 border border-sky-400/35'
                            : 'bg-amber-500 text-slate-950'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {net === 'PAPER' ? 'PAPER' : net === 'DEVNET' ? 'DEV' : 'MAIN'}
                    </button>
                  );
                })}
              </div>
            )}

            {state && (
              <button
                type="button"
                onClick={() => {
                  setAuthPrompt(null);
                  setAuthOpen(true);
                }}
                className={`min-h-[38px] inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 rounded-xl border text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  state.auth.authenticated
                    ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                    : state.auth.setupRequired
                    ? 'bg-amber-500/15 border-amber-400/35 text-amber-200'
                    : 'bg-white/5 hover:bg-white/10 border-white/10 text-slate-200'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {state.auth.authenticated
                    ? `${state.auth.user?.role}`
                    : state.auth.setupRequired
                    ? 'Setup Owner'
                    : 'Sign In'}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={killBusy || !state || state.config.killSwitchActive}
              onClick={handleKillSwitch}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 sm:px-4 rounded-xl bg-red-500/15 hover:bg-red-500/25 disabled:opacity-45 border border-red-400/35 text-xs font-semibold text-red-200 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Power className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">
                {state?.config.killSwitchActive ? 'Halted' : 'Kill Switch'}
              </span>
            </button>
          </div>
        </header>

        <main className="flex-1 w-full max-w-[1360px] mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-6 pb-24 lg:pb-10">
          {loadError && !state ? (
            <div className="glass-panel-crimson rounded-2xl p-8 text-center space-y-3">
              <p className="text-sm font-medium text-red-200">{loadError}</p>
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
              <div className="glass-panel rounded-2xl h-48 animate-pulse" />
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="glass-panel rounded-2xl h-28 animate-pulse" />
                ))}
              </div>
            </div>
          ) : activeTab === 'overview' ? (
            <OverviewView
              state={state}
              onState={setState}
              onNavigate={handleNavigate}
              onNotify={notify}
              onOpenWizard={() => setWizardOpen(true)}
            />
          ) : activeTab === 'wallet' ? (
            <SmartWalletView
              state={state}
              onState={setState}
              onNotify={notify}
              onOpenAuth={() => {
                setAuthPrompt('Sign in to access your tenant-isolated Smart Wallet.');
                setAuthOpen(true);
              }}
            />
          ) : activeTab === 'markets' ? (
            <MarketsView
              state={state}
              selectedAsset={selectedAsset}
              onSelectAsset={setSelectedAsset}
              onState={setState}
              onNotify={notify}
            />
          ) : activeTab === 'positions' ? (
            <PositionsView state={state} onState={setState} onNotify={notify} />
          ) : activeTab === 'backtest' ? (
            <BacktestView state={state} onState={setState} onNotify={notify} />
          ) : activeTab === 'alerts' ? (
            <AlertsView state={state} onState={setState} onNotify={notify} />
          ) : activeTab === 'activity' ? (
            <ActivityView state={state} onNotify={notify} />
          ) : (
            <SecurityView state={state} onState={setState} onNotify={notify} />
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Bar (56px height + top bar 56px = 112px <= 15% of viewport) */}
      <nav
        aria-label="Mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-white/10 bg-[#090d14]/95 backdrop-blur-xl pb-safe"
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
                  active ? 'text-amber-400' : 'text-slate-400'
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
              secondaryActive || moreOpen ? 'text-amber-400' : 'text-slate-400'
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
          className="lg:hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end"
          onClick={() => setMoreOpen(false)}
        >
          <div
            className="w-full rounded-t-3xl bg-[#0b1019] border-t border-white/15 p-5 pb-8 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2 border-b border-white/10">
              <span className="text-sm font-semibold text-white">More Controls</span>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl text-slate-400"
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
                      ? 'bg-amber-500/15 text-amber-200 border border-amber-400/25'
                      : 'text-slate-200 bg-white/[0.03] border border-white/10'
                  }`}
                >
                  <Icon className="w-4 h-4 shrink-0" />
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* RBAC Auth / First-Run Owner Claim Modal */}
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

      {/* 13-Step Production Onboarding Wizard */}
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
          className={`fixed bottom-20 lg:bottom-6 right-4 left-4 sm:left-auto sm:max-w-sm z-50 rounded-xl px-4 py-3 text-xs font-medium border backdrop-blur-xl shadow-2xl ${
            toast.tone === 'error'
              ? 'bg-red-950/90 border-red-400/40 text-red-100'
              : toast.tone === 'warn'
              ? 'bg-amber-950/90 border-amber-400/40 text-amber-100'
              : 'bg-slate-900/95 border-white/15 text-slate-100'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
