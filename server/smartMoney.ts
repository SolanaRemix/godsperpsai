import { Connection, PublicKey } from '@solana/web3.js';
import { resolveJupiterPerpsApiBase, resolveNetworkRpcUrl } from './env.ts';
import { AssetSymbol, TradeSide } from './types.ts';

export const SMART_MONEY_MIN_TRADES = 50;
export const SMART_MONEY_MAX_DRAWDOWN_PCT = 20;
export const SMART_MONEY_STALE_AFTER_MS = 10 * 60_000;
const RECENT_ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60_000;
const MAX_SIG_PAGES = 5;
const SIG_PAGE_LIMIT = 50;

export interface RawJupiterPositionRecord {
  asset?: string;
  side?: string;
  pnlAfterFeesUsd?: string | number;
  closed?: boolean;
  status?: string;
  closeTime?: number | string | null;
  closedAt?: number | string | null;
  createdTime?: number | string | null;
  updatedTime?: number | string | null;
  collateralUsd?: string | number | null;
}

export interface VerifiedWalletEvidence {
  walletAddress: string;
  label: string;
  source: 'SOLANA_RPC_AND_JUPITER_API';
  verifiedOnChain: boolean;
  verifiedClosedRecords: boolean;
  historicalTxCount: number;
  signaturePagesFetched: number;
  closedPositionsVerified: number;
  openPositionsIgnored: number;
  realizedPnlEvidenceUsd: number | null;
  winRatePct: number | null;
  maxDrawdownPct: number | null;
  recentActivityWeight: number; // 0..1 weighting recent 30d closed trades
  performanceScore: number; // 0..100
  drawdownScore: number; // 0..100 (higher is safer)
  confidence: number; // 0..100
  eligible: boolean;
  rejectionReasons: string[];
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

export interface SmartMoneySignal {
  asset: AssetSymbol;
  side: TradeSide | 'NEUTRAL';
  confidence: number; // 0..100 (advisory only; NEVER overrides deterministic risk controls)
  directionalAgreementPct?: number; // 0..100 share of eligible votes agreeing on side
  supportingWallets: number;
  source: 'JUPITER_VERIFIED_POSITIONS';
  freshnessMs: number;
  stale: boolean;
  advisoryOnly: true;
}

export interface SmartMoneyConfirmationResult {
  confirmed: boolean;
  status: SmartMoneyStatusPublic['status'];
  supportingWallets: number;
  reason: string;
}

export interface SmartMoneyStatusPublic {
  providerId: string;
  configured: boolean;
  status: 'NOT_CONFIGURED' | 'ACTIVE' | 'DEGRADED';
  providerHealthy: boolean;
  lastError: string | null;
  lastRefreshDurationMs: number | null;
  trackedWalletsCount: number;
  eligibleWalletsCount: number;
  rejectedWalletsCount: number;
  deduplicatedCount: number;
  minTradesRequired: number;
  maxDrawdownAllowedPct: number;
  wallets: VerifiedWalletEvidence[];
  signals: SmartMoneySignal[];
  lastUpdatedAt: number | null;
  note: string;
}

export interface SmartMoneyProvider {
  readonly id: string;
  getStatus(): SmartMoneyStatusPublic;
  refresh(): Promise<SmartMoneyStatusPublic>;
  startLoop(intervalMs?: number): void;
  stopLoop(): void;
  evaluateConfirmation(asset: AssetSymbol, side: TradeSide): SmartMoneyConfirmationResult;
}

export interface SmartMoneyProviderOptions {
  walletsEnv?: string;
  staleAfterMs?: number;
  maxSigPages?: number;
  fetchSignaturesPage?: (address: string, before?: string) => Promise<Array<{ signature: string }>>;
  fetchPositions?: (address: string) => Promise<RawJupiterPositionRecord[]>;
  now?: () => number;
}

function normalizeTimestampMs(raw?: number | string | null): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Convert unix seconds to ms if obviously < 1e12
  return num < 1e12 ? num * 1000 : num;
}

/**
 * Strictly separates closed historical positions from open active positions.
 * Open positions must NEVER be counted as realized PnL or closed trade history.
 */
export function isClosedPositionRecord(rec: RawJupiterPositionRecord): boolean {
  if (rec.closed === true) return true;
  const st = String(rec.status ?? '').toLowerCase();
  if (st === 'closed' || st === 'liquidated') return true;
  if (st === 'open' || st === 'active' || rec.closed === false) return false;
  if (normalizeTimestampMs(rec.closeTime) !== null) return true;
  if (normalizeTimestampMs(rec.closedAt) !== null) return true;
  return false;
}

export interface WalletMetricsSummary {
  closedPositionsVerified: number;
  openPositionsIgnored: number;
  realizedPnlUsd: number | null;
  winRatePct: number | null;
  maxDrawdownPct: number | null;
  recentActivityWeight: number;
  performanceScore: number;
  drawdownScore: number;
  confidence: number;
  eligible: boolean;
  rejectionReasons: string[];
  assetVotes: Record<AssetSymbol, { LONG: number; SHORT: number }>;
}

export function evaluateWalletHistory(params: {
  positions: RawJupiterPositionRecord[];
  historicalTxCount: number;
  nowMs: number;
}): WalletMetricsSummary {
  const { positions, historicalTxCount, nowMs } = params;
  const closed: Array<{
    asset: AssetSymbol | null;
    side: TradeSide | null;
    pnl: number;
    ts: number;
  }> = [];
  let openIgnored = 0;

  for (const p of positions) {
    if (!isClosedPositionRecord(p)) {
      openIgnored += 1;
      continue;
    }
    const pnl = Number(p.pnlAfterFeesUsd);
    if (!Number.isFinite(pnl)) continue;
    const sym = String(p.asset ?? '').toUpperCase();
    const asset: AssetSymbol | null =
      sym === 'SOL' || sym === 'BTC' || sym === 'ETH' ? sym : null;
    const sideStr = String(p.side ?? '').toLowerCase();
    const side: TradeSide | null =
      sideStr === 'long' ? 'LONG' : sideStr === 'short' ? 'SHORT' : null;
    const ts =
      normalizeTimestampMs(p.closeTime) ??
      normalizeTimestampMs(p.closedAt) ??
      normalizeTimestampMs(p.updatedTime) ??
      normalizeTimestampMs(p.createdTime) ??
      0;
    closed.push({ asset, side, pnl, ts });
  }

  // Chronological order for accurate cumulative equity curve & max drawdown
  closed.sort((a, b) => a.ts - b.ts);

  let realizedSum = 0;
  let wins = 0;
  let recentCount = 0;
  let cumulative = 0;
  let peak = 0;
  let maxDrawdownUsd = 0;
  let maxPositivePeak = 0;
  let capitalBaseEstimate = 0;

  const assetVotes: Record<AssetSymbol, { LONG: number; SHORT: number }> = {
    SOL: { LONG: 0, SHORT: 0 },
    BTC: { LONG: 0, SHORT: 0 },
    ETH: { LONG: 0, SHORT: 0 },
  };

  for (const t of closed) {
    realizedSum += t.pnl;
    cumulative += t.pnl;
    if (t.pnl > 0) wins += 1;
    if (t.ts > 0 && nowMs - t.ts <= RECENT_ACTIVITY_WINDOW_MS) {
      recentCount += 1;
    }
    capitalBaseEstimate = Math.max(capitalBaseEstimate, Math.abs(t.pnl) * 5);
    if (cumulative > peak) {
      peak = cumulative;
      maxPositivePeak = Math.max(maxPositivePeak, peak);
    }
    const dd = peak - cumulative;
    if (dd > maxDrawdownUsd) maxDrawdownUsd = dd;
  }

  const closedCount = closed.length;
  const realizedPnlUsd = closedCount > 0 ? Number(realizedSum.toFixed(2)) : null;
  const winRatePct = closedCount > 0 ? Number(((wins / closedCount) * 100).toFixed(1)) : null;
  const ddDenom = Math.max(1, maxPositivePeak, capitalBaseEstimate, 100);
  const maxDrawdownPct =
    closedCount > 0 ? Number(Math.min(100, (maxDrawdownUsd / ddDenom) * 100).toFixed(2)) : null;
  const recentActivityWeight =
    closedCount > 0 ? Number(Math.min(1, recentCount / Math.min(closedCount, 20)).toFixed(2)) : 0;

  const rejectionReasons: string[] = [];
  if (historicalTxCount < SMART_MONEY_MIN_TRADES) {
    rejectionReasons.push(
      `Insufficient on-chain signature history (${historicalTxCount} < ${SMART_MONEY_MIN_TRADES}).`
    );
  }
  if (closedCount === 0) {
    rejectionReasons.push('Zero verified closed-position records.');
  } else if (closedCount < SMART_MONEY_MIN_TRADES) {
    rejectionReasons.push(
      `Insufficient verified closed positions (${closedCount} < ${SMART_MONEY_MIN_TRADES}).`
    );
  }
  if (realizedPnlUsd === null || realizedPnlUsd <= 0) {
    rejectionReasons.push(
      `Realized net performance is non-positive (${realizedPnlUsd === null ? 'unavailable' : `$${realizedPnlUsd.toFixed(2)}`}).`
    );
  }
  if (maxDrawdownPct === null || maxDrawdownPct >= SMART_MONEY_MAX_DRAWDOWN_PCT) {
    rejectionReasons.push(
      `Historical max drawdown (${maxDrawdownPct === null ? 'unknown' : `${maxDrawdownPct.toFixed(2)}%`}) exceeds <${SMART_MONEY_MAX_DRAWDOWN_PCT}% cap.`
    );
  }

  const eligible = rejectionReasons.length === 0;
  const drawdownScore =
    maxDrawdownPct === null
      ? 0
      : Math.max(0, Math.min(100, Math.round(100 - (maxDrawdownPct / SMART_MONEY_MAX_DRAWDOWN_PCT) * 100)));
  const pnlFactor = realizedPnlUsd && realizedPnlUsd > 0 ? Math.min(40, Math.log10(1 + realizedPnlUsd) * 10) : 0;
  const winFactor = winRatePct !== null ? Math.min(30, winRatePct * 0.45) : 0;
  const depthFactor = Math.min(15, (closedCount / SMART_MONEY_MIN_TRADES) * 10);
  const recencyFactor = recentActivityWeight * 15;
  const performanceScore = Math.max(0, Math.min(100, Math.round(pnlFactor + winFactor + depthFactor + recencyFactor)));
  const confidence = eligible
    ? Math.max(0, Math.min(95, Math.round(performanceScore * 0.65 + drawdownScore * 0.35)))
    : 0;

  // Only eligible wallets contribute directional votes (weighted by recent 30d closed trades)
  if (eligible) {
    const recentClosed = closed.filter(
      (t) => t.ts === 0 || nowMs - t.ts <= RECENT_ACTIVITY_WINDOW_MS
    );
    const votePool = recentClosed.length > 0 ? recentClosed.slice(-20) : closed.slice(-20);
    for (const t of votePool) {
      if (t.asset && t.side) {
        assetVotes[t.asset][t.side] += 1;
      }
    }
  }

  return {
    closedPositionsVerified: closedCount,
    openPositionsIgnored: openIgnored,
    realizedPnlUsd,
    winRatePct,
    maxDrawdownPct,
    recentActivityWeight,
    performanceScore,
    drawdownScore,
    confidence,
    eligible,
    rejectionReasons,
    assetVotes,
  };
}

/**
 * Authoritative Smart Money Background Intelligence Provider.
 * - Never fabricates wallets, trades, or realized PnL.
 * - Deduplicates configured wallet addresses strictly by normalized Solana base58 pubkey.
 * - Paginates on-chain signatures and requires verified closed-position PnL records.
 * - Enforces >=50 verified trades, positive net realized PnL, and <20% max drawdown.
 * - Rejects stale data and reports provider health / errors honestly.
 * - Advisory signals can NEVER override deterministic risk controls.
 */
export class JupiterSmartMoneyProvider implements SmartMoneyProvider {
  readonly id = 'jupiter-verified-rpc';
  private walletRecords: VerifiedWalletEvidence[] = [];
  private signals: SmartMoneySignal[] = [];
  private lastUpdatedAt: number | null = null;
  private lastError: string | null = null;
  private lastRefreshDurationMs: number | null = null;
  private deduplicatedCount = 0;
  private status: SmartMoneyStatusPublic['status'] = 'NOT_CONFIGURED';
  private refreshInFlight = false;
  private timer: NodeJS.Timeout | null = null;
  private opts: SmartMoneyProviderOptions;

  constructor(opts: SmartMoneyProviderOptions = {}) {
    this.opts = opts;
  }

  private getNow(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private getStaleAfterMs(): number {
    return this.opts.staleAfterMs ?? SMART_MONEY_STALE_AFTER_MS;
  }

  private readConfiguredWallets(): Array<{ address: string; label: string }> {
    const raw = (this.opts.walletsEnv ?? process.env.SMART_MONEY_WALLETS ?? '').trim();
    if (!raw) {
      this.deduplicatedCount = 0;
      return [];
    }
    const seen = new Set<string>();
    const entries: Array<{ address: string; label: string }> = [];
    let dupes = 0;
    for (const part of raw.split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const [addrPart, labelPart] = cleaned.split(':');
      const addr = (addrPart ?? '').trim();
      try {
        const pk = new PublicKey(addr);
        const normalized = pk.toBase58();
        if (seen.has(normalized)) {
          dupes += 1;
          continue;
        }
        seen.add(normalized);
        entries.push({
          address: normalized,
          label: (
            labelPart ?? `Trader ${normalized.slice(0, 4)}…${normalized.slice(-4)}`
          ).trim(),
        });
      } catch {
        // Ignore invalid pubkey entries silently without fabricating placeholders
      }
    }
    this.deduplicatedCount = dupes;
    return entries.slice(0, 20);
  }

  startLoop(intervalMs = Number(process.env.SMART_MONEY_REFRESH_MS || 5 * 60_000)): void {
    if (this.timer) return;
    const safeMs = Math.max(30_000, intervalMs);
    void this.refresh().catch(() => {});
    this.timer = setInterval(() => {
      void this.refresh().catch(() => {});
    }, safeMs);
  }

  stopLoop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getStatus(): SmartMoneyStatusPublic {
    const configuredWallets = this.readConfiguredWallets();
    const now = this.getNow();
    const staleAfter = this.getStaleAfterMs();

    if (configuredWallets.length === 0) {
      return {
        providerId: this.id,
        configured: false,
        status: 'NOT_CONFIGURED',
        providerHealthy: false,
        lastError: this.lastError,
        lastRefreshDurationMs: this.lastRefreshDurationMs,
        trackedWalletsCount: 0,
        eligibleWalletsCount: 0,
        rejectedWalletsCount: 0,
        deduplicatedCount: this.deduplicatedCount,
        minTradesRequired: SMART_MONEY_MIN_TRADES,
        maxDrawdownAllowedPct: SMART_MONEY_MAX_DRAWDOWN_PCT,
        wallets: [],
        signals: [],
        lastUpdatedAt: null,
        note: 'Set SMART_MONEY_WALLETS="pubkey1:Label,pubkey2:Label" to track verified public Jupiter Perps traders. Zero wallets are fabricated.',
      };
    }

    const walletsWithFreshness = this.walletRecords.map((w) => ({
      ...w,
      stale: now - w.fetchedAt > staleAfter,
    }));
    const allStale =
      this.lastUpdatedAt === null || now - this.lastUpdatedAt > staleAfter;
    const eligibleWalletsCount = walletsWithFreshness.filter(
      (w) => w.eligible && !w.stale
    ).length;
    const rejectedWalletsCount = walletsWithFreshness.filter(
      (w) => !w.eligible || w.stale
    ).length;
    const effectiveStatus: SmartMoneyStatusPublic['status'] =
      allStale || eligibleWalletsCount === 0 || this.status !== 'ACTIVE'
        ? 'DEGRADED'
        : 'ACTIVE';

    return {
      providerId: this.id,
      configured: true,
      status: effectiveStatus,
      providerHealthy: effectiveStatus === 'ACTIVE' && eligibleWalletsCount > 0,
      lastError: allStale && !this.lastError ? 'Smart Money telemetry is stale.' : this.lastError,
      lastRefreshDurationMs: this.lastRefreshDurationMs,
      trackedWalletsCount: configuredWallets.length,
      eligibleWalletsCount,
      rejectedWalletsCount,
      deduplicatedCount: this.deduplicatedCount,
      minTradesRequired: SMART_MONEY_MIN_TRADES,
      maxDrawdownAllowedPct: SMART_MONEY_MAX_DRAWDOWN_PCT,
      wallets: walletsWithFreshness,
      signals: this.signals.map((s) => ({
        ...s,
        freshnessMs: this.lastUpdatedAt ? Math.max(0, now - this.lastUpdatedAt) : staleAfter + 1,
        stale: allStale,
      })),
      lastUpdatedAt: this.lastUpdatedAt,
      note: 'Advisory telemetry backed by paginated Solana RPC signatures and verified Jupiter closed-position PnL (>=50 trades, net PnL > $0, max drawdown < 20%). Cannot override risk controls.',
    };
  }

  evaluateConfirmation(asset: AssetSymbol, side: TradeSide): SmartMoneyConfirmationResult {
    const snap = this.getStatus();
    if (!snap.configured) {
      return {
        confirmed: false,
        status: 'NOT_CONFIGURED',
        supportingWallets: 0,
        reason: 'Smart Money provider is NOT_CONFIGURED (SMART_MONEY_WALLETS unset).',
      };
    }
    if (snap.status !== 'ACTIVE' || !snap.providerHealthy) {
      return {
        confirmed: false,
        status: snap.status,
        supportingWallets: 0,
        reason: snap.lastError ?? 'Smart Money provider is DEGRADED or lacks eligible verified wallets.',
      };
    }
    const signal = snap.signals.find((s) => s.asset === asset);
    if (!signal || signal.stale) {
      return {
        confirmed: false,
        status: 'DEGRADED',
        supportingWallets: 0,
        reason: `Smart Money signal for ${asset} is missing or stale.`,
      };
    }
    if (signal.side !== side || signal.supportingWallets <= 0) {
      return {
        confirmed: false,
        status: snap.status,
        supportingWallets: signal.supportingWallets,
        reason: `Smart Money signal for ${asset} is ${signal.side} (requires ${side} confirmation from eligible wallets).`,
      };
    }
    return {
      confirmed: true,
      status: snap.status,
      supportingWallets: signal.supportingWallets,
      reason: `Verified Smart Money aligns ${side} ${asset} (${signal.supportingWallets} supporting votes, ${snap.eligibleWalletsCount} eligible wallet(s)).`,
    };
  }

  async refresh(): Promise<SmartMoneyStatusPublic> {
    if (this.refreshInFlight) return this.getStatus();
    this.refreshInFlight = true;
    const started = this.getNow();
    try {
      const configured = this.readConfiguredWallets();
      if (configured.length === 0) {
        this.status = 'NOT_CONFIGURED';
        this.walletRecords = [];
        this.signals = [];
        this.lastUpdatedAt = null;
        this.lastError = null;
        this.lastRefreshDurationMs = 0;
        return this.getStatus();
      }

      const maxPages = this.opts.maxSigPages ?? MAX_SIG_PAGES;
      const rpc = resolveNetworkRpcUrl('MAINNET');
      const jupBase = resolveJupiterPerpsApiBase().base;
      const needsDefaultRpc = !this.opts.fetchSignaturesPage;
      if (needsDefaultRpc && (!rpc.valid || !rpc.url)) {
        this.status = 'DEGRADED';
        this.lastError = 'Solana Mainnet RPC URL is invalid for Smart Money verification.';
        this.lastRefreshDurationMs = this.getNow() - started;
        return this.getStatus();
      }
      const conn = needsDefaultRpc ? new Connection(rpc.url, 'confirmed') : null;
      const now = this.getNow();
      const records: VerifiedWalletEvidence[] = [];
      const aggregateVotes: Record<AssetSymbol, { LONG: number; SHORT: number }> = {
        SOL: { LONG: 0, SHORT: 0 },
        BTC: { LONG: 0, SHORT: 0 },
        ETH: { LONG: 0, SHORT: 0 },
      };
      let hadError = false;
      let firstError: string | null = null;

      for (const w of configured) {
        try {
          // Paginate on-chain signature history
          const seenSigs = new Set<string>();
          let before: string | undefined;
          let pagesFetched = 0;
          for (let page = 0; page < maxPages; page++) {
            const batch = this.opts.fetchSignaturesPage
              ? await this.opts.fetchSignaturesPage(w.address, before)
              : await conn!.getSignaturesForAddress(new PublicKey(w.address), {
                  limit: SIG_PAGE_LIMIT,
                  ...(before ? { before } : {}),
                });
            pagesFetched += 1;
            if (!Array.isArray(batch) || batch.length === 0) break;
            for (const s of batch) {
              if (s?.signature) seenSigs.add(s.signature);
            }
            if (batch.length < SIG_PAGE_LIMIT) break;
            before = batch[batch.length - 1]?.signature;
            if (!before) break;
          }
          const historicalTxCount = seenSigs.size;

          let positions: RawJupiterPositionRecord[] = [];
          if (this.opts.fetchPositions) {
            positions = await this.opts.fetchPositions(w.address);
          } else {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 5000);
            try {
              const resp = await fetch(
                `${jupBase}/positions?walletAddress=${encodeURIComponent(w.address)}&includeClosedPositions=true`,
                { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json' } }
              );
              if (!resp.ok) {
                throw new Error(`Jupiter positions HTTP ${resp.status}`);
              }
              const data = (await resp.json()) as { dataList?: RawJupiterPositionRecord[] };
              positions = data.dataList ?? [];
            } finally {
              clearTimeout(timer);
            }
          }

          const metrics = evaluateWalletHistory({
            positions,
            historicalTxCount,
            nowMs: now,
          });

          if (metrics.eligible) {
            for (const asset of ['SOL', 'BTC', 'ETH'] as AssetSymbol[]) {
              aggregateVotes[asset].LONG += metrics.assetVotes[asset].LONG;
              aggregateVotes[asset].SHORT += metrics.assetVotes[asset].SHORT;
            }
          }

          records.push({
            walletAddress: w.address,
            label: w.label,
            source: 'SOLANA_RPC_AND_JUPITER_API',
            verifiedOnChain: historicalTxCount > 0,
            verifiedClosedRecords: metrics.closedPositionsVerified > 0,
            historicalTxCount,
            signaturePagesFetched: pagesFetched,
            closedPositionsVerified: metrics.closedPositionsVerified,
            openPositionsIgnored: metrics.openPositionsIgnored,
            realizedPnlEvidenceUsd: metrics.realizedPnlUsd,
            winRatePct: metrics.winRatePct,
            maxDrawdownPct: metrics.maxDrawdownPct,
            recentActivityWeight: metrics.recentActivityWeight,
            performanceScore: metrics.performanceScore,
            drawdownScore: metrics.drawdownScore,
            confidence: metrics.confidence,
            eligible: metrics.eligible,
            rejectionReasons: metrics.rejectionReasons,
            fetchedAt: now,
            stale: false,
            error: null,
          });
        } catch (err) {
          hadError = true;
          const msg = err instanceof Error ? err.message : 'Failed reading wallet evidence';
          if (!firstError) firstError = msg;
          records.push({
            walletAddress: w.address,
            label: w.label,
            source: 'SOLANA_RPC_AND_JUPITER_API',
            verifiedOnChain: false,
            verifiedClosedRecords: false,
            historicalTxCount: 0,
            signaturePagesFetched: 0,
            closedPositionsVerified: 0,
            openPositionsIgnored: 0,
            realizedPnlEvidenceUsd: null,
            winRatePct: null,
            maxDrawdownPct: null,
            recentActivityWeight: 0,
            performanceScore: 0,
            drawdownScore: 0,
            confidence: 0,
            eligible: false,
            rejectionReasons: [`Provider fetch failed: ${msg}`],
            fetchedAt: now,
            stale: false,
            error: msg,
          });
        }
      }

      this.walletRecords = records;
      this.lastUpdatedAt = now;
      this.lastError = hadError ? firstError : null;
      this.lastRefreshDurationMs = Math.max(0, this.getNow() - started);

      const eligibleCount = records.filter((r) => r.eligible).length;
      this.status = eligibleCount > 0 ? 'ACTIVE' : 'DEGRADED';

      this.signals = (['SOL', 'BTC', 'ETH'] as AssetSymbol[]).map((asset) => {
        const v = aggregateVotes[asset];
        const total = v.LONG + v.SHORT;
        const side: TradeSide | 'NEUTRAL' =
          v.LONG > v.SHORT ? 'LONG' : v.SHORT > v.LONG ? 'SHORT' : 'NEUTRAL';
        const agreementPct =
          total > 0 ? Math.round((Math.max(v.LONG, v.SHORT) / total) * 100) : 0;
        return {
          asset,
          side,
          confidence:
            total > 0 ? Math.min(90, Math.round((Math.max(v.LONG, v.SHORT) / total) * 80)) : 0,
          directionalAgreementPct: agreementPct,
          supportingWallets: total,
          source: 'JUPITER_VERIFIED_POSITIONS',
          freshnessMs: 0,
          stale: false,
          advisoryOnly: true,
        };
      });

      return this.getStatus();
    } finally {
      this.refreshInFlight = false;
    }
  }
}
