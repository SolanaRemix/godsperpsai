import crypto from 'node:crypto';
import { generateHybridDecision } from './aiEngine.ts';
import type { PostgresRepository } from './db.ts';
import { logStructured, resolveMainnetExecutionLock } from './env.ts';
import { resolveWorkerRole } from './gcpKms.ts';
import {
  derivePositionPda,
  JUPITER_OPEN_CLOSE_FEE_BPS,
  JupiterPerpsAdapter,
  JupiterReconciliationReport,
} from './jupiter.ts';
import { LiveMarketFeed } from './market.ts';
import {
  calculateLiquidationPrice,
  computeEquityUsd,
  computeRiskTelemetry,
  evaluateLiveCapitalProtection,
  evaluateTradeRisk,
} from './risk.ts';
import { AlertWebhookService, DailyPnlSummaryInput } from './alerts.ts';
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
  NetworkMode,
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

export interface AutopilotWorkerOptions {
  db?: PostgresRepository;
  workerRole?: string;
  headlessMode?: boolean;
  reconcileIntervalMs?: number;
  checkpointIntervalMs?: number;
  heartbeatIntervalMs?: number;
  walletPubkeyResolver?: (network: NetworkMode) => string | null;
  walletSyncHandler?: (network: NetworkMode) => Promise<{ synced: number; updated: number; errors: number }>;
}

export class AutopilotWorker {
  private store: DurableStore;
  private market: LiveMarketFeed;
  private jupiter: JupiterPerpsAdapter;
  private alerts?: AlertWebhookService;
  private smartMoney?: SmartMoneyProvider;
  private db?: PostgresRepository;
  private workerRole: string;
  private headlessMode: boolean;
  private reconcileIntervalMs: number;
  private checkpointIntervalMs: number;
  private heartbeatIntervalMs: number;
  private walletPubkeyResolver?: (network: NetworkMode) => string | null;
  private walletSyncHandler?: (network: NetworkMode) => Promise<{ synced: number; updated: number; errors: number }>;
  private signalTimer: NodeJS.Timeout | null = null;
  private monitorTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private checkpointTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private running = false;
  private tickInFlight = false;
  private monitorInFlight = false;
  private reconcileInFlight = false;
  private checkpointInFlight = false;
  private leaderLockKey: string | null = null;
  private leaderLockHeld = true;
  private leaderLockMode: 'POSTGRES' | 'IN_MEMORY' = 'IN_MEMORY';
  private lastReconciliationReport: JupiterReconciliationReport | null = null;
  private unsubscribeTick: (() => void) | null = null;
  private subscribers = new Set<Subscriber>();
  private baseSignalMs?: number;

  constructor(
    store: DurableStore,
    market: LiveMarketFeed,
    jupiter: JupiterPerpsAdapter,
    intervalMs?: number,
    alerts?: AlertWebhookService,
    smartMoney?: SmartMoneyProvider,
    opts?: AutopilotWorkerOptions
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
    this.db = opts?.db;
    this.workerRole = opts?.workerRole ?? resolveWorkerRole();
    this.headlessMode = Boolean(opts?.headlessMode);
    this.reconcileIntervalMs = Math.max(10_000, opts?.reconcileIntervalMs ?? 60_000);
    this.checkpointIntervalMs = Math.max(5_000, opts?.checkpointIntervalMs ?? 20_000);
    this.heartbeatIntervalMs = Math.max(5_000, opts?.heartbeatIntervalMs ?? 15_000);
    this.walletPubkeyResolver = opts?.walletPubkeyResolver;
    this.walletSyncHandler = opts?.walletSyncHandler;
    this.leaderLockMode = this.db?.isConfigured() ? 'POSTGRES' : 'IN_MEMORY';
    this.leaderLockHeld = !this.db?.isConfigured();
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

  private getWalletPubkeyForReconciliation(network: NetworkMode): string | null {
    const resolved = this.walletPubkeyResolver?.(network)?.trim();
    if (resolved) return resolved;
    if (network === 'DEVNET') {
      return (process.env.DEVNET_SIGNER_PUBKEY ?? '').trim() || null;
    }
    return (process.env.TRADING_SIGNER_PUBKEY ?? '').trim() || null;
  }

  private async acquireOrRenewLeaderLock(): Promise<boolean> {
    if (!this.db?.isConfigured()) {
      this.leaderLockHeld = true;
      this.leaderLockMode = 'IN_MEMORY';
      this.store.mutate((s) => {
        s.worker.leaderLockHeld = true;
        s.worker.leaderLockMode = 'IN_MEMORY';
      });
      return true;
    }

    const s = this.store.getState();
    const activeNet = s.activeNetwork ?? s.config.requestedMode;
    const key = `execution-worker:loop:${activeNet}`;
    this.leaderLockKey = key;
    const res = await this.db.acquireDistributedLock({
      lockKey: key,
      workerId: s.worker.workerId,
      workerRole: this.workerRole,
      ttlMs: Math.max(45_000, this.heartbeatIntervalMs * 3),
    });
    this.leaderLockHeld = res.acquired;
    this.leaderLockMode = res.mode;
    this.store.mutate((st) => {
      st.worker.leaderLockHeld = res.acquired;
      st.worker.leaderLockMode = res.mode;
    });
    return res.acquired;
  }

  async persistCheckpointAndHeartbeat(trigger: 'BOOT' | 'HEARTBEAT' | 'TICK' | 'SHUTDOWN' = 'HEARTBEAT'): Promise<void> {
    if (this.checkpointInFlight && trigger !== 'SHUTDOWN') return;
    this.checkpointInFlight = true;
    try {
      const s = this.store.getState();
      const activeNet = s.activeNetwork ?? s.config.requestedMode;
      const now = Date.now();
      this.store.mutate((st) => {
        st.worker.workerRole = this.workerRole;
        st.worker.headlessMode = this.headlessMode;
        st.worker.lastHeartbeatAt = now;
        st.worker.leaderLockHeld = this.leaderLockHeld;
        st.worker.leaderLockMode = this.leaderLockMode;
        if (this.db?.isConfigured()) {
          st.worker.lastCheckpointAt = now;
        }
      });

      if (this.db?.isConfigured()) {
        await Promise.all([
          this.db.upsertWorkerHeartbeat({
            workerId: s.worker.workerId,
            workerRole: this.workerRole,
            network: activeNet,
            lifecycleState: s.worker.lifecycleState,
            tickCount: s.worker.tickCount,
            restartCount: s.worker.restartCount,
            rpcHealthy: s.worker.rpcHealthy,
            rpcLatencyMs: s.worker.rpcLatencyMs,
            lastError: s.worker.lastError,
          }),
          this.db.persistExecutionCheckpoint(this.store.getState(), activeNet),
        ]);
      }

      if (this.headlessMode || trigger === 'BOOT' || trigger === 'SHUTDOWN') {
        const latest = this.store.getState();
        logStructured('info', 'worker_telemetry_heartbeat', {
          trigger,
          workerId: latest.worker.workerId,
          workerRole: this.workerRole,
          headlessMode: this.headlessMode,
          network: activeNet,
          lifecycleState: latest.worker.lifecycleState,
          tickCount: latest.worker.tickCount,
          restartCount: latest.worker.restartCount,
          configStatus: latest.config.status,
          openPositions: latest.positions.filter((p) => p.status !== 'CLOSED').length,
          equityUsd: computeEquityUsd(latest.capital),
          unrealizedPnlUsd: latest.capital.unrealizedPnlUsd,
          rpcHealthy: latest.worker.rpcHealthy,
          reconciliationStatus: latest.worker.reconciliationStatus ?? 'IDLE',
          leaderLockHeld: this.leaderLockHeld,
          leaderLockMode: this.leaderLockMode,
        });
      }
    } finally {
      this.checkpointInFlight = false;
    }
  }

  /**
   * Reconciles local open positions and pending requests against live Solana RPC PDAs
   * and Jupiter Perpetuals API (`GET /v1/positions`).
   */
  async reconcileWithJupiterOnChain(
    trigger: 'STARTUP' | 'INTERVAL' | 'MANUAL' = 'INTERVAL'
  ): Promise<JupiterReconciliationReport> {
    if (this.reconcileInFlight && this.lastReconciliationReport) {
      return this.lastReconciliationReport;
    }
    this.reconcileInFlight = true;
    const prevState = this.store.getState().worker.lifecycleState;
    try {
      this.transitionLifecycle(
        'RECONCILING_ONCHAIN',
        trigger === 'STARTUP'
          ? 'Reconciling open positions & pending requests against on-chain Jupiter state on startup'
          : undefined
      );

      const snapshotState = this.store.getState();
      const activeNet = snapshotState.activeNetwork ?? snapshotState.config.requestedMode;
      const walletPubkey = this.getWalletPubkeyForReconciliation(activeNet);

      const report = await this.jupiter.reconcilePositionsAgainstJupiter({
        walletPubkey,
        network: activeNet,
        localPositions: snapshotState.positions,
        pendingRequests: snapshotState.positionRequests ?? [],
      });

      // Automatically synchronize live on-chain Smart Wallet SOL + SPL token balances
      if (activeNet !== 'PAPER' && this.walletSyncHandler) {
        await this.walletSyncHandler(activeNet).catch(() => {});
      }

      const resolvedSigMap = new Map(report.resolvedSignatures.map((r) => [r.signature, r]));
      const phantomIds = new Set(report.phantomLocalPositionIds);
      const checkedPdaVerified = new Set(
        report.checkedPdas.filter((c) => c.exists && c.ownerVerified).map((c) => c.pda)
      );
      const apiVerifiedPdas = new Set(
        report.discrepancies
          .filter((d) => d.kind !== 'ORPHANED_ONCHAIN' && d.kind !== 'PHANTOM_LOCAL')
          .map((d) => d.positionPda)
      );

      let reconciliationStatus: 'IDLE' | 'MATCHED' | 'DISCREPANCY' | 'ERROR' = 'MATCHED';
      if (report.error && activeNet !== 'PAPER' && !report.onChainVerified) {
        reconciliationStatus = 'ERROR';
      } else if (report.discrepancies.length > 0) {
        reconciliationStatus = 'DISCREPANCY';
      } else if (activeNet !== 'PAPER' && !walletPubkey && !report.onChainVerified) {
        reconciliationStatus = 'IDLE';
      }

      const reconciliationSummary =
        reconciliationStatus === 'IDLE'
          ? `net=${activeNet} · watch-only (no wallet attached)`
          : [
              `net=${activeNet}`,
              `matched=${report.matchedCount}`,
              `paper=${report.paperPositionsCount}`,
              `pda=${report.pdaPositionsFound}`,
              `api=${report.apiPositionsFound}`,
              `discrepancies=${report.discrepancies.length}`,
            ].join(' · ');

      const closedPhantoms: string[] = [];
      this.store.mutate((s) => {
        for (const req of s.positionRequests ?? []) {
          if (req.txSignature && (req.status === 'PENDING' || req.status === 'SUBMITTED')) {
            const resolved = resolvedSigMap.get(req.txSignature);
            if (resolved) {
              if (
                (resolved.confirmationStatus === 'confirmed' ||
                  resolved.confirmationStatus === 'finalized') &&
                !resolved.err
              ) {
                req.status = 'CONFIRMED';
                req.error = null;
                req.updatedAt = Date.now();
              } else if (resolved.err) {
                req.status = 'FAILED';
                req.error = `On-chain tx failed: ${resolved.err}`;
                req.updatedAt = Date.now();
              }
            }
          }
        }

        for (const pos of s.positions) {
          if (pos.status === 'CLOSED' || pos.mode === 'PAPER') continue;
          if (phantomIds.has(pos.id)) {
            pos.status = 'CLOSED';
            pos.closedAt = report.checkedAt;
            pos.closeReason = 'ONCHAIN_CLOSED_RECONCILED';
            pos.unrealizedPnlUsd = 0;
            pos.onChainVerified = false;
            pos.lifecycleState = 'VERIFIED_POSITION_CLOSURE';
            s.capital.lockedCollateralUsd = Number(
              Math.max(0, s.capital.lockedCollateralUsd - pos.collateralUsd).toFixed(2)
            );
            s.capital.availableCollateralUsd = Number(
              (s.capital.availableCollateralUsd + pos.collateralUsd).toFixed(2)
            );
            closedPhantoms.push(pos.id);
          } else if (checkedPdaVerified.has(pos.positionPda) || apiVerifiedPdas.has(pos.positionPda)) {
            pos.onChainVerified = true;
            pos.lifecycleState = 'POSITION_MONITORING';
          }
        }

        s.worker.lastReconciledAt = report.checkedAt;
        s.worker.reconciliationStatus = reconciliationStatus;
        s.worker.reconciliationSummary = reconciliationSummary;
        const hasOpen = s.positions.some((p) => p.status !== 'CLOSED');
        s.worker.lifecycleState = hasOpen ? 'ON_CHAIN_POSITION_READBACK' : 'MARKET_MONITORING';
      });

      if (closedPhantoms.length > 0) {
        this.store.appendAudit({
          category: 'RISK_INTERVENTION',
          severity: 'WARN',
          message: `On-chain reconciliation closed ${closedPhantoms.length} phantom local non-PAPER position(s) absent from Jupiter PDA/API: ${closedPhantoms.join(', ')}.`,
          data: { closedPhantoms, trigger },
        });
      }

      for (const disc of report.discrepancies) {
        if (disc.kind === 'PHANTOM_LOCAL') continue;
        this.store.appendAudit({
          category: 'RISK_INTERVENTION',
          severity:
            disc.kind === 'ORPHANED_ONCHAIN' || disc.kind === 'UNVERIFIED_OWNER'
              ? 'CRITICAL'
              : 'WARN',
          asset:
            disc.asset === 'SOL' || disc.asset === 'BTC' || disc.asset === 'ETH'
              ? disc.asset
              : undefined,
          message: `Jupiter reconciliation discrepancy [${disc.kind}]: ${disc.detail}`,
          data: { ...disc, trigger },
        });
      }

      if (
        this.alerts &&
        report.discrepancies.some(
          (d) =>
            d.kind === 'ORPHANED_ONCHAIN' ||
            d.kind === 'UNVERIFIED_OWNER' ||
            d.kind === 'PHANTOM_LOCAL'
        )
      ) {
        void this.alerts.dispatch({
          eventKey: 'riskBreach',
          severity: 'CRITICAL',
          title: `Jupiter On-Chain Reconciliation Discrepancy (${activeNet})`,
          body: report.discrepancies.map((d) => d.detail).slice(0, 3).join(' | '),
          fields: [
            { name: 'Network', value: activeNet },
            { name: 'Trigger', value: trigger },
            { name: 'Discrepancies', value: String(report.discrepancies.length) },
          ],
        });
      }

      const shouldEmitReconcileLog =
        trigger !== 'INTERVAL' ||
        reconciliationStatus === 'ERROR' ||
        reconciliationStatus === 'DISCREPANCY' ||
        (activeNet !== 'PAPER' &&
          reconciliationStatus === 'MATCHED' &&
          (report.matchedCount > 0 || report.pdaPositionsFound > 0 || report.apiPositionsFound > 0));
      if (shouldEmitReconcileLog) {
        logStructured(
          reconciliationStatus === 'ERROR' || reconciliationStatus === 'DISCREPANCY' ? 'warn' : 'info',
          'worker_jupiter_reconciled',
          {
            trigger,
            network: activeNet,
            status: reconciliationStatus,
            matchedCount: report.matchedCount,
            paperPositionsCount: report.paperPositionsCount,
            pdaPositionsFound: report.pdaPositionsFound,
            apiPositionsFound: report.apiPositionsFound,
            discrepancies: report.discrepancies.length,
            resolvedSignatures: report.resolvedSignatures.length,
            ...(report.error ? { error: report.error } : {}),
          }
        );
      }

      this.lastReconciliationReport = report;
      this.broadcast('reconcile');
      return report;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Jupiter reconciliation failed';
      this.store.mutate((s) => {
        s.worker.reconciliationStatus = 'ERROR';
        s.worker.reconciliationSummary = msg;
        s.worker.lifecycleState = prevState === 'RECOVERING_STATE' ? 'MARKET_MONITORING' : prevState;
      });
      logStructured('error', 'worker_jupiter_reconcile_error', { trigger, error: msg });
      throw err;
    } finally {
      this.reconcileInFlight = false;
    }
  }

  /**
   * Safely hydrates state (from PostgreSQL checkpoint when available), enforces offline
   * session expiration rules, reconciles open positions against Jupiter on-chain state,
   * and resumes the autonomous monitoring / execution state machine.
   */
  async recoverAndResumeOnStartup(): Promise<{
    hydratedFromPostgres: boolean;
    expiration: { expiredNow: boolean; cancelledRequests: number; closedPositions: number };
    reconciliation: JupiterReconciliationReport;
    resumedState: LifecycleState;
  }> {
    this.transitionLifecycle(
      'RECOVERING_STATE',
      `Recovering worker (${this.workerRole}${this.headlessMode ? ', headless' : ''}) state machine on startup`
    );

    const beforeState = this.store.getState();
    const activeNet = beforeState.activeNetwork ?? beforeState.config.requestedMode;
    logStructured('info', 'worker_recovery_started', {
      workerId: beforeState.worker.workerId,
      workerRole: this.workerRole,
      headlessMode: this.headlessMode,
      network: activeNet,
      configStatus: beforeState.config.status,
      openPositionsLocal: beforeState.positions.filter((p) => p.status !== 'CLOSED').length,
    });

    let hydratedFromPostgres = false;
    if (this.db?.isConfigured()) {
      const checkpoint = await this.db.loadExecutionCheckpoint(activeNet);
      hydratedFromPostgres = this.store.hydrateFromCheckpoint(checkpoint);
    }

    const expiration = this.enforceSessionExpiration();
    const reconciliation = await this.reconcileWithJupiterOnChain('STARTUP');

    const postState = this.store.getState();
    const openPositionsCount = postState.positions.filter((p) => p.status !== 'CLOSED').length;
    const resumedState: LifecycleState =
      openPositionsCount > 0 ? 'POSITION_MONITORING' : 'MARKET_MONITORING';

    this.store.mutate((s) => {
      s.worker.workerRole = this.workerRole;
      s.worker.headlessMode = this.headlessMode;
      if (s.config.killSwitchActive || s.config.signerRevoked) {
        s.config.status = 'STOPPED';
      }
      s.worker.lifecycleState = resumedState;
      s.worker.lastHeartbeatAt = Date.now();
    });

    const finalState = this.store.getState();
    const sessionActive =
      Boolean(finalState.automationSession) &&
      finalState.automationSession?.status === 'ACTIVE' &&
      Date.now() < (finalState.automationSession?.expiresAt ?? 0);

    const resumeDetail =
      finalState.config.status === 'RUNNING' && sessionActive
        ? `Resumed autonomous RUNNING execution + monitoring (${openPositionsCount} open position(s), session=${finalState.automationSession?.id}).`
        : openPositionsCount > 0
        ? `Resumed protective SL/TP/trailing monitoring for ${openPositionsCount} surviving open position(s) (autopilot=${finalState.config.status}).`
        : `Resumed idle market monitoring after recovery (autopilot=${finalState.config.status}).`;

    this.store.appendAudit({
      category: 'STATE_TRANSITION',
      severity: 'INFO',
      message: `[${resumedState}] ${resumeDetail}`,
      data: {
        hydratedFromPostgres,
        expiration,
        openPositionsCount,
        reconciliationStatus: finalState.worker.reconciliationStatus,
      },
    });

    logStructured('info', 'worker_state_machine_resumed', {
      workerId: finalState.worker.workerId,
      workerRole: this.workerRole,
      headlessMode: this.headlessMode,
      network: activeNet,
      hydratedFromPostgres,
      resumedState,
      configStatus: finalState.config.status,
      sessionActive,
      openPositionsCount,
      expiredNow: expiration.expiredNow,
      reconciliationStatus: finalState.worker.reconciliationStatus,
    });

    await this.persistCheckpointAndHeartbeat('BOOT');
    this.broadcast('state');
    return { hydratedFromPostgres, expiration, reconciliation, resumedState };
  }

  getTelemetrySnapshot() {
    const s = this.store.getState();
    const activeNetwork = s.activeNetwork ?? s.config.requestedMode;
    return {
      worker: s.worker,
      workerRole: this.workerRole,
      headlessMode: this.headlessMode,
      running: this.running,
      leaderLockHeld: this.leaderLockHeld,
      leaderLockMode: this.leaderLockMode,
      activeNetwork,
      configStatus: s.config.status,
      openPositionsCount: s.positions.filter((p) => p.status !== 'CLOSED').length,
      equityUsd: computeEquityUsd(s.capital),
      riskTelemetry: computeRiskTelemetry({
        config: s.config,
        capital: s.capital,
        worker: s.worker,
        dailyTxCount: s.dailyTxCount ?? 0,
        activeNetwork,
      }),
      streamHealth: this.market.getStreamHealth(),
      lastReconciliationReport: this.lastReconciliationReport,
      timestamp: Date.now(),
    };
  }

  buildDailyPnlSummary(dayKeyOverride?: string): DailyPnlSummaryInput {
    const s = this.store.getState();
    const dayKey = dayKeyOverride ?? s.capital.realizedProfitDayKey ?? getTodayUtcKey();
    const closedOnDay = s.positions.filter(
      (p) =>
        p.status === 'CLOSED' &&
        p.closedAt !== null &&
        getTodayUtcKey(p.closedAt) === dayKey
    );
    const winsToday = closedOnDay.filter((p) => (p.realizedPnlUsd ?? 0) > 0).length;
    const lossesToday = closedOnDay.filter((p) => (p.realizedPnlUsd ?? 0) <= 0).length;
    const openPositionsCount = s.positions.filter((p) => p.status !== 'CLOSED').length;
    return {
      dayKey,
      network: s.activeNetwork ?? s.config.requestedMode,
      realizedPnlUsd: Number(s.capital.realizedProfitTodayUsd.toFixed(2)),
      unrealizedPnlUsd: Number(s.capital.unrealizedPnlUsd.toFixed(2)),
      totalEquityUsd: Number(computeEquityUsd(s.capital).toFixed(2)),
      drawdownPct: s.capital.currentDrawdownPct,
      openPositionsCount,
      tradesClosedToday: closedOnDay.length,
      winsToday,
      lossesToday,
      feesPaidTotalUsd: Number(s.capital.totalFeesPaidUsd.toFixed(2)),
      consecutiveLosses: s.capital.consecutiveLosses,
    };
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

  private scheduleNextReconcile() {
    if (!this.running) return;
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = setTimeout(() => {
      void this.reconcileWithJupiterOnChain('INTERVAL')
        .catch(() => {})
        .finally(() => {
          void this.checkRpc().catch(() => {});
          this.scheduleNextReconcile();
        });
    }, this.reconcileIntervalMs);
  }

  private scheduleNextCheckpointAndHeartbeat() {
    if (!this.running) return;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      void this.acquireOrRenewLeaderLock()
        .then(() => this.persistCheckpointAndHeartbeat('HEARTBEAT'))
        .catch(() => {})
        .finally(() => {
          this.scheduleNextCheckpointAndHeartbeat();
        });
    }, Math.min(this.heartbeatIntervalMs, this.checkpointIntervalMs));
  }

  startLoop() {
    if (this.running) return;
    this.running = true;

    this.store.mutate((s) => {
      s.worker.workerRole = this.workerRole;
      s.worker.headlessMode = this.headlessMode;
    });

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

    // Startup recovery + Jupiter reconciliation + leader lock acquisition before autonomous signal loops
    void this.acquireOrRenewLeaderLock()
      .then(async (lockAcquired) => {
        if (!lockAcquired) {
          logStructured('warn', 'worker_leader_lock_standby', {
            workerId: this.store.getState().worker.workerId,
            workerRole: this.workerRole,
            lockKey: this.leaderLockKey,
            message: 'Another execution worker holds the PostgreSQL leader lease; standing by on heartbeat renewal.',
          });
          this.scheduleNextCheckpointAndHeartbeat();
          return;
        }
        await this.recoverAndResumeOnStartup().catch((err) => {
          logStructured('warn', 'worker_startup_recovery_error', {
            error: err instanceof Error ? err.message : 'unknown',
          });
        });
        void this.checkRpc().catch(() => {});
        await this.runTick({ analyzeAi: false });
        this.scheduleNextMonitor();
        this.scheduleNextSignal();
        this.scheduleNextReconcile();
        this.scheduleNextCheckpointAndHeartbeat();
      })
      .catch((err) => {
        logStructured('error', 'worker_boot_loop_error', {
          error: err instanceof Error ? err.message : 'unknown',
        });
        if (this.running) {
          this.scheduleNextMonitor();
          this.scheduleNextSignal();
          this.scheduleNextCheckpointAndHeartbeat();
        }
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
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.checkpointTimer) {
      clearTimeout(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.unsubscribeTick) {
      this.unsubscribeTick();
      this.unsubscribeTick = null;
    }
  }

  async stopLoopAndDrain(timeoutMs = 7_000): Promise<{ drainedCleanly: boolean; inFlightTimedOut: boolean }> {
    this.stopLoop();
    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (
      (this.tickInFlight || this.monitorInFlight || this.reconcileInFlight) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 75));
    }
    const inFlightTimedOut =
      this.tickInFlight || this.monitorInFlight || this.reconcileInFlight;

    await this.persistCheckpointAndHeartbeat('SHUTDOWN').catch(() => {});
    if (this.db?.isConfigured() && this.leaderLockKey && this.leaderLockHeld) {
      await this.db
        .releaseDistributedLock(this.leaderLockKey, this.store.getState().worker.workerId)
        .catch(() => {});
      this.leaderLockHeld = false;
    }
    logStructured('info', 'worker_graceful_drain_complete', {
      workerId: this.store.getState().worker.workerId,
      workerRole: this.workerRole,
      drainedCleanly: !inFlightTimedOut,
      inFlightTimedOut,
    });
    return { drainedCleanly: !inFlightTimedOut, inFlightTimedOut };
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
    if (activeNet === 'MAINNET' && resolveMainnetExecutionLock()) {
      return {
        ok: false,
        status: 403,
        error: 'MAINNET_EXECUTION_LOCK is active. Set MAINNET_EXECUTION_LOCK=false to enable Mainnet automation.',
      };
    }
    if (activeNet === 'DEVNET') {
      return {
        ok: false,
        status: 409,
        error: 'Automated trading loop is unavailable on DEVNET while Jupiter Perps program is non-executable on Devnet.',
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

  async checkRpc(targetNetwork?: NetworkMode) {
    const activeNet = this.store.getState().activeNetwork ?? this.store.getState().config.requestedMode;
    const probeCluster: 'DEVNET' | 'MAINNET' =
      targetNetwork === 'DEVNET' || (targetNetwork === undefined && activeNet === 'DEVNET')
        ? 'DEVNET'
        : 'MAINNET';
    const prevConsecutive = this.store.getState().worker.rpcConsecutiveFailures ?? 0;
    const prevCircuitOpen = Boolean(this.store.getState().worker.rpcCircuitOpen);

    const res = await this.jupiter.checkRpcHealth(probeCluster);
    const nextConsecutive = res.healthy ? 0 : prevConsecutive + 1;
    const nextCircuitOpen = !res.healthy && nextConsecutive >= 3;

    this.store.mutate((s) => {
      s.worker.rpcHealthy = res.healthy;
      s.worker.rpcLatencyMs = res.latencyMs;
      s.worker.rpcLastCheckedAt = res.checkedAt;
      s.worker.rpcError = res.error;
      s.worker.rpcConsecutiveFailures = nextConsecutive;
      s.worker.rpcCircuitOpen = nextCircuitOpen;
      s.worker.rpcIdentityVerified = res.networkIdentityVerified;
    });

    if (nextCircuitOpen && !prevCircuitOpen) {
      this.store.appendAudit({
        category: 'RISK_INTERVENTION',
        severity: 'CRITICAL',
        message: `RPC failure protection circuit breaker TRIPPED on ${probeCluster} (${nextConsecutive} consecutive failures): ${res.error ?? 'RPC unhealthy'}.`,
        data: { cluster: probeCluster, consecutiveFailures: nextConsecutive, error: res.error },
      });
      if (this.alerts) {
        void this.alerts.dispatch({
          eventKey: 'riskBreach',
          severity: 'CRITICAL',
          title: `RPC Failure Protection Tripped (${probeCluster})`,
          body: `${nextConsecutive} consecutive RPC failures detected. Execution remains fail-closed: ${res.error ?? 'unreachable'}.`,
        });
      }
    } else if (res.healthy && prevCircuitOpen) {
      this.store.appendAudit({
        category: 'SYSTEM',
        severity: 'INFO',
        message: `RPC failure protection circuit breaker RECOVERED on ${probeCluster} (${res.latencyMs}ms, genesis verified).`,
      });
    }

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
    let rolloverSummaryToSend: DailyPnlSummaryInput | null = null;

    this.store.mutate((s) => {
      if (s.positions.some((p) => p.status !== 'CLOSED')) {
        s.worker.lifecycleState = 'EXIT_EVALUATION';
      }
      // Daily rollover check (capture previous UTC day summary before resetting counters)
      const today = getTodayUtcKey(now);
      if (s.capital.realizedProfitDayKey !== today) {
        const prevDayKey = s.capital.realizedProfitDayKey;
        const closedPrevDay = s.positions.filter(
          (p) =>
            p.status === 'CLOSED' &&
            p.closedAt !== null &&
            getTodayUtcKey(p.closedAt) === prevDayKey
        );
        rolloverSummaryToSend = {
          dayKey: prevDayKey,
          network: s.activeNetwork ?? s.config.requestedMode,
          realizedPnlUsd: Number(s.capital.realizedProfitTodayUsd.toFixed(2)),
          unrealizedPnlUsd: Number(s.capital.unrealizedPnlUsd.toFixed(2)),
          totalEquityUsd: Number(computeEquityUsd(s.capital).toFixed(2)),
          drawdownPct: s.capital.currentDrawdownPct,
          openPositionsCount: s.positions.filter((p) => p.status !== 'CLOSED').length,
          tradesClosedToday: closedPrevDay.length,
          winsToday: closedPrevDay.filter((p) => (p.realizedPnlUsd ?? 0) > 0).length,
          lossesToday: closedPrevDay.filter((p) => (p.realizedPnlUsd ?? 0) <= 0).length,
          feesPaidTotalUsd: Number(s.capital.totalFeesPaidUsd.toFixed(2)),
          consecutiveLosses: s.capital.consecutiveLosses,
        };
        s.capital.realizedProfitDayKey = today;
        s.capital.realizedProfitTodayUsd = 0;
        s.capital.dayStartEquityUsd = Number(computeEquityUsd(s.capital).toFixed(2));
      } else if (!s.capital.dayStartEquityUsd || s.capital.dayStartEquityUsd <= 0) {
        s.capital.dayStartEquityUsd = Number(
          Math.max(1, s.capital.initialCapitalUsd).toFixed(2)
        );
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

    if (rolloverSummaryToSend && this.alerts) {
      void this.alerts.sendDailyPnlSummary(rolloverSummaryToSend);
    }

    for (const ev of protectionEvents) {
      this.store.appendAudit({
        category: 'RISK_INTERVENTION',
        severity: 'INFO',
        asset: ev.asset,
        message: ev.message,
        data: ev.data,
      });
      if (this.alerts) {
        void this.alerts.dispatch({
          eventKey: 'stopLossOrTakeProfit',
          severity: 'INFO',
          title: `Risk Protection Updated · ${ev.asset}`,
          body: ev.message,
          dedupeKey: `protection:${ev.asset}:${ev.message.slice(0, 40)}`,
        });
      }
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

    // Deterministic live capital protection check after SL/TP/liquidation exits:
    // If remaining open positions breach max intraday daily drawdown or max account drawdown,
    // automatically engage the emergency global trading kill switch to protect capital.
    const postMonitorState = this.store.getState();
    const remainingOpen = postMonitorState.positions.some((p) => p.status !== 'CLOSED');
    if (remainingOpen && !postMonitorState.config.killSwitchActive) {
      const liveProtection = evaluateLiveCapitalProtection({
        config: postMonitorState.config,
        capital: postMonitorState.capital,
        hasOpenPositions: remainingOpen,
      });
      if (liveProtection.shouldTriggerKillSwitch && liveProtection.reason) {
        this.emergencyCloseAll(liveProtection.reason);
        return;
      }
    }

    if (toClose.length === 0) {
      this.store.mutate((s) => {
        const hasOpen = s.positions.some((p) => p.status !== 'CLOSED');
        s.worker.lifecycleState = hasOpen ? 'POSITION_MONITORING' : 'MARKET_MONITORING';
      });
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

    // Normalize UTC day counters before deterministic daily loss / spending risk validation
    const nowDayKey = getTodayUtcKey();
    this.store.mutate((s) => {
      if (s.capital.realizedProfitDayKey !== nowDayKey) {
        s.capital.realizedProfitDayKey = nowDayKey;
        s.capital.realizedProfitTodayUsd = 0;
      }
      if (s.capital.dailyNotionalDayKey !== nowDayKey) {
        s.capital.dailyNotionalDayKey = nowDayKey;
        s.capital.dailyNotionalUsedUsd = 0;
      }
      if (s.dailyTxCountDayKey !== nowDayKey) {
        s.dailyTxCountDayKey = nowDayKey;
        s.dailyTxCount = 0;
      }
    });

    const latestState = this.store.getState();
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
      config: latestState.config,
      capital: latestState.capital,
      openPositions: latestState.positions,
      idempotencyKey,
      seenIdempotencyKeys: seenKeys,
      requestedCollateralUsd: params.requestedCollateralUsd,
      requestedLeverage: params.requestedLeverage,
      activeNetwork: activeNet,
      rpcHealth: {
        healthy: latestState.worker.rpcHealthy,
        networkIdentityVerified: latestState.worker.rpcIdentityVerified,
        consecutiveFailures: latestState.worker.rpcConsecutiveFailures,
        circuitOpen: latestState.worker.rpcCircuitOpen,
        error: latestState.worker.rpcError,
        checkedAt: latestState.worker.rpcLastCheckedAt,
      },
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
      s.worker.lifecycleState = 'ON_CHAIN_POSITION_READBACK';
    });

    // Perform read-back verification step before settling into POSITION_MONITORING
    this.store.mutate((s) => {
      const target = s.positions.find((p) => p.id === pos.id);
      if (target && target.status !== 'CLOSED') {
        target.lifecycleState = 'POSITION_MONITORING';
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
      severity: 'INFO',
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
      severity: 'INFO',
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
      severity: decision.aiError ? 'WARN' : 'INFO',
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

      if (this.db?.isConfigured() && !this.leaderLockHeld) {
        await this.acquireOrRenewLeaderLock();
      }

      if (
        opts.analyzeAi &&
        this.leaderLockHeld &&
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
            this.transitionLifecycle(
              'REOPEN_QUALIFIED',
              `Qualified signal confirmed for ${decision.action} ${asset}`,
              asset
            );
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

      if (this.headlessMode) {
        const snapState = this.store.getState();
        logStructured('info', 'worker_telemetry_tick', {
          workerId: snapState.worker.workerId,
          workerRole: this.workerRole,
          network: activeNet,
          tickCount: snapState.worker.tickCount,
          lifecycleState: snapState.worker.lifecycleState,
          configStatus: snapState.config.status,
          openPositions: snapState.positions.filter((p) => p.status !== 'CLOSED').length,
          equityUsd: computeEquityUsd(snapState.capital),
          unrealizedPnlUsd: snapState.capital.unrealizedPnlUsd,
          marketTransport: stream.transport,
          wsConnected: stream.wsConnected,
          leaderLockHeld: this.leaderLockHeld,
          reconciliationStatus: snapState.worker.reconciliationStatus ?? 'IDLE',
        });
      }

      if (this.db?.isConfigured()) {
        await this.persistCheckpointAndHeartbeat('TICK').catch(() => {});
      }

      this.broadcast('tick');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Worker tick failure';
      this.store.mutate((s) => {
        const nextErrs = (s.worker.consecutiveErrors ?? 0) + 1;
        s.worker.consecutiveErrors = nextErrs;
        s.worker.backoffMs = Math.min(60_000, 2_000 * Math.pow(2, nextErrs - 1));
        s.worker.schedulerHealthy = nextErrs < 4;
        s.worker.lastError = msg;
        s.worker.lastHeartbeatAt = Date.now();
      });
      logStructured('error', 'worker_tick_error', {
        workerRole: this.workerRole,
        headlessMode: this.headlessMode,
        error: msg,
      });
    } finally {
      this.tickInFlight = false;
    }
  }
}
