import { Connection, PublicKey } from '@solana/web3.js';
import {
  SOLANA_GENESIS_HASHES,
  resolveJupiterPerpsApiBase,
  resolveMainnetExecutionLock,
  resolveNetworkRpcUrl,
} from './env.ts';
import {
  calculateLiquidationDistancePct,
  calculateLiquidationPrice,
  getMaxLeverageForSize,
} from './risk.ts';
import {
  decodeSerializedTransactionPrograms,
  validateTransactionProgramAllowlist,
} from './signer.ts';
import {
  AssetSymbol,
  JUPITER_CUSTODY_INFO,
  JUPITER_PERPS_PROGRAM_ID,
  JupiterMarketStats,
  JupiterPoolInfo,
  JupiterQuote,
  MarketSnapshot,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
  Position,
  PositionRequestRecord,
  TradeSide,
} from './types.ts';

const _jupResolved = resolveJupiterPerpsApiBase();
export const JUPITER_PERPS_API_ORIGIN = _jupResolved.origin;
export const JUPITER_PERPS_API_BASE = _jupResolved.base;
export const JUPITER_PERPS_DOCS_URL = 'https://perps-api.jup.ag/v2/docs';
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

async function fetchJsonWithTimeout<T>(url: string, init?: RequestInit, timeoutMs = 6000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'GODS-PERPS-AI/1.0',
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Jupiter Perps API HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJupiterMarketStats(asset: AssetSymbol): Promise<JupiterMarketStats> {
  const mint = JUPITER_CUSTODY_INFO[asset].mint;
  const raw = await fetchJsonWithTimeout<{
    price: string;
    priceChange24H: string;
    priceHigh24H: string;
    priceLow24H: string;
    volume: string;
  }>(`${JUPITER_PERPS_API_BASE}/market-stats?mint=${encodeURIComponent(mint)}`, undefined, 4500);
  const price = Number(raw.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid Jupiter market-stats price for ${asset}`);
  }
  return {
    mint,
    price,
    priceChange24hPct: Number(raw.priceChange24H) || 0,
    priceHigh24h: Number(raw.priceHigh24H) || price,
    priceLow24h: Number(raw.priceLow24H) || price,
    volume24hUsd: Number(raw.volume) || 0,
    fetchedAt: Date.now(),
  };
}

export async function fetchJupiterPoolInfo(asset: AssetSymbol): Promise<JupiterPoolInfo> {
  const mint = JUPITER_CUSTODY_INFO[asset].mint;
  const raw = await fetchJsonWithTimeout<{
    longAvailableLiquidity: string;
    longBorrowRatePercent: string;
    longUtilizationPercent: string;
    shortAvailableLiquidity: string;
    shortBorrowRatePercent: string;
    shortUtilizationPercent: string;
    openFeePercent: string;
    maxRequestExecutionSec: string;
    maxPriceImpactFeePercent: string;
  }>(`${JUPITER_PERPS_API_BASE}/pool-info?mint=${encodeURIComponent(mint)}`, undefined, 4500);
  return {
    mint,
    longAvailableLiquidityUsd: Number(raw.longAvailableLiquidity) || 0,
    shortAvailableLiquidityUsd: Number(raw.shortAvailableLiquidity) || 0,
    longBorrowRatePercentPerHour: Number(raw.longBorrowRatePercent) || 0,
    shortBorrowRatePercentPerHour: Number(raw.shortBorrowRatePercent) || 0,
    longUtilizationPercent: Number(raw.longUtilizationPercent) || 0,
    shortUtilizationPercent: Number(raw.shortUtilizationPercent) || 0,
    openFeePercent: Number(raw.openFeePercent) || 0.06,
    maxRequestExecutionSec: Number(raw.maxRequestExecutionSec) || 45,
    maxPriceImpactFeePercent: Number(raw.maxPriceImpactFeePercent) || 0.94,
    fetchedAt: Date.now(),
  };
}

export interface JupiterApiPositionItem {
  asset: string;
  assetMint: string;
  collateralToken: string;
  collateralMint: string;
  positionPubkey: string;
  side: 'long' | 'short';
  leverage: string;
  sizeUsd: string;
  collateralUsd: string;
  entryPriceUsd: string;
  markPriceUsd: string;
  liquidationPriceUsd: string;
  openFeesUsd: string;
  closeFeesUsd: string;
  borrowFeesUsd: string;
  totalFeesUsd: string;
  pnlAfterFeesUsd: string;
  pnlAfterFeesPct: string;
  createdTime: number;
  updatedTime: number;
  tpslRequests: Array<{
    positionRequestPubkey: string;
    requestType: 'tp' | 'sl';
    entirePosition: boolean;
    sizeUsd: string;
    sizePercentage: string;
    triggerPriceUsd: string | null;
    openTime: string;
  }>;
}

export interface RpcHealthCheck {
  network: 'DEVNET' | 'MAINNET';
  configured: boolean;
  rpcSource: 'ENV' | 'PUBLIC_DEFAULT';
  endpointMasked: string;
  healthy: boolean;
  latencyMs: number | null;
  slot: number | null;
  genesisHash: string | null;
  expectedGenesisHash: string;
  networkIdentityVerified: boolean;
  programAccountExists: boolean | null;
  programOwner: string | null;
  error: string | null;
  checkedAt: number;
}

export interface NetworkIdentityCheck {
  ok: boolean;
  network: 'DEVNET' | 'MAINNET';
  genesisHash: string | null;
  expectedGenesisHash: string;
  error: string | null;
}

export interface SerializedTxSimulationResult {
  simulated: boolean;
  ok: boolean;
  network: NetworkMode;
  networkIdentityVerified: boolean;
  programIdsFound: string[];
  error: string | null;
  logs: string[];
  unitsConsumed: number | null;
}

export interface OnChainPositionPdaCheck {
  asset: AssetSymbol;
  side: TradeSide;
  pda: string;
  exists: boolean;
  ownerVerified: boolean;
  ownerProgramId: string | null;
  lamports: number;
  dataBytes: number;
}

export interface PositionReconciliationDiscrepancy {
  kind: 'ORPHANED_ONCHAIN' | 'PHANTOM_LOCAL' | 'SIZE_DRIFT' | 'COLLATERAL_DRIFT' | 'UNVERIFIED_OWNER';
  asset: AssetSymbol | string;
  side: TradeSide | 'long' | 'short';
  positionId: string | null;
  positionPda: string;
  localSizeUsd: number | null;
  onChainSizeUsd: number | null;
  detail: string;
}

export interface JupiterReconciliationReport {
  checkedAt: number;
  network: NetworkMode;
  walletPubkey: string | null;
  onChainVerified: boolean;
  apiVerified: boolean;
  pdaPositionsFound: number;
  apiPositionsFound: number;
  matchedCount: number;
  paperPositionsCount: number;
  orphanedOnChain: JupiterApiPositionItem[];
  phantomLocalPositionIds: string[];
  discrepancies: PositionReconciliationDiscrepancy[];
  checkedPdas: OnChainPositionPdaCheck[];
  resolvedSignatures: Array<{
    signature: string;
    confirmationStatus: 'processed' | 'confirmed' | 'finalized' | 'not_found';
    err: string | null;
  }>;
  error: string | null;
}

/**
 * Authoritative Jupiter Perpetuals Adapter.
 * Uses documented OpenAPI endpoints from https://perps-api.jup.ag/v2/docs (server: /v1)
 * and official on-chain Program ID PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu.
 * Maintains strictly separate Solana RPC connections per network (no cross-network fallback).
 * Never fabricates signatures, fills, or execution results.
 */
export class JupiterPerpsAdapter {
  private mainnetRpcUrl: string;
  private devnetRpcUrl: string;
  private mainnetRpcSource: 'ENV' | 'PUBLIC_DEFAULT';
  private devnetRpcSource: 'ENV' | 'PUBLIC_DEFAULT';
  private mainnetRpcMasked: string;
  private devnetRpcMasked: string;
  private mainnetConn: Connection | null = null;
  private devnetConn: Connection | null = null;

  constructor(mainnetRpcUrl?: string, devnetRpcUrl?: string) {
    const mainnetResolved = resolveNetworkRpcUrl('MAINNET', mainnetRpcUrl);
    const devnetResolved = resolveNetworkRpcUrl('DEVNET', devnetRpcUrl);

    this.mainnetRpcUrl = mainnetResolved.url;
    this.mainnetRpcSource = mainnetResolved.source;
    this.mainnetRpcMasked = mainnetResolved.masked;

    this.devnetRpcUrl = devnetResolved.url;
    this.devnetRpcSource = devnetResolved.source;
    this.devnetRpcMasked = devnetResolved.masked;

    if (mainnetResolved.valid && mainnetResolved.url) {
      this.mainnetConn = new Connection(mainnetResolved.url, 'confirmed');
    }
    if (devnetResolved.valid && devnetResolved.url) {
      this.devnetConn = new Connection(devnetResolved.url, 'confirmed');
    }
    void this.warmCustodyCache();
  }

  private async warmCustodyCache() {
    await Promise.all(
      (['SOL', 'BTC', 'ETH', 'USDC'] as const).map((k) => deriveCustodyPda(k))
    );
  }

  private getConnectionForNetwork(network: 'DEVNET' | 'MAINNET'): {
    conn: Connection | null;
    url: string;
    configured: boolean;
    source: 'ENV' | 'PUBLIC_DEFAULT';
    masked: string;
  } {
    if (network === 'DEVNET') {
      return {
        conn: this.devnetConn,
        url: this.devnetRpcUrl,
        configured: this.devnetRpcSource === 'ENV',
        source: this.devnetRpcSource,
        masked: this.devnetRpcMasked,
      };
    }
    return {
      conn: this.mainnetConn,
      url: this.mainnetRpcUrl,
      configured: this.mainnetRpcSource === 'ENV',
      source: this.mainnetRpcSource,
      masked: this.mainnetRpcMasked,
    };
  }

  /**
   * Verifies that the configured RPC endpoint actually serves the expected Solana cluster
   * by checking its genesis hash. Fails closed on mismatch or error (never switches clusters).
   */
  async validateNetworkIdentity(network: 'DEVNET' | 'MAINNET'): Promise<NetworkIdentityCheck> {
    const expectedGenesisHash = SOLANA_GENESIS_HASHES[network];
    const { conn, url } = this.getConnectionForNetwork(network);
    if (!conn || !url) {
      return {
        ok: false,
        network,
        genesisHash: null,
        expectedGenesisHash,
        error: `${network} RPC URL is invalid or not initialized.`,
      };
    }
    try {
      const hashPromise = conn.getGenesisHash();
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${network} genesis hash check timeout (5s)`)), 5000)
      );
      const genesisHash = await Promise.race([hashPromise, timeoutPromise]);
      if (genesisHash !== expectedGenesisHash) {
        return {
          ok: false,
          network,
          genesisHash,
          expectedGenesisHash,
          error: `NETWORK MISMATCH: ${network} RPC returned genesis hash ${genesisHash}, expected ${expectedGenesisHash}. Refusing operation.`,
        };
      }
      return {
        ok: true,
        network,
        genesisHash,
        expectedGenesisHash,
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        network,
        genesisHash: null,
        expectedGenesisHash,
        error: err instanceof Error ? err.message : `Failed to verify ${network} genesis hash`,
      };
    }
  }

  async checkRpcHealth(network: 'DEVNET' | 'MAINNET' = 'MAINNET'): Promise<RpcHealthCheck> {
    const checkedAt = Date.now();
    const expectedGenesisHash = SOLANA_GENESIS_HASHES[network];
    const { conn, configured, source, masked } = this.getConnectionForNetwork(network);
    const started = Date.now();
    if (!conn) {
      return {
        network,
        configured,
        rpcSource: source,
        endpointMasked: masked,
        healthy: false,
        latencyMs: 0,
        slot: null,
        genesisHash: null,
        expectedGenesisHash,
        networkIdentityVerified: false,
        programAccountExists: null,
        programOwner: null,
        error: `${network} RPC URL is invalid (${masked}).`,
        checkedAt,
      };
    }
    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('RPC health check timeout (5s)')), 5000)
      );
      const [rawSlot, genesisHash] = await Promise.race([
        Promise.all([conn.getSlot('confirmed'), conn.getGenesisHash()]),
        timeoutPromise,
      ]);
      const slot = Number(rawSlot);
      const identityOk = genesisHash === expectedGenesisHash;
      let programAccountExists: boolean | null = null;
      let programOwner: string | null = null;
      if (identityOk) {
        try {
          const info = await conn.getAccountInfo(JUPITER_PROGRAM_PUBKEY, 'confirmed');
          programAccountExists = Boolean(info?.executable);
          programOwner = info?.owner ? info.owner.toBase58() : null;
        } catch {
          programAccountExists = null;
        }
      }
      return {
        network,
        configured,
        rpcSource: source,
        endpointMasked: masked,
        healthy: identityOk,
        latencyMs: Date.now() - started,
        slot,
        genesisHash,
        expectedGenesisHash,
        networkIdentityVerified: identityOk,
        programAccountExists,
        programOwner,
        error: identityOk
          ? null
          : `NETWORK MISMATCH: expected genesis ${expectedGenesisHash.slice(0, 10)}…, got ${genesisHash.slice(0, 10)}…`,
        checkedAt,
      };
    } catch (err) {
      return {
        network,
        configured,
        rpcSource: source,
        endpointMasked: masked,
        healthy: false,
        latencyMs: Date.now() - started,
        slot: null,
        genesisHash: null,
        expectedGenesisHash,
        networkIdentityVerified: false,
        programAccountExists: null,
        programOwner: null,
        error: err instanceof Error ? err.message : 'RPC unreachable',
        checkedAt,
      };
    }
  }

  /**
   * Read-only positions fetch from official Jupiter Perps REST API (GET /v1/positions).
   */
  async fetchApiPositions(walletAddress: string, includeClosed = false): Promise<{
    ok: boolean;
    count: number;
    positions: JupiterApiPositionItem[];
    error: string | null;
  }> {
    if (!walletAddress) {
      return { ok: false, count: 0, positions: [], error: 'Wallet public key not configured.' };
    }
    try {
      const res = await fetchJsonWithTimeout<{ dataList: JupiterApiPositionItem[]; count: number }>(
        `${JUPITER_PERPS_API_BASE}/positions?walletAddress=${encodeURIComponent(walletAddress)}&includeClosedPositions=${includeClosed ? 'true' : 'false'}`
      );
      return {
        ok: true,
        count: res.count ?? res.dataList?.length ?? 0,
        positions: res.dataList ?? [],
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        count: 0,
        positions: [],
        error: err instanceof Error ? err.message : 'Jupiter /v1/positions query failed',
      };
    }
  }

  async readOnChainPositions(walletPubkeyStr: string, network: 'DEVNET' | 'MAINNET' = 'MAINNET'): Promise<{
    verified: boolean;
    positionsFound: number;
    checkedPdas: OnChainPositionPdaCheck[];
    error: string | null;
  }> {
    if (!walletPubkeyStr) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: [],
        error: 'Signer public key is not configured for this network.',
      };
    }
    const { conn } = this.getConnectionForNetwork(network);
    if (!conn) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: [],
        error: `${network} RPC connection is not available.`,
      };
    }
    const identity = await this.validateNetworkIdentity(network);
    if (!identity.ok) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: [],
        error: identity.error,
      };
    }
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
      const checkedPdas: OnChainPositionPdaCheck[] = pairs.map((p, idx) => {
        const info = infos[idx];
        const ownerProgramId = info?.owner ? String(info.owner.toBase58()) : null;
        const ownerVerified = Boolean(info && ownerProgramId === JUPITER_PERPS_PROGRAM_ID && info.data.length >= 8);
        return {
          ...p,
          exists: Boolean(info),
          ownerVerified,
          ownerProgramId,
          lamports: info?.lamports !== undefined ? Number(info.lamports) : 0,
          dataBytes: info?.data?.length ?? 0,
        };
      });
      return {
        verified: true,
        positionsFound: checkedPdas.filter((c) => c.exists && c.ownerVerified).length,
        checkedPdas,
        error: null,
      };
    } catch (err) {
      return {
        verified: false,
        positionsFound: 0,
        checkedPdas: pairs.map((p) => ({
          ...p,
          exists: false,
          ownerVerified: false,
          ownerProgramId: null,
          lamports: 0,
          dataBytes: 0,
        })),
        error: err instanceof Error ? err.message : 'Failed reading position PDAs',
      };
    }
  }

  /**
   * Verifies pending transaction signatures directly against Solana RPC (never assumes outcomes).
   */
  async verifyPendingSignatures(
    signatures: string[],
    network: 'DEVNET' | 'MAINNET'
  ): Promise<
    Array<{
      signature: string;
      confirmationStatus: 'processed' | 'confirmed' | 'finalized' | 'not_found';
      err: string | null;
    }>
  > {
    const clean = Array.from(new Set(signatures.map((s) => s.trim()).filter(Boolean)));
    if (clean.length === 0) return [];
    const { conn } = this.getConnectionForNetwork(network);
    if (!conn) {
      return clean.map((signature) => ({
        signature,
        confirmationStatus: 'not_found',
        err: `${network} RPC connection unavailable`,
      }));
    }
    const identity = await this.validateNetworkIdentity(network);
    if (!identity.ok) {
      return clean.map((signature) => ({
        signature,
        confirmationStatus: 'not_found',
        err: identity.error ?? 'Network identity check failed',
      }));
    }
    const out: Array<{
      signature: string;
      confirmationStatus: 'processed' | 'confirmed' | 'finalized' | 'not_found';
      err: string | null;
    }> = [];
    for (let i = 0; i < clean.length; i += 100) {
      const batch = clean.slice(i, i + 100);
      try {
        const res = await conn.getSignatureStatuses(batch, { searchTransactionHistory: true });
        batch.forEach((sig, idx) => {
          const st = res.value[idx];
          if (!st) {
            out.push({ signature: sig, confirmationStatus: 'not_found', err: null });
          } else {
            out.push({
              signature: sig,
              confirmationStatus: st.confirmationStatus ?? 'processed',
              err: st.err ? JSON.stringify(st.err) : null,
            });
          }
        });
      } catch (err) {
        for (const sig of batch) {
          out.push({
            signature: sig,
            confirmationStatus: 'not_found',
            err: err instanceof Error ? err.message : 'getSignatureStatuses failed',
          });
        }
      }
    }
    return out;
  }

  /**
   * Reconciles local open positions & pending requests against live Solana RPC PDAs
   * and Jupiter Perpetuals API (`GET /v1/positions`).
   * - In PAPER mode: simulated paper positions remain isolated off-chain; if a signer pubkey
   *   is configured, checks Mainnet read-only to flag unexpected live exposure without closing Paper trades.
   * - In DEVNET/MAINNET: compares every open non-PAPER position against actual PDA & API state,
   *   surfacing orphaned on-chain positions, phantom local positions, and size/collateral drift.
   */
  async reconcilePositionsAgainstJupiter(params: {
    walletPubkey: string | null;
    network: NetworkMode;
    localPositions: Position[];
    pendingRequests?: PositionRequestRecord[];
  }): Promise<JupiterReconciliationReport> {
    const checkedAt = Date.now();
    const openLocal = params.localPositions.filter((p) => p.status !== 'CLOSED');
    const paperPositions = openLocal.filter((p) => p.mode === 'PAPER');
    const onChainLocal = openLocal.filter((p) => p.mode !== 'PAPER');

    const targetCluster: 'DEVNET' | 'MAINNET' =
      params.network === 'DEVNET' ? 'DEVNET' : 'MAINNET';

    const pendingSigs = (params.pendingRequests ?? [])
      .filter((r) => (r.status === 'PENDING' || r.status === 'SUBMITTED') && Boolean(r.txSignature))
      .map((r) => r.txSignature as string);

    const resolvedSignatures =
      params.network !== 'PAPER' && pendingSigs.length > 0
        ? await this.verifyPendingSignatures(pendingSigs, targetCluster)
        : [];

    if (!params.walletPubkey) {
      const needsOnChainCheck = onChainLocal.length > 0 || pendingSigs.length > 0;
      return {
        checkedAt,
        network: params.network,
        walletPubkey: null,
        onChainVerified: false,
        apiVerified: false,
        pdaPositionsFound: 0,
        apiPositionsFound: 0,
        matchedCount: 0,
        paperPositionsCount: paperPositions.length,
        orphanedOnChain: [],
        phantomLocalPositionIds: [],
        discrepancies: [],
        checkedPdas: [],
        resolvedSignatures,
        error:
          params.network === 'PAPER' || !needsOnChainCheck
            ? null
            : `No ${targetCluster} signer public key configured for on-chain reconciliation.`,
      };
    }

    const [pdaResult, apiResult] = await Promise.all([
      this.readOnChainPositions(params.walletPubkey, targetCluster),
      targetCluster === 'MAINNET'
        ? this.fetchApiPositions(params.walletPubkey, false)
        : Promise.resolve({
            ok: true,
            count: 0,
            positions: [] as JupiterApiPositionItem[],
            error: null as string | null,
          }),
    ]);

    const discrepancies: PositionReconciliationDiscrepancy[] = [];
    const phantomLocalPositionIds: string[] = [];
    const matchedOnChainPubkeys = new Set<string>();
    let matchedCount = 0;

    for (const pdaCheck of pdaResult.checkedPdas) {
      if (pdaCheck.exists && !pdaCheck.ownerVerified) {
        discrepancies.push({
          kind: 'UNVERIFIED_OWNER',
          asset: pdaCheck.asset,
          side: pdaCheck.side,
          positionId: null,
          positionPda: pdaCheck.pda,
          localSizeUsd: null,
          onChainSizeUsd: null,
          detail: `Account at derived PDA ${pdaCheck.pda} is owned by ${pdaCheck.ownerProgramId ?? 'unknown'}, not Jupiter Perps (${JUPITER_PERPS_PROGRAM_ID}).`,
        });
      }
    }

    const apiByPubkey = new Map<string, JupiterApiPositionItem>();
    for (const item of apiResult.positions) {
      if (item.positionPubkey) apiByPubkey.set(item.positionPubkey, item);
    }
    const pdaByKey = new Map<string, OnChainPositionPdaCheck>();
    for (const c of pdaResult.checkedPdas) {
      pdaByKey.set(c.pda, c);
    }

    for (const pos of onChainLocal) {
      const pdaCheck = pdaByKey.get(pos.positionPda);
      const apiPos = apiByPubkey.get(pos.positionPda);
      const existsOnChain = Boolean(pdaCheck?.exists && pdaCheck.ownerVerified) || Boolean(apiPos);

      if (!existsOnChain && (pdaResult.verified || apiResult.ok)) {
        phantomLocalPositionIds.push(pos.id);
        discrepancies.push({
          kind: 'PHANTOM_LOCAL',
          asset: pos.asset,
          side: pos.side,
          positionId: pos.id,
          positionPda: pos.positionPda,
          localSizeUsd: pos.sizeUsd,
          onChainSizeUsd: 0,
          detail: `Local ${pos.mode} position ${pos.id} (${pos.side} ${pos.asset}) has no active on-chain Jupiter PDA or API position.`,
        });
        continue;
      }

      if (apiPos) {
        matchedOnChainPubkeys.add(apiPos.positionPubkey);
        const remoteSize = Number(apiPos.sizeUsd);
        const remoteCollat = Number(apiPos.collateralUsd);
        if (Number.isFinite(remoteSize) && Math.abs(remoteSize - pos.sizeUsd) > Math.max(1, pos.sizeUsd * 0.01)) {
          discrepancies.push({
            kind: 'SIZE_DRIFT',
            asset: pos.asset,
            side: pos.side,
            positionId: pos.id,
            positionPda: pos.positionPda,
            localSizeUsd: pos.sizeUsd,
            onChainSizeUsd: remoteSize,
            detail: `Size drift on ${pos.asset} ${pos.side}: local $${pos.sizeUsd.toFixed(2)} vs Jupiter $${remoteSize.toFixed(2)}.`,
          });
        }
        if (
          Number.isFinite(remoteCollat) &&
          Math.abs(remoteCollat - pos.collateralUsd) > Math.max(1, pos.collateralUsd * 0.02)
        ) {
          discrepancies.push({
            kind: 'COLLATERAL_DRIFT',
            asset: pos.asset,
            side: pos.side,
            positionId: pos.id,
            positionPda: pos.positionPda,
            localSizeUsd: pos.collateralUsd,
            onChainSizeUsd: remoteCollat,
            detail: `Collateral drift on ${pos.asset} ${pos.side}: local $${pos.collateralUsd.toFixed(2)} vs Jupiter $${remoteCollat.toFixed(2)}.`,
          });
        }
      }
      if (existsOnChain) {
        matchedCount += 1;
        matchedOnChainPubkeys.add(pos.positionPda);
      }
    }

    const orphanedOnChain: JupiterApiPositionItem[] = [];
    for (const apiPos of apiResult.positions) {
      if (!matchedOnChainPubkeys.has(apiPos.positionPubkey)) {
        orphanedOnChain.push(apiPos);
        discrepancies.push({
          kind: 'ORPHANED_ONCHAIN',
          asset: apiPos.asset,
          side: apiPos.side,
          positionId: null,
          positionPda: apiPos.positionPubkey,
          localSizeUsd: null,
          onChainSizeUsd: Number(apiPos.sizeUsd) || null,
          detail: `Live Jupiter position ${apiPos.positionPubkey} (${apiPos.side.toUpperCase()} ${apiPos.asset}, $${apiPos.sizeUsd}) exists on-chain but is untracked locally.`,
        });
      }
    }
    // Also detect raw PDAs owned by Jupiter program that aren't tracked locally or already listed via API
    for (const c of pdaResult.checkedPdas) {
      if (c.exists && c.ownerVerified && !matchedOnChainPubkeys.has(c.pda) && !apiByPubkey.has(c.pda)) {
        discrepancies.push({
          kind: 'ORPHANED_ONCHAIN',
          asset: c.asset,
          side: c.side,
          positionId: null,
          positionPda: c.pda,
          localSizeUsd: null,
          onChainSizeUsd: null,
          detail: `On-chain Jupiter Position PDA ${c.pda} (${c.side} ${c.asset}, ${c.dataBytes} bytes) exists on ${targetCluster} without a matching local record.`,
        });
      }
    }

    return {
      checkedAt,
      network: params.network,
      walletPubkey: params.walletPubkey,
      onChainVerified: pdaResult.verified,
      apiVerified: apiResult.ok,
      pdaPositionsFound: pdaResult.positionsFound,
      apiPositionsFound: apiResult.count,
      matchedCount,
      paperPositionsCount: paperPositions.length,
      orphanedOnChain,
      phantomLocalPositionIds,
      discrepancies,
      checkedPdas: pdaResult.checkedPdas,
      resolvedSignatures,
      error: pdaResult.error ?? apiResult.error ?? null,
    };
  }

  /**
   * Read-only collateral deposit/withdrawal limits from official GET /v1/positions/collateral-limits.
   */
  async fetchCollateralLimits(inputMint: string, positionPubkey: string): Promise<Record<string, string>> {
    return fetchJsonWithTimeout<Record<string, string>>(
      `${JUPITER_PERPS_API_BASE}/positions/collateral-limits?inputMint=${encodeURIComponent(inputMint)}&positionPubkey=${encodeURIComponent(positionPubkey)}`
    );
  }

  /**
   * Unsigned transaction builders matching the documented Jupiter Perps OpenAPI spec.
   * NOTE: Unsigned serialized transactions are NEVER marked executed and NEVER signed automatically
   * while MAINNET_EXECUTION_LOCK=true or KMS/HSM signer review is pending.
   */
  async buildIncreasePositionTx(payload: {
    asset: AssetSymbol;
    inputToken: 'BTC' | 'ETH' | 'SOL' | 'USDC';
    inputTokenAmount: string;
    side: 'long' | 'short';
    maxSlippageBps: string;
    leverage?: string;
    sizeUsdDelta?: string;
    walletAddress: string;
    tpsl?: Array<{
      receiveToken: 'BTC' | 'ETH' | 'SOL' | 'USDC';
      entirePosition?: boolean;
      sizeUsdDelta?: string | null;
      triggerPrice: string;
      requestType: 'tp' | 'sl';
    }>;
  }): Promise<{ positionPubkey: string; quote: Record<string, unknown>; serializedTxBase64: string; txMetadata: Record<string, unknown> }> {
    return fetchJsonWithTimeout(`${JUPITER_PERPS_API_BASE}/positions/increase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async buildDecreasePositionTx(payload: {
    positionPubkey: string;
    receiveToken: 'BTC' | 'ETH' | 'SOL' | 'USDC';
    entirePosition?: boolean;
    collateralUsdDelta?: string;
    sizeUsdDelta?: string;
    maxSlippageBps?: string;
  }): Promise<{ positionPubkey: string; quote: Record<string, unknown>; serializedTxBase64: string; txMetadata: Record<string, unknown> }> {
    return fetchJsonWithTimeout(`${JUPITER_PERPS_API_BASE}/positions/decrease`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async buildCreateTpslTx(payload: {
    walletAddress: string;
    positionPubkey: string;
    transactionType?: 'instant' | 'mixed';
    tpsl: Array<{
      receiveToken: 'BTC' | 'ETH' | 'SOL' | 'USDC';
      entirePosition?: boolean;
      sizeUsdDelta?: string | null;
      triggerPrice: string;
      requestType: 'tp' | 'sl';
    }>;
  }): Promise<Record<string, unknown>> {
    return fetchJsonWithTimeout(`${JUPITER_PERPS_API_BASE}/tpsl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async buildUpdateTpslTx(payload: {
    positionRequestPubkey: string;
    triggerPrice: string;
    transactionType?: 'instant' | 'mixed';
  }): Promise<Record<string, unknown>> {
    return fetchJsonWithTimeout(`${JUPITER_PERPS_API_BASE}/tpsl`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  async buildCancelTpslTx(payload: { positionRequestPubkey: string }): Promise<Record<string, unknown>> {
    return fetchJsonWithTimeout(`${JUPITER_PERPS_API_BASE}/tpsl`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Simulate a base64 serialized transaction against Solana RPC without signing or broadcasting.
   */
  async simulateSerializedTransaction(
    serializedTxBase64: string,
    network: NetworkMode
  ): Promise<SerializedTxSimulationResult> {
    if (network === 'PAPER') {
      return {
        simulated: false,
        ok: false,
        network,
        networkIdentityVerified: false,
        programIdsFound: [],
        error: 'PAPER mode does not submit Solana transactions for simulation.',
        logs: [],
        unitsConsumed: null,
      };
    }
    try {
      const rawBytes = Buffer.from(serializedTxBase64, 'base64');
      if (rawBytes.length < 32) {
        return {
          simulated: false,
          ok: false,
          network,
          networkIdentityVerified: false,
          programIdsFound: [],
          error: 'Serialized transaction payload is malformed (too short).',
          logs: [],
          unitsConsumed: null,
        };
      }
      // 1. Decode transaction instructions and enforce program allowlist BEFORE RPC simulation
      const decoded = decodeSerializedTransactionPrograms(serializedTxBase64);
      if (!decoded.ok) {
        return {
          simulated: false,
          ok: false,
          network,
          networkIdentityVerified: false,
          programIdsFound: [],
          error: `Transaction decode failed: ${decoded.error}`,
          logs: [],
          unitsConsumed: null,
        };
      }
      const allowlist = validateTransactionProgramAllowlist(decoded.programIds);
      if (!allowlist.valid) {
        return {
          simulated: false,
          ok: false,
          network,
          networkIdentityVerified: false,
          programIdsFound: decoded.programIds,
          error: allowlist.error ?? 'Program allowlist rejected transaction.',
          logs: [],
          unitsConsumed: null,
        };
      }
      // 2. Always validate cluster genesis hash before sending any simulation payload
      const identity = await this.validateNetworkIdentity(network);
      if (!identity.ok) {
        return {
          simulated: false,
          ok: false,
          network,
          networkIdentityVerified: false,
          programIdsFound: decoded.programIds,
          error: identity.error ?? `${network} network identity verification failed.`,
          logs: [],
          unitsConsumed: null,
        };
      }
      const { url: endpoint } = this.getConnectionForNetwork(network);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let resp: Response;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'simulateTransaction',
            params: [
              serializedTxBase64,
              { encoding: 'base64', sigVerify: false, commitment: 'confirmed' },
            ],
          }),
        });
      } finally {
        clearTimeout(timer);
      }
      if (!resp.ok) {
        return {
          simulated: false,
          ok: false,
          network,
          networkIdentityVerified: true,
          programIdsFound: decoded.programIds,
          error: `RPC simulation HTTP ${resp.status}`,
          logs: [],
          unitsConsumed: null,
        };
      }
      const json = (await resp.json()) as {
        result?: { value?: { err?: unknown; logs?: string[]; unitsConsumed?: number } };
        error?: { message?: string };
      };
      if (json.error) {
        return {
          simulated: true,
          ok: false,
          network,
          networkIdentityVerified: true,
          programIdsFound: decoded.programIds,
          error: json.error.message || 'RPC simulation rejected',
          logs: [],
          unitsConsumed: null,
        };
      }
      const val = json.result?.value;
      const hasErr = val?.err !== null && val?.err !== undefined;
      return {
        simulated: true,
        ok: !hasErr,
        network,
        networkIdentityVerified: true,
        programIdsFound: decoded.programIds,
        error: hasErr ? JSON.stringify(val?.err) : null,
        logs: Array.isArray(val?.logs) ? val!.logs!.slice(0, 30) : [],
        unitsConsumed: typeof val?.unitsConsumed === 'number' ? val.unitsConsumed : null,
      };
    } catch (err) {
      return {
        simulated: false,
        ok: false,
        network,
        networkIdentityVerified: false,
        programIdsFound: [],
        error: err instanceof Error ? err.message : 'Simulation RPC failure',
        logs: [],
        unitsConsumed: null,
      };
    }
  }

  /**
   * Execution relay boundary (POST /v1/transaction/execute).
   * Always blocked while MAINNET_EXECUTION_LOCK=true.
   */
  async executeSignedTransaction(_payload: {
    action:
      | 'cancel-tpsl'
      | 'create-tpsl'
      | 'update-tpsl'
      | 'tpsl'
      | 'tpsl-with-fee'
      | 'increase-position'
      | 'increase-position-with-fee'
      | 'decrease-position'
      | 'decrease-position-with-fee';
    serializedTxBase64: string;
    network: NetworkMode;
  }): Promise<{ ok: false; status: 'BLOCKED'; reason: string }> {
    return {
      ok: false,
      status: 'BLOCKED',
      reason:
        'MAINNET_EXECUTION_LOCK active: signed transaction execution is strictly locked until all 12 release gates are verified and explicit owner approval is recorded.',
    };
  }

  async buildQuote(params: {
    market: MarketSnapshot;
    side: TradeSide;
    collateralUsd: number;
    leverage: number;
  }): Promise<JupiterQuote> {
    const { market, side, collateralUsd, leverage } = params;
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > MAX_LEVERAGE) {
      throw new Error(
        `Requested leverage (${leverage}x) violates universal GODS safety ceiling (1x–${MAX_LEVERAGE}x; X250 disabled).`
      );
    }
    if (
      !market.poolInfo ||
      typeof market.poolInfo.openFeePercent !== 'number' ||
      !Number.isFinite(market.poolInfo.openFeePercent) ||
      market.poolInfo.openFeePercent < 0
    ) {
      throw new Error(
        `Live Jupiter pool fee unavailable for ${market.asset}. Refusing to substitute baseline estimates.`
      );
    }
    const rawBorrowPct =
      side === 'LONG'
        ? market.poolInfo.longBorrowRatePercentPerHour
        : market.poolInfo.shortBorrowRatePercentPerHour;
    if (typeof rawBorrowPct !== 'number' || !Number.isFinite(rawBorrowPct) || rawBorrowPct < 0) {
      throw new Error(
        `Live Jupiter ${side} borrow rate unavailable for ${market.asset}. Refusing to substitute baseline estimates.`
      );
    }
    if (
      typeof market.estimatedSlippageBps !== 'number' ||
      !Number.isFinite(market.estimatedSlippageBps) ||
      market.estimatedSlippageBps < 0 ||
      market.slippageVerified === false
    ) {
      throw new Error(
        `Slippage could not be verified for ${market.asset}. Refusing quote generation.`
      );
    }

    const sizeUsd = Number((collateralUsd * leverage).toFixed(2));
    // Preserve actual Jupiter protocol tier info separately from GODS universal 5x ceiling
    const maxAllowedLeverageForSize = getMaxLeverageForSize(market.asset, sizeUsd);
    const effectiveLev = Math.min(leverage, maxAllowedLeverageForSize, MAX_LEVERAGE);
    const adjustedSize = Number((collateralUsd * effectiveLev).toFixed(2));
    const priceImpactBps = market.estimatedSlippageBps;
    const impactFactor = priceImpactBps / 10_000;
    const entryPrice =
      side === 'LONG'
        ? market.price * (1 + impactFactor)
        : market.price * (1 - impactFactor);

    const openFeeBps = market.poolInfo.openFeePercent * 100;
    const openFeeUsd = Number(((adjustedSize * openFeeBps) / 10_000).toFixed(4));
    const closeFeeUsd = openFeeUsd;
    const borrowRateBps = rawBorrowPct * 100;
    const borrowFeeHourlyUsd = Number(((adjustedSize * borrowRateBps) / 10_000).toFixed(4));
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
      godsMaxLeverage: MAX_LEVERAGE,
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
  }): { status: 'BLOCKED' | 'READY'; reason: string } {
    if (resolveMainnetExecutionLock()) {
      return {
        status: 'BLOCKED',
        reason: `MAINNET_EXECUTION_LOCK active: ${params.side} ${params.asset} ($${params.sizeUsd.toFixed(
          2
        )}) rejected before transaction build. Set MAINNET_EXECUTION_LOCK=false to enable Mainnet.`,
      };
    }
    if (!Number.isFinite(params.sizeUsd) || params.sizeUsd <= 0 || params.sizeUsd > MAX_NOTIONAL_USD) {
      return {
        status: 'BLOCKED',
        reason: `Order size $${params.sizeUsd.toFixed(2)} exceeds universal Mainnet notional ceiling ($${MAX_NOTIONAL_USD}).`,
      };
    }
    return {
      status: 'READY',
      reason: `Mainnet enabled: ${params.side} ${params.asset} ($${params.sizeUsd.toFixed(
        2
      )}) passed Jupiter Perps pre-flight boundary (program ${JUPITER_PERPS_PROGRAM_ID}). Submit via signed /api/jupiter/simulate or isolated trading wallet.`,
    };
  }

  getProtocolMetadata() {
    return {
      programId: JUPITER_PERPS_PROGRAM_ID,
      apiOrigin: JUPITER_PERPS_API_ORIGIN,
      apiBase: JUPITER_PERPS_API_BASE,
      apiReference: JUPITER_PERPS_DOCS_URL,
      positionAccountDocs: 'https://developers.jup.ag/docs/perps/position-account',
      rpcConfigured: this.mainnetRpcSource === 'ENV',
      rpcSource: this.mainnetRpcSource,
      rpcEndpointMasked: this.mainnetRpcMasked,
      devnetRpcConfigured: this.devnetRpcSource === 'ENV',
      devnetRpcSource: this.devnetRpcSource,
      devnetRpcEndpointMasked: this.devnetRpcMasked,
      custodies: (['SOL', 'BTC', 'ETH', 'USDC'] as const).map((k) => ({
        asset: k,
        ...JUPITER_CUSTODY_INFO[k],
        custodyPda: custodyPdaCache.get(k) ?? 'deriving…',
      })),
    };
  }
}
