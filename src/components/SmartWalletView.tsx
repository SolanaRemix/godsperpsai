import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Copy,
  History,
  KeyRound,
  Lock,
  PauseCircle,
  PlayCircle,
  Power,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { api, fmtDateTime, fmtUsd } from '../lib/api';
import { encodeQrMatrix } from '../lib/qr';
import {
  AssetSymbol,
  CollateralValidationResult,
  DashboardState,
  DirectionMode,
  NetworkMode,
  SupportedCollateralSymbol,
  TradeSide,
  UserWalletDashboard,
  WalletProviderHealth,
  WithdrawalPreview,
} from '../types';

type WalletSubTab = 'overview' | 'security' | 'history' | 'autopilot';
type HistoryFilter = 'deposits' | 'withdrawals' | 'fees' | 'profits' | 'transactions' | 'audit';

interface SmartWalletViewProps {
  state: DashboardState;
  onState: (next: DashboardState) => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'warn') => void;
  onOpenAuth: () => void;
}

function DepositQrSvg({ value, size = 168 }: { value: string; size?: number }) {
  const matrix = useMemo(() => encodeQrMatrix(value), [value]);
  const n = matrix.length;
  const quiet = 2;
  const viewSize = n + quiet * 2;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      role="img"
      aria-label={`Solana deposit QR code for ${value}`}
      className="rounded-xl bg-white p-2 shadow-lg"
    >
      <rect width={viewSize} height={viewSize} fill="#ffffff" />
      {matrix.map((row, r) =>
        row.map((dark, c) =>
          dark ? (
            <rect
              key={`${r}-${c}`}
              x={c + quiet}
              y={r + quiet}
              width={1}
              height={1}
              fill="#090d14"
            />
          ) : null
        )
      )}
    </svg>
  );
}

export function SmartWalletView({
  state,
  onState,
  onNotify,
  onOpenAuth,
}: SmartWalletViewProps) {
  const [subTab, setSubTab] = useState<WalletSubTab>('overview');
  const [selectedNet, setSelectedNet] = useState<NetworkMode>(state.activeNetwork);
  const [dashboard, setDashboard] = useState<UserWalletDashboard | null>(null);
  const [providerOnly, setProviderOnly] = useState<WalletProviderHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);

  // Deposit verification form
  const [depAsset, setDepAsset] = useState<SupportedCollateralSymbol>('USDC');
  const [depTxSig, setDepTxSig] = useState('');
  const [depPaperAmount, setDepPaperAmount] = useState('500');

  // Send / Withdrawal 2-step preview -> re-authenticated confirmation
  const [wdAsset, setWdAsset] = useState<SupportedCollateralSymbol>('SOL');
  const [wdRecipient, setWdRecipient] = useState('');
  const [wdAmount, setWdAmount] = useState('');
  const [wdPreview, setWdPreview] = useState<WithdrawalPreview | null>(null);
  const [wdPassword, setWdPassword] = useState('');
  const [wdConfirmPhrase, setWdConfirmPhrase] = useState('');
  const [wdConfirmChecked, setWdConfirmChecked] = useState(false);

  // Delegated session & security controls
  const [sessionTtlMin, setSessionTtlMin] = useState('240');
  const [gasReserveInput, setGasReserveInput] = useState('0.05');
  const [allocationInput, setAllocationInput] = useState('0');
  const [recoveryPassword, setRecoveryPassword] = useState('');
  const [recoveryPassphrase, setRecoveryPassphrase] = useState('');
  const [recoveryReason, setRecoveryReason] = useState('Authenticated encrypted recovery backup');
  const [recoveryBundleJson, setRecoveryBundleJson] = useState('');
  const [restoreBundleJson, setRestoreBundleJson] = useState('');

  // Collateral validator
  const [colAsset, setColAsset] = useState<AssetSymbol>('SOL');
  const [colSide, setColSide] = useState<TradeSide>('LONG');
  const [colAmountUsd, setColAmountUsd] = useState('250');
  const [colResult, setColResult] = useState<CollateralValidationResult | null>(null);

  // History filter
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('deposits');

  const loadWallet = useCallback(async () => {
    setLoading(true);
    try {
      const prov = await api.getWalletProviderStatus();
      setProviderOnly(prov.provider);
      if (!state.auth.authenticated) {
        setDashboard(null);
        return;
      }
      const data = await api.getMyWallet(selectedNet);
      setDashboard(data);
      if (data.wallet) {
        setGasReserveInput(String(data.wallet.minSolGasReserve));
        setAllocationInput(String(data.wallet.allocatedTradingCapitalUsd ?? 0));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load Smart Wallet.';
      if (!msg.toLowerCase().includes('authentication required')) {
        onNotify(msg, 'error');
      }
    } finally {
      setLoading(false);
    }
  }, [onNotify, selectedNet, state.auth.authenticated]);

  useEffect(() => {
    setSelectedNet(state.activeNetwork);
  }, [state.activeNetwork]);

  useEffect(() => {
    void loadWallet();
  }, [loadWallet]);

  // Automated on-chain balance & history refresh every 30s when viewing live DEVNET/MAINNET wallets
  useEffect(() => {
    if (!state.auth.authenticated || selectedNet === 'PAPER') return;
    const timer = window.setInterval(() => {
      void api.getMyWallet(selectedNet).then((res) => {
        setDashboard(res);
      }).catch(() => {});
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [selectedNet, state.auth.authenticated]);

  async function handleCreateWallet() {
    setBusy(true);
    try {
      const res = await api.createSmartWallet(selectedNet);
      setDashboard(res.dashboard);
      onNotify(`Isolated ${selectedNet} Smart Wallet provisioned.`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Wallet creation blocked.', 'warn');
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyAddress(addr: string) {
    try {
      await navigator.clipboard.writeText(addr);
      onNotify('Wallet deposit address copied to clipboard.', 'info');
    } catch {
      onNotify('Unable to copy address automatically — copy it manually.', 'warn');
    }
  }

  async function handleSyncBalances() {
    setBusy(true);
    try {
      const res = await api.syncSmartWalletBalances(selectedNet);
      setDashboard(res.dashboard);
      onNotify(`Synchronized ${selectedNet} balances from Solana RPC.`, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Balance sync failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyDeposit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const txSig =
        depTxSig.trim() ||
        (selectedNet === 'PAPER'
          ? `paper-dep-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
          : '');
      const res = await api.verifyWalletDeposit({
        network: selectedNet,
        txSignature: txSig,
        asset: depAsset,
        paperSimulatedAmount: selectedNet === 'PAPER' ? Number(depPaperAmount) : undefined,
      });
      setDashboard(res.dashboard);
      setDepTxSig('');
      onNotify(
        selectedNet === 'PAPER'
          ? `Credited simulated PAPER deposit (${depPaperAmount} ${depAsset}).`
          : `Finalized on-chain ${depAsset} deposit verified and credited.`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Deposit verification failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewWithdrawal(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.previewWalletWithdrawal({
        network: selectedNet,
        recipientAddress: wdRecipient.trim(),
        asset: wdAsset,
        amount: Number(wdAmount),
      });
      setWdPreview(res.preview);
      setWdPassword('');
      setWdConfirmPhrase('');
      setWdConfirmChecked(false);
      onNotify(
        res.preview.authMethod === 'FIREBASE_REAUTH'
          ? 'Transfer preview ready. Type SEND to authorize from your verified session.'
          : 'Transfer preview ready. Review and confirm with your password.',
        'info'
      );
    } catch (err) {
      setWdPreview(null);
      onNotify(err instanceof Error ? err.message : 'Transfer preview rejected.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleExecuteWithdrawal() {
    if (!wdPreview) return;
    setBusy(true);
    try {
      const idemKey = `send-${selectedNet.toLowerCase()}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
      const isSso = wdPreview.authMethod === 'FIREBASE_REAUTH';
      const res = await api.executeWalletWithdrawal({
        network: selectedNet,
        recipientAddress: wdPreview.recipientAddress,
        asset: wdPreview.asset,
        amount: wdPreview.amount,
        password: isSso ? undefined : wdPassword,
        confirmPhrase: isSso ? wdConfirmPhrase.trim().toUpperCase() : undefined,
        confirmWithdrawal: wdConfirmChecked,
        idempotencyKey: idemKey,
      });
      setDashboard(res.dashboard);
      const sentSig = res.withdrawal?.txSignature;
      setWdPreview(null);
      setWdPassword('');
      setWdConfirmPhrase('');
      setWdAmount('');
      onNotify(
        sentSig && !sentSig.startsWith('paper-')
          ? `Sent ${wdPreview.amount} ${wdPreview.asset} on ${selectedNet} (${sentSig.slice(0, 8)}…).`
          : `Sent ${wdPreview.amount} ${wdPreview.asset} on ${selectedNet}.`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Transfer execution blocked.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleGrantSession() {
    setBusy(true);
    try {
      const res = await api.createWalletSession({
        network: selectedNet,
        ttlMinutes: Number(sessionTtlMin) || 240,
      });
      setDashboard(res.dashboard);
      onNotify('Delegated Autopilot trading session authorized.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to grant delegated session.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeSession() {
    setBusy(true);
    try {
      const res = await api.revokeWalletSession({
        network: selectedNet,
        reason: 'User revoked delegated Autopilot session from Smart Wallet Security tab.',
      });
      setDashboard(res.dashboard);
      onNotify(`Revoked ${res.revokedCount} delegated session(s) and paused Autopilot.`, 'warn');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to revoke session.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateSettings(patch: {
    minSolGasReserve?: number;
    autoReinvestProfits?: boolean;
    autopilotEnabled?: boolean;
    directionMode?: DirectionMode;
    targetNotionalUsd?: number;
    maxLeverage?: number;
  }) {
    setBusy(true);
    try {
      const res = await api.updateWalletSettings({ network: selectedNet, ...patch });
      setDashboard(res.dashboard);
      onNotify('Smart Wallet policy settings updated.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Settings update rejected.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleValidateCollateral(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.validateWalletCollateral({
        network: selectedNet,
        asset: colAsset,
        side: colSide,
        requiredCollateralUsd: Number(colAmountUsd) || 100,
        maxSlippageBps: 20,
      });
      setColResult(res.validation);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Collateral validation failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAllocation(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.updateWalletAllocation({
        network: selectedNet,
        allocatedTradingCapitalUsd: Number(allocationInput) || 0,
      });
      setDashboard(res.dashboard);
      onNotify(
        `Updated explicit Autopilot capital allocation to ${fmtUsd(res.allocatedTradingCapitalUsd)}.`,
        'info'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to update capital allocation.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleInitiateRecovery(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.initiateWalletRecovery({
        network: selectedNet,
        password: recoveryPassword || undefined,
        recoveryPassphrase: recoveryPassphrase || undefined,
        reason: recoveryReason.trim() || 'Authenticated vault recovery backup',
      });
      setDashboard(res.dashboard);
      if (res.bundle) {
        setRecoveryBundleJson(JSON.stringify(res.bundle, null, 2));
        setRestoreBundleJson(JSON.stringify(res.bundle, null, 2));
      }
      setRecoveryPassword('');
      onNotify(
        selectedNet === 'PAPER'
          ? 'PAPER simulated wallet recovery verified and active sessions frozen.'
          : 'Encrypted AES-256-GCM recovery bundle created (zero plaintext keys exposed) and active sessions frozen.',
        'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Recovery backup blocked.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleRestoreRecoveryBundle(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const parsedBundle = JSON.parse(restoreBundleJson);
      const res = await api.restoreWalletRecoveryBackup({
        network: selectedNet,
        password: recoveryPassword,
        recoveryPassphrase,
        bundle: parsedBundle,
      });
      setDashboard(res.dashboard);
      setRecoveryPassword('');
      onNotify('Wallet keys verified and restored into the native AES-256-GCM vault.', 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Recovery restoration failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleEmergencyStopAll() {
    setBusy(true);
    try {
      const res = await api.emergencyStopWallet({
        network: selectedNet,
        reason: 'User triggered Smart Wallet Emergency STOP ALL.',
      });
      setDashboard(res.dashboard);
      if (res.state) onState(res.state);
      onNotify(
        `Emergency STOP ALL executed. Revoked ${res.revokedSessions} delegated session(s) and halted Autopilot.`,
        'warn'
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Emergency stop failed.', 'error');
    } finally {
      setBusy(false);
    }
  }

  const provider = dashboard?.providerHealth ?? providerOnly;
  const wallet = dashboard?.wallet ?? null;
  const policy = dashboard?.policy ?? null;
  const summary = dashboard?.summary ?? null;
  const activeSession = dashboard?.activeSession ?? null;
  const gas = dashboard?.gasReserve ?? null;
  const openPositions = state.positions.filter((p) => p.status !== 'CLOSED' && p.mode === selectedNet);

  return (
    <div className="space-y-5">
      {/* Header Banner & Network Selector */}
      <section className="glass-panel-gold rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <Wallet className="w-5 h-5 text-amber-300" />
            <h2 className="font-display text-lg font-semibold text-white">
              Native Self-Hosted Solana Smart Wallet
            </h2>
            <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold uppercase tracking-wider bg-amber-500/15 text-amber-300 border border-amber-400/30">
              V1.4 · Native Vault
            </span>
            {provider && (
              <span
                className={`px-2 py-0.5 rounded-md text-[10px] font-semibold uppercase tracking-wider border ${
                  provider.configured
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                    : 'bg-white/5 text-slate-300 border-white/15'
                }`}
              >
                Vault: {provider.encryptionAlgorithm} v{provider.encryptionVersion} ({provider.status})
              </span>
            )}
          </div>
          <p className="text-xs text-slate-300 max-w-3xl">
            Every registered user owns an isolated native Solana Smart Wallet per network with separate Primary Custody and Restricted Trading Authority keypairs encrypted via <code className="text-[#14F195]">AES-256-GCM</code>.{' '}
            <strong className="text-[#f472b6]">Custodial Disclosure:</strong> server-decrypted hot-wallet signing for autonomous trading is custodial (never trustless self-custody). Delegated keys can only sign allowlisted Jupiter Perps instructions and cannot withdraw funds.{' '}
            {state.mainnetLock ? (
              <>Mainnet remains locked under <code className="text-[#f472b6]">MAINNET_EXECUTION_LOCK=true</code>.</>
            ) : (
              <>Mainnet is enabled with hard <span className="text-[#14F195] font-medium">5x leverage</span>, <span className="text-[#14F195] font-medium">$10,000 notional cap</span>, daily drawdown shield, and kill switch.</>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center rounded-xl bg-white/[0.04] border border-white/10 p-0.5">
            {(['PAPER', 'DEVNET', 'MAINNET'] as NetworkMode[]).map((net) => (
              <button
                key={net}
                type="button"
                onClick={() => setSelectedNet(net)}
                className={`min-h-[34px] px-3 rounded-lg text-[11px] font-semibold cursor-pointer transition-colors ${
                  selectedNet === net
                    ? net === 'MAINNET'
                      ? 'bg-[#14F195] text-[#06060d] shadow-[0_0_12px_rgba(20,241,149,0.35)]'
                      : net === 'DEVNET'
                      ? 'bg-[#9945FF] text-white shadow-[0_0_12px_rgba(153,69,255,0.4)]'
                      : 'bg-gradient-to-r from-[#9945FF]/35 via-[#F43F9E]/30 to-[#14F195]/25 text-white border border-[#c084fc]/35'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {net}
              </button>
            ))}
          </div>
          {selectedNet !== 'PAPER' && (
            <span
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-[#14F195]/10 border border-[#14F195]/30 text-[10px] font-semibold text-[#14F195]"
              title="On-chain balances auto-sync via backend worker and refresh every 30s"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-[#14F195] animate-pulse" />
              Auto-Sync Live
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadWallet()}
            disabled={loading}
            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] border border-white/15 text-xs font-medium text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </section>

      {/* Authentication Gate */}
      {!state.auth.authenticated ? (
        <section className="glass-panel rounded-2xl p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/30 mx-auto flex items-center justify-center">
            <KeyRound className="w-6 h-6 text-amber-300" />
          </div>
          <div className="space-y-1.5 max-w-md mx-auto">
            <h3 className="text-base font-semibold text-white">
              Sign in to access your isolated Smart Wallet
            </h3>
            <p className="text-xs text-slate-400">
              Smart Wallets are strictly tenant-isolated per authenticated user ID. Sign in with your account to provision your wallet, view deposit QR codes, manage delegated Autopilot permissions, or withdraw funds.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenAuth}
            className="min-h-[42px] px-5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-xs font-semibold text-amber-200 cursor-pointer"
          >
            {state.auth.setupRequired ? 'Claim Owner Account' : 'Sign In'}
          </button>
        </section>
      ) : (
        <>
          {/* Sub-Navigation */}
          <div className="flex items-center gap-2 overflow-x-auto pb-1">
            {(
              [
                { id: 'overview', label: 'Wallet Overview', icon: Wallet },
                { id: 'security', label: 'Wallet Security', icon: ShieldCheck },
                { id: 'history', label: 'Wallet History', icon: History },
                { id: 'autopilot', label: 'Autopilot', icon: Sparkles },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = subTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSubTab(tab.id)}
                  className={`min-h-[40px] inline-flex items-center gap-2 px-4 rounded-xl text-xs font-semibold whitespace-nowrap cursor-pointer border transition-colors ${
                    active
                      ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
                      : 'bg-white/[0.03] text-slate-400 hover:text-white border-white/10'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* Empty State — Provision Wallet for Selected Network */}
          {!wallet && !loading ? (
            <section className="glass-panel rounded-2xl p-8 text-center space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/30 mx-auto flex items-center justify-center">
                <Wallet className="w-6 h-6 text-amber-300" />
              </div>
              <div className="space-y-1.5 max-w-lg mx-auto">
                <h3 className="text-base font-semibold text-white">
                  No {selectedNet} Smart Wallet provisioned yet
                </h3>
                <p className="text-xs text-slate-400">
                  {selectedNet === 'PAPER'
                    ? 'Create an isolated PAPER simulated Smart Wallet (starts with simulated 2.0 SOL gas reserve and $10,000 USDC). Works without WALLET_MASTER_KEY; zero private keys are generated.'
                    : provider?.configured
                    ? `Provision your isolated native ${selectedNet} Smart Wallet (separate Primary Custody & Restricted Trading Authority Ed25519 keypairs encrypted with AES-256-GCM v${provider.encryptionVersion}).`
                    : `WALLET_MASTER_KEY is not configured in the server environment. DEVNET/MAINNET wallet creation fails closed with zero silent key generation and zero plaintext fallback. Switch to PAPER for simulated testing or configure a 32-byte WALLET_MASTER_KEY.`}
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCreateWallet()}
                className="min-h-[42px] px-5 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-50 border border-amber-400/40 text-xs font-semibold text-amber-200 cursor-pointer"
              >
                {busy ? 'Provisioning...' : `Create ${selectedNet} Smart Wallet`}
              </button>
            </section>
          ) : dashboard && wallet && summary && policy ? (
            <>
              {/* ========== TAB 1: WALLET OVERVIEW ========== */}
              {subTab === 'overview' && (
                <div className="space-y-5">
                  {/* Wallet Address + Actions */}
                  <div className="glass-panel rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                          {wallet.network} Primary Custody Deposit Address
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                            wallet.simulated
                              ? 'bg-amber-500/15 text-amber-300 border-amber-400/30'
                              : 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                          }`}
                        >
                          {wallet.simulated
                            ? 'PAPER SIMULATED'
                            : `NATIVE AES-256-GCM v${wallet.encryptionVersion}`}
                        </span>
                        <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-white/5 text-slate-300 border border-white/10">
                          Owner: {wallet.username}
                        </span>
                      </div>
                      <p className="font-mono text-xs sm:text-sm text-white break-all">
                        {wallet.publicKey}
                      </p>
                      <p className="text-[11px] text-slate-400 break-all">
                        Restricted Trading Authority:{' '}
                        <span className="font-mono text-sky-300">{wallet.tradingAuthorityPublicKey}</span>
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Wallet ID: <span className="font-mono text-slate-300">{wallet.id}</span> · Allocated Autopilot Capital:{' '}
                        <span className="font-mono text-emerald-300">{fmtUsd(summary.allocatedTradingCapitalUsd)}</span>
                      </p>
                    </div>
                    <div className="flex items-center gap-3 flex-wrap shrink-0">
                      <button
                        type="button"
                        onClick={() => setQrOpen(true)}
                        title="Click to enlarge scannable Solana deposit QR code"
                        className="rounded-xl p-1 bg-white/95 hover:scale-[1.03] transition-transform cursor-pointer shrink-0"
                      >
                        <DepositQrSvg value={wallet.publicKey} size={76} />
                      </button>
                      <div className="flex flex-col sm:flex-row lg:flex-col gap-2">
                        <button
                          type="button"
                          onClick={() => void handleCopyAddress(wallet.publicKey)}
                          className="min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] border border-white/15 text-xs font-medium text-white cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5 text-amber-300" />
                          Copy Address
                        </button>
                        <button
                          type="button"
                          onClick={() => setQrOpen(true)}
                          className="min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer"
                        >
                          <QrCode className="w-3.5 h-3.5" />
                          Enlarge QR
                        </button>
                        {wallet.network !== 'PAPER' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleSyncBalances()}
                            className="min-h-[36px] inline-flex items-center justify-center gap-1.5 px-3.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/35 text-xs font-semibold text-sky-200 cursor-pointer"
                          >
                            <RefreshCw className="w-3.5 h-3.5" />
                            Sync On-Chain
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Balance & PnL KPI Grid */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
                    <div className="glass-panel rounded-2xl p-4 space-y-1">
                      <span className="text-[11px] text-slate-400">SOL Balance (Gas + Long)</span>
                      <p className="font-mono text-xl font-semibold text-white tabular-nums">
                        {summary.solBalance.toFixed(4)} <span className="text-xs text-amber-300">SOL</span>
                      </p>
                      <span className="text-[11px] text-slate-400">
                        Gas Reserve Floor: {wallet.minSolGasReserve.toFixed(3)} SOL
                      </span>
                    </div>
                    <div className="glass-panel rounded-2xl p-4 space-y-1">
                      <span className="text-[11px] text-slate-400">USDC / Stable Collateral</span>
                      <p className="font-mono text-xl font-semibold text-white tabular-nums">
                        {fmtUsd(summary.usdcBalance + summary.usdtBalance)}
                      </p>
                      <span className="text-[11px] text-slate-400">
                        USDC {summary.usdcBalance.toFixed(2)} · USDT {summary.usdtBalance.toFixed(2)}
                      </span>
                    </div>
                    <div className="glass-panel-emerald rounded-2xl p-4 space-y-1">
                      <span className="text-[11px] text-slate-400">Available Trading Capital</span>
                      <p className="font-mono text-xl font-semibold text-emerald-300 tabular-nums">
                        {fmtUsd(summary.availableTradingCapitalUsd)}
                      </p>
                      <span className="text-[11px] text-slate-400">
                        Locked: {fmtUsd(summary.lockedCollateralUsd)} · WBTC {summary.wbtcBalance} · WETH {summary.wethBalance}
                      </span>
                    </div>
                    <div className="glass-panel rounded-2xl p-4 space-y-1">
                      <span className="text-[11px] text-slate-400">Net Profit (Realized + Unrealized)</span>
                      <p
                        className={`font-mono text-xl font-semibold tabular-nums ${
                          summary.netProfitUsd >= 0 ? 'text-emerald-300' : 'text-red-300'
                        }`}
                      >
                        {fmtUsd(summary.netProfitUsd)}
                      </p>
                      <span className="text-[11px] text-slate-400">
                        Realized {fmtUsd(summary.realizedProfitUsd)} · Fees {fmtUsd(summary.tradingFeesUsd + summary.networkFeesUsd)} · Platform Fee $0.00
                      </span>
                    </div>
                  </div>

                  {/* SOL Gas Reserve Health Strip */}
                  {gas && (
                    <div
                      className={`rounded-2xl p-4 border flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
                        gas.sufficient
                          ? 'bg-emerald-500/[0.06] border-emerald-400/25'
                          : 'bg-red-500/[0.08] border-red-400/35'
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        {gas.sufficient ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                        )}
                        <div className="text-xs space-y-0.5">
                          <p className="font-semibold text-white">
                            SOL Gas Reserve: {gas.sufficient ? 'HEALTHY' : 'LOW — TOP UP SOL REQUIRED'}
                          </p>
                          <p className="text-slate-300">
                            {gas.reason ??
                              `Available ${gas.availableSol.toFixed(4)} SOL · Est. tx + priority fee ${gas.totalRequiredGasSol.toFixed(6)} SOL · Post-tx balance ${gas.remainingSolAfterTx.toFixed(4)} SOL (reserve floor ${gas.minSolGasReserve.toFixed(3)} SOL). Zero undisclosed platform fees.`}
                          </p>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Deposit Verification + 2-Step Withdraw Grid */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    {/* Verify On-Chain Deposit */}
                    <form onSubmit={handleVerifyDeposit} className="glass-panel rounded-2xl p-5 space-y-4">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <ArrowDownLeft className="w-4 h-4 text-emerald-400" />
                          <h3 className="text-sm font-semibold text-white">
                            {wallet.network === 'PAPER' ? 'Simulated Paper Deposit' : 'Verify Finalized On-Chain Deposit'}
                          </h3>
                        </div>
                        <span className="text-[10px] font-semibold uppercase text-slate-400">
                          Duplicate-Protected
                        </span>
                      </div>
                      <p className="text-xs text-slate-400">
                        {wallet.network === 'PAPER'
                          ? 'Credit simulated SOL/USDC/USDT/WBTC/WETH collateral for PAPER testing.'
                          : 'Send SOL or verified SPL tokens to your deposit address above, then submit the finalized transaction signature for Solana RPC verification.'}
                      </p>
                      <div className="grid grid-cols-2 gap-3">
                        <label className="space-y-1 text-xs">
                          <span className="text-slate-400">Verified Asset</span>
                          <select
                            value={depAsset}
                            onChange={(e) => setDepAsset(e.target.value as SupportedCollateralSymbol)}
                            className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                          >
                            <option value="USDC">USDC</option>
                            <option value="SOL">SOL</option>
                            <option value="USDT">USDT</option>
                            <option value="WBTC">WBTC</option>
                            <option value="WETH">WETH</option>
                          </select>
                        </label>
                        {wallet.network === 'PAPER' ? (
                          <label className="space-y-1 text-xs">
                            <span className="text-slate-400">Simulated Amount</span>
                            <input
                              type="number"
                              step="any"
                              min="0.05"
                              value={depPaperAmount}
                              onChange={(e) => setDepPaperAmount(e.target.value)}
                              className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                            />
                          </label>
                        ) : (
                          <div className="space-y-1 text-xs">
                            <span className="text-slate-400">Confirmation Requirement</span>
                            <div className="min-h-[38px] rounded-xl bg-white/[0.03] border border-white/10 px-3 flex items-center text-[11px] text-emerald-300">
                              Solana Finalized Only
                            </div>
                          </div>
                        )}
                      </div>
                      <label className="block space-y-1 text-xs">
                        <span className="text-slate-400">
                          {wallet.network === 'PAPER' ? 'Reference Signature (optional auto)' : 'Solana Transaction Signature'}
                        </span>
                        <input
                          type="text"
                          value={depTxSig}
                          onChange={(e) => setDepTxSig(e.target.value)}
                          placeholder={wallet.network === 'PAPER' ? 'Auto-generated if left blank' : 'Paste finalized Solana tx signature'}
                          required={wallet.network !== 'PAPER'}
                          className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={busy}
                        className="w-full min-h-[40px] rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-50 border border-emerald-400/35 text-xs font-semibold text-emerald-200 cursor-pointer"
                      >
                        {busy ? 'Verifying...' : wallet.network === 'PAPER' ? 'Credit Paper Deposit' : 'Verify & Credit Deposit'}
                      </button>
                    </form>

                    {/* Send SOL & Tokens (2-Step Re-Authenticated On-Chain Transfer) */}
                    <div className="glass-panel rounded-2xl p-5 space-y-4">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <ArrowUpRight className="w-4 h-4 text-[#14F195]" />
                          <h3 className="text-sm font-semibold text-white">Send SOL &amp; Tokens</h3>
                        </div>
                        <span className="text-[10px] font-semibold uppercase text-[#c084fc]">
                          {state.auth.user?.source === 'FIREBASE' ? 'Verified SSO + SEND' : 'Password Re-Auth'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-400">
                        Send SOL, USDC, USDT, WBTC, or WETH directly from your {wallet.network} Smart Wallet. Preview checks recipient address, genesis hash, SPL token account rent, locked collateral, and SOL gas reserve.
                      </p>

                      <form onSubmit={handlePreviewWithdrawal} className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
                          <label className="space-y-1 text-xs">
                            <span className="text-slate-400">Asset</span>
                            <select
                              value={wdAsset}
                              onChange={(e) => {
                                setWdAsset(e.target.value as SupportedCollateralSymbol);
                                setWdPreview(null);
                              }}
                              className="w-full min-h-[38px] rounded-xl bg-[#0d0c1d] border border-white/15 px-3 text-xs text-white"
                            >
                              <option value="SOL">SOL (Max {summary.withdrawableByAsset.SOL})</option>
                              <option value="USDC">USDC (Max {summary.withdrawableByAsset.USDC})</option>
                              <option value="USDT">USDT (Max {summary.withdrawableByAsset.USDT})</option>
                              <option value="WBTC">WBTC (Max {summary.withdrawableByAsset.WBTC})</option>
                              <option value="WETH">WETH (Max {summary.withdrawableByAsset.WETH})</option>
                            </select>
                          </label>
                          <label className="space-y-1 text-xs">
                            <div className="flex items-center justify-between">
                              <span className="text-slate-400">Amount</span>
                              <button
                                type="button"
                                onClick={() => {
                                  const max = summary.withdrawableByAsset[wdAsset] ?? 0;
                                  setWdAmount(max > 0 ? String(max) : '');
                                  setWdPreview(null);
                                }}
                                className="text-[10px] font-semibold text-[#14F195] hover:underline cursor-pointer"
                              >
                                MAX
                              </button>
                            </div>
                            <input
                              type="number"
                              step="any"
                              min="0.000001"
                              required
                              value={wdAmount}
                              onChange={(e) => {
                                setWdAmount(e.target.value);
                                setWdPreview(null);
                              }}
                              placeholder="0.00"
                              className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                            />
                          </label>
                        </div>
                        <label className="block space-y-1 text-xs">
                          <span className="text-slate-400">Recipient Solana Address</span>
                          <input
                            type="text"
                            required
                            value={wdRecipient}
                            onChange={(e) => {
                              setWdRecipient(e.target.value);
                              setWdPreview(null);
                            }}
                            placeholder="Destination Solana base58 public key"
                            className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                          />
                        </label>
                        <button
                          type="submit"
                          disabled={busy}
                          className="w-full min-h-[40px] rounded-xl bg-gradient-to-r from-[#9945FF]/30 via-[#F43F9E]/25 to-[#14F195]/25 hover:from-[#9945FF]/40 hover:to-[#14F195]/35 border border-[#c084fc]/35 text-xs font-semibold text-white cursor-pointer"
                        >
                          Step 1: Preview {wdAsset} Transfer
                        </button>
                      </form>

                      {wdPreview && (
                        <div className="rounded-xl bg-[#9945FF]/[0.09] border border-[#9945FF]/35 p-3.5 space-y-3">
                          <div className="text-xs space-y-1">
                            <p className="font-semibold text-[#14F195]">Transfer Review Preview</p>
                            <p className="text-slate-300 font-mono text-[11px] break-all">
                              To: {wdPreview.recipientAddress}
                            </p>
                            <p className="text-slate-300">
                              Amount: <strong className="text-white">{wdPreview.amount} {wdPreview.asset}</strong> · Est. Fee: {wdPreview.estimatedNetworkFeeSol} SOL · Reserve Left: {wdPreview.solGasReserveRemaining.toFixed(4)} SOL
                            </p>
                            {wdPreview.requiresRecipientAtaCreation && (wdPreview.ataRentSol ?? 0) > 0 && (
                              <p className="text-[#c084fc] text-[11px]">
                                Includes up to {wdPreview.ataRentSol} SOL rent buffer if recipient needs a new {wdPreview.asset} token account (refunded automatically if it already exists).
                              </p>
                            )}
                            {wdPreview.mainnetLocked && (
                              <p className="text-red-300 font-medium">
                                Blocked by MAINNET_EXECUTION_LOCK=true.
                              </p>
                            )}
                          </div>
                          {wdPreview.authMethod === 'FIREBASE_REAUTH' ? (
                            <input
                              type="text"
                              value={wdConfirmPhrase}
                              onChange={(e) => setWdConfirmPhrase(e.target.value)}
                              placeholder="Type SEND to confirm transfer"
                              className="w-full min-h-[38px] rounded-xl bg-black/40 border border-white/15 px-3 text-xs text-white font-mono uppercase"
                            />
                          ) : (
                            <input
                              type="password"
                              value={wdPassword}
                              onChange={(e) => setWdPassword(e.target.value)}
                              placeholder="Re-enter your account password to authorize"
                              className="w-full min-h-[38px] rounded-xl bg-black/40 border border-white/15 px-3 text-xs text-white"
                            />
                          )}
                          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={wdConfirmChecked}
                              onChange={(e) => setWdConfirmChecked(e.target.checked)}
                            />
                            I verified the recipient address and network ({wdPreview.network}).
                          </label>
                          <button
                            type="button"
                            disabled={
                              busy ||
                              !wdConfirmChecked ||
                              wdPreview.mainnetLocked ||
                              (wdPreview.authMethod === 'FIREBASE_REAUTH'
                                ? wdConfirmPhrase.trim().toUpperCase() !== 'SEND'
                                : !wdPassword)
                            }
                            onClick={() => void handleExecuteWithdrawal()}
                            className="w-full min-h-[40px] rounded-xl bg-[#14F195] hover:bg-[#10d986] disabled:opacity-40 text-xs font-semibold text-[#06060d] cursor-pointer"
                          >
                            Step 2: Sign &amp; Send {wdPreview.amount} {wdPreview.asset}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* ========== TAB 2: WALLET SECURITY ========== */}
              {subTab === 'security' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    {/* Delegated Session Control */}
                    <div className="glass-panel rounded-2xl p-5 space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-white">Delegated AI Trading Session</h3>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                            activeSession
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30'
                              : 'bg-white/5 text-slate-400 border-white/15'
                          }`}
                        >
                          {activeSession ? 'ACTIVE SESSION' : 'NO ACTIVE SESSION'}
                        </span>
                      </div>

                      {activeSession ? (
                        <div className="rounded-xl bg-white/[0.03] border border-white/10 p-3.5 text-xs space-y-1.5">
                          <div className="flex justify-between">
                            <span className="text-slate-400">Session ID</span>
                            <span className="font-mono text-white">{activeSession.id}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Expires At</span>
                            <span className="font-mono text-amber-300">{fmtDateTime(activeSession.expiresAt)}</span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Daily Tx Usage</span>
                            <span className="font-mono text-white">
                              {activeSession.txCountUsed} / {policy.dailyTxLimit}
                            </span>
                          </div>
                          <div className="flex justify-between">
                            <span className="text-slate-400">Daily Notional Used</span>
                            <span className="font-mono text-white">
                              {fmtUsd(activeSession.notionalUsedUsd)} / {fmtUsd(policy.dailyNotionalLimitUsd)}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400">
                          No delegated trading session is currently active. AI Autopilot cannot sign trades until you explicitly grant a time-bounded session.
                        </p>
                      )}

                      <div className="flex items-center gap-2.5 flex-wrap">
                        <select
                          value={sessionTtlMin}
                          onChange={(e) => setSessionTtlMin(e.target.value)}
                          className="min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                        >
                          <option value="60">1 Hour TTL</option>
                          <option value="240">4 Hours TTL</option>
                          <option value="720">12 Hours TTL</option>
                          <option value="1440">24 Hours TTL (Max)</option>
                        </select>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleGrantSession()}
                          className="min-h-[38px] px-4 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-xs font-semibold text-emerald-200 cursor-pointer"
                        >
                          Grant Delegated Session
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRevokeSession()}
                          className="min-h-[38px] px-4 rounded-xl bg-red-500/15 hover:bg-red-500/25 border border-red-400/35 text-xs font-semibold text-red-200 cursor-pointer"
                        >
                          Revoke Autopilot
                        </button>
                      </div>
                    </div>

                    {/* Allowed vs Prohibited Policy Matrix */}
                    <div className="glass-panel rounded-2xl p-5 space-y-3">
                      <h3 className="text-sm font-semibold text-white">Signing Policy Boundaries</h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="rounded-xl bg-emerald-500/[0.06] border border-emerald-400/20 p-3 space-y-1.5">
                          <p className="font-semibold text-emerald-300">Allowed (Jupiter Perps Only)</p>
                          <ul className="space-y-1 text-slate-300">
                            {policy.allowedActions.map((a) => (
                              <li key={a} className="font-mono text-[11px]">✓ {a}</li>
                            ))}
                          </ul>
                        </div>
                        <div className="rounded-xl bg-red-500/[0.06] border border-red-400/20 p-3 space-y-1.5">
                          <p className="font-semibold text-red-300">Strictly Prohibited for AI</p>
                          <ul className="space-y-1 text-slate-300">
                            {policy.prohibitedActions.map((a) => (
                              <li key={a} className="font-mono text-[11px]">✕ {a}</li>
                            ))}
                          </ul>
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-400">
                        Hard ceilings enforced on every signature: max <strong>{policy.maxLeverage}x</strong> leverage · max <strong>{fmtUsd(policy.maxNotionalUsd, 0)}</strong> notional ceiling · <strong>{policy.riskPerTradePct}%</strong> risk/trade · <strong>{policy.maxAggregateOpenRiskPct}%</strong> aggregate open risk.
                      </p>
                      <div className="rounded-xl bg-amber-500/[0.07] border border-amber-400/25 p-3 text-[11px] text-amber-100/90 leading-relaxed">
                        <strong>Honest Custodial Disclosure:</strong> Because autonomous server-side signing requires decrypting the encrypted wallet vault inside the backend runtime, this deployment operates as a <strong>custodial encrypted hot-wallet architecture</strong> — not trustless hardware self-custody. Primary custody keys and restricted trading keys are isolated and audited, and you can export an encrypted passphrase recovery bundle below.
                      </div>
                    </div>
                  </div>

                  {/* Gas Reserve Floor & Wallet Recovery */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    <div className="glass-panel rounded-2xl p-5 space-y-3">
                      <h3 className="text-sm font-semibold text-white">SOL Gas Reserve Protection</h3>
                      <p className="text-xs text-slate-400">
                        Minimum SOL reserved exclusively for Solana transaction fees, priority fees, and rent. Autopilot and withdrawals cannot spend below this floor.
                      </p>
                      <div className="flex items-center gap-2.5">
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          max="10"
                          value={gasReserveInput}
                          onChange={(e) => setGasReserveInput(e.target.value)}
                          className="w-32 min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                        />
                        <span className="text-xs text-slate-400">SOL</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateSettings({ minSolGasReserve: Number(gasReserveInput) || 0.05 })
                          }
                          className="min-h-[38px] px-4 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer"
                        >
                          Save Reserve Floor
                        </button>
                      </div>
                    </div>

                    <div className="glass-panel rounded-2xl p-5 space-y-3">
                      <div className="flex items-center gap-2">
                        <ShieldAlert className="w-4 h-4 text-amber-300" />
                        <h3 className="text-sm font-semibold text-white">
                          Authenticated Encrypted Vault Recovery
                        </h3>
                      </div>
                      <p className="text-xs text-slate-400">
                        Create or restore an <code className="text-amber-300">AES-256-GCM + scrypt</code> encrypted recovery bundle protected by your account password and a 10+ character passphrase. Active delegated sessions freeze immediately; plaintext private keys are never displayed or exported.
                      </p>
                      <form onSubmit={handleInitiateRecovery} className="space-y-2.5">
                        {wallet.network !== 'PAPER' && (
                          <>
                            <input
                              type="password"
                              value={recoveryPassword}
                              onChange={(e) => setRecoveryPassword(e.target.value)}
                              placeholder="Account password (required for re-authentication)"
                              required
                              className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                            />
                            <input
                              type="password"
                              value={recoveryPassphrase}
                              onChange={(e) => setRecoveryPassphrase(e.target.value)}
                              placeholder="Recovery bundle passphrase (10+ characters)"
                              minLength={10}
                              required
                              className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                            />
                          </>
                        )}
                        <input
                          type="text"
                          value={recoveryReason}
                          onChange={(e) => setRecoveryReason(e.target.value)}
                          placeholder="Recovery audit reason"
                          className="w-full min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                        />
                        <button
                          type="submit"
                          disabled={busy}
                          className="min-h-[38px] px-4 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer"
                        >
                          {wallet.network === 'PAPER'
                            ? 'Verify PAPER Recovery Reset'
                            : 'Generate Encrypted Recovery Bundle'}
                        </button>
                      </form>

                      {recoveryBundleJson && (
                        <div className="space-y-1.5 pt-2 border-t border-white/10">
                          <span className="text-[11px] font-semibold text-emerald-300">
                            Encrypted Recovery Bundle (Ciphertext Only — Safe to Store Offline)
                          </span>
                          <textarea
                            readOnly
                            rows={4}
                            value={recoveryBundleJson}
                            className="w-full rounded-xl bg-black/40 border border-emerald-400/25 p-2.5 font-mono text-[10px] text-emerald-100"
                          />
                        </div>
                      )}

                      {wallet.network !== 'PAPER' && (
                        <form onSubmit={handleRestoreRecoveryBundle} className="space-y-2 pt-2 border-t border-white/10">
                          <span className="text-[11px] font-semibold text-slate-300 block">
                            Restore Wallet from Encrypted Recovery Bundle
                          </span>
                          <textarea
                            rows={3}
                            value={restoreBundleJson}
                            onChange={(e) => setRestoreBundleJson(e.target.value)}
                            placeholder='Paste GODS_PERPS_NATIVE_WALLET_RECOVERY_V1 JSON bundle...'
                            required
                            className="w-full rounded-xl bg-white/[0.05] border border-white/15 p-2.5 font-mono text-[10px] text-white"
                          />
                          <button
                            type="submit"
                            disabled={busy || !restoreBundleJson.trim()}
                            className="min-h-[36px] px-4 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/35 text-xs font-semibold text-sky-200 cursor-pointer disabled:opacity-50"
                          >
                            Verify &amp; Restore Into Native Vault
                          </button>
                        </form>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* ========== TAB 3: WALLET HISTORY ========== */}
              {subTab === 'history' && (
                <div className="glass-panel rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <h3 className="text-sm font-semibold text-white">
                      Tenant-Isolated Wallet Ledgers ({wallet.network})
                    </h3>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {(
                        [
                          { id: 'deposits', label: `Deposits (${dashboard.history.deposits.length})` },
                          { id: 'withdrawals', label: `Withdrawals (${dashboard.history.withdrawals.length})` },
                          { id: 'fees', label: `Fees (${dashboard.history.fees.length})` },
                          { id: 'profits', label: `Profits (${dashboard.history.profits.length})` },
                          { id: 'transactions', label: `Txs (${dashboard.history.transactions.length})` },
                          { id: 'audit', label: `Security Audit (${dashboard.history.auditEvents.length})` },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => setHistoryFilter(f.id)}
                          className={`min-h-[32px] px-3 rounded-lg text-[11px] font-medium cursor-pointer border ${
                            historyFilter === f.id
                              ? 'bg-amber-500/20 text-amber-200 border-amber-400/35'
                              : 'bg-white/[0.03] text-slate-400 border-white/10'
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="overflow-x-auto">
                    {historyFilter === 'deposits' && (
                      <table className="w-full text-left text-xs">
                        <thead className="text-[11px] text-slate-400 border-b border-white/10">
                          <tr>
                            <th className="py-2 pr-3">Time</th>
                            <th className="py-2 pr-3">Asset</th>
                            <th className="py-2 pr-3">Amount</th>
                            <th className="py-2 pr-3">USD Value</th>
                            <th className="py-2 pr-3">Confirmation</th>
                            <th className="py-2">Signature</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {dashboard.history.deposits.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-6 text-center text-slate-400">
                                No verified deposits recorded yet for this wallet.
                              </td>
                            </tr>
                          ) : (
                            dashboard.history.deposits.map((d) => (
                              <tr key={d.id}>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtDateTime(d.createdAt)}</td>
                                <td className="py-2.5 pr-3 font-semibold text-white">{d.asset}</td>
                                <td className="py-2.5 pr-3 font-mono text-emerald-300">+{d.amount}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-200">{fmtUsd(d.usdValueAtCredit)}</td>
                                <td className="py-2.5 pr-3 text-slate-300">{d.confirmationStatus}</td>
                                <td className="py-2.5 font-mono text-[11px] text-slate-400">
                                  {d.txSignature && !d.txSignature.startsWith('paper-') && /^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(d.txSignature) ? (
                                    <a
                                      href={`https://solscan.io/tx/${encodeURIComponent(d.txSignature)}${wallet.network === 'DEVNET' ? '?cluster=devnet' : ''}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-[#14F195] hover:underline"
                                    >
                                      {d.txSignature.slice(0, 14)}… ↗
                                    </a>
                                  ) : (
                                    `${d.txSignature.slice(0, 22)}...`
                                  )}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}

                    {historyFilter === 'withdrawals' && (
                      <table className="w-full text-left text-xs">
                        <thead className="text-[11px] text-slate-400 border-b border-white/10">
                          <tr>
                            <th className="py-2 pr-3">Time</th>
                            <th className="py-2 pr-3">Asset</th>
                            <th className="py-2 pr-3">Amount</th>
                            <th className="py-2 pr-3">Gas Fee (SOL)</th>
                            <th className="py-2 pr-3">Status</th>
                            <th className="py-2">Recipient / Tx</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {dashboard.history.withdrawals.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-6 text-center text-slate-400">
                                No sends or withdrawals recorded yet.
                              </td>
                            </tr>
                          ) : (
                            dashboard.history.withdrawals.map((w) => (
                              <tr key={w.id}>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtDateTime(w.createdAt)}</td>
                                <td className="py-2.5 pr-3 font-semibold text-white">{w.asset}</td>
                                <td className="py-2.5 pr-3 font-mono text-[#f472b6]">-{w.amount}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{w.estimatedNetworkFeeSol}</td>
                                <td className="py-2.5 pr-3 text-slate-200">{w.status}</td>
                                <td className="py-2.5 font-mono text-[11px] text-slate-400">
                                  <div>{w.recipientAddress.slice(0, 14)}…</div>
                                  {w.txSignature && !w.txSignature.startsWith('paper-') && /^[1-9A-HJ-NP-Za-km-z]{32,100}$/.test(w.txSignature) ? (
                                    <a
                                      href={`https://solscan.io/tx/${encodeURIComponent(w.txSignature)}${wallet.network === 'DEVNET' ? '?cluster=devnet' : ''}`}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="text-[#14F195] hover:underline"
                                    >
                                      {w.txSignature.slice(0, 12)}… ↗
                                    </a>
                                  ) : w.txSignature ? (
                                    <span className="text-slate-500">{w.txSignature.slice(0, 18)}…</span>
                                  ) : null}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}

                    {historyFilter === 'fees' && (
                      <table className="w-full text-left text-xs">
                        <thead className="text-[11px] text-slate-400 border-b border-white/10">
                          <tr>
                            <th className="py-2 pr-3">Time</th>
                            <th className="py-2 pr-3">Fee Type</th>
                            <th className="py-2 pr-3">Amount</th>
                            <th className="py-2 pr-3">USD</th>
                            <th className="py-2">Platform Fee</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {dashboard.history.fees.length === 0 ? (
                            <tr>
                              <td colSpan={5} className="py-6 text-center text-slate-400">
                                No fees incurred yet.
                              </td>
                            </tr>
                          ) : (
                            dashboard.history.fees.map((f) => (
                              <tr key={f.id}>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtDateTime(f.createdAt)}</td>
                                <td className="py-2.5 pr-3 text-white">{f.feeType}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-200">{f.amount} {f.asset}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtUsd(f.usdValue, 4)}</td>
                                <td className="py-2.5 font-mono text-emerald-300">$0.00</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}

                    {historyFilter === 'profits' && (
                      <table className="w-full text-left text-xs">
                        <thead className="text-[11px] text-slate-400 border-b border-white/10">
                          <tr>
                            <th className="py-2 pr-3">Time</th>
                            <th className="py-2 pr-3">Market</th>
                            <th className="py-2 pr-3">Gross PnL</th>
                            <th className="py-2 pr-3">Fees</th>
                            <th className="py-2 pr-3">Net Profit</th>
                            <th className="py-2">Reinvested</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {dashboard.history.profits.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-6 text-center text-slate-400">
                                No closed trade profits attributed to this wallet yet.
                              </td>
                            </tr>
                          ) : (
                            dashboard.history.profits.map((p) => (
                              <tr key={p.id}>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtDateTime(p.createdAt)}</td>
                                <td className="py-2.5 pr-3 text-white">{p.asset} {p.side}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-200">{fmtUsd(p.grossPnlUsd)}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-400">
                                  {fmtUsd(p.tradingFeesUsd + p.borrowFeesUsd + p.networkFeesUsd)}
                                </td>
                                <td className={`py-2.5 pr-3 font-mono ${p.netProfitUsd >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                                  {fmtUsd(p.netProfitUsd)}
                                </td>
                                <td className="py-2.5 text-slate-300">{p.reinvested ? 'Yes (Opt-In)' : 'No'}</td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}

                    {historyFilter === 'transactions' && (
                      <table className="w-full text-left text-xs">
                        <thead className="text-[11px] text-slate-400 border-b border-white/10">
                          <tr>
                            <th className="py-2 pr-3">Time</th>
                            <th className="py-2 pr-3">Type</th>
                            <th className="py-2 pr-3">Asset</th>
                            <th className="py-2 pr-3">Amount</th>
                            <th className="py-2 pr-3">Status</th>
                            <th className="py-2">Signature</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                          {dashboard.history.transactions.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-6 text-center text-slate-400">
                                No wallet transactions recorded yet.
                              </td>
                            </tr>
                          ) : (
                            dashboard.history.transactions.map((t) => (
                              <tr key={t.id}>
                                <td className="py-2.5 pr-3 font-mono text-slate-300">{fmtDateTime(t.createdAt)}</td>
                                <td className="py-2.5 pr-3 text-white">{t.txType}</td>
                                <td className="py-2.5 pr-3 text-slate-200">{t.asset}</td>
                                <td className="py-2.5 pr-3 font-mono text-slate-200">{t.amount}</td>
                                <td className="py-2.5 pr-3 text-slate-300">{t.status}</td>
                                <td className="py-2.5 font-mono text-[11px] text-slate-400">
                                  {t.txSignature ? `${t.txSignature.slice(0, 20)}...` : '—'}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}

                    {historyFilter === 'audit' && (
                      <div className="space-y-2">
                        {dashboard.history.auditEvents.length === 0 ? (
                          <p className="py-6 text-center text-xs text-slate-400">
                            No wallet audit events yet.
                          </p>
                        ) : (
                          dashboard.history.auditEvents.map((e) => (
                            <div
                              key={e.id}
                              className="rounded-xl bg-white/[0.02] border border-white/10 px-3.5 py-2.5 flex items-start justify-between gap-3 text-xs"
                            >
                              <div className="space-y-0.5">
                                <span className="font-mono text-[10px] text-amber-300">
                                  #{e.seq} · {e.category} · {e.severity}
                                </span>
                                <p className="text-slate-200">{e.message}</p>
                              </div>
                              <span className="font-mono text-[11px] text-slate-400 shrink-0">
                                {fmtDateTime(e.timestamp)}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* ========== TAB 4: AUTOPILOT ========== */}
              {subTab === 'autopilot' && (
                <div className="space-y-5">
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                    {/* Autopilot Controls & Risk Config */}
                    <div className="glass-panel rounded-2xl p-5 space-y-4">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-semibold text-white">Wallet Autopilot Control</h3>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleEmergencyStopAll()}
                          className="min-h-[36px] inline-flex items-center gap-1.5 px-3.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-xs font-semibold text-red-200 cursor-pointer"
                        >
                          <Power className="w-3.5 h-3.5" />
                          Emergency STOP ALL
                        </button>
                      </div>

                      <div className="flex items-center gap-2.5 flex-wrap">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleUpdateSettings({ autopilotEnabled: !wallet.autopilotEnabled })
                          }
                          className={`min-h-[40px] inline-flex items-center gap-2 px-4 rounded-xl text-xs font-semibold border cursor-pointer ${
                            wallet.autopilotEnabled
                              ? 'bg-amber-500/20 text-amber-200 border-amber-400/35'
                              : 'bg-emerald-500/20 text-emerald-200 border-emerald-400/35'
                          }`}
                        >
                          {wallet.autopilotEnabled ? (
                            <>
                              <PauseCircle className="w-4 h-4" /> Pause Wallet Autopilot
                            </>
                          ) : (
                            <>
                              <PlayCircle className="w-4 h-4" /> Enable Wallet Autopilot
                            </>
                          )}
                        </button>

                        <div className="inline-flex rounded-xl bg-white/[0.04] border border-white/10 p-0.5">
                          {(['LONG', 'SHORT', 'BOTH'] as DirectionMode[]).map((dir) => (
                            <button
                              key={dir}
                              type="button"
                              disabled={busy}
                              onClick={() => void handleUpdateSettings({ directionMode: dir })}
                              className={`min-h-[34px] px-3 rounded-lg text-[11px] font-semibold cursor-pointer ${
                                wallet.directionMode === dir
                                  ? 'bg-amber-500/25 text-amber-200'
                                  : 'text-slate-400 hover:text-white'
                              }`}
                            >
                              {dir === 'BOTH' ? 'DYNAMIC' : dir}
                            </button>
                          ))}
                        </div>
                      </div>

                      <form onSubmit={handleSaveAllocation} className="rounded-xl bg-white/[0.03] border border-white/10 p-3.5 text-xs space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-white">Explicit Trading Capital Allocation</span>
                          <span className="font-mono text-emerald-300">
                            Active: {fmtUsd(summary.allocatedTradingCapitalUsd)}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400">
                          Cap the exact USD capital the restricted Trading Authority may deploy for Autopilot (never exceeds available wallet balance or the $10,000 universal notional ceiling).
                        </p>
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            min="0"
                            max="10000"
                            step="50"
                            value={allocationInput}
                            onChange={(e) => setAllocationInput(e.target.value)}
                            className="w-36 min-h-[36px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                          />
                          <span className="text-xs text-slate-400">USD</span>
                          <button
                            type="submit"
                            disabled={busy}
                            className="min-h-[36px] px-3.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-xs font-semibold text-emerald-200 cursor-pointer"
                          >
                            Save Allocation
                          </button>
                        </div>
                      </form>

                      <div className="rounded-xl bg-white/[0.03] border border-white/10 p-3.5 text-xs space-y-2">
                        <div className="flex justify-between">
                          <span className="text-slate-400">Target / Max Notional Ceiling</span>
                          <span className="font-mono text-white">{fmtUsd(policy.targetNotionalUsd, 0)} / {fmtUsd(policy.maxNotionalUsd, 0)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Max Leverage (Universal Cap)</span>
                          <span className="font-mono text-amber-300">{policy.maxLeverage}x (X250 Locked)</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-400">Risk Budget / Aggregate Risk</span>
                          <span className="font-mono text-white">{policy.riskPerTradePct}% / {policy.maxAggregateOpenRiskPct}%</span>
                        </div>
                        <label className="flex items-center justify-between pt-2 border-t border-white/10 cursor-pointer">
                          <span className="text-slate-300">Auto-Reinvest Realized Profits (Opt-In)</span>
                          <input
                            type="checkbox"
                            checked={wallet.autoReinvestProfits}
                            onChange={(e) =>
                              void handleUpdateSettings({ autoReinvestProfits: e.target.checked })
                            }
                          />
                        </label>
                      </div>
                    </div>

                    {/* Jupiter Collateral Validator & Swap Quote Preview */}
                    <form onSubmit={handleValidateCollateral} className="glass-panel rounded-2xl p-5 space-y-3.5">
                      <h3 className="text-sm font-semibold text-white">
                        Jupiter Perps Collateral Validator
                      </h3>
                      <p className="text-xs text-slate-400">
                        SOL longs require SOL; BTC longs require WBTC; ETH longs require WETH; all shorts require USDC or USDT. Checks balance compatibility and previews a slippage-capped swap quote if needed.
                      </p>
                      <div className="grid grid-cols-3 gap-2.5">
                        <select
                          value={colAsset}
                          onChange={(e) => setColAsset(e.target.value as AssetSymbol)}
                          className="min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                        >
                          <option value="SOL">SOL</option>
                          <option value="BTC">BTC</option>
                          <option value="ETH">ETH</option>
                        </select>
                        <select
                          value={colSide}
                          onChange={(e) => setColSide(e.target.value as TradeSide)}
                          className="min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white"
                        >
                          <option value="LONG">LONG</option>
                          <option value="SHORT">SHORT</option>
                        </select>
                        <input
                          type="number"
                          min="10"
                          step="any"
                          value={colAmountUsd}
                          onChange={(e) => setColAmountUsd(e.target.value)}
                          placeholder="Collateral USD"
                          className="min-h-[38px] rounded-xl bg-white/[0.05] border border-white/15 px-3 text-xs text-white font-mono"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        className="w-full min-h-[38px] rounded-xl bg-white/[0.08] hover:bg-white/[0.12] border border-white/15 text-xs font-semibold text-white cursor-pointer"
                      >
                        Validate Collateral & Quote Swap
                      </button>

                      {colResult && (
                        <div
                          className={`rounded-xl p-3.5 border text-xs space-y-1.5 ${
                            colResult.compatible
                              ? 'bg-emerald-500/[0.07] border-emerald-400/30'
                              : colResult.swapRequired
                              ? 'bg-amber-500/[0.07] border-amber-400/30'
                              : 'bg-red-500/[0.07] border-red-400/30'
                          }`}
                        >
                          <p className="font-semibold text-white">
                            {colResult.compatible
                              ? 'Collateral Ready'
                              : colResult.swapRequired
                              ? 'Swap Required (Policy Authorization Needed)'
                              : 'Insufficient Collateral'}
                          </p>
                          <p className="text-slate-300">{colResult.reason}</p>
                          {colResult.swapQuote && (
                            <p className="font-mono text-[11px] text-amber-200">
                              Quote ({colResult.swapQuote.source}): {colResult.swapQuote.inputAmount}{' '}
                              {colResult.swapQuote.inputSymbol} → ~{colResult.swapQuote.expectedOutputAmount}{' '}
                              {colResult.swapQuote.outputSymbol} · Impact {colResult.swapQuote.priceImpactPct}% · Slippage ≤ {colResult.swapQuote.slippageBps} bps
                            </p>
                          )}
                        </div>
                      )}
                    </form>
                  </div>

                  {/* Open Positions & Automatic Closing Indicators */}
                  <div className="glass-panel rounded-2xl p-5 space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold text-white">
                        Open Positions & Automated Closing ({selectedNet})
                      </h3>
                      <span className="text-xs text-slate-400">
                        {openPositions.length} open
                      </span>
                    </div>
                    {openPositions.length === 0 ? (
                      <p className="text-xs text-slate-400 py-4 text-center">
                        No open positions on {selectedNet}. Automated TP/SL, break-even, trailing stop, and reversal exits activate automatically when positions open.
                      </p>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        {openPositions.map((pos) => (
                          <div
                            key={pos.id}
                            className="rounded-xl bg-white/[0.03] border border-white/10 p-3.5 text-xs space-y-1.5"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-semibold text-white">
                                {pos.asset} {pos.side} · {pos.leverage.toFixed(1)}x ({fmtUsd(pos.sizeUsd)})
                              </span>
                              <span
                                className={`font-mono font-semibold ${
                                  pos.unrealizedPnlUsd >= 0 ? 'text-emerald-300' : 'text-red-300'
                                }`}
                              >
                                {fmtUsd(pos.unrealizedPnlUsd)}
                              </span>
                            </div>
                            <p className="font-mono text-[11px] text-slate-400">
                              SL ${pos.stopLossPrice.toFixed(2)} · TP ${pos.takeProfitPrice.toFixed(2)} · Auto-Close: {pos.trailingStopActive ? 'Trailing Stop Active' : pos.breakEvenActivated ? 'Break-Even Armed' : 'TP/SL Armed'}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="glass-panel rounded-2xl h-44 animate-pulse" />
          )}
        </>
      )}

      {/* QR Deposit Modal */}
      {qrOpen && wallet && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setQrOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-[#0c111b] border border-white/15 p-6 space-y-4 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-white">
                {wallet.network} Deposit QR
              </span>
              <button
                type="button"
                onClick={() => setQrOpen(false)}
                className="min-h-[34px] min-w-[34px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close QR dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex justify-center">
              <DepositQrSvg value={wallet.publicKey} size={196} />
            </div>
            <p className="font-mono text-[11px] text-slate-200 break-all bg-white/[0.04] border border-white/10 rounded-xl p-2.5">
              {wallet.publicKey}
            </p>
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-amber-300">
              <Lock className="w-3.5 h-3.5" />
              Send ONLY Solana {wallet.network} SOL / verified SPL tokens.
            </div>
            <button
              type="button"
              onClick={() => void handleCopyAddress(wallet.publicKey)}
              className="w-full min-h-[40px] rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/35 text-xs font-semibold text-amber-200 cursor-pointer"
            >
              Copy Deposit Address
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
