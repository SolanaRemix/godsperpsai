import { Connection } from '@solana/web3.js';
import {
  maskPubkey,
  NETWORK_PRESETS,
  resolveActiveNetworkEnv,
  resolveJupiterPerpsApiBase,
  resolveMainnetExecutionLock,
  resolveNetworkRpcUrl,
  SOLANA_GENESIS_HASHES,
} from './env.ts';
import { DurableStore, getTodayUtcKey } from './store.ts';
import {
  DEFAULT_PAPER_INITIAL_CAPITAL_USD,
  NetworkMode,
  NetworkStateBucket,
  NetworkStatusPublic,
} from './types.ts';

export { NETWORK_PRESETS };

export interface GenesisHashVerificationResult {
  ok: boolean;
  network: 'DEVNET' | 'MAINNET';
  expectedGenesisHash: string;
  genesisHash: string | null;
  error?: string;
}

/**
 * Verifies the live Solana RPC genesis hash before any Devnet/Mainnet transaction simulation.
 * Fails closed on timeout, RPC error, or cluster mismatch.
 */
export async function verifyClusterGenesisHash(
  network: 'DEVNET' | 'MAINNET',
  rpcUrl?: string,
  fetchGenesisHash?: () => Promise<string>
): Promise<GenesisHashVerificationResult> {
  const expectedGenesisHash = SOLANA_GENESIS_HASHES[network];
  const resolved = rpcUrl ? { url: rpcUrl, valid: true } : resolveNetworkRpcUrl(network);
  if (!fetchGenesisHash && (!resolved.valid || !resolved.url)) {
    return {
      ok: false,
      network,
      expectedGenesisHash,
      genesisHash: null,
      error: `Invalid ${network} RPC endpoint for genesis hash verification.`,
    };
  }
  try {
    const hashPromise = fetchGenesisHash
      ? fetchGenesisHash()
      : new Connection(resolved.url, 'confirmed').getGenesisHash();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${network} genesis hash check timed out (5s)`)), 5000)
    );
    const genesisHash = await Promise.race([hashPromise, timeoutPromise]);
    if (genesisHash !== expectedGenesisHash) {
      return {
        ok: false,
        network,
        expectedGenesisHash,
        genesisHash,
        error: `GENESIS_HASH_MISMATCH: ${network} RPC returned ${genesisHash}, expected ${expectedGenesisHash}. Refusing simulation.`,
      };
    }
    return {
      ok: true,
      network,
      expectedGenesisHash,
      genesisHash,
    };
  } catch (err) {
    return {
      ok: false,
      network,
      expectedGenesisHash,
      genesisHash: null,
      error: err instanceof Error ? err.message : `${network} genesis hash verification failed.`,
    };
  }
}

function createEmptyBucket(initialCapitalUsd = DEFAULT_PAPER_INITIAL_CAPITAL_USD): NetworkStateBucket {
  const dayKey = getTodayUtcKey();
  return {
    capital: {
      initialCapitalUsd,
      availableCollateralUsd: initialCapitalUsd,
      lockedCollateralUsd: 0,
      realizedProfitTotalUsd: 0,
      realizedProfitTodayUsd: 0,
      realizedProfitDayKey: dayKey,
      unrealizedPnlUsd: 0,
      totalFeesPaidUsd: 0,
      peakEquityUsd: initialCapitalUsd,
      currentDrawdownPct: 0,
      consecutiveLosses: 0,
      cooldownUntil: null,
      lastClosedAt: null,
      dailyNotionalUsedUsd: 0,
      dailyNotionalDayKey: dayKey,
    },
    positions: [],
    decisions: [],
    compoundingHistory: [],
    positionRequests: [],
  };
}

/**
 * Authoritative Server-Side Network Control (PAPER / DEVNET / MAINNET).
 * - Never trusts a client-supplied network identifier for execution decisions.
 * - Persists network-specific state buckets independently.
 * - Blocks switching whenever unresolved transactions or open positions exist.
 * - Never allows Devnet wallets to sign Mainnet txs or vice versa.
 * - Never silently falls back from failed Mainnet to Devnet or PAPER.
 */
export class NetworkController {
  private store: DurableStore;
  private devnetProgramExecutable: boolean | null = null;

  constructor(store: DurableStore) {
    this.store = store;
  }

  setDevnetProgramExecutable(executable: boolean | null): void {
    this.devnetProgramExecutable = executable;
  }

  getActiveNetwork(): NetworkMode {
    const s = this.store.getState();
    const mainnetLock = resolveMainnetExecutionLock();
    if (s.activeNetwork === 'DEVNET' || s.activeNetwork === 'PAPER') {
      return s.activeNetwork;
    }
    if (s.activeNetwork === 'MAINNET' && !mainnetLock) {
      return 'MAINNET';
    }
    const envChoice = resolveActiveNetworkEnv();
    return envChoice.effective;
  }

  getWalletPubkeyForNetwork(mode: NetworkMode): string {
    if (mode === 'PAPER') return '';
    const envPub =
      mode === 'DEVNET'
        ? (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim()
        : (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
    if (envPub) return envPub;

    // Fallback to active non-simulated Smart Wallet provisioned for this exact network
    const wallets = this.store.getState().userWalletsState?.wallets ?? [];
    const matching = wallets.find(
      (w) => w.network === mode && w.status === 'ACTIVE' && !w.simulated && (w.publicKey || w.tradingAuthorityPublicKey)
    );
    return (matching?.publicKey || matching?.tradingAuthorityPublicKey || '').trim();
  }

  assertWalletMatchesNetwork(walletPubkey: string, targetNetwork: NetworkMode): { ok: boolean; error?: string } {
    if (targetNetwork === 'PAPER') {
      return { ok: false, error: 'PAPER mode does not sign transactions with any wallet.' };
    }
    const devnetWallet = (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim();
    const mainnetWallet = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();

    if (devnetWallet && mainnetWallet && devnetWallet === mainnetWallet) {
      return {
        ok: false,
        error: 'ISOLATION VIOLATION: DEVNET_SIGNER_PUBKEY and TRADING_SIGNER_PUBKEY must be separate wallets.',
      };
    }
    if (targetNetwork === 'MAINNET' && devnetWallet && walletPubkey === devnetWallet) {
      return { ok: false, error: 'BLOCKED: A Devnet test wallet may never sign Mainnet transactions.' };
    }
    if (targetNetwork === 'DEVNET' && mainnetWallet && walletPubkey === mainnetWallet) {
      return { ok: false, error: 'BLOCKED: A Mainnet trading wallet may never sign Devnet transactions.' };
    }
    return { ok: true };
  }

  canSwitchNetwork(): { allowed: boolean; reason: string | null } {
    const s = this.store.getState();
    const openPositions = s.positions.filter((p) => p.status !== 'CLOSED');
    if (openPositions.length > 0) {
      return {
        allowed: false,
        reason: `Cannot switch networks with ${openPositions.length} open/closing position(s). Close and verify all positions first.`,
      };
    }
    const pendingReqs = (s.positionRequests ?? []).filter(
      (r) => r.status === 'PENDING' || r.status === 'SIMULATED' || r.status === 'SUBMITTED'
    );
    if (pendingReqs.length > 0) {
      return {
        allowed: false,
        reason: `Cannot switch networks with ${pendingReqs.length} unresolved position request(s). Reconcile or cancel them first.`,
      };
    }
    return { allowed: true, reason: null };
  }

  switchNetwork(
    target: NetworkMode,
    actor: string
  ): { ok: boolean; status: number; error?: string; activeNetwork: NetworkMode } {
    const current = this.getActiveNetwork();

    const mainnetLock = resolveMainnetExecutionLock();
    if (target === 'MAINNET' && mainnetLock) {
      this.store.appendAudit({
        category: 'MAINNET_BLOCKED',
        severity: 'BLOCKED',
        message: `Operator (${actor}) attempted switch to MAINNET — refused because MAINNET_EXECUTION_LOCK=true.`,
        data: { from: current, to: target, actor },
      });
      return {
        ok: false,
        status: 403,
        error: 'MAINNET_EXECUTION_LOCK is active. Set MAINNET_EXECUTION_LOCK=false to enable MAINNET.',
        activeNetwork: current,
      };
    }

    if (target === current) {
      return { ok: true, status: 200, activeNetwork: current };
    }

    const check = this.canSwitchNetwork();
    if (!check.allowed) {
      this.store.appendAudit({
        category: 'NETWORK_SWITCH',
        severity: 'WARN',
        message: `Blocked network switch ${current} -> ${target} by ${actor}: ${check.reason}`,
      });
      return { ok: false, status: 409, error: check.reason ?? 'Network switch blocked.', activeNetwork: current };
    }

    this.store.mutate((s) => {
      if (!s.networkBuckets) s.networkBuckets = {};
      // Save current network state bucket cleanly without overwriting history
      s.networkBuckets[current] = {
        capital: structuredClone(s.capital),
        positions: structuredClone(s.positions),
        decisions: structuredClone(s.decisions),
        compoundingHistory: structuredClone(s.compoundingHistory),
        positionRequests: structuredClone(s.positionRequests ?? []),
        automationSession: s.automationSession ? structuredClone(s.automationSession) : null,
      };

      // Restore target network bucket or initialize empty isolated bucket (never copies PAPER trades/sessions to DEVNET/MAINNET)
      const nextBucket =
        s.networkBuckets[target] ??
        createEmptyBucket(target === 'PAPER' ? DEFAULT_PAPER_INITIAL_CAPITAL_USD : 0);
      s.capital = structuredClone(nextBucket.capital);
      s.positions = structuredClone(nextBucket.positions);
      s.decisions = structuredClone(nextBucket.decisions);
      s.compoundingHistory = structuredClone(nextBucket.compoundingHistory);
      s.positionRequests = structuredClone(nextBucket.positionRequests);
      s.automationSession = nextBucket.automationSession
        ? structuredClone(nextBucket.automationSession)
        : null;
      s.activeNetwork = target;
      s.config.requestedMode = target;
      s.config.status = 'PAUSED';
    });

    this.store.appendAudit({
      category: 'NETWORK_SWITCH',
      severity: 'INFO',
      message: `Switched active network ${current} -> ${target} (actor: ${actor}). Isolated state bucket loaded; Autopilot set to PAUSED.`,
      data: { from: current, to: target, actor },
    });

    return { ok: true, status: 200, activeNetwork: target };
  }

  getPublicStatus(): NetworkStatusPublic {
    const active = this.getActiveNetwork();
    const check = this.canSwitchNetwork();
    const devnetRpc = resolveNetworkRpcUrl('DEVNET');
    const mainnetRpc = resolveNetworkRpcUrl('MAINNET');
    const jupApi = resolveJupiterPerpsApiBase();
    const devnetWallet = this.getWalletPubkeyForNetwork('DEVNET');
    const mainnetWallet = this.getWalletPubkeyForNetwork('MAINNET');

    const mainnetLock = resolveMainnetExecutionLock();
    const devnetExecutable = this.devnetProgramExecutable === true;
    const dynamicPresets = structuredClone(NETWORK_PRESETS);
    dynamicPresets.MAINNET.available = !mainnetLock;
    dynamicPresets.MAINNET.executionAllowed = !mainnetLock;
    dynamicPresets.MAINNET.lockReason = mainnetLock
      ? 'Locked (MAINNET_EXECUTION_LOCK=true).'
      : null;

    return {
      activeNetwork: active,
      mainnetLock,
      lockReason: dynamicPresets.MAINNET.lockReason,
      devnetProgramExecutable: this.devnetProgramExecutable,
      devnetRpcConfigured: devnetRpc.source === 'ENV',
      devnetRpcSource: devnetRpc.source,
      devnetRpcMasked: devnetRpc.masked,
      mainnetRpcConfigured: mainnetRpc.source === 'ENV',
      mainnetRpcSource: mainnetRpc.source,
      mainnetRpcMasked: mainnetRpc.masked,
      jupiterPerpsApiOrigin: jupApi.origin,
      devnetWalletConfigured: Boolean(devnetWallet),
      devnetWalletMasked: maskPubkey(devnetWallet),
      mainnetWalletConfigured: Boolean(mainnetWallet),
      mainnetWalletMasked: maskPubkey(mainnetWallet),
      canSwitchNetwork: check.allowed,
      switchBlockReason: check.reason,
      presets: dynamicPresets,
      networks: [
        {
          ...dynamicPresets.PAPER,
          walletConfigured: false,
          note: 'Zero-cost live-market simulation. Runs without wallet, signer, paid RPC, DB, or external AI keys.',
        },
        {
          ...dynamicPresets.DEVNET,
          executionAllowed: devnetExecutable,
          walletConfigured: Boolean(devnetWallet),
          note:
            this.devnetProgramExecutable === false
              ? 'Public Devnet RPC verified: official Jupiter Perps program is NOT executable on Solana Devnet.'
              : this.devnetProgramExecutable === true
              ? 'Devnet Jupiter Perps program verified executable. Isolated Devnet simulation active.'
              : 'Uses free public Devnet RPC by default (or SOLANA_DEVNET_RPC_URL). Jupiter Perps execution disabled until verified executable on Devnet.',
        },
        {
          ...dynamicPresets.MAINNET,
          walletConfigured: Boolean(mainnetWallet),
          note: mainnetLock
            ? 'Locked via MAINNET_EXECUTION_LOCK=true.'
            : 'Solana Mainnet-Beta enabled via Jupiter Perps v1 (PERPHjGB...qQJu) with deterministic 5x leverage, drawdown & kill-switch guardrails.',
        },
      ],
    };
  }
}
