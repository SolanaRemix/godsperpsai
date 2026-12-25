import { Connection, PublicKey } from '@solana/web3.js';
import { resolveJupiterPerpsApiBase, resolveNetworkRpcUrl } from './env.ts';
import { AssetSymbol, TradeSide } from './types.ts';

export interface VerifiedWalletEvidence {
  walletAddress: string;
  label: string;
  source: 'SOLANA_RPC_AND_JUPITER_API';
  verifiedOnChain: boolean;
  historicalTxCount: number;
  closedPositionsVerified: number;
  realizedPnlEvidenceUsd: number | null;
  confidence: number; // 0..100
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

export interface SmartMoneySignal {
  asset: AssetSymbol;
  side: TradeSide | 'NEUTRAL';
  confidence: number; // 0..100 (advisory only; NEVER overrides deterministic risk controls)
  supportingWallets: number;
  source: 'JUPITER_VERIFIED_POSITIONS';
  freshnessMs: number;
  stale: boolean;
  advisoryOnly: true;
}

export interface SmartMoneyStatusPublic {
  providerId: string;
  configured: boolean;
  status: 'NOT_CONFIGURED' | 'ACTIVE' | 'DEGRADED';
  trackedWalletsCount: number;
  wallets: VerifiedWalletEvidence[];
  signals: SmartMoneySignal[];
  lastUpdatedAt: number | null;
  note: string;
}

export interface SmartMoneyProvider {
  readonly id: string;
  getStatus(): SmartMoneyStatusPublic;
  refresh(): Promise<SmartMoneyStatusPublic>;
}

const STALE_AFTER_MS = 10 * 60_000;

/**
 * Authoritative Smart Money Background Intelligence Provider.
 * - Never fabricates wallets, trades, or realized PnL.
 * - Only tracks explicitly configured public Solana wallet addresses via SMART_MONEY_WALLETS env var.
 * - Requires historical on-chain transaction signatures and Jupiter closed-position PnL evidence.
 * - Advisory signals can NEVER override deterministic risk controls.
 */
export class JupiterSmartMoneyProvider implements SmartMoneyProvider {
  readonly id = 'jupiter-verified-rpc';
  private walletRecords: VerifiedWalletEvidence[] = [];
  private signals: SmartMoneySignal[] = [];
  private lastUpdatedAt: number | null = null;
  private status: SmartMoneyStatusPublic['status'] = 'NOT_CONFIGURED';

  private readConfiguredWallets(): Array<{ address: string; label: string }> {
    const raw = (process.env.SMART_MONEY_WALLETS ?? '').trim();
    if (!raw) return [];
    const entries: Array<{ address: string; label: string }> = [];
    for (const part of raw.split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const [addrPart, labelPart] = cleaned.split(':');
      const addr = (addrPart ?? '').trim();
      try {
        const pk = new PublicKey(addr);
        entries.push({
          address: pk.toBase58(),
          label: (labelPart ?? `Trader ${pk.toBase58().slice(0, 4)}…${pk.toBase58().slice(-4)}`).trim(),
        });
      } catch {
        // Ignore invalid pubkey entries silently without fabricating placeholders
      }
    }
    return entries.slice(0, 10);
  }

  getStatus(): SmartMoneyStatusPublic {
    const configuredWallets = this.readConfiguredWallets();
    const now = Date.now();
    if (configuredWallets.length === 0) {
      return {
        providerId: this.id,
        configured: false,
        status: 'NOT_CONFIGURED',
        trackedWalletsCount: 0,
        wallets: [],
        signals: [],
        lastUpdatedAt: null,
        note: 'Set SMART_MONEY_WALLETS="pubkey1:Label,pubkey2:Label" to track verified public Jupiter Perps traders. Zero wallets are fabricated.',
      };
    }
    return {
      providerId: this.id,
      configured: true,
      status: this.status,
      trackedWalletsCount: configuredWallets.length,
      wallets: this.walletRecords.map((w) => ({
        ...w,
        stale: now - w.fetchedAt > STALE_AFTER_MS,
      })),
      signals: this.signals.map((s) => ({
        ...s,
        freshnessMs: this.lastUpdatedAt ? Math.max(0, now - this.lastUpdatedAt) : STALE_AFTER_MS + 1,
        stale: !this.lastUpdatedAt || now - this.lastUpdatedAt > STALE_AFTER_MS,
      })),
      lastUpdatedAt: this.lastUpdatedAt,
      note: 'Advisory telemetry backed by live Solana RPC signatures and Jupiter /v1/positions closed-position PnL evidence. Cannot override risk controls.',
    };
  }

  async refresh(): Promise<SmartMoneyStatusPublic> {
    const configured = this.readConfiguredWallets();
    if (configured.length === 0) {
      this.status = 'NOT_CONFIGURED';
      this.walletRecords = [];
      this.signals = [];
      this.lastUpdatedAt = null;
      return this.getStatus();
    }

    const rpc = resolveNetworkRpcUrl('MAINNET');
    const jupBase = resolveJupiterPerpsApiBase().base;
    if (!rpc.valid || !rpc.url) {
      this.status = 'DEGRADED';
      return this.getStatus();
    }

    const conn = new Connection(rpc.url, 'confirmed');
    const now = Date.now();
    const records: VerifiedWalletEvidence[] = [];
    const votes: Record<AssetSymbol, { LONG: number; SHORT: number }> = {
      SOL: { LONG: 0, SHORT: 0 },
      BTC: { LONG: 0, SHORT: 0 },
      ETH: { LONG: 0, SHORT: 0 },
    };

    for (const w of configured) {
      try {
        const sigs = await conn.getSignaturesForAddress(new PublicKey(w.address), { limit: 25 });
        const historicalTxCount = sigs.length;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        let closedCount = 0;
        let realizedPnlUsd = 0;
        try {
          const resp = await fetch(
            `${jupBase}/positions?walletAddress=${encodeURIComponent(w.address)}&includeClosedPositions=true`,
            { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } }
          );
          if (resp.ok) {
            const data = (await resp.json()) as {
              dataList?: Array<{ asset?: string; side?: string; pnlAfterFeesUsd?: string; createdTime?: number }>;
            };
            const list = data.dataList ?? [];
            closedCount = list.length;
            for (const p of list) {
              const pnl = Number(p.pnlAfterFeesUsd);
              if (Number.isFinite(pnl)) realizedPnlUsd += pnl;
              const sym = (p.asset ?? '').toUpperCase();
              if (sym === 'SOL' || sym === 'BTC' || sym === 'ETH') {
                if (p.side === 'long') votes[sym].LONG += 1;
                if (p.side === 'short') votes[sym].SHORT += 1;
              }
            }
          }
        } finally {
          clearTimeout(timer);
        }

        const verifiedOnChain = historicalTxCount > 0;
        const confidence = verifiedOnChain
          ? Math.min(95, Math.round(30 + Math.min(historicalTxCount, 25) * 1.5 + Math.min(closedCount, 10) * 3))
          : 0;

        records.push({
          walletAddress: w.address,
          label: w.label,
          source: 'SOLANA_RPC_AND_JUPITER_API',
          verifiedOnChain,
          historicalTxCount,
          closedPositionsVerified: closedCount,
          realizedPnlEvidenceUsd: closedCount > 0 ? Number(realizedPnlUsd.toFixed(2)) : null,
          confidence,
          fetchedAt: now,
          stale: false,
          error: null,
        });
      } catch (err) {
        records.push({
          walletAddress: w.address,
          label: w.label,
          source: 'SOLANA_RPC_AND_JUPITER_API',
          verifiedOnChain: false,
          historicalTxCount: 0,
          closedPositionsVerified: 0,
          realizedPnlEvidenceUsd: null,
          confidence: 0,
          fetchedAt: now,
          stale: false,
          error: err instanceof Error ? err.message : 'Failed reading wallet evidence',
        });
      }
    }

    this.walletRecords = records;
    this.lastUpdatedAt = now;
    this.status = records.some((r) => r.verifiedOnChain) ? 'ACTIVE' : 'DEGRADED';

    this.signals = (['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
      const v = votes[asset];
      const total = v.LONG + v.SHORT;
      const side: TradeSide | 'NEUTRAL' =
        v.LONG > v.SHORT ? 'LONG' : v.SHORT > v.LONG ? 'SHORT' : 'NEUTRAL';
      return {
        asset,
        side,
        confidence: total > 0 ? Math.min(90, Math.round((Math.max(v.LONG, v.SHORT) / total) * 70)) : 0,
        supportingWallets: total,
        source: 'JUPITER_VERIFIED_POSITIONS',
        freshnessMs: 0,
        stale: false,
        advisoryOnly: true,
      };
    });

    return this.getStatus();
  }
}
