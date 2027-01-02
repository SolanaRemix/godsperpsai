import { CheckCircle2, Circle, ArrowRight, ShieldCheck, X } from 'lucide-react';
import { DashboardState, NavTab, UserWalletDashboard } from '../types';

interface OnboardingWizardProps {
  open: boolean;
  onClose: () => void;
  state: DashboardState;
  walletDashboard: UserWalletDashboard | null;
  onNavigate: (tab: NavTab) => void;
  onOpenAuth: () => void;
}

interface WizardStep {
  num: number;
  title: string;
  detail: string;
  done: boolean;
  actionLabel: string;
  onAction: () => void;
}

export function OnboardingWizard({
  open,
  onClose,
  state,
  walletDashboard,
  onNavigate,
  onOpenAuth,
}: OnboardingWizardProps) {
  if (!open) return null;

  const authed = state.auth.authenticated;
  const emailVerified = Boolean(state.auth.user?.emailVerified);
  const hasWallet = Boolean(walletDashboard?.wallet);
  const hasRecovery = Boolean(
    walletDashboard && walletDashboard.history.recoveryEvents.length > 0
  );
  const networkSelected = Boolean(state.activeNetwork);
  const hasDeposit = Boolean(
    walletDashboard && walletDashboard.history.deposits.length > 0
  );
  const riskConfigured =
    (state.config.risk.maxLeverageCap ?? 5) <= 5 &&
    (state.config.risk.maxNotionalUsd ?? 10000) <= 10000;
  const hasDuration = Boolean(state.automationSession);
  const directionSelected = Boolean(state.config.directionMode);
  const hasSessionAuth = Boolean(
    walletDashboard?.activeSession || state.automationSession
  );
  const paperStarted =
    state.activeNetwork === 'PAPER' &&
    (state.config.status === 'RUNNING' ||
      state.positions.length > 0 ||
      Boolean(state.automationSession));
  const allGatesPassed =
    state.releaseGates.length > 0 && state.releaseGates.every((g) => g.status === 'VERIFIED');

  const steps: WizardStep[] = [
    {
      num: 1,
      title: 'Create account',
      detail: authed
        ? `Signed in as ${state.auth.user?.username} (${state.auth.user?.role}).`
        : 'Claim initial Owner (gxqstudio@gmail.com) or register your isolated USER account.',
      done: authed,
      actionLabel: authed ? 'Account Security' : 'Sign In / Register',
      onAction: () => {
        onClose();
        onOpenAuth();
      },
    },
    {
      num: 2,
      title: 'Verify email',
      detail: emailVerified
        ? `Email verified (${state.auth.user?.email ?? state.auth.user?.username}).`
        : 'Confirm your email address in Account Security for recovery and notifications.',
      done: emailVerified,
      actionLabel: 'Verify Email',
      onAction: () => {
        onClose();
        onOpenAuth();
      },
    },
    {
      num: 3,
      title: 'Create native wallet',
      detail: hasWallet
        ? `Provisioned ${walletDashboard?.wallet?.network} wallet (${walletDashboard?.wallet?.publicKey.slice(0, 8)}…).`
        : 'Generate your individual native Solana keypair (dual custody + trading authority).',
      done: hasWallet,
      actionLabel: 'Open Smart Wallet',
      onAction: () => {
        onClose();
        onNavigate('wallet');
      },
    },
    {
      num: 4,
      title: 'Save recovery information',
      detail: hasRecovery
        ? 'Encrypted passphrase recovery bundle generated and logged.'
        : 'Download your passphrase-protected encrypted wallet recovery bundle (never exposes plaintext keys).',
      done: hasRecovery,
      actionLabel: 'Backup Vault',
      onAction: () => {
        onClose();
        onNavigate('wallet');
      },
    },
    {
      num: 5,
      title: 'Select network',
      detail: `Active environment: ${state.activeNetwork}. PAPER & DEVNET are isolated; MAINNET stays locked until certified.`,
      done: networkSelected,
      actionLabel: 'Review Network',
      onAction: () => {
        onClose();
        onNavigate('overview');
      },
    },
    {
      num: 6,
      title: 'Deposit supported collateral',
      detail: hasDeposit
        ? `${walletDashboard?.history.deposits.length} deposit(s) recorded in your isolated ledger.`
        : 'Scan your wallet QR code or copy your deposit address for SOL or USDC collateral.',
      done: hasDeposit,
      actionLabel: 'Deposit Funds',
      onAction: () => {
        onClose();
        onNavigate('wallet');
      },
    },
    {
      num: 7,
      title: 'Verify on-chain deposit',
      detail: hasDeposit
        ? 'Deposit signature verified and credited.'
        : 'Submit a finalized Solana signature (or PAPER test deposit) to verify balance credit.',
      done: hasDeposit,
      actionLabel: 'Verify Deposit',
      onAction: () => {
        onClose();
        onNavigate('wallet');
      },
    },
    {
      num: 8,
      title: 'Configure trading risk',
      detail: `Max Notional $${(state.config.risk.maxNotionalUsd ?? 10000).toLocaleString()} (ceiling), Max Leverage ${state.config.risk.maxLeverageCap}x, Risk/Trade ${state.config.risk.riskPerTradePct ?? 0.25}%.`,
      done: riskConfigured,
      actionLabel: 'Risk Controls',
      onAction: () => {
        onClose();
        onNavigate('overview');
      },
    },
    {
      num: 9,
      title: 'Choose trading duration',
      detail: state.automationSession
        ? `${state.automationSession.durationHours}h session (${state.automationSession.status}) · Policy: ${state.automationSession.expirationPolicy}.`
        : 'Select 1 HOUR, 4 HOURS, 8 HOURS, or 24 HOURS and your session expiration policy.',
      done: hasDuration,
      actionLabel: 'Set Duration',
      onAction: () => {
        onClose();
        onNavigate('overview');
      },
    },
    {
      num: 10,
      title: 'Select LONG, SHORT or DYNAMIC',
      detail: `Current direction mode: ${state.config.directionMode === 'BOTH' ? 'DYNAMIC (LONG + SHORT)' : state.config.directionMode}.`,
      done: directionSelected,
      actionLabel: 'Set Direction',
      onAction: () => {
        onClose();
        onNavigate('overview');
      },
    },
    {
      num: 11,
      title: 'Review automation permissions',
      detail:
        'Delegated trading authority signs allowlisted Jupiter Perps trades only; withdrawals and transfers are strictly blocked.',
      done: hasSessionAuth,
      actionLabel: 'Review Permissions',
      onAction: () => {
        onClose();
        onNavigate('wallet');
      },
    },
    {
      num: 12,
      title: 'Start PAPER trading',
      detail: paperStarted
        ? 'PAPER automation active or exercised with deterministic risk validation.'
        : 'Launch a timed PAPER automation session to observe signals, TP/SL, and exits.',
      done: paperStarted,
      actionLabel: 'Start PAPER Session',
      onAction: () => {
        onClose();
        onNavigate('overview');
      },
    },
    {
      num: 13,
      title: state.mainnetLock
        ? 'Complete independent execution certification before live authorization'
        : 'Verify Mainnet capital-protection guardrails',
      detail: state.mainnetLock
        ? allGatesPassed
          ? 'All release gates independently verified.'
          : 'MAINNET_EXECUTION_LOCK=true remains enforced until all 12 release gates and security audit pass.'
        : 'Solana Mainnet is enabled with hard 5x leverage cap, $10,000 notional ceiling, daily drawdown shield, genesis-hash verification, and emergency kill switch.',
      done: !state.mainnetLock || allGatesPassed,
      actionLabel: 'View Release Gates',
      onAction: () => {
        onClose();
        onNavigate('security');
      },
    },
  ];

  const completedCount = steps.filter((s) => s.done).length;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="GODS PERPS AI Onboarding Wizard"
    >
      <div
        className="w-full max-w-2xl rounded-2xl bg-[#0b1019] border border-white/15 p-5 sm:p-6 shadow-2xl space-y-4 max-h-[88vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-white/10 pb-3">
          <div>
            <div className="flex items-center gap-2 text-amber-300 text-xs font-medium">
              <ShieldCheck className="w-4 h-4" />
              Production Onboarding Checklist · {completedCount} / {steps.length} Complete
            </div>
            <h2 className="text-lg font-semibold text-white mt-0.5">
              13-Step Safe Trading Setup
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[36px] min-w-[36px] inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 cursor-pointer"
            aria-label="Close wizard"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
          <div
            className="h-full bg-amber-400 transition-all"
            style={{ width: `${Math.round((completedCount / steps.length) * 100)}%` }}
          />
        </div>

        <div className="space-y-2">
          {steps.map((step) => (
            <div
              key={step.num}
              className={`rounded-xl p-3.5 border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                step.done
                  ? 'bg-emerald-500/[0.06] border-emerald-400/25'
                  : 'bg-white/[0.02] border-white/10'
              }`}
            >
              <div className="flex items-start gap-3 min-w-0">
                {step.done ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <Circle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white">
                    STEP {step.num} — {step.title}
                  </div>
                  <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">
                    {step.detail}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={step.onAction}
                className="min-h-[34px] inline-flex items-center justify-center gap-1.5 px-3 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-medium text-amber-200 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {step.actionLabel}
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
