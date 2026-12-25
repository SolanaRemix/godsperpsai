import crypto from 'node:crypto';
import { generateHybridDecision } from './aiEngine.ts';
import {
  derivePositionPda,
  JUPITER_OPEN_CLOSE_FEE_BPS,
  JupiterPerpsAdapter,
} from './jupiter.ts';
import { LiveMarketFeed } from './market.ts';
import {
  calculateLiquidationPrice,
  computeEquityUsd,
  evaluateTradeRisk,
} from './risk.ts';
import { AlertWebhookService } from './alerts.ts';
import { SmartMoneyProvider } from './smartMoney.ts';
import { DurableStore, getTodayUtcKey } from './store.ts';
import {
  AIDecision,
  ALLOWED_AUTOMATION_DURATIONS,
  AssetSymbol,
  AutomationDurationHours,
  AutomationSessionState,
  DirectionMode,
  LifecycleState,
  MarketSnapshot,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  Position,
  SessionExpirationPolicy,
  TradeSide,
} from './types.ts';

type Subscriber = (payload: { type: string; timestamp: number }) => void;

export interface AdaptiveIntervals {
  monitorIntervalMs: number;
  signalIntervalMs: number;
  backoffMs: number;
}

export function computeAdaptiveIntervals(params: {
  hasOpenPositions: boolean;
  volatilityRegime: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME';
  consecutiveErrors: number;
  baseSignalMs?: number;
}): AdaptiveIntervals {
  const monitorIntervalMs =
    params.hasOpenPositions ||
    params.volatilityRegime === 'ELEVATED' ||
    params.volatilityRegime === 'EXTREME'
      ? 2_000
      : 5_000;

  let baseSignal =
    params.volatilityRegime === 'ELEVATED' || params.volatilityRegime === 'EXTREME'
      ? 15_000
      : params.volatilityRegime === 'LOW'
      ? 30_000
      : 22_000;

  if (params.baseSignalMs && Number.isFinite(params.baseSignalMs)) {
    baseSignal = Math.min(30_000, Math.max(15_000, Math.round(params.baseSignalMs)));
  }

  const errs = Math.max(0, Math.floor(params.consecutiveErrors));
  const backoffMs = errs > 0 ? Math.min(60_000, 2_000 * Math.pow(2, errs - 1)) : 0;
  const signalIntervalMs = errs > 0 ? Math.min(60_000, baseSignal + backoffMs) : baseSignal;

  return { monitorIntervalMs, signalIntervalMs, backoffMs };
}

export class AutopilotWorker {
  private store: DurableStore;
  private market: LiveMarketFeed;
  private jupiter: JupiterPerpsAdapter;
  private alerts?: AlertWebhookService;
  private smartMoney?: SmartMoneyProvider;
  private signalTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private running = false;
  private tickInFlight = false;
  private monitorInFlight = false;
  private unsubscribeTick: (() => void) | null = null;
  private subscribers = new Set<Subscriber>();
  private baseSignalMs?: number;

  constructor(
    store: DurableStore,
    market: LiveMarketFeed,
    jupiter: JupiterPerpsAdapter,
    intervalMs?: number,
    alerts?: AlertWebhookService,
    smartMoney?: SmartMoneyProvider
  ) {
    this.store = store;
    this.market = market;
    this.jupiter = jupiter;
    const envInterval = process.env.WORKER_TICK_INTERVAL_MS
      ? Number(process.env.WORKER_TICK_INTERVAL_MS)
      : undefined;
    this.baseSignalMs = intervalMs ?? envInterval;
    this.alerts = alerts;
    this.smartMoney = smartMoney;
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  private broadcast(type: string) {
    const payload = { type, timestamp: Date.now() };
    for (const sub of this.subscribers) {
      try {
        sub(payload);
      } catch {
        // Ignore disconnected listeners
      }
    }
  }

  private transitionLifecycle(state: LifecycleState, detail?: string, asset?: AssetSymbol) {
    this.store.mutate((s) => {
      s.worker.lifecycleState = state;
      s.worker.lastHeartbeatAt = Date.now();
    });
    if (detail) {
      this.store.appendAudit({
        category: 'STATE_TRANSITION',
        severity: 'INFO',
        asset,
        message: `[${state}] ${detail}`,
      });
    }
  }

  private getDominantVolatility(): 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME' {
    const rank: Record<'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME', number> = {
      LOW: 0,
      NORMAL: 1,
      ELEVATED: 2,
      EXTREME: 3,
    };
    let highest: 'LOW' | 'NORMAL' | 'ELEVATED' | 'EXTREME' = 'NORMAL';
    const snaps = this.market.getAllSnapshots();
    if (snaps.length === 0) return 'NORMAL';
    highest = 'LOW';
    for (const s of snaps) {
      const reg = s.indicators.volatilityRegime;
      if (rank[reg] > rank[highest]) highest = reg;
    }
    return highest;
  }

  private syncSchedulerTelemetry(intervals: AdaptiveIntervals, nextMonitorAt?: number, nextEvaluationAt?: number) {
    const stream = this.market.getStreamHealth();
    this.store.mutate((s) => {
      s.worker.monitorIntervalMs = intervals.monitorIntervalMs;
      s.worker.signalIntervalMs = intervals.signalIntervalMs;
      s.worker.backoffMs = intervals.backoffMs;
      s.worker.marketTransport = stream.transport;
      s.worker.wsConnected = stream.wsConnected;
      if (nextMonitorAt !== undefined) s.worker.nextMonitorAt = nextMonitorAt;
      if (nextEvaluationAt !== undefined) s.worker.nextEvaluationAt = nextEvaluationAt;
      s.worker.schedulerHealthy = (s.worker.consecutiveErrors ?? 0) < 4;
    });
  }

  private scheduleNextMonitor() {
    if (!this.running) return;
    if (this.monitorTimer) clearTimeout(this.monitorTimer);
    const s = this.store.getState();
    const hasOpen = s.positions.some((p) => p.status !== 'CLOSED');
    const intervals = computeAdaptiveIntervals({
      hasOpenPositions: hasOpen,
      volatilityRegime: this.getDominantVolatility(),
      consecutiveErrors: s.worker.consecutiveErrors ?? 0,
      baseSignalMs: this.baseSignalMs,
    });
    const nextMonitorAt = Date.now() + intervals.monitorIntervalMs;
    this.syncSchedulerTelemetry(intervals, nextMonitorAt, undefined);
    this.monitorTimer = setTimeout(() => {
      void this.evaluateOpenPositionsNow().finally(() => {
        this.scheduleNextMonitor();
      });
    }, intervals.monitorIntervalMs);
  }

  private scheduleNextSignal() {
    if (!this.running) return;
    if (this.signalTimer) clearTimeout(this.signalTimer);
    const s = this.store.getState();
    const hasOpen = s.positions.some((p) => p.status !== 'CLOSED');
    const intervals = computeAdaptiveIntervals({
      hasOpenPositions: hasOpen,
      volatilityRegime: this.getDominantVolatility(),
      consecutiveErrors: s.worker.consecutiveErrors ?? 0,
      baseSignalMs: this.baseSignalMs,
    });
    const nextEvaluationAt = Date.now() + intervals.signalIntervalMs;
    this.syncSchedulerTelemetry(intervals, undefined, nextEvaluationAt);
    this.signalTimer = setTimeout(() => {
      void this.runTick({ analyzeAi: true }).finally(() => {
        this.scheduleNextSignal();
      });
    }, intervals.signalIntervalMs);
  }

  startLoop() {
    if (this.running) return;
    this.running = true;

    // Event-driven WebSocket tick listener: triggers immediate position protection checks on risk-relevant price moves
    this.unsubscribeTick = this.market.onPriceTick((evt) => {
      const openForAsset = this.store
        .getState()
        .positions.filter((p) => p.status !== 'CLOSED' && p.asset === evt.asset);
      if (openForAsset.length === 0) return;

      const significantMove = Math.abs(evt.pctMove) >= 0.35;
      const riskTriggered = openForAsset.some((pos) =>
        pos.side === 'LONG'
          ? evt.price <= pos.stopLossPrice * 1.003 ||
            evt.price >= pos.takeProfitPrice * 0.997 ||
            evt.price <= pos.liquidationPrice * 1.01
          : evt.price >= pos.stopLossPrice * 0.997 ||
            evt.price <= pos.takeProfitPrice * 1.003 ||
            evt.price >= pos.liquidationPrice * 0.99
      );
      if (significantMove || riskTriggered) {
        void this.evaluateOpenPositionsNow();
      }
    });

    // Initial immediate tick in background without blocking HTTP boot
    void this.runTick({ analyzeAi: false }).finally(() => {
      this.scheduleNextMonitor();
      this.scheduleNextSignal();
    });
  }

  stopLoop() {
    this.running = false;
    if (this.signalTimer) {
      clearTimeout(this.signalTimer);
      this.signalTimer = null;
    }
    if (this.monitorTimer) {
      clearTimeout(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.unsubscribeTick) {
      this.unsubscribeTick();
      this.unsubscribeTick = null;
    }
  }

  /**
   * Starts a time-bounded user-selected automation session (1h / 4h / 8h / 24h)
   * with an explicit expiration policy.
   */
  startAutomationSession(
    actor: { id: string; username: string },
    params: {
      durationHours: AutomationDurationHours;
      directionMode: DirectionMode;
      expirationPolicy: SessionExpirationPolicy;
      maxNotionalUsd?: number;
      maxLeverage?: number;
    },
    now = Date.now()
  ): { ok: boolean; status: number; session?: AutomationSessionState; error?: string } {
    if (!ALLOWED_AUTOMATION_DURATIONS.includes(params.durationHours)) {
      return {
        ok: false,
        status: 400,
        error: 'Automation duration must be exactly 1, 4, 8, or 24 hours.',
      };
    }
    const state = this.store.getState();
    const activeNet = state.activeNetwork ?? state.config.requestedMode;
    if (state.config.killSwitchActive) {
      return { ok: false, status: 409, error: 'Cannot start automation while global kill switch is active.' };
    }
    if (state.config.signerRevoked) {
      return { ok: false, status: 409, error: 'Cannot start automation while isolated signer is revoked.' };
    }
    if (activeNet === 'MAINNET') {
      return {
        ok: false,
        status: 403,
        error: 'MAINNET_EXECUTION_LOCK is active. Automated live execution requires independent certification.',
      };
    }
    if (activeNet !== 'PAPER') {
      return {
        ok: false,
        status: 409,
        error: 'Automated trading loop is currently unlocked for PAPER mode only while DEVNET Jupiter Perps is non-executable.',
      };
    }
    if (
      params.maxLeverage !== undefined &&
      (!Number.isFinite(params.maxLeverage) || params.maxLeverage < 1 || params.maxLeverage > MAX_LEVERAGE)
    ) {
      return {
        ok: false,
        status: 400,
        error: `Session max leverage cannot exceed ${MAX_LEVERAGE}x (X250 disabled).`,
      };
    }
    if (
      params.maxNotionalUsd !== undefined &&
      (!Number.isFinite(params.maxNotionalUsd) || params.maxNotionalUsd < 50 || params.maxNotionalUsd > MAX_NOTIONAL_USD)
    ) {
      return {
        ok: false,
        status: 400,
        error: `Session max notional must be between $50 and $${MAX_NOTIONAL_USD.toLocaleString()}.`,
      };
    }

    const effectiveMaxLeverage = Math.min(
      MAX_LEVERAGE,
      Math.max(1, params.maxLeverage ?? state.config.risk.maxLeverageCap)
    );
    const effectiveMaxNotional = Math.min(
      MAX_NOTIONAL_USD,
      Math.max(50, params.maxNotionalUsd ?? state.config.risk.maxNotionalUsd ?? MAX_NOTIONAL_USD)
    );

    const session: AutomationSessionState = {
      id: `auto-${crypto.randomBytes(5).toString('hex')}`,
      userId: actor.id,
      username: actor.username,
      network: activeNet,
      durationHours: params.durationHours,
      startedAt: now,
      expiresAt: now + params.durationHours * 3_600_000,
      status: 'ACTIVE',
      directionMode: params.directionMode,
      expirationPolicy: params.expirationPolicy,
      maxNotionalUsd: effectiveMaxNotional,
      maxLeverage: effectiveMaxLeverage,
      sessionPnlUsd: 0,
      tradeCount: 0,
      openEntriesBlockedAt: null,
      stoppedAt: null,
    };

    this.store.mutate((s) => {
      s.automationSession = session;
      s.config.directionMode = params.directionMode;
      s.config.risk.maxLeverageCap = effectiveMaxLeverage;
      s.config.risk.defaultLeverage = Math.min(s.config.risk.defaultLeverage, effectiveMaxLeverage);
      s.config.risk.maxNotionalUsd = effectiveMaxNotional;
      s.config.risk.targetNotionalUsd = Math.min(
        s.config.risk.targetNotionalUsd ?? effectiveMaxNotional,
        effectiveMaxNotional
      );
      s.config.status = 'RUNNING';
    });

    this.store.appendAudit({
      category: 'STATE_TRANSITION',
      severity: 'INFO',
      message: `Automation session ${session.id} started by ${actor.username} for ${session.durationHours}h (${session.directionMode === 'BOTH' ? 'DYNAMIC' : session.directionMode}, max $${effectiveMaxNotional}, max ${effectiveMaxLeverage}x, policy=${session.expirationPolicy}).`,
      data: {
        sessionId: session.id,
        durationHours: session.durationHours,
        expiresAt: session.expiresAt,
        expirationPolicy: session.expirationPolicy,
      },
    });
    this.broadcast('state');
    return { ok: true, status: 201, session };
  }

  stopAutomationSession(actor: { username: string }, reason = 'USER_STOPPED'): {
    ok: boolean;
    session: AutomationSessionState | null;
  } {
    const now = Date.now();
    let updated: AutomationSessionState | null = null;
    this.store.mutate((s) => {
      s.config.status = 'PAUSED';
      if (s.automationSession && s.automationSession.status === 'ACTIVE') {
        s.automationSession.status = 'STOPPED';
        s.automationSession.openEntriesBlockedAt = now;
        s.automationSession.stoppedAt = now;
        updated = { ...s.automationSession };
      }
    });
    this.store.appendAudit({
      category: 'STATE_TRANSITION',
      severity: 'INFO',
      message: `Automation session stopped by ${actor.username} (${reason}). New entries halted; existing open positions remain actively monitored.`,
    });
    this.broadcast('state');
    return { ok: true, session: updated };
  }

  updateAutomationExpirationPolicy(
    actor: { username: string },
    expirationPolicy: SessionExpirationPolicy
  ): { ok: boolean; status: number; session?: AutomationSessionState; error?: string } {
    const cur = this.store.getState().automationSession;
    if (!cur) {
      return { ok: false, status: 404, error: 'No active automation session to update.' };
    }
    let next: AutomationSessionState = cur;
    this.store.mutate((s) => {
      if (s.automationSession) {
        s.automationSession.expirationPolicy = expirationPolicy;
        next = { ...s.automationSession };
      }
    });
    this.store.appendAudit({
      category: 'STATE_TRANSITION',
      severity: 'INFO',
      message: `Automation session ${next.id} expiration policy updated to ${expirationPolicy} by ${actor.username}.`,
    });
    this.broadcast('state');
    return { ok: true, status: 200, session: next };
  }

  /**
   * Enforces user-selected automation session expiration:
   * - Stops opening any new positions immediately on expiry.
   * - Cancels eligible unfilled entry requests.
   * - Closes open positions ONLY if expirationPolicy === 'CLOSE_AT_EXPIRATION'.
   * - Never abandons open leveraged positions without continuous protective monitoring.
   */
  enforceSessionExpiration(now = Date.now()): {
    expiredNow: boolean;
    cancelledRequests: number;
    closedPositions: number;
  } {
    const state = this.store.getState();
    const session = state.automationSession;
    if (!session || session.status !== 'ACTIVE' || now < session.expiresAt) {
      return { expiredNow: false, cancelledRequests: 0, closedPositions: 0 };
    }

    let cancelledRequests = 0;
    const policy = session.expirationPolicy;
    this.store.mutate((s) => {
      if (s.automationSession) {
        s.automationSession.status = 'EXPIRED';
        s.automationSession.openEntriesBlockedAt = now;
      }
      // Cancel eligible unfilled entry orders
      for (const req of s.positionRequests ?? []) {
        if (
          (req.requestType === 'OPEN' || req.requestType === 'INCREASE') &&
          (req.status === 'PENDING' || req.status === 'SIMULATED')
        ) {
          req.status = 'CANCELLED';
          req.error = 'Cancelled due to automation session expiration';
          req.updatedAt = now;
          cancelledRequests += 1;
        }
      }
      if (policy === 'CLOSE_AT_EXPIRATION') {
        s.config.status = 'PAUSED';
      }
    });

    let closedPositions = 0;
    if (policy === 'CLOSE_AT_EXPIRATION') {
      const openPositions = this.store
        .getState()
        .positions.filter((p) => p.status !== 'CLOSED');
      for (const pos of openPositions) {
        const res = this.closePosition(pos.id, undefined, 'SESSION_EXPIRED_POLICY_CLOSE');
        if (res.ok) closedPositions += 1;
      }
    }

    this.store.appendAudit({
      category: 'STATE_TRANSITION',
      severity: 'WARN',
      message:
        policy === 'CLOSE_AT_EXPIRATION'
          ? `Automation session ${session.id} (${session.durationHours}h) expired. New entries halted, cancelled ${cancelledRequests} pending entry request(s), and safely closed ${closedPositions} open position(s) per CLOSE_AT_EXPIRATION policy.`
          : `Automation session ${session.id} (${session.durationHours}h) expired. New entries halted and cancelled ${cancelledRequests} pending entry request(s); continuing protective SL/TP/trailing management on open positions per STOP_NEW_ENTRIES_MANAGE_OPEN policy.`,
      data: {
        sessionId: session.id,
        expirationPolicy: policy,
        cancelledRequests,
        closedPositions,
      },
    });
    this.broadcast('state');
    return { expiredNow: true, cancelledRequests, closedPositions };
  }

  async evaluateOpenPositionsNow() {
    if (this.monitorInFlight) return;
    this.monitorInFlight = true;
    try {
      this.enforceSessionExpiration();
      const openPositions = this.store.getState().positions.filter((p) => p.status !== 'CLOSED');
      const stream = this.market.getStreamHealth();
      if (openPositions.length === 0) {
        this.store.mutate((s) => {
          s.worker.marketTransport = stream.transport;
          s.worker.wsConnected = stream.wsConnected;
          s.worker.lastHeartbeatAt = Date.now();
        });
        return;
      }

      const snapshots: MarketSnapshot[] = [];
      const seen = new Set<AssetSymbol>();
      for (const pos of openPositions) {
        if (seen.has(pos.asset)) continue;
        seen.add(pos.asset);
        let snap = this.market.getSnapshot(pos.asset);
        const maxStale = this.store.getState().config.risk.maxPriceStaleMs;
        if (!snap || snap.price <= 0 || Date.now() - snap.timestamp > Math.min(maxStale, 15_000)) {
          snap = await this.market.refreshAsset(pos.asset);
        }
        if (snap) snapshots.push(snap);
      }

      if (snapshots.length > 0) {
        this.updateMarkPricesAndCheckExits(snapshots);
      }
      this.store.mutate((s) => {
        s.worker.marketTransport = stream.transport;
        s.worker.wsConnected = stream.wsConnected;
        s.worker.lastHeartbeatAt = Date.now();
      });
    } catch (err) {
      this.store.mutate((s) => {
        s.worker.lastError = err instanceof Error ? err.message : 'Position monitor failure';
        s.worker.lastHeartbeatAt = Date.now();
      });
    } finally {
      this.monitorInFlight = false;
    }
  }

  async checkRpc() {
    const res = await this.jupiter.checkRpcHealth();
    this.store.mutate((s) => {
      s.worker.rpcHealthy = res.healthy;
      s.worker.rpcLatencyMs = res.latencyMs;
      s.worker.rpcLastCheckedAt = res.checkedAt;
      s.worker.rpcError = res.error;
    });
    this.broadcast('rpc');
    return res;
  }

  /** Exposed for deterministic tests & live position monitoring */
  evaluatePositionProtections(snapshots: MarketSnapshot[]) {
    this.updateMarkPricesAndCheckExits(snapshots);
  }

  private updateMarkPricesAndCheckExits(snapshots: MarketSnapshot[]) {
    const byAsset = new Map<AssetSymbol, MarketSnapshot>();
    for (const snap of snapshots) byAsset.set(snap.asset, snap);

    const now = Date.now();
    const toClose: Array<{ positionId: string; price: number; reason: string }> = [];
    const toPartialClose: Array<{ positionId: string; fraction: number; price: number; reason: string }> = [];
    const protectionEvents: Array<{ asset: AssetSymbol; message: string; data: Record<string, unknown> }> = [];

    this.store.mutate((s) => {
      // Daily rollover check
      const today = getTodayUtcKey(now);
      if (s.capital.realizedProfitDayKey !== today) {
        s.capital.realizedProfitDayKey = today;
        s.capital.realizedProfitTodayUsd = 0;
      }
      if (s.capital.dailyNotionalDayKey !== today) {
        s.capital.dailyNotionalDayKey = today;
        s.capital.dailyNotionalUsedUsd = 0;
      }
      if (s.dailyTxCountDayKey !== today) {
        s.dailyTxCountDayKey = today;
        s.dailyTxCount = 0;
      }

      let totalUnrealized = 0;
      let totalLocked = 0;

      for (const pos of s.positions) {
        if (pos.status === 'CLOSED') continue;
        const snap = byAsset.get(pos.asset);
        if (snap && snap.price > 0) {
          pos.markPrice = snap.price;
          pos.highestPriceSeen = Math.max(pos.highestPriceSeen ?? pos.entryPrice, snap.price);
          pos.lowestPriceSeen = Math.min(pos.lowestPriceSeen ?? pos.entryPrice, snap.price);
          if (pos.initialStopLossPrice === undefined) {
            pos.initialStopLossPrice = pos.stopLossPrice;
          }

          const elapsedHours = Math.max(0, (now - pos.openedAt) / 3_600_000);
          pos.accumulatedBorrowFeeUsd = Number(
            (pos.sizeUsd * ((snap.borrowRateHourlyBps || 0.5) / 10_000) * elapsedHours).toFixed(4)
          );
          const priceDiffPct =
            pos.side === 'LONG'
              ? (pos.markPrice - pos.entryPrice) / pos.entryPrice
              : (pos.entryPrice - pos.markPrice) / pos.entryPrice;
          pos.unrealizedPnlUsd = Number(
            (pos.sizeUsd * priceDiffPct - pos.openFeeUsd - pos.accumulatedBorrowFeeUsd).toFixed(2)
          );

          // Automatic Break-Even, Trailing Stop & Partial Profit Taking (strictly non-loosening)
          const initialRiskDist = Math.abs(pos.entryPrice - pos.initialStopLossPrice);
          const favorableMove =
            pos.side === 'LONG'
              ? pos.markPrice - pos.entryPrice
              : pos.entryPrice - pos.markPrice;
          const rMultiple = initialRiskDist > 0 ? favorableMove / initialRiskDist : 0;

          // 1) Break-even protection at configured R multiple (default 1.0R)
          const beTriggerR = s.config.risk.breakEvenTriggerR ?? 1.0;
          if (!pos.breakEvenActivated && initialRiskDist > 0 && rMultiple >= beTriggerR) {
            const feeBufferedBe =
              pos.side === 'LONG'
                ? Number((pos.entryPrice * 1.0015).toFixed(4))
                : Number((pos.entryPrice * 0.9985).toFixed(4));
            const tightensLong =
              pos.side === 'LONG' && feeBufferedBe > pos.stopLossPrice && feeBufferedBe < pos.markPrice;
            const tightensShort =
              pos.side === 'SHORT' && feeBufferedBe < pos.stopLossPrice && feeBufferedBe > pos.markPrice;
            if (tightensLong || tightensShort) {
              pos.stopLossPrice = feeBufferedBe;
              pos.breakEvenActivated = true;
              protectionEvents.push({
                asset: pos.asset,
                message: `Break-even protection activated on ${pos.side} ${pos.asset}: SL raised to $${feeBufferedBe.toFixed(2)} (${rMultiple.toFixed(2)}R).`,
                data: { positionId: pos.id, stopLossPrice: feeBufferedBe, rMultiple: Number(rMultiple.toFixed(2)) },
              });
            }
          }

          // 2) Trailing stop (active once break-even reached; strictly ratchets in profitable direction)
          if (s.config.risk.trailingStopEnabled !== false && pos.breakEvenActivated && initialRiskDist > 0) {
            const atrMult = s.config.risk.trailingStopAtrMult ?? 1.25;
            const atrDist = snap.indicators.atr14
              ? snap.indicators.atr14 * atrMult
              : pos.entryPrice * 0.01 * atrMult;
            const trailDist = Math.max(atrDist, initialRiskDist * 0.85);
            if (pos.side === 'LONG') {
              const candidateSl = Number(((pos.highestPriceSeen ?? pos.markPrice) - trailDist).toFixed(4));
              if (candidateSl > pos.stopLossPrice && candidateSl < pos.markPrice) {
                pos.stopLossPrice = candidateSl;
                pos.trailingStopActive = true;
                protectionEvents.push({
                  asset: pos.asset,
                  message: `Trailing stop ratcheted on LONG ${pos.asset}: SL → $${candidateSl.toFixed(2)} (high $${(pos.highestPriceSeen ?? pos.markPrice).toFixed(2)}).`,
                  data: { positionId: pos.id, stopLossPrice: candidateSl, highestPriceSeen: pos.highestPriceSeen },
                });
              }
            } else {
              const candidateSl = Number(((pos.lowestPriceSeen ?? pos.markPrice) + trailDist).toFixed(4));
              if (candidateSl < pos.stopLossPrice && candidateSl > pos.markPrice) {
                pos.stopLossPrice = candidateSl;
                pos.trailingStopActive = true;
                protectionEvents.push({
                  asset: pos.asset,
                  message: `Trailing stop ratcheted on SHORT ${pos.asset}: SL → $${candidateSl.toFixed(2)} (low $${(pos.lowestPriceSeen ?? pos.markPrice).toFixed(2)}).`,
                  data: { positionId: pos.id, stopLossPrice: candidateSl, lowestPriceSeen: pos.lowestPriceSeen },
                });
              }
            }
          }

          // 3) Partial profit taking (default 50% at 1.2R, preserving >= $25 remaining collateral)
          const partialR = s.config.risk.partialTakeProfitR ?? 1.2;
          const partialFrac = Math.min(0.75, Math.max(0.2, s.config.risk.partialTakeProfitFraction ?? 0.5));
          if (
            s.config.risk.partialTakeProfitEnabled !== false &&
            !pos.partialTpTaken &&
            initialRiskDist > 0 &&
            rMultiple >= partialR &&
            pos.collateralUsd * (1 - partialFrac) >= 25
          ) {
            pos.partialTpTaken = true;
            toPartialClose.push({
              positionId: pos.id,
              fraction: partialFrac,
              price: pos.markPrice,
              reason: 'PARTIAL_TAKE_PROFIT',
            });
          }

          // Check emergency kill switch, liquidation, TP, SL (including trailing/BE stops)
          if (s.config.killSwitchActive) {
            toClose.push({
              positionId: pos.id,
              price: pos.markPrice,
              reason: `KILL_SWITCH: ${s.config.killSwitchReason ?? 'Emergency close'}`,
            });
          } else if (
            (pos.side === 'LONG' && pos.markPrice <= pos.liquidationPrice) ||
            (pos.side === 'SHORT' && pos.markPrice >= pos.liquidationPrice)
          ) {
            toClose.push({
              positionId: pos.id,
              price: pos.liquidationPrice,
              reason: 'LIQUIDATION_TRIGGERED',
            });
          } else if (
            (pos.side === 'LONG' && pos.markPrice <= pos.stopLossPrice) ||
            (pos.side === 'SHORT' && pos.markPrice >= pos.stopLossPrice)
          ) {
            const stopReason = pos.trailingStopActive
              ? 'TRAILING_STOP_HIT'
              : pos.breakEvenActivated
              ? 'BREAK_EVEN_STOP_HIT'
              : 'STOP_LOSS_HIT';
            toClose.push({
              positionId: pos.id,
              price: pos.markPrice,
              reason: stopReason,
            });
          } else if (
            (pos.side === 'LONG' && pos.markPrice >= pos.takeProfitPrice) ||
            (pos.side === 'SHORT' && pos.markPrice <= pos.takeProfitPrice)
          ) {
            toClose.push({
              positionId: pos.id,
              price: pos.markPrice,
              reason: 'TAKE_PROFIT_HIT',
            });
          }
        }
        totalUnrealized += pos.unrealizedPnlUsd;
        totalLocked += pos.collateralUsd;
      }

      s.capital.unrealizedPnlUsd = Number(totalUnrealized.toFixed(2));
      s.capital.lockedCollateralUsd = Number(totalLocked.toFixed(2));

      const equity = computeEquityUsd(s.capital);
      if (equity > s.capital.peakEquityUsd) {
        s.capital.peakEquityUsd = Number(equity.toFixed(2));
      }
      s.capital.currentDrawdownPct =
        s.capital.peakEquityUsd > 0
          ? Number(
              Math.max(
                0,
                ((s.capital.peakEquityUsd - equity) / s.capital.peakEquityUsd) * 100
              ).toFixed(2)
            )
          : 0;
    });

    for (const ev of protectionEvents) {
      this.store.appendAudit({
        category: 'RISK_INTERVENTION',
        severity: 'INFO',
        asset: ev.asset,
        message: ev.message,
        data: ev.data,
      });
    }

    const closingIds = new Set(toClose.map((c) => c.positionId));
    for (const item of toPartialClose) {
      if (!closingIds.has(item.positionId)) {
        this.partialClosePosition(item.positionId, item.fraction, item.price, item.reason);
      }
    }

    for (const item of toClose) {
      this.closePosition(item.positionId, item.price, item.reason);
    }
  }

  async openPaperPosition(params: {
    asset: AssetSymbol;
    side: TradeSide;
    decision: AIDecision;
    requestedCollateralUsd?: number;
    requestedLeverage?: number;
    idempotencyKey?: string;
  }): Promise<{ ok: boolean; position?: Position; reasons?: string[] }> {
    const state = this.store.getState();
    const market = this.market.getSnapshot(params.asset);
    const idempotencyKey =
      params.idempotencyKey ?? `open-${params.asset}-${params.side}-${params.decision.id}`;
    const seenKeys = new Set(state.idempotencyKeys);

    // Block immediately if active network is MAINNET or DEVNET (where program is not executable)
    const activeNet = state.activeNetwork ?? state.config.requestedMode;
    if (activeNet === 'MAINNET' || state.config.requestedMode === 'MAINNET') {
      const blocked = this.jupiter.attemptMainnetOrder({
        asset: params.asset,
        side: params.side,
        sizeUsd: params.decision.maxPermittedPositionUsd,
      });
      this.store.appendAudit({
        category: 'MAINNET_BLOCKED',
        severity: 'BLOCKED',
        asset: params.asset,
        message: blocked.reason,
      });
      return { ok: false, reasons: [blocked.reason] };
    }
    if (activeNet === 'DEVNET') {
      const msg = 'DEVNET execution unavailable: official Jupiter Perps program (PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu) is not deployed as executable on Solana Devnet.';
      this.store.appendAudit({
        category: 'TRADE_REJECTED',
        severity: 'BLOCKED',
        asset: params.asset,
        message: msg,
      });
      return { ok: false, reasons: [msg] };
    }

    // Universal GODS V1.0 leverage gate BEFORE risk sizing or quoting
    if (
      params.requestedLeverage !== undefined &&
      (!Number.isFinite(params.requestedLeverage) || params.requestedLeverage > MAX_LEVERAGE || params.requestedLeverage < 1)
    ) {
      const msg = `Blocked leverage ${params.requestedLeverage}x: universal GODS maximum leverage is ${MAX_LEVERAGE}x (X250 disabled).`;
      this.store.appendAudit({
        category: 'TRADE_REJECTED',
        severity: 'RISK',
        asset: params.asset,
        message: msg,
      });
      return { ok: false, reasons: [msg] };
    }
    if (
      !Number.isFinite(params.decision.recommendedLeverage) ||
      params.decision.recommendedLeverage > MAX_LEVERAGE
    ) {
      const msg = `Blocked decision leverage ${params.decision.recommendedLeverage}x: universal GODS maximum leverage is ${MAX_LEVERAGE}x (X250 disabled).`;
      this.store.appendAudit({
        category: 'TRADE_REJECTED',
        severity: 'RISK',
        asset: params.asset,
        message: msg,
      });
      return { ok: false, reasons: [msg] };
    }

    this.transitionLifecycle(
      'RISK_VALIDATION',
      `Validating ${params.side} ${params.asset} via deterministic risk engine`,
      params.asset
    );

    const riskResult = evaluateTradeRisk({
      decision: {
        asset: params.asset,
        action: params.side,
        confidence: params.decision.confidence,
        recommendedLeverage: params.decision.recommendedLeverage,
        stopLossPrice: params.decision.stopLossPrice,
        takeProfitPrice: params.decision.takeProfitPrice,
      },
      market,
      config: state.config,
      capital: state.capital,
      openPositions: state.positions,
      idempotencyKey,
      seenIdempotencyKeys: seenKeys,
      requestedCollateralUsd: params.requestedCollateralUsd,
      requestedLeverage: params.requestedLeverage,
    });

    if (!riskResult.approved || !market) {
      this.store.appendAudit({
        category: 'TRADE_REJECTED',
        severity: 'RISK',
        asset: params.asset,
        message: `Rejected ${params.side} ${params.asset}: ${riskResult.reasons.join(' | ')}`,
        data: { decisionId: params.decision.id, reasons: riskResult.reasons },
      });
      if (this.alerts) {
        void this.alerts.dispatch({
          eventKey: 'riskBreach',
          severity: 'RISK',
          title: `Risk Gate Blocked ${params.side} ${params.asset}`,
          body: riskResult.reasons.join(' | '),
          fields: [
            { name: 'Asset', value: params.asset },
            { name: 'Side', value: params.side },
          ],
        });
      }
      this.broadcast('state');
      return { ok: false, reasons: riskResult.reasons };
    }

    this.transitionLifecycle(
      'POSITION_QUOTE',
      `Quoting Jupiter Perps ${params.side} ${params.asset} $${riskResult.positionSizeUsd.toFixed(2)} @ ${riskResult.effectiveLeverage}x`,
      params.asset
    );

    const quote = await this.jupiter.buildQuote({
      market,
      side: params.side,
      collateralUsd: riskResult.collateralUsd,
      leverage: riskResult.effectiveLeverage,
    });

    const walletPubkey =
      (process.env.TRADING_SIGNER_PUBKEY ?? '').trim() ||
      '11111111111111111111111111111111';
    const positionPda = await derivePositionPda(walletPubkey, params.asset, params.side);

    const resolvedStopLoss =
      riskResult.stopLossPrice ??
      (params.side === 'LONG' ? quote.entryPrice * 0.975 : quote.entryPrice * 1.025);
    const resolvedTakeProfit =
      riskResult.takeProfitPrice ??
      (params.side === 'LONG' ? quote.entryPrice * 1.045 : quote.entryPrice * 0.955);

    const pos: Position = {
      id: `pos-${crypto.randomBytes(4).toString('hex')}`,
      idempotencyKey,
      mode: 'PAPER',
      asset: params.asset,
      side: params.side,
      status: 'OPEN',
      entryPrice: quote.entryPrice,
      markPrice: market.price,
      sizeUsd: quote.sizeUsd,
      collateralUsd: quote.collateralUsd,
      leverage: quote.leverage,
      liquidationPrice:
        riskResult.liquidationPrice ??
        calculateLiquidationPrice(quote.entryPrice, quote.leverage, params.side),
      stopLossPrice: resolvedStopLoss,
      takeProfitPrice: resolvedTakeProfit,
      initialStopLossPrice: resolvedStopLoss,
      highestPriceSeen: Math.max(quote.entryPrice, market.price),
      lowestPriceSeen: Math.min(quote.entryPrice, market.price),
      breakEvenActivated: false,
      trailingStopActive: false,
      partialTpTaken: false,
      openFeeUsd: quote.openFeeUsd,
      accumulatedBorrowFeeUsd: 0,
      unrealizedPnlUsd: Number((-quote.openFeeUsd).toFixed(2)),
      realizedPnlUsd: null,
      openedAt: Date.now(),
      closedAt: null,
      closeReason: null,
      openTxSignature: null, // Paper mode never fabricates a Solana mainnet tx signature
      closeTxSignature: null,
      onChainVerified: false,
      positionPda,
      lifecycleState: 'POSITION_MONITORING',
      decisionId: params.decision.id,
      poolLiquidityAtOpenUsd: market.poolInfo
        ? params.side === 'LONG'
          ? market.poolInfo.longAvailableLiquidityUsd
          : market.poolInfo.shortAvailableLiquidityUsd
        : null,
    };

    this.store.mutate((s) => {
      s.idempotencyKeys.push(idempotencyKey);
      s.worker.processedIdempotencyKeysCount = s.idempotencyKeys.length;
      s.capital.availableCollateralUsd = Number(
        Math.max(0, s.capital.availableCollateralUsd - pos.collateralUsd).toFixed(2)
      );
      s.capital.lockedCollateralUsd = Number(
        (s.capital.lockedCollateralUsd + pos.collateralUsd).toFixed(2)
      );
      s.capital.totalFeesPaidUsd = Number(
        (s.capital.totalFeesPaidUsd + pos.openFeeUsd).toFixed(4)
      );
      s.capital.dailyNotionalUsedUsd = Number(
        (s.capital.dailyNotionalUsedUsd + pos.sizeUsd).toFixed(2)
      );
      s.dailyTxCount = (s.dailyTxCount ?? 0) + 1;
      s.positions.unshift(pos);
      const reqList = s.positionRequests ?? [];
      reqList.unshift({
        id: `req-${crypto.randomBytes(3).toString('hex')}`,
        positionId: pos.id,
        network: 'PAPER',
        requestType: 'OPEN',
        status: 'CONFIRMED',
        asset: pos.asset,
        side: pos.side,
        sizeUsdDelta: pos.sizeUsd,
        triggerPriceUsd: pos.entryPrice,
        positionRequestPubkey: null,
        txSignature: null,
        idempotencyKey,
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      s.positionRequests = reqList.slice(0, 200);
      if (s.automationSession && s.automationSession.status === 'ACTIVE') {
        s.automationSession.tradeCount += 1;
      }
      s.worker.lifecycleState = 'POSITION_MONITORING';
    });

    this.store.appendAudit({
      category: 'ORDER_CONFIRMED',
      severity: 'INFO',
      asset: pos.asset,
      message: `PAPER position opened: ${pos.side} ${pos.asset} $${pos.sizeUsd.toFixed(
        2
      )} (${pos.leverage}x, collateral $${pos.collateralUsd.toFixed(2)}) @ $${pos.entryPrice.toFixed(
        2
      )}. SL $${pos.stopLossPrice.toFixed(2)} / TP $${pos.takeProfitPrice.toFixed(2)}.`,
      data: {
        positionId: pos.id,
        idempotencyKey,
        mode: 'PAPER',
        pda: pos.positionPda,
        openFeeUsd: pos.openFeeUsd,
      },
    });
    if (this.alerts) {
      void this.alerts.dispatch({
        eventKey: 'positionOpened',
        severity: 'INFO',
        title: `Position Opened · ${pos.side} ${pos.asset}`,
        body: `PAPER ${pos.side} ${pos.asset} opened at $${pos.entryPrice.toFixed(2)}.`,
        fields: [
          { name: 'Size', value: `$${pos.sizeUsd.toFixed(2)}` },
          { name: 'Leverage', value: `${pos.leverage}x` },
          { name: 'Collateral', value: `$${pos.collateralUsd.toFixed(2)}` },
          { name: 'SL / TP', value: `$${pos.stopLossPrice.toFixed(2)} / $${pos.takeProfitPrice.toFixed(2)}` },
        ],
      });
    }
    this.broadcast('state');
    return { ok: true, position: pos };
  }

  closePosition(
    positionId: string,
    exitPriceOverride?: number,
    reason = 'MANUAL_CLOSE'
  ): { ok: boolean; position?: Position; error?: string } {
    const state = this.store.getState();
    const pos = state.positions.find((p) => p.id === positionId);
    if (!pos) return { ok: false, error: 'Position not found' };
    if (pos.status === 'CLOSED') return { ok: false, error: 'Position already closed' };

    const snap = this.market.getSnapshot(pos.asset);
    const exitPrice =
      exitPriceOverride && exitPriceOverride > 0
        ? exitPriceOverride
        : snap && snap.price > 0
        ? snap.price
        : pos.markPrice;

    const closeFeeUsd = Number(
      ((pos.sizeUsd * JUPITER_OPEN_CLOSE_FEE_BPS) / 10_000).toFixed(4)
    );
    const priceDiffPct =
      pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) / pos.entryPrice
        : (pos.entryPrice - exitPrice) / pos.entryPrice;
    const rawPnl = pos.sizeUsd * priceDiffPct;
    const netRealizedPnl = Number(
      Math.max(
        -pos.collateralUsd,
        rawPnl - pos.openFeeUsd - closeFeeUsd - pos.accumulatedBorrowFeeUsd
      ).toFixed(2)
    );

    const now = Date.now();
    this.store.mutate((s) => {
      const target = s.positions.find((p) => p.id === positionId);
      if (!target) return;

      const capitalBefore = s.capital.availableCollateralUsd + s.capital.lockedCollateralUsd;
      target.status = 'CLOSED';
      target.markPrice = exitPrice;
      target.unrealizedPnlUsd = 0;
      target.realizedPnlUsd = netRealizedPnl;
      target.closedAt = now;
      target.closeReason = reason;
      target.lifecycleState = 'VERIFIED_POSITION_CLOSURE';

      const returnedCollateral = Math.max(0, target.collateralUsd + netRealizedPnl);
      s.capital.lockedCollateralUsd = Number(
        Math.max(0, s.capital.lockedCollateralUsd - target.collateralUsd).toFixed(2)
      );
      s.capital.availableCollateralUsd = Number(
        (s.capital.availableCollateralUsd + returnedCollateral).toFixed(2)
      );
      s.capital.realizedProfitTotalUsd = Number(
        (s.capital.realizedProfitTotalUsd + netRealizedPnl).toFixed(2)
      );
      s.capital.realizedProfitTodayUsd = Number(
        (s.capital.realizedProfitTodayUsd + netRealizedPnl).toFixed(2)
      );
      s.capital.totalFeesPaidUsd = Number(
        (s.capital.totalFeesPaidUsd + closeFeeUsd).toFixed(4)
      );
      s.capital.lastClosedAt = now;

      // Compounding ledger strictly on verified positive realized profits
      if (netRealizedPnl > 0) {
        s.capital.consecutiveLosses = 0;
        const reinvestPct = s.config.risk.reinvestRealizedProfitPct;
        const reinvestedUsd = Number(((netRealizedPnl * reinvestPct) / 100).toFixed(2));
        const reservedUsd = Number((netRealizedPnl - reinvestedUsd).toFixed(2));
        s.compoundingHistory.unshift({
          id: `cmp-${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          positionId: target.id,
          realizedPnlUsd: netRealizedPnl,
          reinvestPct,
          reinvestedUsd,
          reservedUsd,
          capitalBeforeUsd: Number(capitalBefore.toFixed(2)),
          capitalAfterUsd: Number((capitalBefore + netRealizedPnl).toFixed(2)),
          verifiedRealizedOnly: true,
        });
        s.capital.cooldownUntil = now + s.config.risk.cooldownMinutesAfterClose * 60_000;
      } else {
        s.capital.consecutiveLosses += 1;
        s.capital.cooldownUntil = now + s.config.risk.cooldownMinutesAfterLoss * 60_000;
      }

      // Recompute unrealized & peak equity
      const remUnrealized = s.positions
        .filter((p) => p.status !== 'CLOSED')
        .reduce((acc, p) => acc + p.unrealizedPnlUsd, 0);
      s.capital.unrealizedPnlUsd = Number(remUnrealized.toFixed(2));
      const equity = computeEquityUsd(s.capital);
      if (equity > s.capital.peakEquityUsd) {
        s.capital.peakEquityUsd = Number(equity.toFixed(2));
      }
      s.capital.currentDrawdownPct =
        s.capital.peakEquityUsd > 0
          ? Number(
              Math.max(
                0,
                ((s.capital.peakEquityUsd - equity) / s.capital.peakEquityUsd) * 100
              ).toFixed(2)
            )
          : 0;
      s.dailyTxCount = (s.dailyTxCount ?? 0) + 1;
      const reqList = s.positionRequests ?? [];
      reqList.unshift({
        id: `req-${crypto.randomBytes(3).toString('hex')}`,
        positionId: target.id,
        network: target.mode,
        requestType: 'CLOSE',
        status: 'CONFIRMED',
        asset: target.asset,
        side: target.side,
        sizeUsdDelta: target.sizeUsd,
        triggerPriceUsd: exitPrice,
        positionRequestPubkey: null,
        txSignature: null,
        idempotencyKey: `close-${target.id}-${now}`,
        error: null,
        createdAt: now,
        updatedAt: now,
      });
      s.positionRequests = reqList.slice(0, 200);
      const latestCandleTs =
        snap && snap.candles.length > 0 ? snap.candles[snap.candles.length - 1].timestamp : now;
      s.lastClosedByAsset = {
        ...(s.lastClosedByAsset ?? {}),
        [target.asset]: {
          closedAt: now,
          decisionId: target.decisionId,
          candleTs: latestCandleTs,
        },
      };
      if (s.automationSession) {
        s.automationSession.sessionPnlUsd = Number(
          (s.automationSession.sessionPnlUsd + netRealizedPnl).toFixed(2)
        );
      }
      s.worker.lifecycleState = 'COOLDOWN';
    });

    this.store.appendAudit({
      category: 'POSITION_CLOSED',
      severity: netRealizedPnl >= 0 ? 'INFO' : 'WARN',
      asset: pos.asset,
      message: `PAPER position closed (${reason}): ${pos.side} ${pos.asset} @ $${exitPrice.toFixed(
        2
      )}. Net realized PnL: ${netRealizedPnl >= 0 ? '+' : ''}$${netRealizedPnl.toFixed(2)}.`,
      data: {
        positionId: pos.id,
        reason,
        exitPrice,
        netRealizedPnl,
        closeFeeUsd,
        borrowFeeUsd: pos.accumulatedBorrowFeeUsd,
      },
    });
    if (this.alerts) {
      const isTrigger =
        reason.includes('STOP_LOSS') ||
        reason.includes('TAKE_PROFIT') ||
        reason.includes('LIQUIDATION');
      void this.alerts.dispatch({
        eventKey: isTrigger ? 'stopLossOrTakeProfit' : 'positionClosed',
        severity: reason.includes('LIQUIDATION')
          ? 'CRITICAL'
          : netRealizedPnl >= 0
          ? 'INFO'
          : 'WARN',
        title: `${reason.replaceAll('_', ' ')} · ${pos.side} ${pos.asset}`,
        body: `Closed @ $${exitPrice.toFixed(2)}. Net realized PnL: ${netRealizedPnl >= 0 ? '+' : ''}$${netRealizedPnl.toFixed(2)}.`,
        fields: [
          { name: 'Asset', value: pos.asset },
          { name: 'Exit Price', value: `$${exitPrice.toFixed(2)}` },
          { name: 'Realized PnL', value: `${netRealizedPnl >= 0 ? '+' : ''}$${netRealizedPnl.toFixed(2)}` },
        ],
      });
    }
    this.broadcast('state');
    return { ok: true, position: pos };
  }

  partialClosePosition(
    positionId: string,
    closeFraction: number,
    exitPriceOverride?: number,
    reason = 'PARTIAL_CLOSE'
  ): { ok: boolean; position?: Position; realizedPnlUsd?: number; error?: string } {
    if (!Number.isFinite(closeFraction) || closeFraction <= 0.05 || closeFraction >= 0.99) {
      return { ok: false, error: 'Partial close fraction must be between 0.05 and 0.99.' };
    }
    const state = this.store.getState();
    const pos = state.positions.find((p) => p.id === positionId);
    if (!pos) return { ok: false, error: 'Position not found' };
    if (pos.status === 'CLOSED') return { ok: false, error: 'Position already closed' };

    const snap = this.market.getSnapshot(pos.asset);
    const exitPrice =
      exitPriceOverride && exitPriceOverride > 0
        ? exitPriceOverride
        : snap && snap.price > 0
        ? snap.price
        : pos.markPrice;

    const closedSize = Number((pos.sizeUsd * closeFraction).toFixed(2));
    const closedCollateral = Number((pos.collateralUsd * closeFraction).toFixed(2));
    const allocatedOpenFee = Number((pos.openFeeUsd * closeFraction).toFixed(4));
    const allocatedBorrow = Number((pos.accumulatedBorrowFeeUsd * closeFraction).toFixed(4));
    const closeFeeUsd = Number(((closedSize * JUPITER_OPEN_CLOSE_FEE_BPS) / 10_000).toFixed(4));
    const priceDiffPct =
      pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) / pos.entryPrice
        : (pos.entryPrice - exitPrice) / pos.entryPrice;
    const netRealized = Number(
      Math.max(-closedCollateral, closedSize * priceDiffPct - allocatedOpenFee - closeFeeUsd - allocatedBorrow).toFixed(2)
    );
    const now = Date.now();

    this.store.mutate((s) => {
      const target = s.positions.find((p) => p.id === positionId);
      if (!target) return;
      const capitalBefore = s.capital.availableCollateralUsd + s.capital.lockedCollateralUsd;
      target.sizeUsd = Number((target.sizeUsd - closedSize).toFixed(2));
      target.collateralUsd = Number((target.collateralUsd - closedCollateral).toFixed(2));
      target.openFeeUsd = Number(Math.max(0, target.openFeeUsd - allocatedOpenFee).toFixed(4));
      target.accumulatedBorrowFeeUsd = Number(Math.max(0, target.accumulatedBorrowFeeUsd - allocatedBorrow).toFixed(4));
      target.partialClosedSizeUsd = Number(((target.partialClosedSizeUsd ?? 0) + closedSize).toFixed(2));
      target.realizedPnlUsd = Number(((target.realizedPnlUsd ?? 0) + netRealized).toFixed(2));
      target.markPrice = exitPrice;

      s.capital.lockedCollateralUsd = Number(Math.max(0, s.capital.lockedCollateralUsd - closedCollateral).toFixed(2));
      s.capital.availableCollateralUsd = Number((s.capital.availableCollateralUsd + Math.max(0, closedCollateral + netRealized)).toFixed(2));
      s.capital.realizedProfitTotalUsd = Number((s.capital.realizedProfitTotalUsd + netRealized).toFixed(2));
      s.capital.realizedProfitTodayUsd = Number((s.capital.realizedProfitTodayUsd + netRealized).toFixed(2));
      s.capital.totalFeesPaidUsd = Number((s.capital.totalFeesPaidUsd + closeFeeUsd).toFixed(4));
      s.dailyTxCount = (s.dailyTxCount ?? 0) + 1;

      if (netRealized > 0) {
        const reinvestPct = s.config.risk.reinvestRealizedProfitPct;
        const reinvestedUsd = Number(((netRealized * reinvestPct) / 100).toFixed(2));
        s.compoundingHistory.unshift({
          id: `cmp-${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          positionId: target.id,
          realizedPnlUsd: netRealized,
          reinvestPct,
          reinvestedUsd,
          reservedUsd: Number((netRealized - reinvestedUsd).toFixed(2)),
          capitalBeforeUsd: Number(capitalBefore.toFixed(2)),
          capitalAfterUsd: Number((capitalBefore + netRealized).toFixed(2)),
          verifiedRealizedOnly: true,
        });
      }

      const reqList = s.positionRequests ?? [];
      reqList.unshift({
        id: `req-${crypto.randomBytes(3).toString('hex')}`,
        positionId: target.id,
        network: target.mode,
        requestType: 'DECREASE',
        status: 'CONFIRMED',
        asset: target.asset,
        side: target.side,
        sizeUsdDelta: closedSize,
        triggerPriceUsd: exitPrice,
        positionRequestPubkey: null,
        txSignature: null,
        idempotencyKey: `dec-${target.id}-${now}`,
        error: null,
        createdAt: now,
        updatedAt: now,
      });
      s.positionRequests = reqList.slice(0, 200);
    });

    this.store.appendAudit({
      category: 'POSITION_CLOSED',
      severity: netRealized >= 0 ? 'INFO' : 'WARN',
      asset: pos.asset,
      message: `PAPER partial close (${Math.round(closeFraction * 100)}%, ${reason}): ${pos.side} ${pos.asset} $${closedSize.toFixed(2)} @ $${exitPrice.toFixed(2)}. Net realized: ${netRealized >= 0 ? '+' : ''}$${netRealized.toFixed(2)}.`,
      data: { positionId: pos.id, closeFraction, closedSize, exitPrice, netRealized },
    });
    this.broadcast('state');
    return { ok: true, position: pos, realizedPnlUsd: netRealized };
  }

  updatePositionTpSl(
    positionId: string,
    stopLossPrice: number,
    takeProfitPrice: number
  ): { ok: boolean; error?: string } {
    const pos = this.store.getState().positions.find((p) => p.id === positionId);
    if (!pos || pos.status === 'CLOSED') {
      return { ok: false, error: 'Open position not found' };
    }
    if (stopLossPrice <= 0 || takeProfitPrice <= 0) {
      return { ok: false, error: 'TP and SL must be positive prices' };
    }
    if (pos.side === 'LONG' && stopLossPrice >= takeProfitPrice) {
      return { ok: false, error: 'LONG stop-loss must be below take-profit' };
    }
    if (pos.side === 'SHORT' && stopLossPrice <= takeProfitPrice) {
      return { ok: false, error: 'SHORT stop-loss must be above take-profit' };
    }

    const now = Date.now();
    this.store.mutate((s) => {
      const target = s.positions.find((p) => p.id === positionId);
      if (target) {
        target.stopLossPrice = stopLossPrice;
        target.takeProfitPrice = takeProfitPrice;
      }
      const reqList = s.positionRequests ?? [];
      reqList.unshift(
        {
          id: `req-${crypto.randomBytes(3).toString('hex')}`,
          positionId,
          network: pos.mode,
          requestType: 'SL',
          status: 'CONFIRMED',
          asset: pos.asset,
          side: pos.side,
          sizeUsdDelta: pos.sizeUsd,
          triggerPriceUsd: stopLossPrice,
          positionRequestPubkey: null,
          txSignature: null,
          idempotencyKey: `sl-${positionId}-${now}`,
          error: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: `req-${crypto.randomBytes(3).toString('hex')}`,
          positionId,
          network: pos.mode,
          requestType: 'TP',
          status: 'CONFIRMED',
          asset: pos.asset,
          side: pos.side,
          sizeUsdDelta: pos.sizeUsd,
          triggerPriceUsd: takeProfitPrice,
          positionRequestPubkey: null,
          txSignature: null,
          idempotencyKey: `tp-${positionId}-${now}`,
          error: null,
          createdAt: now,
          updatedAt: now,
        }
      );
      s.positionRequests = reqList.slice(0, 200);
    });
    this.store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'INFO',
      asset: pos.asset,
      message: `Updated TP/SL for ${pos.side} ${pos.asset}: SL $${stopLossPrice.toFixed(
        2
      )} / TP $${takeProfitPrice.toFixed(2)}.`,
    });
    this.broadcast('state');
    return { ok: true };
  }

  emergencyCloseAll(reason: string) {
    this.store.mutate((s) => {
      s.config.killSwitchActive = true;
      s.config.killSwitchReason = reason;
      s.config.status = 'STOPPED';
      if (s.automationSession && s.automationSession.status === 'ACTIVE') {
        s.automationSession.status = 'STOPPED';
        s.automationSession.openEntriesBlockedAt = Date.now();
        s.automationSession.stoppedAt = Date.now();
      }
    });
    this.store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'CRITICAL',
      message: `GLOBAL KILL SWITCH ACTIVATED: ${reason}`,
    });
    const open = this.store
      .getState()
      .positions.filter((p) => p.status !== 'CLOSED');
    for (const pos of open) {
      this.closePosition(pos.id, undefined, `EMERGENCY_CLOSE: ${reason}`);
    }
    if (this.alerts) {
      void this.alerts.dispatch({
        eventKey: 'emergencyShutdown',
        severity: 'CRITICAL',
        title: 'Emergency Shutdown / Kill Switch Triggered',
        body: `${reason}. Closed ${open.length} open position(s) and stopped Autopilot.`,
      });
    }
    this.broadcast('state');
    return { closedCount: open.length };
  }

  async runAnalysisForAsset(asset: AssetSymbol, forceGemini = false): Promise<AIDecision> {
    let snap = this.market.getSnapshot(asset);
    if (!snap || snap.price <= 0) {
      snap = await this.market.refreshAsset(asset);
    }
    const state = this.store.getState();
    const decision = await generateHybridDecision({
      market: snap,
      config: state.config,
      capital: state.capital,
      openPositions: state.positions,
      seenIdempotencyKeys: new Set(state.idempotencyKeys),
      forceGemini,
      smartMoney: this.smartMoney,
    });

    this.store.mutate((s) => {
      s.decisions.unshift(decision);
      if (s.decisions.length > 150) s.decisions.length = 150;
    });
    this.store.appendAudit({
      category: 'AI_DECISION',
      severity: decision.riskApproved ? 'INFO' : 'WARN',
      asset: decision.asset,
      message: `${decision.engineSource} → ${decision.action} ${decision.asset} (${decision.confidence}% conf, score ${decision.deterministicScore}). ${decision.reason}`,
      data: {
        decisionId: decision.id,
        riskApproved: decision.riskApproved,
        riskRejectionReasons: decision.riskRejectionReasons,
        recommendedLeverage: decision.recommendedLeverage,
        aiError: decision.aiError,
      },
    });
    this.broadcast('state');
    return decision;
  }

  /** Verifies that an automated re-entry has a genuinely new independent signal after prior close */
  canReenterAfterClose(asset: AssetSymbol, decision: AIDecision): { allowed: boolean; reason?: string } {
    const lastClosed = this.store.getState().lastClosedByAsset?.[asset];
    if (!lastClosed) return { allowed: true };
    if (decision.id === lastClosed.decisionId || decision.timestamp <= lastClosed.closedAt) {
      return {
        allowed: false,
        reason: `Re-entry blocked for ${asset}: awaiting a new independent signal created after prior close (${new Date(lastClosed.closedAt).toISOString()}).`,
      };
    }
    const snap = this.market.getSnapshot(asset);
    const latestCandleTs =
      snap && snap.candles.length > 0 ? snap.candles[snap.candles.length - 1].timestamp : 0;
    if (latestCandleTs > 0 && lastClosed.candleTs > 0 && latestCandleTs <= lastClosed.candleTs) {
      return {
        allowed: false,
        reason: `Re-entry blocked for ${asset}: current market bar (${latestCandleTs}) has not advanced past closed-position bar (${lastClosed.candleTs}); will not reopen blindly.`,
      };
    }
    return { allowed: true };
  }

  async runTick(opts: { analyzeAi?: boolean } = {}) {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      this.market.setMaxStaleMs(this.store.getState().config.risk.maxPriceStaleMs);
      const snapshots = await this.market.refreshAll();
      this.updateMarkPricesAndCheckExits(snapshots);
      const stream = this.market.getStreamHealth();

      this.store.mutate((s) => {
        s.worker.tickCount += 1;
        s.worker.lastHeartbeatAt = Date.now();
        s.worker.lastError = null;
        s.worker.consecutiveErrors = 0;
        s.worker.backoffMs = 0;
        s.worker.schedulerHealthy = true;
        s.worker.marketTransport = stream.transport;
        s.worker.wsConnected = stream.wsConnected;
      });

      this.enforceSessionExpiration();
      const currentState = this.store.getState();
      const activeNet = currentState.activeNetwork ?? currentState.config.requestedMode;
      const autoSession = currentState.automationSession ?? null;
      const entriesAllowedBySession =
        !autoSession ||
        (autoSession.status === 'ACTIVE' && Date.now() < autoSession.expiresAt);

      if (
        opts.analyzeAi &&
        activeNet === 'PAPER' &&
        currentState.config.status === 'RUNNING' &&
        !currentState.config.killSwitchActive &&
        !currentState.config.signerRevoked
      ) {
        this.store.mutate((s) => {
          s.worker.lifecycleState = 'SIGNAL_VALIDATION';
        });
        for (const asset of currentState.config.selectedAssets) {
          const decision = await this.runAnalysisForAsset(asset, false);
          const openPos = this.store
            .getState()
            .positions.find((p) => p.asset === asset && p.status !== 'CLOSED');

          if (openPos && decision.action === 'CLOSE') {
            this.closePosition(openPos.id, undefined, 'AI_TREND_REVERSAL_EXIT');
          } else if (
            !openPos &&
            entriesAllowedBySession &&
            (decision.action === 'LONG' || decision.action === 'SHORT') &&
            decision.riskApproved
          ) {
            const reentry = this.canReenterAfterClose(asset, decision);
            if (!reentry.allowed) {
              this.store.appendAudit({
                category: 'TRADE_REJECTED',
                severity: 'INFO',
                asset,
                message: reentry.reason ?? `Re-entry blocked for ${asset}: waiting for fresh independent signal.`,
              });
              continue;
            }
            if (currentState.config.risk.requireSmartMoneyConfirmation) {
              const smCheck = this.smartMoney?.evaluateConfirmation(asset, decision.action);
              if (!smCheck?.confirmed) {
                this.store.appendAudit({
                  category: 'TRADE_REJECTED',
                  severity: 'WARN',
                  asset,
                  message: `Automated ${decision.action} ${asset} blocked by Smart Money gate: ${smCheck?.reason ?? 'NOT_CONFIGURED'}.`,
                });
                continue;
              }
            }
            await this.openPaperPosition({
              asset,
              side: decision.action,
              decision,
            });
          }
        }
      } else {
        this.store.mutate((s) => {
          const hasOpen = s.positions.some((p) => p.status !== 'CLOSED');
          s.worker.lifecycleState = hasOpen ? 'POSITION_MONITORING' : 'MARKET_MONITORING';
        });
      }

      this.broadcast('tick');
    } catch (err) {
      this.store.mutate((s) => {
        const nextErrs = (s.worker.consecutiveErrors ?? 0) + 1;
        s.worker.consecutiveErrors = nextErrs;
        s.worker.backoffMs = Math.min(60_000, 2_000 * Math.pow(2, nextErrs - 1));
        s.worker.schedulerHealthy = nextErrs < 4;
        s.worker.lastError = err instanceof Error ? err.message : 'Worker tick failure';
        s.worker.lastHeartbeatAt = Date.now();
      });
    } finally {
      this.tickInFlight = false;
    }
  }
}
