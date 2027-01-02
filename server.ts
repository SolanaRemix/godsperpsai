import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import { AlertWebhookService } from './server/alerts.ts';
import {
  AuthedRequest,
  authRateLimitMiddleware,
  AuthService,
  securityHeaders,
} from './server/auth.ts';
import { fetchHistoricalCandles, runBacktestComparison, runHistoricalBacktest } from './server/backtest.ts';
import { buildVerifiedBackupSnapshot, PostgresRepository } from './server/db.ts';
import {
  logStructured,
  resolveMainnetExecutionLock,
  resolveNetworkRpcUrl,
  validateEnvironment,
} from './server/env.ts';
import {
  getFirebaseAuthStatus,
  isFirebaseAppCheckEnforced,
  verifyFirebaseIdToken,
  verifyGoogleOidcToken,
} from './server/firebaseAuth.ts';
import {
  detectGcpRuntimeMetadata,
  getCloudKmsKeyResourceName,
  getGcpInfrastructureStatus,
  resolveWorkerRole,
} from './server/gcpKms.ts';
import { JUPITER_OPEN_CLOSE_FEE_BPS, JupiterPerpsAdapter } from './server/jupiter.ts';
import { LiveMarketFeed } from './server/market.ts';
import { NetworkController } from './server/network.ts';
import {
  detectMarketRegime,
  detectStrategyDegradation,
  evaluateExpectedValueGate,
  runWalkForwardValidation,
} from './server/profitability.ts';
import { computeRiskTelemetry } from './server/risk.ts';
import { evaluateAutomationSigningPolicy, getSignerStatus } from './server/signer.ts';
import { JupiterSmartMoneyProvider } from './server/smartMoney.ts';
import { DurableStore } from './server/store.ts';
import {
  AssetSymbol,
  AutomationDurationHours,
  DEFAULT_OWNER_EMAIL,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
} from './server/types.ts';
import { createWalletProviderFromEnv } from './server/walletProvider.ts';
import { verifyWalletVaultKmsHealth } from './server/walletVault.ts';
import { SmartWalletService } from './server/walletService.ts';
import { AutopilotWorker } from './server/worker.ts';
import { upsertFirebaseUserDrizzle } from './src/db/users.ts';

const isProd = process.env.NODE_ENV === 'production';

const SPEC_DOCS = new Set([
  'MASTER_SPEC.md',
  'IMPLEMENTATION_STATUS.md',
  'API_SPEC.md',
  'DATABASE_SPEC.md',
  'SECURITY.md',
  'ACCEPTANCE_EVIDENCE.md',
  'WALLET_SECURITY.md',
  'GOOGLE_CLOUD_DEPLOYMENT.md',
  'FIREBASE_SETUP.md',
  'CLOUD_RUN_OPERATIONS.md',
]);

const riskPatchSchema = z.object({
  riskPerTradePct: z.number().min(0.05).max(1.0).optional(),
  maxAggregateOpenRiskPct: z.number().min(0.1).max(2.0).optional(),
  targetNotionalUsd: z.number().min(50).max(MAX_NOTIONAL_USD).optional(),
  maxNotionalUsd: z.number().min(50).max(MAX_NOTIONAL_USD).optional(),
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
  trailingStopEnabled: z.boolean().optional(),
  trailingStopAtrMult: z.number().min(0.5).max(4.0).optional(),
  breakEvenTriggerR: z.number().min(0.4).max(3.0).optional(),
  partialTakeProfitEnabled: z.boolean().optional(),
  partialTakeProfitFraction: z.number().min(0.2).max(0.75).optional(),
  partialTakeProfitR: z.number().min(0.6).max(4.0).optional(),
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

export interface ServerRuntimeOptions {
  stateFile?: string;
  persistEnabled?: boolean;
  skipVite?: boolean;
  skipPostgres?: boolean;
  skipLoops?: boolean;
  port?: number;
}

export async function createServerRuntime(opts: ServerRuntimeOptions = {}) {
  const envReport = validateEnvironment();
  if (!opts.skipLoops) {
    logStructured('info', 'startup_env_validated', {
      nodeEnv: envReport.nodeEnv,
      port: opts.port ?? envReport.port,
      activeNetworkRequested: envReport.activeNetworkRequested,
      activeNetworkEffective: envReport.activeNetworkEffective,
      paperReady: envReport.paperReady,
      jupiterPerpsApiOrigin: envReport.jupiterPerpsApiOrigin,
      devnetRpcSource: envReport.solanaDevnetRpc.source,
      mainnetRpcSource: envReport.solanaMainnetRpc.source,
      geminiConfigured: envReport.geminiConfigured,
      postgresConfigured: envReport.postgresConfigured,
      mainnetLock: envReport.mainnetExecutionLock,
      warnings: envReport.warnings.length,
    });
    for (const w of envReport.warnings) {
      logStructured('warn', 'env_notice', { message: w });
    }
  }

  const app = express();
  app.set('trust proxy', 1);
  app.use(securityHeaders);
  app.use(express.json({ limit: '512kb' }));

  const workerRole = resolveWorkerRole();
  let shuttingDown = false;

  const store = new DurableStore(opts.stateFile, opts.persistEnabled ?? true);
  const db = new PostgresRepository();
  if (!opts.skipPostgres && envReport.requirePostgres) {
    if (!db.isConfigured()) {
      logStructured('error', 'postgres_required_but_unconfigured', {
        nodeEnv: envReport.nodeEnv,
      });
      throw new Error(
        'REQUIRE_POSTGRES=true requires Cloud SQL / PostgreSQL credentials (refusing silent JSON WAL fallback).'
      );
    }
    const bootDbHealth = await db.checkHealth();
    if (!bootDbHealth.postgresConnected) {
      logStructured('error', 'postgres_required_boot_unreachable', {
        error: bootDbHealth.error ?? 'Connection check failed',
      });
      throw new Error(
        bootDbHealth.error ?? 'REQUIRE_POSTGRES=true failed PostgreSQL readiness check on boot.'
      );
    }
  }
  const auth = new AuthService(store);
  const networkCtrl = new NetworkController(store);
  if (!opts.skipPostgres && db.isConfigured()) {
    const checkpoint = await db.loadExecutionCheckpoint(networkCtrl.getActiveNetwork());
    store.hydrateFromCheckpoint(checkpoint);
    store.setAuditListener((event) => {
      void db.appendAuditMirror(event, networkCtrl.getActiveNetwork());
    });
  }
  const market = new LiveMarketFeed(store.getState().config.risk.maxPriceStaleMs);
  const jupiter = new JupiterPerpsAdapter();
  const alerts = new AlertWebhookService(store);
  const smartMoney = new JupiterSmartMoneyProvider();
  const walletProvider = createWalletProviderFromEnv();
  const smartWallets = new SmartWalletService({
    store,
    provider: walletProvider,
    auth,
    priceLookup: (sym) => {
      if (sym === 'USDC' || sym === 'USDT') return 1;
      if (sym === 'SOL') return market.getSnapshot('SOL')?.price || 150;
      if (sym === 'WBTC' || sym === 'BTC') return market.getSnapshot('BTC')?.price || 90_000;
      if (sym === 'WETH' || sym === 'ETH') return market.getSnapshot('ETH')?.price || 3_000;
      return 1;
    },
  });
  const worker = new AutopilotWorker(store, market, jupiter, undefined, alerts, smartMoney, {
    db: opts.skipPostgres ? undefined : db,
    workerRole,
    headlessMode: false,
    walletPubkeyResolver: (net) => networkCtrl.getWalletPubkeyForNetwork(net) || null,
    walletSyncHandler: (net) => smartWallets.syncAllActiveWalletsForNetwork(net),
  });
  if (!opts.skipLoops) {
    if (workerRole === 'ALL' || workerRole === 'MARKET_WORKER') {
      market.startStream();
      smartMoney.startLoop();
    }
    if (workerRole === 'ALL' || workerRole === 'EXECUTION_WORKER') {
      // Auto-start Native Jupiter Perps Smart AI automation on boot (PAPER/DEVNET only; MAINNET remains locked)
      const current = store.getState();
      const shouldAutoStart =
        envReport.autoStartAutomation &&
        current.config.status === 'PAUSED' &&
        !current.config.killSwitchActive &&
        (networkCtrl.getActiveNetwork() !== 'MAINNET' || !envReport.mainnetExecutionLock);
      const externalAiOptIn = (process.env.ENABLE_EXTERNAL_AI ?? '').trim().toLowerCase() === 'true';
      const shouldSwitchToNativeAi = current.config.useGeminiAnalysis && !externalAiOptIn;
      const hasLegacyAiErrors =
        !externalAiOptIn && current.decisions.some((d) => d.aiModel === 'gemini-helium' && Boolean(d.aiError));
      if (shouldAutoStart || shouldSwitchToNativeAi || hasLegacyAiErrors) {
        store.mutate((s) => {
          if (shouldAutoStart) s.config.status = 'RUNNING';
          if (shouldSwitchToNativeAi) s.config.useGeminiAnalysis = false;
          if (hasLegacyAiErrors) {
            s.decisions = s.decisions.filter((d) => !(d.aiModel === 'gemini-helium' && Boolean(d.aiError)));
          }
        });
        if (shouldAutoStart) {
          store.appendAudit({
            category: 'SYSTEM',
            severity: 'INFO',
            message: `Jupiter Perps Smart AI automation auto-started on boot (${networkCtrl.getActiveNetwork()} mode, storage=${envReport.storageMode}, native engine active).`,
          });
        }
      }
      alerts.startWorker();
      worker.startLoop();
    } else if (workerRole === 'RECONCILIATION_WORKER') {
      alerts.startWorker();
      void worker.recoverAndResumeOnStartup().catch(() => {});
    }

    // Auto-detect Cloud Run Managed Service Identity metadata (non-blocking)
    void detectGcpRuntimeMetadata().catch(() => {});

    // Check Solana Devnet Jupiter program executability once in background (non-blocking)
    void jupiter.checkRpcHealth('DEVNET').then((res) => {
      networkCtrl.setDevnetProgramExecutable(res.programAccountExists);
      logStructured('info', 'devnet_program_checked', {
        healthy: res.healthy,
        programAccountExists: res.programAccountExists,
        programOwner: res.programOwner,
      });
    }).catch(() => {});
  }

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
    const riskTelemetry = computeRiskTelemetry({
      config: state.config,
      capital: state.capital,
      worker: state.worker,
      dailyTxCount: state.dailyTxCount ?? 0,
      activeNetwork,
    });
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
        categoryCounts: liveEnv.categoryCounts,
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
      automationSession: state.automationSession ?? null,
      riskTelemetry,
      updatedAt: state.updatedAt,
    };
  }

  // ===== Public Read-Only Health, Cloud Run Readiness & GCP Status =====
  app.get('/api/health', (_req, res) => {
    const s = store.getState();
    const gcp = getGcpInfrastructureStatus(db.isConfigured());
    res.json({
      ok: !shuttingDown,
      version: '1.6.0',
      engine: 'NATIVE_JUPITER_SMART_AI',
      storageMode: db.isConfigured() ? 'POSTGRES' : 'BROWSER_CACHE',
      automationStatus: s.config.status,
      region: gcp.region,
      workerRole,
      mainnetLock: resolveMainnetExecutionLock(),
      mode: networkCtrl.getActiveNetwork(),
      workerId: s.worker.workerId,
      tickCount: s.worker.tickCount,
      lastHeartbeatAt: s.worker.lastHeartbeatAt,
      postgresConfigured: db.isConfigured(),
    });
  });

  app.get('/api/ready', async (_req, res) => {
    if (shuttingDown) {
      res.status(503).json({ ready: false, reason: 'Server shutting down cleanly.' });
      return;
    }
    const gcp = getGcpInfrastructureStatus(db.isConfigured());
    const dbHealth = db.isConfigured() ? await db.checkHealth() : db.getCachedHealth();
    const ready = envReport.requirePostgres
      ? db.isConfigured() && dbHealth.postgresConnected
      : !db.isConfigured() || dbHealth.postgresConnected;
    res.status(ready ? 200 : 503).json({
      ready,
      region: gcp.region,
      workerRole,
      mainnetLock: resolveMainnetExecutionLock(),
      activeNetwork: networkCtrl.getActiveNetwork(),
      persistenceMode: dbHealth.mode,
      requirePostgres: envReport.requirePostgres,
      kmsConfigured: Boolean(getCloudKmsKeyResourceName()),
      appCheckEnforced: isFirebaseAppCheckEnforced(),
      firebaseAuth: getFirebaseAuthStatus(),
      checkedAt: Date.now(),
    });
  });

  app.get('/api/gcp/status', (_req, res) => {
    res.json(getGcpInfrastructureStatus(db.isConfigured()));
  });

  app.post('/api/gcp/autoconfig', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    await detectGcpRuntimeMetadata(true);
    const dbHealth = await db.checkHealth();
    const gcp = getGcpInfrastructureStatus(db.isConfigured());
    res.json({
      ok: true,
      gcp,
      db: dbHealth,
      state: buildDashboardPayload(req),
    });
  });

  app.get('/api/db/health', async (_req, res) => {
    const health = await db.checkHealth();
    res.json(health);
  });

  app.post('/api/db/reconcile', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    const net = networkCtrl.getActiveNetwork();
    const s = store.getState();
    const expectedBalance = Number(
      (s.capital.availableCollateralUsd + s.capital.lockedCollateralUsd).toFixed(2)
    );
    const result = await db.runFinancialReconciliation({
      userId: req.authUser!.id,
      network: net,
      expectedWalletBalanceUsd: expectedBalance,
    });
    store.appendAudit({
      category: 'SYSTEM',
      severity: result.ok ? 'INFO' : 'WARN',
      message: `Financial reconciliation run by ${req.authUser!.username}: status=${result.status}, discrepancy=$${result.discrepancyUsd}.`,
    });
    res.json({ ok: result.ok, reconciliation: result });
  });

  app.post('/api/db/backup-snapshot', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    const artifact = buildVerifiedBackupSnapshot(store.getState());
    const bucket = (process.env.GCS_BACKUP_BUCKET ?? '').trim();
    const storageUri = bucket ? `gs://${bucket}/snapshots/${artifact.id}.json` : null;
    await db.recordBackupManifest(artifact, storageUri);
    store.appendAudit({
      category: 'SYSTEM',
      severity: 'INFO',
      message: `Verified backup snapshot generated (${artifact.id}, sha256=${artifact.checksumSha256.slice(0, 12)}…).`,
    });
    res.json({
      ok: true,
      snapshot: {
        id: artifact.id,
        createdAt: artifact.createdAt,
        schemaVersion: artifact.schemaVersion,
        checksumSha256: artifact.checksumSha256,
        rowCounts: artifact.rowCounts,
        storageUri,
      },
    });
  });

  // ===== V1.5 Firebase Auth Sync & Admin User Suspension =====
  const authLimiter = authRateLimitMiddleware('auth-api', 20, 5 * 60 * 1000);

  app.post('/api/auth/firebase-sync', authLimiter, async (req, res) => {
    const authHeader = req.headers.authorization;
    const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!bearer) {
      res.status(401).json({ error: 'Firebase ID token Bearer header required.' });
      return;
    }
    const verified = await verifyFirebaseIdToken(bearer);
    if (!verified) {
      res.status(401).json({
        error: 'Invalid or expired Firebase ID token (ensure FIREBASE_PROJECT_ID is configured).',
      });
      return;
    }
    const synced = auth.syncFirebaseUser(verified);
    if (!synced.ok || !synced.user) {
      res.status(synced.status).json({ error: synced.error });
      return;
    }
    if (db.isConfigured()) {
      try {
        await upsertFirebaseUserDrizzle({
          id: synced.user.id,
          firebaseUid: verified.uid,
          username: synced.user.username,
          email: synced.user.email ?? null,
          emailVerified: Boolean(synced.user.emailVerified),
          role: synced.user.role,
        });
      } catch (err) {
        logStructured('error', 'drizzle_firebase_user_sync_failed', {
          message: err instanceof Error ? err.message : 'unknown',
        });
        res.status(500).json({ error: 'Failed to persist user profile.' });
        return;
      }
    }
    res.status(synced.status).json({ ok: true, user: synced.user });
  });

  app.post('/api/auth/users/:userId/suspend', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z.object({ reason: z.string().min(3).max(200).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid suspension payload.' });
      return;
    }
    const result = auth.suspendUser(
      req.authUser!,
      String(req.params.userId ?? '').trim(),
      parsed.data.reason ?? 'Suspended by Set-Admin'
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, user: result.user });
  });

  app.post('/api/auth/users/:userId/unsuspend', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const result = auth.unsuspendUser(req.authUser!, String(req.params.userId ?? '').trim());
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, user: result.user });
  });

  // ===== V1.5 Dynamic Profitability Math (EV, Regime, Degradation, Walk-Forward) =====
  app.post('/api/profitability/ev-preview', rateLimit, (req, res) => {
    const parsed = z
      .object({
        asset: z.enum(['SOL', 'BTC', 'ETH']),
        side: z.enum(['LONG', 'SHORT']),
        notionalUsd: z.number().min(25).max(MAX_NOTIONAL_USD),
        stopLossPrice: z.number().positive(),
        takeProfitPrice: z.number().positive(),
        confidenceScore: z.number().min(30).max(95).default(70),
        expectedHoldHours: z.number().min(0.25).max(72).default(4),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid EV preview parameters', details: parsed.error.flatten() });
      return;
    }
    const snap = market.getSnapshot(parsed.data.asset);
    if (!snap || snap.price <= 0) {
      res.status(503).json({ error: `Live market data unavailable for ${parsed.data.asset}.` });
      return;
    }
    const s = store.getState();
    const openFeeBps = snap.poolInfo ? snap.poolInfo.openFeePercent * 100 : JUPITER_OPEN_CLOSE_FEE_BPS;
    const ev = evaluateExpectedValueGate({
      notionalUsd: parsed.data.notionalUsd,
      entryPrice: snap.price,
      stopLossPrice: parsed.data.stopLossPrice,
      takeProfitPrice: parsed.data.takeProfitPrice,
      side: parsed.data.side,
      confidenceScore: parsed.data.confidenceScore,
      market: snap,
      openFeeBps,
      expectedHoldHours: parsed.data.expectedHoldHours,
    });
    const regime = detectMarketRegime(snap, s.config.risk.minConfidenceScore);
    const degradation = detectStrategyDegradation({
      closedPositions: s.positions.filter((p) => p.status === 'CLOSED'),
      consecutiveLosses: s.capital.consecutiveLosses,
      currentDrawdownPct: s.capital.currentDrawdownPct,
      maxDrawdownPct: s.config.risk.maxAccountDrawdownPct,
    });
    res.json({ ok: true, ev, regime, degradation });
  });

  app.post('/api/backtest/walk-forward', rateLimit, auth.requireRole('OPERATOR'), async (req, res) => {
    const parsed = z
      .object({
        assets: z.array(z.enum(['SOL', 'BTC', 'ETH'])).min(1).max(3).default(['SOL']),
        timeframe: z.enum(['15m', '1h', '4h']).default('1h'),
        lookbackBars: z.number().int().min(180).max(720).default(360),
        initialCapitalUsd: z.number().min(500).max(100_000).default(10_000),
        directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).default('BOTH'),
        folds: z.number().int().min(2).max(5).default(3),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid walk-forward parameters', details: parsed.error.flatten() });
      return;
    }
    try {
      const dataByAsset = [];
      for (const asset of parsed.data.assets) {
        const fetched = await fetchHistoricalCandles(
          asset,
          parsed.data.timeframe,
          parsed.data.lookbackBars
        );
        dataByAsset.push({ asset, ...fetched });
      }
      const result = runWalkForwardValidation({
        dataByAsset,
        timeframe: parsed.data.timeframe,
        initialCapitalUsd: parsed.data.initialCapitalUsd,
        directionMode: parsed.data.directionMode,
        risk: store.getState().config.risk,
        folds: parsed.data.folds,
      });
      res.json({ ok: true, validation: result });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch historical data for walk-forward test.',
      });
    }
  });

  async function authorizeInternalDispatch(req: AuthedRequest): Promise<{
    authorized: boolean;
    method: 'RBAC' | 'SECRET' | 'OIDC' | 'NONE';
    actor: string | null;
  }> {
    if (req.authUser && auth.isSetAdminUser(req.authUser)) {
      return { authorized: true, method: 'RBAC', actor: req.authUser.username };
    }
    const expectedSecret = (process.env.WORKER_DISPATCH_SECRET ?? '').trim();
    const providedSecret = String(req.headers['x-worker-secret'] ?? '').trim();
    if (
      expectedSecret.length >= 16 &&
      providedSecret.length === expectedSecret.length &&
      crypto.timingSafeEqual(Buffer.from(providedSecret, 'utf8'), Buffer.from(expectedSecret, 'utf8'))
    ) {
      return { authorized: true, method: 'SECRET', actor: 'x-worker-secret' };
    }
    const authHeader = req.headers.authorization;
    const bearer = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer && bearer.split('.').length === 3) {
      const oidc = await verifyGoogleOidcToken(bearer);
      if (oidc) {
        return { authorized: true, method: 'OIDC', actor: oidc.email ?? oidc.sub };
      }
    }
    return { authorized: false, method: 'NONE', actor: null };
  }

  // ===== V1.5 Internal Cloud Scheduler / Cloud Tasks Worker Dispatch (Lock-Protected) =====
  app.post('/api/internal/workers/:task', async (req: AuthedRequest, res) => {
    const task = String(req.params.task ?? '').trim();
    const internalAuth = await authorizeInternalDispatch(req);
    if (!internalAuth.authorized) {
      res.status(401).json({ error: 'Unauthorized internal worker dispatch.' });
      return;
    }

    const lockKey = `worker-task:${task}:${networkCtrl.getActiveNetwork()}`;
    const workerId = store.getState().worker.workerId;
    const lock = await db.acquireDistributedLock({
      lockKey,
      workerId,
      workerRole,
      ttlMs: 30_000,
    });
    if (!lock.acquired) {
      res.status(409).json({
        ok: false,
        skipped: true,
        reason: `Another Cloud Run worker holds distributed lock ${lockKey}.`,
      });
      return;
    }

    try {
      if (task === 'market-tick') {
        await market.refreshAll();
        res.json({ ok: true, task, lockMode: lock.mode, authMethod: internalAuth.method, timestamp: Date.now() });
        return;
      }
      if (task === 'execution-tick') {
        worker.enforceSessionExpiration();
        await worker.runTick({ analyzeAi: true });
        await worker.persistCheckpointAndHeartbeat('TICK');
        res.json({ ok: true, task, lockMode: lock.mode, authMethod: internalAuth.method, timestamp: Date.now() });
        return;
      }
      if (task === 'reconcile-tick') {
        const s = store.getState();
        const [jupiterReport, recon] = await Promise.all([
          worker.reconcileWithJupiterOnChain('MANUAL'),
          db.runFinancialReconciliation({
            userId: req.authUser?.id ?? internalAuth.actor ?? 'system',
            network: networkCtrl.getActiveNetwork(),
            expectedWalletBalanceUsd: Number(
              (s.capital.availableCollateralUsd + s.capital.lockedCollateralUsd).toFixed(2)
            ),
          }),
        ]);
        await worker.persistCheckpointAndHeartbeat('HEARTBEAT');
        res.json({
          ok: true,
          task,
          lockMode: lock.mode,
          authMethod: internalAuth.method,
          reconciliation: recon,
          jupiterReconciliation: jupiterReport,
        });
        return;
      }
      if (task === 'notifications') {
        const flushResult = await alerts.flushQueue();
        const sendSummary = Boolean(req.body?.sendDailySummary);
        const summaryRecords = sendSummary
          ? await alerts.sendDailyPnlSummary(worker.buildDailyPnlSummary(), {
              force: Boolean(req.body?.force),
            })
          : [];
        res.json({
          ok: true,
          task,
          lockMode: lock.mode,
          authMethod: internalAuth.method,
          flush: flushResult,
          dailySummaryDispatched: summaryRecords.length,
          worker: alerts.getWorkerStats(),
          timestamp: Date.now(),
        });
        return;
      }
      res.status(404).json({ error: `Unknown worker task "${task}".` });
    } finally {
      await db.releaseDistributedLock(lockKey, workerId);
    }
  });

  app.all('/api/internal/kms/health', rateLimit, async (req: AuthedRequest, res) => {
    const internalAuth = await authorizeInternalDispatch(req);
    if (!internalAuth.authorized) {
      res.status(401).json({ error: 'Unauthorized internal KMS health check.' });
      return;
    }

    const result = await verifyWalletVaultKmsHealth();
    if (result.configured && !result.ok) {
      store.appendAudit({
        category: 'SYSTEM',
        severity: 'WARN',
        message: `Live Cloud KMS health probe FAILED (fail-closed): ${result.error ?? 'unknown error'}.`,
      });
      res.status(503).json(result);
      return;
    }

    if (result.configured && result.ok) {
      store.appendAudit({
        category: 'SYSTEM',
        severity: 'INFO',
        message: `Live Cloud KMS envelope health verified (${result.latencyMs}ms).`,
      });
    }
    res.json(result);
  });

  app.get('/api/network/status', (_req, res) => {
    res.json(networkCtrl.getPublicStatus());
  });

  app.get('/api/smart-money/status', (_req, res) => {
    res.json(smartMoney.getStatus());
  });

  app.post('/api/smart-money/refresh', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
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

  app.get('/api/worker/telemetry', async (_req, res) => {
    const heartbeats = await db.listWorkerHeartbeats(10);
    res.json({
      ...worker.getTelemetrySnapshot(),
      recentHeartbeats: heartbeats,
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

  app.post('/api/auth/claim-owner', authLimiter, (req, res) => {
    const parsed = z
      .object({
        username: z.string().min(3).max(80).optional(),
        password: z.string().min(8).max(128),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: `Provide owner email/username (default ${DEFAULT_OWNER_EMAIL}) and a strong password (8+ chars).`,
      });
      return;
    }
    const result = auth.claimInitialOwner(
      parsed.data.username ?? DEFAULT_OWNER_EMAIL,
      parsed.data.password
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(result.status).json({ ok: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const parsed = z
      .object({ username: z.string().min(1).max(80), password: z.string().min(1).max(128) })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Username/email and password are required.' });
      return;
    }
    const result = auth.login(parsed.data.username, parsed.data.password);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/register', authLimiter, (req, res) => {
    const parsed = z
      .object({
        username: z.string().min(3).max(80),
        password: z.string().min(8).max(128),
        email: z.string().email().max(120).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide username (3–80 chars), valid optional email, and password (8–128 chars).' });
      return;
    }
    const result = auth.registerUser(parsed.data.username, parsed.data.password, parsed.data.email);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json({ ok: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/password/change', authLimiter, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        currentPassword: z.string().min(1).max(128),
        newPassword: z.string().min(10).max(128),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Provide currentPassword and a strong newPassword (10+ chars with upper, lower, number, and symbol).',
      });
      return;
    }
    const result = auth.changePassword(req.authUser!, parsed.data.currentPassword, parsed.data.newPassword);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, token: result.token, user: result.user });
  });

  app.post('/api/auth/sessions/revoke-all', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const result = auth.revokeAllSessions(req.authUser!);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, tokenVersion: result.tokenVersion });
  });

  app.post('/api/auth/password/reset-request', authLimiter, (req, res) => {
    const parsed = z.object({ identifier: z.string().min(3).max(120) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide username or email address.' });
      return;
    }
    const result = auth.requestPasswordReset(parsed.data.identifier);
    res.status(result.status).json(result);
  });

  app.post('/api/auth/password/reset-confirm', authLimiter, (req, res) => {
    const parsed = z
      .object({
        identifier: z.string().min(3).max(120),
        resetToken: z.string().min(12).max(128),
        newPassword: z.string().min(10).max(128),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide identifier, resetToken, and a strong newPassword (10+ chars).' });
      return;
    }
    const result = auth.confirmPasswordReset(
      parsed.data.identifier,
      parsed.data.resetToken,
      parsed.data.newPassword
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/auth/email/request-verification', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z.object({ email: z.string().email().max(120).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide a valid email address.' });
      return;
    }
    const result = auth.requestEmailVerification(req.authUser!, parsed.data.email);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result);
  });

  app.post('/api/auth/email/verify', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z.object({ code: z.string().min(6).max(12) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide the 6-digit verification code.' });
      return;
    }
    const result = auth.verifyEmailCode(req.authUser!, parsed.data.code);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, user: result.user });
  });

  app.get('/api/auth/users', auth.requireSetAdmin(), (_req, res) => {
    res.json({ users: auth.listUsersPublic() });
  });

  app.post('/api/auth/users', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        username: z.string().min(3).max(80),
        password: z.string().min(8).max(128),
        role: z.enum(['ADMIN', 'OPERATOR', 'USER', 'READ_ONLY']),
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

  app.patch('/api/auth/users/:userId/role', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        role: z.enum(['ADMIN', 'OPERATOR', 'USER', 'READ_ONLY']),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide role: ADMIN, OPERATOR, USER, or READ_ONLY.' });
      return;
    }
    const result = auth.updateUserRole(
      req.authUser!,
      String(req.params.userId ?? '').trim(),
      parsed.data.role
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, user: result.user });
  });

  app.post('/api/auth/users/:userId/revoke-sessions', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const result = auth.revokeUserSessions(req.authUser!, String(req.params.userId ?? '').trim());
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, user: result.user });
  });

  app.delete('/api/auth/users/:userId', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const result = auth.deleteUser(req.authUser!, String(req.params.userId ?? '').trim());
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, deletedUserId: result.deletedUserId });
  });

  // ===== Automation Duration Sessions (Protected: Single Set-Admin) =====
  app.post('/api/automation/session/start', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        durationHours: z.union([z.literal(1), z.literal(4), z.literal(8), z.literal(24)]),
        directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).default('BOTH'),
        expirationPolicy: z
          .enum(['CLOSE_AT_EXPIRATION', 'STOP_NEW_ENTRIES_MANAGE_OPEN'])
          .default('STOP_NEW_ENTRIES_MANAGE_OPEN'),
        maxNotionalUsd: z.number().min(50).max(MAX_NOTIONAL_USD).optional(),
        maxLeverage: z.number().min(1).max(MAX_LEVERAGE).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: `Provide durationHours (1, 4, 8, or 24), directionMode (LONG/SHORT/BOTH), expirationPolicy, maxNotionalUsd (<= $${MAX_NOTIONAL_USD.toLocaleString()}), and maxLeverage (<= ${MAX_LEVERAGE}x).`,
        details: parsed.error.flatten(),
      });
      return;
    }
    const result = worker.startAutomationSession(
      { id: req.authUser!.id, username: req.authUser!.username },
      {
        durationHours: parsed.data.durationHours as AutomationDurationHours,
        directionMode: parsed.data.directionMode,
        expirationPolicy: parsed.data.expirationPolicy,
        maxNotionalUsd: parsed.data.maxNotionalUsd,
        maxLeverage: parsed.data.maxLeverage,
      }
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, state: buildDashboardPayload(req) });
      return;
    }
    res.status(result.status).json({
      ok: true,
      session: result.session,
      state: buildDashboardPayload(req),
    });
  });

  app.post('/api/automation/session/stop', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const result = worker.stopAutomationSession({ username: req.authUser!.username });
    res.json({ ok: true, session: result.session, state: buildDashboardPayload(req) });
  });

  app.patch('/api/automation/session/policy', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        expirationPolicy: z.enum(['CLOSE_AT_EXPIRATION', 'STOP_NEW_ENTRIES_MANAGE_OPEN']),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Provide expirationPolicy: CLOSE_AT_EXPIRATION or STOP_NEW_ENTRIES_MANAGE_OPEN.' });
      return;
    }
    const result = worker.updateAutomationExpirationPolicy(
      { username: req.authUser!.username },
      parsed.data.expirationPolicy
    );
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, session: result.session, state: buildDashboardPayload(req) });
  });

  // ===== Network Control (Protected: Single Set-Admin) =====
  app.post('/api/network/switch', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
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
    if (result.activeNetwork !== 'PAPER') {
      void smartWallets.syncAllActiveWalletsForNetwork(result.activeNetwork).catch(() => {});
      void worker.reconcileWithJupiterOnChain('MANUAL').catch(() => {});
    }
    res.json({
      ok: true,
      activeNetwork: result.activeNetwork,
      state: buildDashboardPayload(req),
    });
  });

  // ===== Config & Risk Controls (Protected: Single Set-Admin) =====
  app.patch('/api/config', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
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
          const curNet = networkCtrl.getActiveNetwork();
          if (patch.status === 'RUNNING' && curNet === 'DEVNET') {
            throw new Error('Automated trading loop is unavailable on DEVNET while Jupiter Perps program is non-executable on Devnet.');
          }
          if (patch.status === 'RUNNING' && curNet === 'MAINNET' && resolveMainnetExecutionLock()) {
            throw new Error('MAINNET_EXECUTION_LOCK=true is active. Set MAINNET_EXECUTION_LOCK=false to enable Mainnet automation.');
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
            throw new Error('Experimental X250 leverage is strictly disabled (hard max 5x).');
          }
          if (
            (patch.risk.maxNotionalUsd !== undefined && patch.risk.maxNotionalUsd > MAX_NOTIONAL_USD) ||
            (patch.risk.targetNotionalUsd !== undefined && patch.risk.targetNotionalUsd > MAX_NOTIONAL_USD)
          ) {
            throw new Error(`Notional ceiling cannot exceed $${MAX_NOTIONAL_USD.toLocaleString()}.`);
          }
          const nextRisk = { ...s.config.risk, ...patch.risk };
          nextRisk.experimentalX250Enabled = false;
          if (nextRisk.maxLeverageCap > MAX_LEVERAGE) nextRisk.maxLeverageCap = MAX_LEVERAGE;
          if (nextRisk.defaultLeverage > MAX_LEVERAGE) nextRisk.defaultLeverage = MAX_LEVERAGE;
          if (nextRisk.defaultLeverage > nextRisk.maxLeverageCap) {
            nextRisk.defaultLeverage = nextRisk.maxLeverageCap;
          }
          const clampedMaxNotional = Math.min(MAX_NOTIONAL_USD, Math.max(50, nextRisk.maxNotionalUsd ?? MAX_NOTIONAL_USD));
          const clampedTargetNotional = Math.min(clampedMaxNotional, Math.max(50, nextRisk.targetNotionalUsd ?? clampedMaxNotional));
          nextRisk.maxNotionalUsd = clampedMaxNotional;
          nextRisk.targetNotionalUsd = clampedTargetNotional;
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

  // Kill switch: OPERATOR may activate emergency halt; Single Set-Admin required to reset/clear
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
    if (!auth.isSetAdminUser(req.authUser)) {
      res.status(403).json({
        code: 'SET_ADMIN_REQUIRED',
        error: 'Only the server-verified Set-Admin may reset or clear the global kill switch.',
      });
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
      message: `Global kill switch cleared by Set-Admin ${req.authUser?.username}. Autopilot left PAUSED.`,
    });
    res.json({ ok: true, state: buildDashboardPayload(req) });
  });

  // Emergency signer revocation & lift: bound strictly to Single Set-Admin
  app.post('/api/signer/revoke', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z.object({ revoked: z.boolean() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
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
        ? `Isolated signer authority REVOKED by Set-Admin ${req.authUser?.username}. Autopilot halted.`
        : `Isolated signer revocation lifted by Set-Admin ${req.authUser?.username}.`,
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

  // Backend secure automation signer preflight policy evaluation (dry-run; never signs Mainnet)
  app.post('/api/signer/evaluate', rateLimit, auth.requireRole('OPERATOR'), (req: AuthedRequest, res) => {
    const schema = z.object({
      network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
      action: z.enum([
        'OPEN_POSITION',
        'CLOSE_POSITION',
        'INCREASE_POSITION',
        'DECREASE_POSITION',
        'REDUCE_POSITION',
        'SET_TPSL',
        'CANCEL_TPSL',
        'UPDATE_TPSL',
        'CANCEL_ORDER',
      ]),
      serializedTxBase64: z.string().min(32).max(16_384),
      notionalUsd: z.number().positive().max(10_000_000),
      requestedLeverage: z.number().positive().max(500),
      walletPubkey: z.string().min(32).max(64).optional(),
      idempotencyKey: z.string().min(4).max(120).optional(),
      allowEmergencyReduceOnly: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid signer policy evaluation payload' });
      return;
    }
    const state = store.getState();
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const decision = evaluateAutomationSigningPolicy(
      {
        network: targetNet,
        action: parsed.data.action,
        serializedTxBase64: parsed.data.serializedTxBase64,
        notionalUsd: parsed.data.notionalUsd,
        requestedLeverage: parsed.data.requestedLeverage,
        config: state.config,
        capital: state.capital,
        dailyTxCount: state.dailyTxCount ?? 0,
        walletPubkey: parsed.data.walletPubkey,
        idempotencyKey: parsed.data.idempotencyKey,
        allowEmergencyReduceOnly: parsed.data.allowEmergencyReduceOnly,
      },
      { recordOnApproval: false }
    );
    if (!decision.allowed) {
      store.appendAudit({
        category: targetNet === 'MAINNET' ? 'MAINNET_BLOCKED' : 'SIGNER',
        severity: 'BLOCKED',
        message: `Automation signer policy blocked ${parsed.data.action} on ${targetNet} (${decision.code}): ${decision.reason}`,
        data: {
          actor: req.authUser?.username,
          code: decision.code,
          programIds: decision.programIds,
        },
      });
    }
    res.status(decision.allowed ? 200 : 403).json({
      ok: decision.allowed,
      decision,
      signer: getSignerStatus(state.config, state.capital, targetNet, state.dailyTxCount ?? 0),
    });
  });

  app.post('/api/risk/reset-cooldown', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    store.mutate((s) => {
      s.capital.consecutiveLosses = 0;
      s.capital.cooldownUntil = null;
    });
    store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'WARN',
      message: `Consecutive loss brake and cooldown reset by Set-Admin ${req.authUser?.username} after manual review.`,
    });
    res.json(buildDashboardPayload(req));
  });

  // ===== Market Refresh & AI Analysis =====
  app.post('/api/market/refresh', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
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

  // Mainnet order pre-flight boundary check — protected by Single Set-Admin
  app.post('/api/mainnet/attempt-order', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = mainnetAttemptSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid mainnet order check payload' });
      return;
    }
    const lockActive = resolveMainnetExecutionLock();
    const result = jupiter.attemptMainnetOrder(parsed.data);
    const blocked = result.status === 'BLOCKED';
    store.appendAudit({
      category: blocked ? 'MAINNET_BLOCKED' : 'SECURITY',
      severity: blocked ? 'BLOCKED' : 'INFO',
      asset: parsed.data.asset,
      message: result.reason,
      data: { ...parsed.data, actor: req.authUser?.username ?? 'mainnet-preflight' },
    });
    if (blocked) {
      void alerts.dispatch({
        eventKey: 'mainnetBlocked',
        severity: 'BLOCKED',
        title: `Mainnet Order Blocked · ${parsed.data.side} ${parsed.data.asset}`,
        body: result.reason,
      });
    }
    res.status(blocked ? 403 : 200).json({
      ok: !blocked,
      status: result.status,
      mainnetLock: lockActive,
      reason: result.reason,
      state: buildDashboardPayload(req),
    });
  });

  app.post('/api/worker/reconcile', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const report = await worker.reconcileWithJupiterOnChain('MANUAL');
    res.json({ ok: true, report, state: buildDashboardPayload(req) });
  });

  app.post('/api/jupiter/rpc-check', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsedNet = z.enum(['DEVNET', 'MAINNET']).safeParse(req.body?.network ?? 'MAINNET');
    if (!parsedNet.success) {
      res.status(400).json({ error: 'Specify network: "DEVNET" or "MAINNET". PAPER mode does not require RPC execution.' });
      return;
    }
    const checkNet = parsedNet.data;
    const health = await worker.checkRpc(checkNet);
    if (checkNet === 'DEVNET') {
      networkCtrl.setDevnetProgramExecutable(health.programAccountExists);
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

  // Read-only preflight Solana transaction simulation
  app.post('/api/jupiter/simulate', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        serializedTxBase64: z.string().min(32).max(16_384),
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Provide a valid base64 serialized transaction and optional target network (DEVNET or MAINNET).',
        details: parsed.error.flatten(),
      });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const simulation = await jupiter.simulateSerializedTransaction(
      parsed.data.serializedTxBase64,
      targetNet
    );
    const rpcSource = targetNet === 'PAPER' ? 'PAPER' : resolveNetworkRpcUrl(targetNet).source;
    const lockActive = resolveMainnetExecutionLock();
    store.appendAudit({
      category: 'SECURITY',
      severity: simulation.ok ? 'INFO' : 'WARN',
      message: `Preflight tx simulation (${targetNet}, ${rpcSource}) by ${req.authUser?.username}: ok=${simulation.ok}, identityVerified=${simulation.networkIdentityVerified}.`,
      data: {
        network: targetNet,
        rpcSource,
        programIdsFound: simulation.programIdsFound,
        unitsConsumed: simulation.unitsConsumed,
        error: simulation.error,
      },
    });
    if (!simulation.simulated && targetNet === 'PAPER') {
      res.status(400).json({
        ok: false,
        mainnetLock: lockActive,
        rpcSource,
        error: simulation.error,
        simulation,
      });
      return;
    }
    res.status(simulation.ok ? 200 : 422).json({
      ok: simulation.ok,
      mainnetLock: lockActive,
      rpcSource,
      simulation,
    });
  });

  // ===== Audit & Paper Reset =====
  app.get('/api/audit/verify', (_req, res) => {
    res.json(store.verifyChain());
  });

  app.get('/api/audit/export', auth.requireSetAdmin(), (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="gods-perps-audit-log.json"');
    res.send(JSON.stringify(store.getState().auditLog, null, 2));
  });

  app.post('/api/paper/reset', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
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
  const backtestBodySchema = z.object({
    assets: z.array(z.enum(['SOL', 'BTC', 'ETH'])).min(1).max(3),
    timeframe: z.enum(['15m', '1h', '4h']),
    lookbackBars: z.number().int().min(120).max(720),
    initialCapitalUsd: z.number().min(100).max(1_000_000),
    directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).optional(),
    strategyMode: z.enum(['DETERMINISTIC', 'HYBRID_AI']).optional(),
    includeAiReview: z.boolean().optional(),
    riskOverrides: riskPatchSchema.optional(),
  });

  app.post('/api/backtest/run', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsed = backtestBodySchema.safeParse(req.body);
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
      mergedRisk.maxNotionalUsd = Math.min(mergedRisk.maxNotionalUsd ?? MAX_NOTIONAL_USD, MAX_NOTIONAL_USD);
      mergedRisk.targetNotionalUsd = Math.min(mergedRisk.targetNotionalUsd ?? mergedRisk.maxNotionalUsd, mergedRisk.maxNotionalUsd);
      const result = await runHistoricalBacktest({
        assets: parsed.data.assets,
        timeframe: parsed.data.timeframe,
        lookbackBars: parsed.data.lookbackBars,
        initialCapitalUsd: parsed.data.initialCapitalUsd,
        directionMode: parsed.data.directionMode ?? currentState.config.directionMode,
        strategyMode: parsed.data.strategyMode ?? 'HYBRID_AI',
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
        message: `Backtest (${result.strategyMode}) completed by ${req.authUser?.username} (${result.assets.join(', ')} ${result.timeframe}, ${result.lookbackBars} bars): ${result.totalTrades} trades, ${result.winRatePct}% win rate, ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return, Sharpe ${result.sharpeRatio ?? 'N/A'}.`,
        data: { backtestId: result.id, aiEngine: result.aiReview.engineSource, strategyMode: result.strategyMode },
      });
      void alerts.dispatch({
        eventKey: 'backtestComplete',
        severity: 'INFO',
        title: `Backtest Complete · ${result.assets.join('/')} (${result.strategyMode})`,
        body: `${result.timeframe} (${result.lookbackBars} bars): ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return, ${result.winRatePct}% win rate, ${result.maxDrawdownPct}% max DD, Sharpe ${result.sharpeRatio ?? '—'}.`,
      });
      res.json({ ok: true, result, state: buildDashboardPayload(req) });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch historical candles for backtest.',
      });
    }
  });

  app.post('/api/backtest/compare', rateLimit, auth.requireRole('OPERATOR'), async (req: AuthedRequest, res) => {
    const parsed = backtestBodySchema.omit({ strategyMode: true }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid comparison parameters', details: parsed.error.flatten() });
      return;
    }
    try {
      const currentState = store.getState();
      const mergedRisk = { ...currentState.config.risk, ...(parsed.data.riskOverrides ?? {}) };
      if (mergedRisk.experimentalX250Enabled) {
        res.status(400).json({ error: 'Experimental X250 leverage is disabled (universal max 5x).' });
        return;
      }
      mergedRisk.experimentalX250Enabled = false;
      mergedRisk.maxLeverageCap = Math.min(mergedRisk.maxLeverageCap, MAX_LEVERAGE);
      mergedRisk.defaultLeverage = Math.min(mergedRisk.defaultLeverage, mergedRisk.maxLeverageCap, MAX_LEVERAGE);
      mergedRisk.maxNotionalUsd = Math.min(mergedRisk.maxNotionalUsd ?? MAX_NOTIONAL_USD, MAX_NOTIONAL_USD);
      mergedRisk.targetNotionalUsd = Math.min(mergedRisk.targetNotionalUsd ?? mergedRisk.maxNotionalUsd, mergedRisk.maxNotionalUsd);
      const comparison = await runBacktestComparison({
        assets: parsed.data.assets,
        timeframe: parsed.data.timeframe,
        lookbackBars: parsed.data.lookbackBars,
        initialCapitalUsd: parsed.data.initialCapitalUsd,
        directionMode: parsed.data.directionMode ?? currentState.config.directionMode,
        risk: mergedRisk,
        includeAiReview: parsed.data.includeAiReview ?? false,
      });
      store.mutate((s) => {
        const list = s.backtestRuns ?? [];
        list.unshift(comparison.hybridAi, comparison.deterministic);
        s.backtestRuns = list.slice(0, 12);
      });
      res.json({ ok: true, comparison, state: buildDashboardPayload(req) });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch historical data for comparison.',
      });
    }
  });

  // ===== Notification Worker & Webhooks (Preferences/Credentials protected: Single Set-Admin) =====
  app.get('/api/alerts/status', (_req, res) => {
    res.json(alerts.getPublicStatus());
  });

  app.put('/api/alerts/preferences', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const schema = z.object({
      discordEnabled: z.boolean().optional(),
      telegramEnabled: z.boolean().optional(),
      webhookEnabled: z.boolean().optional(),
      events: z
        .object({
          positionOpened: z.boolean().optional(),
          positionClosed: z.boolean().optional(),
          stopLossOrTakeProfit: z.boolean().optional(),
          riskBreach: z.boolean().optional(),
          emergencyShutdown: z.boolean().optional(),
          mainnetBlocked: z.boolean().optional(),
          dailyPnlSummary: z.boolean().optional(),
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

  app.post('/api/alerts/discord', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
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

  app.post('/api/alerts/telegram', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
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

  app.post('/api/alerts/webhook', rateLimit, auth.requireSetAdmin(), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        webhookUrl: z.string().max(500).nullable(),
        signingSecret: z.string().max(200).nullable().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid custom webhook request' });
      return;
    }
    const result = alerts.setMemoryGenericWebhook(parsed.data.webhookUrl, parsed.data.signingSecret);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/daily-summary', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({ channel: z.enum(['DISCORD', 'TELEGRAM', 'WEBHOOK']).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid channel parameter' });
      return;
    }
    const summary = worker.buildDailyPnlSummary();
    const records = await alerts.sendDailyPnlSummary(summary, {
      force: true,
      channel: parsed.data.channel,
    });
    res.json({ ok: true, summary, records, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/queue/flush', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    const flush = await alerts.flushQueue({ ignoreBackoff: true });
    res.json({ ok: true, flush, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  app.post('/api/alerts/test', rateLimit, auth.requireSetAdmin(), async (req: AuthedRequest, res) => {
    const parsed = z.object({ channel: z.enum(['DISCORD', 'TELEGRAM', 'WEBHOOK']).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid test channel' });
      return;
    }
    const records = await alerts.sendTest(parsed.data.channel);
    res.json({ ok: true, records, alerts: alerts.getPublicStatus(), state: buildDashboardPayload(req) });
  });

  // ===== V1.2 Multi-User Embedded Smart Wallets (Strict Tenant Isolation) =====
  app.get('/api/wallets/provider-status', (_req, res) => {
    res.json({
      provider: smartWallets.getProviderHealth(),
      activeNetwork: networkCtrl.getActiveNetwork(),
    });
  });

  app.get('/api/wallets/me', auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const requestedNet = typeof req.query.network === 'string' ? req.query.network.toUpperCase() : '';
    const net =
      requestedNet === 'PAPER' || requestedNet === 'DEVNET' || requestedNet === 'MAINNET'
        ? requestedNet
        : networkCtrl.getActiveNetwork();
    res.json(smartWallets.getUserWalletDashboard(req.authUser!, net));
  });

  app.post('/api/wallets/create', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({ network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid wallet creation request' });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.createWalletForUser(req.authUser!, targetNet);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.status(result.status).json({
      ok: true,
      wallet: result.wallet,
      policy: result.policy,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/sync-balances', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({ network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid sync request' });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.syncWalletBalances(req.authUser!, targetNet);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      balances: result.balances,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/deposits/verify', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        txSignature: z.string().min(16).max(128),
        asset: z.enum(['SOL', 'USDC', 'USDT', 'WBTC', 'WETH']),
        mint: z.string().max(64).optional(),
        decimals: z.number().int().min(0).max(18).optional(),
        paperSimulatedAmount: z.number().positive().max(1_000_000).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid deposit verification request', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.verifyAndCreditDeposit(req.authUser!, {
      network: targetNet,
      txSignature: parsed.data.txSignature,
      asset: parsed.data.asset,
      mint: parsed.data.mint,
      decimals: parsed.data.decimals,
      paperSimulatedAmount: parsed.data.paperSimulatedAmount,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.status(result.status).json({
      ok: true,
      deposit: result.deposit,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/collateral/validate', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        asset: z.enum(['SOL', 'BTC', 'ETH']),
        side: z.enum(['LONG', 'SHORT']),
        requiredCollateralUsd: z.number().positive().max(100_000),
        maxSlippageBps: z.number().int().min(1).max(20).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid collateral validation request', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.validateTradingCollateral(req.authUser!, {
      network: targetNet,
      asset: parsed.data.asset,
      side: parsed.data.side,
      requiredCollateralUsd: parsed.data.requiredCollateralUsd,
      maxSlippageBps: parsed.data.maxSlippageBps,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, validation: result.result });
  });

  app.post('/api/wallets/sessions', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        ttlMinutes: z.number().int().min(5).max(1440).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid delegated session request' });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = smartWallets.createDelegatedSession(req.authUser!, {
      network: targetNet,
      ttlMinutes: parsed.data.ttlMinutes,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(result.status).json({
      ok: true,
      session: result.session,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/sessions/revoke', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        walletId: z.string().max(64).optional(),
        reason: z.string().max(180).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid revoke request' });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = smartWallets.revokeDelegatedSessions(req.authUser!, {
      network: targetNet,
      walletId: parsed.data.walletId,
      reason: parsed.data.reason,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      revokedCount: result.revokedCount,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.patch('/api/wallets/settings', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        minSolGasReserve: z.number().min(0.01).max(10).optional(),
        autoReinvestProfits: z.boolean().optional(),
        autopilotEnabled: z.boolean().optional(),
        directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).optional(),
        targetNotionalUsd: z.number().min(50).max(MAX_NOTIONAL_USD).optional(),
        maxLeverage: z.number().min(1).max(MAX_LEVERAGE).optional(),
        dailyTxLimit: z.number().int().min(1).max(200).optional(),
        dailyNotionalLimitUsd: z.number().min(100).max(250_000).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid wallet settings update', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = smartWallets.updateWalletSettings(req.authUser!, {
      ...parsed.data,
      network: targetNet,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      wallet: result.wallet,
      policy: result.policy,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/withdrawals/preview', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        recipientAddress: z.string().min(32).max(64),
        asset: z.enum(['SOL', 'USDC', 'USDT', 'WBTC', 'WETH']),
        amount: z.number().positive().max(10_000_000),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid withdrawal preview request', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = smartWallets.previewWithdrawal(req.authUser!, {
      network: targetNet,
      recipientAddress: parsed.data.recipientAddress,
      asset: parsed.data.asset,
      amount: parsed.data.amount,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, preview: result.preview });
  });

  const handleWalletSendOrWithdraw = async (req: AuthedRequest, res: express.Response) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        recipientAddress: z.string().min(32).max(64),
        asset: z.enum(['SOL', 'USDC', 'USDT', 'WBTC', 'WETH']),
        amount: z.number().positive().max(10_000_000),
        password: z.string().max(128).optional(),
        confirmPhrase: z.string().max(32).optional(),
        confirmWithdrawal: z.boolean(),
        idempotencyKey: z.string().min(8).max(128),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid send/withdrawal execution request', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.executeWithdrawal(req.authUser!, {
      network: targetNet,
      recipientAddress: parsed.data.recipientAddress,
      asset: parsed.data.asset,
      amount: parsed.data.amount,
      password: parsed.data.password,
      confirmPhrase: parsed.data.confirmPhrase,
      confirmWithdrawal: parsed.data.confirmWithdrawal,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code, withdrawal: result.withdrawal });
      return;
    }
    res.status(result.status).json({
      ok: true,
      withdrawal: result.withdrawal,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  };

  app.post('/api/wallets/withdrawals/execute', rateLimit, auth.requireRole('READ_ONLY'), handleWalletSendOrWithdraw);
  app.post('/api/wallets/send', rateLimit, auth.requireRole('READ_ONLY'), handleWalletSendOrWithdraw);

  app.post('/api/wallets/allocation', rateLimit, auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        allocatedTradingCapitalUsd: z.number().min(0).max(MAX_NOTIONAL_USD),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: `Provide allocatedTradingCapitalUsd between $0 and $${MAX_NOTIONAL_USD.toLocaleString()}.`,
        details: parsed.error.flatten(),
      });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = smartWallets.updateCapitalAllocation(req.authUser!, {
      network: targetNet,
      allocatedTradingCapitalUsd: parsed.data.allocatedTradingCapitalUsd,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({
      ok: true,
      allocatedTradingCapitalUsd: result.allocatedTradingCapitalUsd,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/recovery', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        password: z.string().min(1).max(128).optional(),
        recoveryPassphrase: z.string().min(10).max(200).optional(),
        reason: z.string().min(3).max(200).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid recovery request', details: parsed.error.flatten() });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.initiateWalletRecovery(req.authUser!, {
      network: targetNet,
      password: parsed.data.password,
      recoveryPassphrase: parsed.data.recoveryPassphrase,
      reason: parsed.data.reason ?? 'User-initiated native Smart Wallet recovery.',
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code, recovery: result.recovery });
      return;
    }
    res.status(result.status).json({
      ok: true,
      recovery: result.recovery,
      bundle: result.bundle ?? null,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/recovery/backup', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        password: z.string().min(1).max(128),
        recoveryPassphrase: z.string().min(10).max(200),
        reason: z.string().max(200).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Account password and recovery passphrase (10+ characters) are required.',
        details: parsed.error.flatten(),
      });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.createWalletRecoveryBackup(req.authUser!, {
      network: targetNet,
      password: parsed.data.password,
      recoveryPassphrase: parsed.data.recoveryPassphrase,
      reason: parsed.data.reason,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.status(result.status).json({
      ok: true,
      bundle: result.bundle ?? null,
      recovery: result.recovery,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/recovery/restore', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        password: z.string().min(1).max(128),
        recoveryPassphrase: z.string().min(10).max(200),
        bundle: z.object({
          bundleFormat: z.literal('GODS_PERPS_NATIVE_WALLET_RECOVERY_V1'),
          walletId: z.string().min(4),
          userId: z.string().min(4),
          network: z.enum(['PAPER', 'DEVNET', 'MAINNET']),
          primaryPublicKey: z.string().min(32),
          tradingAuthorityPublicKey: z.string().min(32),
          algorithm: z.literal('AES-256-GCM'),
          kdf: z.literal('SCRYPT'),
          kdfParams: z.object({
            N: z.number().int().positive(),
            r: z.number().int().positive(),
            p: z.number().int().positive(),
            keyLen: z.number().int().positive(),
          }),
          saltB64: z.string().min(16),
          nonceB64: z.string().min(12),
          authTagB64: z.string().min(16),
          ciphertextB64: z.string().min(16),
          aadHash: z.string().min(32),
          createdAt: z.number(),
        }),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: 'Valid recovery bundle, account password, and recovery passphrase are required.',
        details: parsed.error.flatten(),
      });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const result = await smartWallets.restoreWalletFromRecoveryBackup(req.authUser!, {
      network: targetNet,
      password: parsed.data.password,
      recoveryPassphrase: parsed.data.recoveryPassphrase,
      bundle: parsed.data.bundle,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.status(result.status).json({
      ok: true,
      recovery: result.recovery,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
    });
  });

  app.post('/api/wallets/emergency-stop', rateLimit, auth.requireRole('READ_ONLY'), async (req: AuthedRequest, res) => {
    const parsed = z
      .object({
        network: z.enum(['PAPER', 'DEVNET', 'MAINNET']).optional(),
        reason: z.string().max(180).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid emergency stop request' });
      return;
    }
    const targetNet = parsed.data.network ?? networkCtrl.getActiveNetwork();
    const resStop = smartWallets.emergencyStopUserWallet(
      req.authUser!,
      targetNet,
      parsed.data.reason ?? 'User triggered Smart Wallet Emergency STOP ALL.'
    );
    // Global worker emergency close is restricted strictly to the server-verified Set-Admin (no PAPER bypass)
    if (req.authUser && auth.isSetAdminUser(req.authUser)) {
      worker.emergencyCloseAll(`Smart Wallet STOP ALL (Set-Admin ${req.authUser.username})`);
    }
    res.json({
      ok: true,
      revokedSessions: resStop.revokedSessions,
      dashboard: smartWallets.getUserWalletDashboard(req.authUser!, targetNet),
      state: buildDashboardPayload(req),
    });
  });

  app.get('/api/wallets/:walletId', auth.requireRole('READ_ONLY'), (req: AuthedRequest, res) => {
    const walletId = String(req.params.walletId ?? '').trim();
    const owned = smartWallets.getWalletForUserById(req.authUser!, walletId);
    if (!owned.ok) {
      res.status(owned.status).json({ error: owned.error });
      return;
    }
    res.json({ ok: true, wallet: owned.wallet });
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
  if (!opts.skipVite) {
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
  }

  return {
    app,
    store,
    db,
    auth,
    networkCtrl,
    market,
    jupiter,
    worker,
    envReport,
    stop: async () => {
      shuttingDown = true;
      await worker.stopLoopAndDrain(5_000);
      alerts.stopWorker();
      market.stopStream();
      smartMoney.stopLoop();
      await db.close();
    },
  };
}

async function bootstrap() {
  const runtime = await createServerRuntime();
  let shuttingDown = false;

  const server = runtime.app.listen(runtime.envReport.port, '0.0.0.0', () => {
    logStructured('info', 'server_listening', {
      port: runtime.envReport.port,
      activeNetwork: runtime.networkCtrl.getActiveNetwork(),
      mainnetLock: runtime.envReport.mainnetExecutionLock,
    });
  });

  // Graceful shutdown for Cloud Run container restarts & deployments
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStructured('info', 'graceful_shutdown_started', { signal, workerRole: resolveWorkerRole() });
    await runtime.stop();
    server.close(() => {
      logStructured('info', 'graceful_shutdown_complete', { signal });
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const isServerEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js'));

if (isServerEntrypoint && process.env.GODS_SKIP_AUTO_BOOT !== 'true') {
  bootstrap().catch((err) => {
    logStructured('error', 'fatal_boot_error', {
      message: err instanceof Error ? err.message : 'Unknown boot error',
    });
    process.exit(1);
  });
}
