import { Lock, ShieldCheck, Wallet } from 'lucide-react';
import { NetworkMode, NetworkStatusPublic } from '../types';

interface NetworkBadgeProps {
  activeNetwork: NetworkMode;
  networkStatus: NetworkStatusPublic;
  busy?: boolean;
  onSelectNetwork: (network: NetworkMode) => void;
}

export function NetworkBadge({
  activeNetwork,
  networkStatus,
  busy = false,
  onSelectNetwork,
}: NetworkBadgeProps) {
  const activeMeta = networkStatus.networks.find((n) => n.mode === activeNetwork);
  const executionAllowed = activeMeta?.executionAllowed ?? activeNetwork === 'PAPER';
  const walletConfigured =
    activeNetwork === 'DEVNET'
      ? networkStatus.devnetWalletConfigured
      : activeNetwork === 'MAINNET'
      ? networkStatus.mainnetWalletConfigured
      : false;

  const lockTooltip = networkStatus.lockReason ?? 'Locked — 12 gates required';

  return (
    <div className="inline-flex items-center gap-1.5 shrink-0">
      {/* Compact active status pill on sm+ screens */}
      <div
        title={activeMeta?.note ?? lockTooltip}
        className={`hidden md:inline-flex items-center gap-1.5 min-h-[34px] px-2.5 rounded-xl border text-[11px] font-mono-tabular whitespace-nowrap shrink-0 ${
          activeNetwork === 'DEVNET'
            ? 'bg-sky-500/10 border-sky-400/25 text-sky-200'
            : activeNetwork === 'MAINNET'
            ? 'bg-red-500/15 border-red-400/35 text-red-200'
            : 'bg-amber-500/10 border-amber-400/25 text-amber-200'
        }`}
      >
        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
        <span>
          {activeNetwork === 'PAPER'
            ? 'SIM READY'
            : activeNetwork === 'DEVNET'
            ? executionAllowed
              ? 'DEV EXEC'
              : 'DEV PROBE'
            : 'LOCKED'}
        </span>
        {activeNetwork !== 'PAPER' && (
          <span
            className={`inline-flex items-center gap-1 pl-1.5 border-l border-white/15 ${
              walletConfigured ? 'text-emerald-300' : 'text-slate-400'
            }`}
            title={
              walletConfigured
                ? `${activeNetwork} signer configured`
                : `No ${activeNetwork} signer configured`
            }
          >
            <Wallet className="w-3 h-3 shrink-0" />
            <span>{walletConfigured ? 'KEY' : 'NO-KEY'}</span>
          </span>
        )}
      </div>

      {/* Segmented Network Switcher */}
      <div
        className="inline-flex items-center rounded-xl bg-black/50 border border-white/10 p-0.5 shrink-0"
        role="group"
        aria-label="Active network mode"
      >
        {(['PAPER', 'DEVNET', 'MAINNET'] as NetworkMode[]).map((net) => {
          const active = activeNetwork === net;
          const isMainnetLocked = net === 'MAINNET' && networkStatus.mainnetLock;
          const netMeta = networkStatus.networks.find((n) => n.mode === net);
          const title = isMainnetLocked
            ? lockTooltip
            : netMeta?.note ?? `${net} environment`;

          return (
            <button
              key={net}
              type="button"
              disabled={busy || isMainnetLocked}
              onClick={() => onSelectNetwork(net)}
              title={title}
              aria-label={
                isMainnetLocked
                  ? `MAINNET (${lockTooltip})`
                  : `Switch to ${net}`
              }
              className={`min-h-[34px] px-2 sm:px-2.5 rounded-lg text-[10px] sm:text-[11px] font-mono-tabular font-semibold whitespace-nowrap inline-flex items-center gap-1 transition-colors ${
                isMainnetLocked
                  ? 'text-slate-500 bg-red-950/20 opacity-60 cursor-not-allowed'
                  : active
                  ? net === 'DEVNET'
                    ? 'bg-sky-500/25 text-sky-200 border border-sky-400/35 cursor-pointer'
                    : 'bg-amber-500 text-slate-950 cursor-pointer'
                  : 'text-slate-400 hover:text-slate-200 cursor-pointer'
              }`}
            >
              {isMainnetLocked && <Lock className="w-2.5 h-2.5 shrink-0" />}
              <span>{net === 'PAPER' ? 'PAPER' : net === 'DEVNET' ? 'DEV' : 'MAIN'}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
