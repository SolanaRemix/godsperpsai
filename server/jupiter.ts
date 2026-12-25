import { Connection, PublicKey } from '@solana/web3.js';
import {
  calculateLiquidationDistancePct,
  calculateLiquidationPrice,
  getMaxLeverageForSize,
} from './risk.ts';
import {
  AssetSymbol,
  JUPITER_CUSTODY_INFO,
  JUPITER_PERPS_PROGRAM_ID,
  JupiterQuote,
  MarketSnapshot,
  TradeSide,
} from './types.ts';

export const JUPITER_OPEN_CLOSE_FEE_BPS = 6; // 0.06% standard Jupiter Perps base fee

export const JUPITER_PROGRAM_PUBKEY = new PublicKey(JUPITER_PERPS_PROGRAM_ID);

const encoder = new TextEncoder();
const custodyPdaCache = new Map<AssetSymbol | 'USDC', string>();

export async function deriveCustodyPda(asset: AssetSymbol | 'USDC'): Promise<string> {
  const cached = custodyPdaCache.get(asset);
  if (cached) return cached;
  const mint = new PublicKey(JUPITER_CUSTODY_INFO[asset].mint);
  const [pda] = await PublicKey.findProgramAddress(
    [encoder.encode('custody'), mint.toBytes()],
    JUPITER_PROGRAM_PUBKEY
  );
  const addr = pda.toBase58();
  custodyPdaCache.set(asset, addr);
  return addr;
}

export async function derivePositionPda(
  walletPubkeyStr: string,
  asset: AssetSymbol,
  side: TradeSide
): Promise<string> {
  try {
    const owner = new PublicKey(walletPubkeyStr);
    const custodyAddr = await deriveCustodyPda(asset);
    const custody = new PublicKey(custodyAddr);
    const collateralCustody =
      side === 'LONG'
        ? custody
        : new PublicKey(await deriveCustodyPda('USDC'));
    const sideSeed = new Uint8Array([side === 'LONG' ? 1 : 2]);
    const [pda] = await PublicKey.findProgramAddress(
      [
        encoder.encode('position'),
        owner.toBytes(),
        custody.toBytes(),
        collateralCustody.toBytes(),
        sideSeed,
      ],
      JUPITER_PROGRAM_PUBKEY
    );
    return pda.toBase58();
  } catch {
    return `paper-pda-${asset.toLowerCase()}-${side.toLowerCase()}-${walletPubkeyStr.slice(0, 8)}`;
  }
}

export interface RpcHealthCheck {
  configured: boolean;
  endpointMasked: string;
  healthy: boolean;
  latencyMs: number | null;
  slot: number | null;
  programAccountExists: boolean | null;
  error: string | null;
  checkedAt: number;
}

export class JupiterPerpsAdapter {
  private rpcUrl: string;
  private connection: Connection | null = null;

  constructor(rpcUrl?: string) {
    this.rpcUrl = (rpcUrl ?? process.env.SOLANA_RPC_URL ?? '').trim();
    if (this.rpcUrl && /^https?:\/\//i.test(this.rpcUrl)) {
      this.connection = new Connection(this.rpcUrl, 'confirmed');
    }
    // Warm custody PDA cache asynchronously
    void this.warmCustodyCache();
  }

  private async warmCustodyCache() {
    await Promise.all(
      (['SOL', 'BTC', 'ETH', 'USDC'] as const).map((k) => deriveCustodyPda(k))
    );
  }

  private getMaskedEndpoint(): string {
    if (!this.rpcUrl) return 'Not configured (public mainnet fallback read-only)';
    try {
      const u = new URL(this.rpcUrl);
      return `${u.protocol}//${u.host}${u.pathname !== '/' ? '/…' : ''}`;
    } catch {
      return 'Invalid RPC URL format';
    }
  }

  async checkRpcHealth(): Promise<RpcHealthCheck> {
    const checkedAt = Date.now();
    const targetUrl = this.rpcUrl || 'https://api.mainnet-beta.solana.com';
    const conn = this.connection ?? new Connection(targetUrl, 'confirmed');
    const started = Date.now();
    try {
      const slotPromise = conn.getSlot('confirmed');
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('RPC health check timeout (5s)')), 5000)
      );
      const rawSlot = await Promise.race([slotPromise, timeoutPromise]);
      const slot = Number(rawSlot);
      let programAccountExists: boolean | null = null;
      try {
        const info = await conn.getAccountInfo(JUPITER_PROGRAM_PUBKEY, 'confirmed');
        programAccountExists = Boolean(info?.executable);
      } catch {
        programAccountExists = null;
      }
      return {
        configured: Boolean(this.rpcUrl),
        endpointMasked: this.getMaskedEndpoint(),
        healthy: true,
        latencyMs: Date.now() - started,
        slot,
        programAccountExists,
        error: null,
        checkedAt,
      };
    } catch (err) {
      return {
        configured: Boolean(this.rpcUrl),
        endpointMasked: this.getMaskedEndpoint(),
        healthy: false,
        latencyMs: Date.now() - started,
        slot: null,
        programAccountExists: null,
        error: err instanceof Error ? err.message : 'RPC unreachable',
        checkedAt,
      };
    }
  }

  async readOnChainPositions(walletPubkeyStr: string): Promise<{
    verified: boolean;
    positionsFound: number;
    checkedPdas: Array<{ asset: AssetSymbol; side: TradeSide; pda: string; exists: boolean }>;
    error: string | null;
  }> {
    if (!walletPubkeyStr) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: [],
        error: 'TRADING_SIGNER_PUBKEY is not configured.',
      };
    }
    const targetUrl = this.rpcUrl || 'https://api.mainnet-beta.solana.com';
    const conn = this.connection ?? new Connection(targetUrl, 'confirmed');
    const assets: AssetSymbol[] = ['SOL', 'BTC', 'ETH'];
    const sides: TradeSide[] = ['LONG', 'SHORT'];
    const pairs: Array<{ asset: AssetSymbol; side: TradeSide; pda: string }> = [];
    for (const asset of assets) {
      for (const side of sides) {
        pairs.push({
          asset,
          side,
          pda: await derivePositionPda(walletPubkeyStr, asset, side),
        });
      }
    }

    try {
      const pubkeys = pairs.map((p) => new PublicKey(p.pda));
      const infos = await conn.getMultipleAccountsInfo(pubkeys, 'confirmed');
      const checkedPdas = pairs.map((p, idx) => ({
        ...p,
        exists: Boolean(infos[idx]),
      }));
      return {
        verified: true,
        positionsFound: checkedPdas.filter((c) => c.exists).length,
        checkedPdas,
        error: null,
      };
    } catch (err) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: pairs.map((p) => ({ ...p, exists: false })),
        error: err instanceof Error ? err.message : 'Failed reading position PDAs',
      };
    }
  }

  async buildQuote(params: {
    market: MarketSnapshot;
    side: TradeSide;
    collateralUsd: number;
    leverage: number;
  }): Promise<JupiterQuote> {
    const { market, side, collateralUsd, leverage } = params;
    const sizeUsd = Number((collateralUsd * leverage).toFixed(2));
    const maxAllowedLeverageForSize = getMaxLeverageForSize(market.asset, sizeUsd);
    const effectiveLev = Math.min(leverage, maxAllowedLeverageForSize);
    const adjustedSize = Number((collateralUsd * effectiveLev).toFixed(2));
    const priceImpactBps = market.estimatedSlippageBps;
    const impactFactor = priceImpactBps / 10_000;
    const entryPrice =
      side === 'LONG'
        ? market.price * (1 + impactFactor)
        : market.price * (1 - impactFactor);

    const openFeeUsd = Number(
      ((adjustedSize * JUPITER_OPEN_CLOSE_FEE_BPS) / 10_000).toFixed(4)
    );
    const closeFeeUsd = openFeeUsd;
    const borrowFeeHourlyUsd = Number(
      ((adjustedSize * market.borrowRateHourlyBps) / 10_000).toFixed(4)
    );
    const estimatedLiquidationPrice = calculateLiquidationPrice(
      entryPrice,
      effectiveLev,
      side
    );
    const liquidationDistancePct = calculateLiquidationDistancePct(
      entryPrice,
      estimatedLiquidationPrice,
      side
    );

    const custodyPubkey = await deriveCustodyPda(market.asset);
    const collateralCustodyPubkey =
      side === 'LONG' ? custodyPubkey : await deriveCustodyPda('USDC');

    return {
      asset: market.asset,
      side,
      collateralUsd,
      sizeUsd: adjustedSize,
      leverage: effectiveLev,
      entryPrice,
      markPrice: market.price,
      priceImpactBps,
      openFeeUsd,
      closeFeeUsd,
      borrowFeeHourlyUsd,
      estimatedLiquidationPrice,
      liquidationDistancePct,
      maxAllowedLeverageForSize,
      protocolProgramId: JUPITER_PERPS_PROGRAM_ID,
      custodyPubkey,
      collateralCustodyPubkey,
      timestamp: Date.now(),
    };
  }

  attemptMainnetOrder(params: {
    asset: AssetSymbol;
    side: TradeSide;
    sizeUsd: number;
  }): { status: 'BLOCKED'; reason: string } {
    return {
      status: 'BLOCKED',
      reason: `MAINNET_EXECUTION_LOCK active: ${params.side} ${params.asset} ($${params.sizeUsd.toFixed(
        2
      )}) rejected before transaction build. Complete all 12 release gates and grant explicit owner approval first.`,
    };
  }

  getProtocolMetadata() {
    return {
      programId: JUPITER_PERPS_PROGRAM_ID,
      apiReference: 'https://perps-api.jup.ag/v2/docs',
      positionAccountDocs: 'https://developers.jup.ag/docs/perps/position-account',
      rpcConfigured: Boolean(this.rpcUrl),
      rpcEndpointMasked: this.getMaskedEndpoint(),
      custodies: (['SOL', 'BTC', 'ETH', 'USDC'] as const).map((k) => ({
        asset: k,
        ...JUPITER_CUSTODY_INFO[k],
        custodyPda: custodyPdaCache.get(k) ?? 'deriving…',
      })),
    };
  }
}
