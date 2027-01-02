import { Lock } from 'lucide-react';
import { NetworkMode, NetworkStatusPublic } from '../types';

interface NetworkBadgeProps {
  activeNetwork: NetworkMode;
  networkStatus: NetworkStatusPublic;
  busy?: boolean;
  canSwitchNetwork?: boolean;
  onSelectNetwork: (network: NetworkMode) => void;
}

export function NetworkBadge({
  activeNetwork,
  networkStatus,
  busy = false,
  canSwitchNetwork = false,
  onSelectNetwork,
}: NetworkBadgeProps) {
  const lockTooltip = networkStatus.lockReason ?? 'Locked — set MAINNET_EXECUTION_LOCK=false to enable';

  if (!canSwitchNetwork) {
    const label = activeNetwork === 'PAPER' ? 'Paper' : activeNetwork === 'DEVNET' ? 'Devnet' : 'Mainnet';
    return (
      <div
        className="inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-xl bg-[#0b0a18]/85 border border-[#b9abff]/18 text-[11px] font-mono-tabular font-semibold text-white shrink-0 backdrop-blur-md"
        title="Network routing is managed by Set-Admin"
        aria-label={`Active network: ${label}`}
      >
        <span
          className={`w-1.5 h-1.5 rounded-full ${
            activeNetwork === 'MAINNET'
              ? 'bg-[#14F195]'
              : activeNetwork === 'DEVNET'
              ? 'bg-[#9945FF]'
              : 'bg-[#F43F9E]'
          }`}
        />
        <span>{label}</span>
      </div>
    );
  }

  return (
    <div
      className="inline-flex items-center rounded-xl bg-[#0b0a18]/85 border border-[#b9abff]/18 p-0.5 shrink-0 backdrop-blur-md"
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
                ? `Mainnet (${lockTooltip})`
                : `Switch to ${net}`
            }
            className={`min-h-[34px] px-2.5 sm:px-3 rounded-[10px] text-[11px] font-mono-tabular font-semibold whitespace-nowrap inline-flex items-center gap-1 transition-all duration-150 ${
              isMainnetLocked
                ? 'text-[#6e698a] opacity-55 cursor-not-allowed'
                : active
                ? net === 'MAINNET'
                  ? 'bg-[#14F195] text-[#06060d] shadow-[0_0_16px_rgba(20,241,149,0.4)] cursor-pointer'
                  : net === 'DEVNET'
                  ? 'bg-[#9945FF] text-white shadow-[0_0_16px_rgba(153,69,255,0.45)] cursor-pointer'
                  : 'bg-gradient-to-r from-[#9945FF]/35 via-[#F43F9E]/30 to-[#14F195]/25 text-white border border-[#c084fc]/35 cursor-pointer'
                : 'text-[#a8a3c4] hover:text-white cursor-pointer'
            }`}
          >
            {isMainnetLocked && <Lock className="w-2.5 h-2.5 shrink-0" />}
            <span>{net === 'PAPER' ? 'Paper' : net === 'DEVNET' ? 'Devnet' : 'Mainnet'}</span>
          </button>
        );
      })}
    </div>
  );
}
