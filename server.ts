import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import { AlertWebhookService } from './server/alerts.ts';
import { AuthedRequest, AuthService, securityHeaders } from './server/auth.ts';
import { runHistoricalBacktest } from './server/backtest.ts';
import { PostgresRepository } from './server/db.ts';
import { logStructured, validateEnvironment } from './server/env.ts';
import { JupiterPerpsAdapter } from './server/jupiter.ts';
import { LiveMarketFeed } from './server/market.ts';
import { NetworkController } from './server/network.ts';
import { getSignerStatus } from './server/signer.ts';
import { JupiterSmartMoneyProvider } from './server/smartMoney.ts';
import { DurableStore } from './server/store.ts';
import { AssetSymbol, MAX_LEVERAGE } from './server/types.ts';
import { AutopilotWorker } from './server/worker.ts';

const isProd = process.env.NODE_ENV === 'production';

const SPEC_DOCS = new Set([
  'MASTER_SPEC.md',
  'IMPLEMENTATION_STATUS.md',
  'API_SPEC.md',
  'DATABASE_SPEC.md',
  'SECURITY.md',
  'ACCEPTANCE_EVIDENCE.md',
]);

const riskPatchSchema = z.object({
  riskPerTradePct: z.number().min(0.05).max(1.0).optional(),
  maxAggregateOpenRiskPct: z.number().min(0.1).max(2.0).optional(),
  maintenanceMarginRatio: z.number().min(0.001).max(0.05).optional(),
  maxAccountDrawdownPct: z.number().min(1).max(80).optional(),
  maxDailyLossPct: z.number().min(0.5).max(50).optional(),
  maxPositionExposurePct: z.number().min(1).max(100).optional(),
  maxOpenPositions: z.number().int().min(1).max(3).optional(),
  maxConsecutiveLosses: z.number().int().min(1).max(10).optional(),
  cooldownMinutesAfterLoss: z.number().int().min(0).max(240).optional(),
  cooldownMinutesAfterClose: z.number().int().min(0).max(60).optional(),
  defaultLeverage: z.number().min(1.1).max(MAX_LEVERAGE).optional(),
  maxLeverageCap: z.number().min(1.1).max(MAX_LEVERAGE).optional(),
  experimentalX250Enabled: z.boolean().optional(),
  minConfidenceScore: z.number().min(30).max(95).optional(),
  minLiquidationDistancePct: z.number().min(0.5).max(50).optional(),
  maxSlippageBps: z.number().int().min(5).max(500).optional(),
  reinvestRealizedProfitPct: z.number().min(0).max(100).optional(),
  defaultStopLossPct: z.number().min(0.2).max(25).optional(),
  defaultTakeProfitPct: z.number().min(0.4).max(100).optional(),
  dailySpendingLimitUsd: z.number().min(100).max(5_000_000).optional(),
  requireSmartMoneyConfirmation: z.boolean().optional(),
});

const configPatchSchema = z.object({
  status: z.enum(['RUNNING', 'PAUSED', 'STOPPED']).optional(),
  directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).optional(),
  selectedAssets: z.array(z.enum(['SOL', 'BTC', 'ETH'])).min(1).max(3).optional(),
  useGeminiAnalysis: z.boolean().optional(),
  risk: riskPatchSchema.optional(),
});

const manualPaperOrderSchema = z.object({
  asset: z.enum(['SOL', 'BTC', 'ETH']),
  side: z.enum(['LONG', 'SHORT']),
  collateralUsd: z.number().min(25).max(100_000),
  leverage: z.number().min(1.1).max(MAX_LEVERAGE),
  stopLossPrice: z.number().positive().optional(),
  takeProfitPrice: z.number().positive().optional(),
  idempotencyKey: z.string().min(4).max(120).optional(),
});

const mainnetAttemptSchema = z.object({
  asset: z.enum(['SOL', 'BTC', 'ETH']),
  side: z.enum(['LONG', 'SHORT']),
  sizeUsd: z.number().positive().max(10_000_000),
});

async function bootstrap() {
  const envReport = validateEnvironment();
  logStructured('info', 'startup_env_validated', {
    nodeEnv: envReport.nodeEnv,
    port: envReport.port,
    activeNetworkRequested: envReport.activeNetworkRequested,
    activeNetworkEffective: envReport.activeNetworkEffective,
    paperReady: envReport.paperReady,
    jupiterPerpsApiOrigin: envReport.jupiterPerpsApiOrigin,
    devnetRpcSource: envReport.solanaDevnetRpc.source,
    mainnetRpcSource: envReport.solanaMainnetRpc.source,
    geminiConfigured: envReport.geminiConfigured,
    postgresConfigured: envReport.postgresConfigured,
    mainnetLock: true,
    warnings: envReport.warnings.length,
  });
  for (const w of envReport.warnings) {
    logStructured('warn', 'env_notice', { message: w });
  }

  const app = express();
  app.use(securityHeaders);
  app.use(express.json({ limit: '512kb' }));

  const store = new DurableStore();
  const db = new PostgresRepository();
  const auth = new AuthService(store);
  const networkCtrl = new NetworkController(store);
  if (db.isConfigured()) {
    store.setAuditListener((event) => {
      void db.appendAuditMirror(event, networkCtrl.getActiveNetwork());
    });
    void db.checkHealth().catch(() => {});
  }
  const market = new LiveMarketFeed(store.getState().config.risk.maxPriceStaleMs);
  const jupiter = new JupiterPerpsAdapter();
  const alerts = new AlertWebhookService(store);
  const smartMoney = new JupiterSmartMoneyProvider();
  const worker = new AutopilotWorker(store, market, jupiter, undefined, alerts, smartMoney);
  worker.startLoop();
  // Continuous background Smart Money refresh (safe no-op when SMART_MONEY_WALLETS is unset)
  smartMoney.startLoop();

  // Check Solana Devnet Jupiter program executability once in background (non-blocking)
  void jupiter.checkRpcHealth('DEVNET').then((res) => {
    networkCtrl.setDevnetProgramExecutable(res.programAccountExists);
    logStructured('info', 'devnet_program_checked', {
      healthy: res.healthy,
      programAccountExists: res.programAccountExists,
      programOwner: res.programOwner,
    });
  }).catch(() => {});

  app.use(auth.attachAuthUser);

  // Lightweight in-memory rate limiter for mutation endpoints
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();
  const rateLimit: express.RequestHandler = (req, res, next) => {
    const key = req.ip || 'local';
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + 60_000 });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > 120) {
      res.status(429).json({ error: 'Rate limit exceeded. Try again shortly.' });
      return;
    }
    next();
  };

  function buildDashboardPayload(req?: AuthedRequest) {
    const state = store.getState();
    const activeNetwork = networkCtrl.getActiveNetwork();
    const liveEnv = validateEnvironment();
    return {
      mainnetLock: state.mainnetLock,
      ownerApprovedMainnet: state.ownerApprovedMainnet,
      activeNetwork,
      network: networkCtrl.getPublicStatus(),
      auth: auth.getStatus(req ?? ({} as AuthedRequest)),
      db: db.getCachedHealth(),
      geminiConfigured: liveEnv.geminiConfigured,
      env: {
        paperReady: liveEnv.paperReady,
        activeNetworkRequested: liveEnv.activeNetworkRequested,
        activeNetworkEffective: liveEnv.activeNetworkEffective,
        mainnetExecutionLock: liveEnv.mainnetExecutionLock,
        mainnetUnlockAttempted: liveEnv.mainnetUnlockAttempted,
        jupiterPerpsApiOrigin: liveEnv.jupiterPerpsApiOrigin,
        sqlPort: liveEnv.sqlPort,
        sqlPortValid: liveEnv.sqlPortValid,
        sqlSsl: liveEnv.sqlSsl,
        postgresPartialConfig: liveEnv.postgresPartialConfig,
        items: liveEnv.items,
        warnings: liveEnv.warnings,
      },
      config: state.config,
      capital: state.capital,
      positions: state.positions,
      positionRequests: (state.positionRequests ?? []).slice(0, 80),
      decisions: state.decisions,
      compoundingHistory: state.compoundingHistory,
      auditLog: state.auditLog.slice(-150).reverse(),
      auditTotalCount: state.auditLog.length,
      worker: state.worker,
      releaseGates: state.releaseGates,
      markets: market.getAllSnapshots(),
      signer: getSignerStatus(state.config, state.capital, activeNetwork, state.dailyTxCount ?? 0),
      protocol: jupiter.getProtocolMetadata(),
      alerts: alerts.getPublicStatus(),
      smartMoney: smartMoney.getStatus(),
      backtestRuns: (state.backtestRuns ?? []).slice(0, 12),
      updatedAt: state.updatedAt,
    };
  }

  // ===== Public Read-Only Health & Telemetry =====
  app.get('/api/health', (_req, res) => {
    const s = store.getState();
    res.json({
      ok: true,
      mainnetLock: true,
      mode: networkCtrl.getActiveNetwork(),
      workerId: s.worker.workerId,
      tickCount: s.worker.tickCount,
      lastHeartbeatAt: s.worker.lastHeartbeatAt,
      postgresConfigured: db.isConfigured(),
    });
  });

  app.get('/api/db/health', async (_req, res) => {
    const health = await db.checkHealth();
    res.json(health);
  });

  app.get('/api/network/status', (_req, res) => {
    res.json(networkCtrl.getPublicStatus());
  });

  app.get('/api/smart-money/status', (_req, res) => {
    res.json(smartMoney.getStatus());
  });

  app.post('/api/smart-money/refresh', rateLimit, auth.requireRole('ADMIN'), async (req: AuthedRequest, res) => {
    const status = await smartMoney.refresh();
    store.appendAudit({
      category: 'SYSTEM',
      severity: 'INFO',
      message: `Smart Money intelligence refreshed by ${req.authUser?.username}: status=${status.status}, eligible=${status.eligibleWalletsCount}/${status.trackedWalletsCount}.`,
    });
    res.json({ ok: true, smartMoney: status });
  });

  app.get('/api/env/status', (_req, res) => {
    const liveEnv = validateEnvironment();
    res.json({
      paperReady: liveEnv.paperReady,
      activeNetworkRequested: liveEnv.activeNetworkRequested,
      activeNetworkEffective: liveEnv.activeNetworkEffective,
      mainnetExecutionLock: liveEnv.mainnetExecutionLock,
      mainnetUnlockAttempted: liveEnv.mainnetUnlockAttempted,
      jupiterPerpsApiOrigin: liveEnv.jupiterPerpsApiOrigin,
      sqlPort: liveEnv.sqlPort,
      sqlPortValid: liveEnv.sqlPortValid,
      sqlSsl: liveEnv.sqlSsl,
      postgresPartialConfig: liveEnv.postgresPartialConfig,
      items: liveEnv.items,
      warnings: liveEnv.warnings,
    });
  });

  app.get('/api/state', (req: AuthedRequest, res) => {
    res.json(buildDashboardPayload(req));
  });

  app.get('/api/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    const send = (payload: { type: string; timestamp: number }) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    send({ type: 'connected', timestamp: Date.now() });
    const unsub = worker.subscribe(send);
    const keepalive = setInterval(() => {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 25_000);
    req.on('close', () => {
      clearInterval(keepalive);
      unsub();
    });
  });

  // ===== Authentication & RBAC =====
  app.get('/api/auth/status', (req: AuthedRequest, res) => {
    res.json(auth.getStatus(req));
  });

  app.post('/api/auth/claim-owner', rateLimit, (req, res) => {
    const parsed = z
      .object({ username: z.string().min(3).max(64), password: z.string().min(8).max(128) })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide username (3+ chars) and password (8+ chars).' });
      return;
    }
    const result = auth.claimInitialOwner(parsed.data.username, parsed.data.password);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(result.status).json({ ok: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/login', rateLimit, (req, res) => {
    const parsed = z
      .object({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Username and password are required.' });
      return;
    }
    const result = auth.login(parsed.data.username, parsed.data.password);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, token: result.token, user: result.user });
  });

  app.get('/api/auth/users', auth.requireRole('OWNER'), (_req, res) => {
    res.json({ users: auth.listUsersPublic() });
  });

  app.post('/api/auth/users', rateLimit, auth.requireRole('OWNER'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        username: z.string().min(3).max(64),
        password: z.string().min(8).max(128),
        role: z.enum(['ADMIN', 'OPERATOR', 'READ_ONLY']),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid user payload.' });
      return;
    }
    const result = auth.createUser(req.authUser!, parsed.data.username, parsed.data.password, parsed.data.role);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json({ ok: true, user: result.user });
  });

  // ===== Network Control (Protected: ADMIN) =====
  app.post('/api/network/switch', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = z.object({ network: z.enum(['PAPER', 'DEVNET', 'MAINNET']) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid network mode. Expected PAPER, DEVNET, or MAINNET.' });
      return;
    }
    const result = networkCtrl.switchNetwork(parsed.data.network, req.authUser?.username ?? 'admin');
    if (!result.ok) {
      res.status(result.status).json({
        ok: false,
        error: result.error,
        activeNetwork: result.activeNetwork,
        state: buildDashboardPayload(req),
      });
      return;
    }
    res.json({
      ok: true,
      activeNetwork: result.activeNetwork,
      state: buildDashboardPayload(req),
    });
  });

  // ===== Config & Risk Controls (Protected: ADMIN) =====
  app.patch('/api/config', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = configPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid configuration payload', details: parsed.error.flatten() });
      return;
    }
    const patch = parsed.data;
    try {
      store.mutate((s) => {
        if (patch.status) {
          if (patch.status === 'RUNNING' && s.config.killSwitchActive) {
            throw new Error('Cannot start Autopilot while global kill switch is active.');
          }
          if (patch.status === 'RUNNING' && s.config.signerRevoked) {
            throw new Error('Cannot start Autopilot while isolated signer is revoked.');
          }
          if (patch.status === 'RUNNING' && networkCtrl.getActiveNetwork() !== 'PAPER') {
            throw new Error(`Autopilot automated execution is only permitted in PAPER mode while ${networkCtrl.getActiveNetwork()} execution is blocked.`);
          }
          s.config.status = patch.status;
        }
        if (patch.directionMode) s.config.directionMode = patch.directionMode;
        if (patch.selectedAssets) s.config.selectedAssets = patch.selectedAssets;
        if (typeof patch.useGeminiAnalysis === 'boolean') {
          s.config.useGeminiAnalysis = patch.useGeminiAnalysis;
        }
        if (patch.risk) {
          if (patch.risk.experimentalX250Enabled === true) {
            throw new Error('Experimental X250 leverage is strictly disabled in V1.0 (hard max 5x).');
          }
          const nextRisk = { ...s.config.risk, ...patch.risk };
          nextRisk.experimentalX250Enabled = false;
          if (nextRisk.maxLeverageCap > 5) nextRisk.maxLeverageCap = 5;
          if (nextRisk.defaultLeverage > 5) nextRisk.defaultLeverage = 5;
          if (nextRisk.defaultLeverage > nextRisk.maxLeverageCap) {
            nextRisk.defaultLeverage = nextRisk.maxLeverageCap;
          }
          s.config.risk = nextRisk;
        }
      });
    } catch (err) {
      res.status(409).json({
        error: err instanceof Error ? err.message : 'Configuration rejected by safety policy.',
      });
      return;
    }
    store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'INFO',
      message: `Updated Autopilot / deterministic risk configuration (actor: ${req.authUser?.username}).`,
      data: patch as Record<string, unknown>,
    });
    res.json(buildDashboardPayload(req));
  });

  // Kill switch: OPERATOR may activate emergency halt; ADMIN required to reset/clear
  app.post('/api/kill-switch', rateLimit, auth.requireRole('OPERATOR'), (req: AuthedRequest, res) => {
    const schema = z.object({
      active: z.boolean(),
      reason: z.string().max(240).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid kill switch request' });
      return;
    }
    if (parsed.data.active) {
      const result = worker.emergencyCloseAll(
        parsed.data.reason || `Operator (${req.authUser?.username}) activated global kill switch`
      );
      res.json({ ok: true, ...result, state: buildDashboardPayload(req) });
      return;
    }
    if (req.authUser?.role !== 'ADMIN' && req.authUser?.role !== 'OWNER') {
      res.status(403).json({ error: 'Only ADMIN or OWNER may reset the global kill switch.' });
      return;
    }
    store.mutate((s) => {
      s.config.killSwitchActive = false;
      s.config.killSwitchReason = null;
      s.config.status = 'PAUSED';
    });
    store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'WARN',
      message: `Global kill switch cleared by ${req.authUser?.username}. Autopilot left PAUSED.`,
    });
    res.json({ ok: true, state: buildDashboardPayload(req) });
  });

  // Emergency signer revocation: ADMIN can revoke, OWNER required to lift revocation
  app.post('/api/signer/revoke', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = z.object({ revoked: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    if (!parsed.data.revoked && req.authUser?.role !== 'OWNER') {
      res.status(403).json({ error: 'Only OWNER may lift emergency signer revocation.' });
      return;
    }
    store.mutate((s) => {
      s.config.signerRevoked = parsed.data.revoked;
      if (parsed.data.revoked) s.config.status = 'STOPPED';
    });
    store.appendAudit({
      category: 'SECURITY',
      severity: parsed.data.revoked ? 'CRITICAL' : 'WARN',
      message: parsed.data.revoked
        ? `Isolated signer authority REVOKED by ${req.authUser?.username}. Autopilot halted.`
        : `Isolated signer revocation lifted by OWNER ${req.authUser?.username} (mainnet lock remains active).`,
    });
    if (parsed.data.revoked) {
      void alerts.dispatch({
        eventKey: 'emergencyShutdown',
        severity: 'CRITICAL',
        title: 'Isolated Signer Revoked',
        body: `Operator ${req.authUser?.username} revoked trading signer authority. Autopilot stopped immediately.`,
      });
    }
    res.json(buildDashboardPayload(req));
  });

  app.post('/api/risk/reset-cooldown', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    store.mutate((s) => {
      s.capital.consecutiveLosses = 0;
      s.capital.cooldownUntil = null;
    });
    store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'WARN',
      message: `Consecutive loss brake and cooldown reset by ${req.authUser?.username} after manual review.`,
    });
    res.json(buildDashboardPayload(req));
  });

  // ===== Market Refresh & AI Analysis =====
  app.post('/api/market/refresh', rateLimit, async (req: AuthedRequest, res) => {
    await worker.runTick({ analyzeAi: false });
    res.json(buildDashboardPayload(req));
  });

  app.post('/api/ai/analyze', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsed = z.object({ asset: z.enum(['SOL', 'BTC', 'ETH']).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid asset parameter' });
      return;
    }
    const assets: AssetSymbol[] = parsed.data.asset ? [parsed.data.asset] : store.getState().config.selectedAssets;
    const decisions = [];
    for (const a of assets) {
      decisions.push(await worker.runAnalysisForAsset(a, true));
    }
    res.json({ ok: true, decisions, state: buildDashboardPayload(req) });
  });

  // ===== Positions & Lifecycle (Protected: OPERATOR) =====
  app.post('/api/positions/paper-open', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsed = manualPaperOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid order payload', details: parsed.error.flatten() });
      return;
    }
    const snap = market.getSnapshot(parsed.data.asset);
    if (!snap || snap.price <= 0) {
      res.status(503).json({ error: `Live market data unavailable for ${parsed.data.asset}.` });
      return;
    }
    const decision = {
      id: `manual-${Date.now()}`,
      asset: parsed.data.asset,
      timestamp: Date.now(),
      action: parsed.data.side,
      confidence: 100,
      engineSource: 'DETERMINISTIC_ONLY' as const,
      aiModel: null,
      aiError: null,
      entryPrice: snap.price,
      entryConditions: `Operator manual order (${req.authUser?.username})`,
      stopLossPrice: parsed.data.stopLossPrice ?? null,
      takeProfitPrice: parsed.data.takeProfitPrice ?? null,
      recommendedLeverage: parsed.data.leverage,
      expectedFeeUsd: 0,
      expectedFeeBps: 0,
      estimatedLiquidationPrice: null,
      maxPermittedPositionUsd: 0,
      reason: 'Operator manual paper trade submission',
      riskApproved: true,
      riskRejectionReasons: [],
      deterministicScore: 0,
    };

    const result = await worker.openPaperPosition({
      asset: parsed.data.asset,
      side: parsed.data.side,
      decision,
      requestedCollateralUsd: parsed.data.collateralUsd,
      requestedLeverage: parsed.data.leverage,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    if (!result.ok) {
      res.status(409).json({ ok: false, reasons: result.reasons, state: buildDashboardPayload(req) });
      return;
    }
    res.json({ ok: true, position: result.position, state: buildDashboardPayload(req) });
  });

  app.patch('/api/positions/:id/tpsl', rateLimit, auth.requireRole('OPERATOR'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({ stopLossPrice: z.number().positive(), takeProfitPrice: z.number().positive() })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid TP/SL values' });
      return;
    }
    const result = worker.updatePositionTpSl(
      String(req.params.id),
      parsed.data.stopLossPrice,
      parsed.data.takeProfitPrice
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, state: buildDashboardPayload(req) });
  });

  app.post('/api/positions/:id/partial-close', rateLimit, auth.requireRole('OPERATOR'), (req: AuthedRequest, res) => {
    const parsed = z.object({ closeFraction: z.number().min(0.05).max(0.99) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'closeFraction must be between 0.05 and 0.99.' });
      return;
    }
    const result = worker.partialClosePosition(
      String(req.params.id),
      parsed.data.closeFraction,
      undefined,
      `OPERATOR_PARTIAL_CLOSE_${req.authUser?.username}`
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, realizedPnlUsd: result.realizedPnlUsd, state: buildDashboardPayload(req) });
  });

  app.post('/api/positions/:id/close', rateLimit, auth.requireRole('OPERATOR'), (req: AuthedRequest, res) => {
    const result = worker.closePosition(String(req.params.id), undefined, 'OPERATOR_MANUAL_CLOSE');
    if (!result.ok) {
      res.status(404).json({ error: result.error });
      return;
    }
    res.json({ ok: true, position: result.position, state: buildDashboardPayload(req) });
  });

  // Mainnet lock test — always refuses with HTTP 403 and records audit event
  app.post('/api/mainnet/attempt-order', rateLimit, (req: AuthedRequest, res) => {
    const parsed = mainnetAttemptSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid mainnet order check payload' });
      return;
    }
    const blocked = jupiter.attemptMainnetOrder(parsed.data);
    store.appendAudit({
      category: 'MAINNET_BLOCKED',
      severity: 'BLOCKED',
      asset: parsed.data.asset,
      message: blocked.reason,
      data: { ...parsed.data, actor: req.authUser?.username ?? 'unauthenticated-lock-test' },
    });
    void alerts.dispatch({
      eventKey: 'mainnetBlocked',
      severity: 'BLOCKED',
      title: `Mainnet Order Blocked · ${parsed.data.side} ${parsed.data.asset}`,
      body: blocked.reason,
    });
    res.status(403).json({
      ok: false,
      status: 'BLOCKED',
      mainnetLock: true,
      reason: blocked.reason,
      state: buildDashboardPayload(req),
    });
  });

  app.post('/api/jupiter/rpc-check', rateLimit, async (req: AuthedRequest, res) => {
    const parsedNet = z.enum(['DEVNET', 'MAINNET']).safeParse(req.body?.network ?? 'MAINNET');
    if (!parsedNet.success) {
      res.status(400).json({ error: 'Specify network: "DEVNET" or "MAINNET". PAPER mode does not require RPC execution.' });
      return;
    }
    const checkNet = parsedNet.data;
    const health = await jupiter.checkRpcHealth(checkNet);
    if (checkNet === 'DEVNET') {
      networkCtrl.setDevnetProgramExecutable(health.programAccountExists);
    } else {
      store.mutate((s) => {
        s.worker.rpcHealthy = health.healthy;
        s.worker.rpcLatencyMs = health.latencyMs;
        s.worker.rpcLastCheckedAt = health.checkedAt;
        s.worker.rpcError = health.error;
      });
    }
    const pubkey = networkCtrl.getWalletPubkeyForNetwork(checkNet);
    const onChain = pubkey
      ? await jupiter.readOnChainPositions(pubkey, checkNet)
      : {
          verified: false,
          positionsFound: 0,
          checkedPdas: [],
          error: `${checkNet === 'DEVNET' ? 'DEVNET_SIGNER_PUBKEY' : 'TRADING_SIGNER_PUBKEY'} not set (read-only lookup skipped).`,
        };
    res.json({ ok: true, health, onChain, state: buildDashboardPayload(req) });
  });

  // ===== Audit & Paper Reset =====
  app.get('/api/audit/verify', (_req, res) => {
    res.json(store.verifyChain());
  });

  app.get('/api/audit/export', auth.requireRole('ADMIN'), (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="gods-perps-audit-log.json"');
    res.send(JSON.stringify(store.getState().auditLog, null, 2));
  });

  app.post('/api/paper/reset', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({ initialCapitalUsd: z.number().min(100).max(1_000_000).optional() })
      .safeParse(req.body ?? {});
    if (networkCtrl.getActiveNetwork() !== 'PAPER') {
      res.status(409).json({ error: 'Paper reset is only allowed when active network is PAPER.' });
      return;
    }
    store.resetPaperAccount(parsed.data?.initialCapitalUsd ?? 10_000);
    res.json(buildDashboardPayload(req));
  });

  // ===== Backtesting Simulator (Protected: OPERATOR) =====
  app.post('/api/backtest/run', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const backtestSchema = z.object({
      assets: z.array(z.enum(['SOL', 'BTC', 'ETH'])).min(1).max(3),
      timeframe: z.enum(['15m', '1h', '4h']),
      lookbackBars: z.number().int().min(120).max(720),
      initialCapitalUsd: z.number().min(100).max(1_000_000),
      directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).optional(),
      includeAiReview: z.boolean().optional(),
      riskOverrides: riskPatchSchema.optional(),
    });
    const parsed = backtestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid backtest parameters', details: parsed.error.flatten() });
      return;
    }
    try {
      const currentState = store.getState();
      const mergedRisk = { ...currentState.config.risk, ...(parsed.data.riskOverrides ?? {}) };
      if (mergedRisk.experimentalX250Enabled) {
        res.status(400).json({ error: 'Experimental X250 leverage is disabled in V1.0 (universal max 5x).' });
        return;
      }
      mergedRisk.experimentalX250Enabled = false;
      mergedRisk.maxLeverageCap = Math.min(mergedRisk.maxLeverageCap, MAX_LEVERAGE);
      mergedRisk.defaultLeverage = Math.min(mergedRisk.defaultLeverage, mergedRisk.maxLeverageCap, MAX_LEVERAGE);
      const result = await runHistoricalBacktest({
        assets: parsed.data.assets,
        timeframe: parsed.data.timeframe,
        lookbackBars: parsed.data.lookbackBars,
        initialCapitalUsd: parsed.data.initialCapitalUsd,
        directionMode: parsed.data.directionMode ?? currentState.config.directionMode,
        risk: mergedRisk,
        includeAiReview: parsed.data.includeAiReview ?? true,
      });
      store.mutate((s) => {
        const list = s.backtestRuns ?? [];
        list.unshift(result);
        s.backtestRuns = list.slice(0, 12);
      });
      store.appendAudit({
        category: 'SYSTEM',
        severity: 'INFO',
        message: `Backtest completed by ${req.authUser?.username} (${result.assets.join(', ')} ${result.timeframe}, ${result.lookbackBars} bars): ${result.totalTrades} trades, ${result.winRatePct}% win rate, ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return.`,
        data: { backtestId: result.id, aiEngine: result.aiReview.engineSource },
      });
      void alerts.dispatch({
        eventKey: 'backtestComplete',
        severity: 'INFO',
        title: `Backtest Complete · ${result.assets.join('/')}`,
        body: `${result.timeframe} (${result.lookbackBars} bars): ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return, ${result.winRatePct}% win rate, ${result.maxDrawdownPct}% max drawdown.`,
      });
      res.json({ ok: true, result, state: buildDashboardPayload(req) });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch historical candles for backtest.',
      });
    }
  });

  // ===== Alerting Webhooks (Preferences/Credentials protected: ADMIN) =====
  app.get('/api/alerts/status', (_req, res) => {
    res.json(alerts.getPublicStatus());
  });

  app.put('/api/alerts/preferences', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const schema = z.object({
      discordEnabled: z.boolean().optional(),
      telegramEnabled: z.boolean().optional(),
      events: z
        .object({
          positionOpened: z.boolean().optional(),
          positionClosed: z.boolean().optional(),
          stopLossOrTakeProfit: z.boolean().optional(),
          riskBreach: z.boolean().optional(),
          emergencyShutdown: z.boolean().optional(),
          mainnetBlocked: z.boolean().optional(),
          backtestComplete: z.boolean().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid alert preferences', details: parsed.error.flatten() });
      return;
    }
    alerts.updatePreferences(parsed.data);
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/discord', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = z.object({ webhookUrl: z.string().max(400).nullable() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Discord webhook request' });
      return;
    }
    const result = alerts.setMemoryDiscordWebhook(parsed.data.webhookUrl);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/telegram', rateLimit, auth.requireRole('ADMIN'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({ botToken: z.string().max(200).nullable(), chatId: z.string().max(100).nullable() })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid Telegram credential request' });
      return;
    }
    const result = alerts.setMemoryTelegram(parsed.data.botToken, parsed.data.chatId);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/test', rateLimit, auth.requireRole('ADMIN'), async (req: AuthedRequest, res) => {
    const parsed = z.object({ channel: z.enum(['DISCORD', 'TELEGRAM']).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid test channel' });
      return;
    }
    const records = await alerts.sendTest(parsed.data.channel);
    res.json({ ok: true, records, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  // ===== Single-source-of-truth Docs =====
  app.get('/api/docs/:name', (req, res) => {
    const name = String(req.params.name);
    if (!SPEC_DOCS.has(name)) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    const baseDir = path.resolve(process.cwd());
    const resolved = path.resolve(baseDir, name);
    if (!resolved.startsWith(baseDir + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Document not found on disk' });
      return;
    }
    res.json({ name, content: fs.readFileSync(resolved, 'utf8') });
  });

  // ===== Vite dev middleware (with DISABLE_HMR WebSocket fix) vs Production static =====
  if (!isProd) {
    const hmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ...(hmrDisabled ? { hmr: false, ws: false } : {}),
      },
      plugins: hmrDisabled
        ? [
            {
              name: 'disable-hmr-client-connect',
              enforce: 'post',
              transform(code, id) {
                if (id.includes('vite/dist/client/client.mjs')) {
                  return code.replace(
                    'transport.connect(createHMRHandler(handleMessage));',
                    '/* HMR disabled via DISABLE_HMR=true */'
                  );
                }
              },
            },
          ]
        : [],
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(envReport.port, '0.0.0.0', () => {
    logStructured('info', 'server_listening', {
      port: envReport.port,
      activeNetwork: networkCtrl.getActiveNetwork(),
      mainnetLock: true,
    });
  });

  // Graceful shutdown for container restarts & deployments
  const shutdown = async (signal: string) => {
    logStructured('info', 'graceful_shutdown_started', { signal });
    worker.stopLoop();
    await db.close();
    server.close(() => {
      logStructured('info', 'graceful_shutdown_complete', { signal });
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  logStructured('error', 'fatal_boot_error', {
    message: err instanceof Error ? err.message : 'Unknown boot error',
  });
  process.exit(1);
});
