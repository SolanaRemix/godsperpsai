import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import { AlertWebhookService } from './server/alerts.ts';
import { runHistoricalBacktest } from './server/backtest.ts';
import { JupiterPerpsAdapter } from './server/jupiter.ts';
import { LiveMarketFeed } from './server/market.ts';
import { getSignerStatus } from './server/signer.ts';
import { DurableStore } from './server/store.ts';
import { AssetSymbol } from './server/types.ts';
import { AutopilotWorker } from './server/worker.ts';

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === 'production';

// Allowed doc files for the single-source-of-truth viewer
const SPEC_DOCS = new Set([
  'MASTER_SPEC.md',
  'IMPLEMENTATION_STATUS.md',
  'API_SPEC.md',
  'DATABASE_SPEC.md',
  'SECURITY.md',
  'ACCEPTANCE_EVIDENCE.md',
]);

const riskPatchSchema = z.object({
  maxAccountDrawdownPct: z.number().min(1).max(80).optional(),
  maxDailyLossPct: z.number().min(0.5).max(50).optional(),
  maxPositionExposurePct: z.number().min(1).max(100).optional(),
  maxOpenPositions: z.number().int().min(1).max(3).optional(),
  maxConsecutiveLosses: z.number().int().min(1).max(10).optional(),
  cooldownMinutesAfterLoss: z.number().int().min(0).max(240).optional(),
  cooldownMinutesAfterClose: z.number().int().min(0).max(60).optional(),
  defaultLeverage: z.number().min(1.1).max(250).optional(),
  maxLeverageCap: z.number().min(1.1).max(250).optional(),
  experimentalX250Enabled: z.boolean().optional(),
  minConfidenceScore: z.number().min(30).max(95).optional(),
  minLiquidationDistancePct: z.number().min(0.5).max(50).optional(),
  maxSlippageBps: z.number().int().min(5).max(500).optional(),
  reinvestRealizedProfitPct: z.number().min(0).max(100).optional(),
  defaultStopLossPct: z.number().min(0.2).max(25).optional(),
  defaultTakeProfitPct: z.number().min(0.4).max(100).optional(),
  dailySpendingLimitUsd: z.number().min(100).max(5_000_000).optional(),
});

const configPatchSchema = z.object({
  status: z.enum(['RUNNING', 'PAUSED', 'STOPPED']).optional(),
  directionMode: z.enum(['LONG', 'SHORT', 'BOTH']).optional(),
  selectedAssets: z
    .array(z.enum(['SOL', 'BTC', 'ETH']))
    .min(1)
    .max(3)
    .optional(),
  useGeminiAnalysis: z.boolean().optional(),
  risk: riskPatchSchema.optional(),
});

const manualPaperOrderSchema = z.object({
  asset: z.enum(['SOL', 'BTC', 'ETH']),
  side: z.enum(['LONG', 'SHORT']),
  collateralUsd: z.number().min(25).max(100_000),
  leverage: z.number().min(1.1).max(250),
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
  const app = express();
  app.use(express.json({ limit: '512kb' }));

  const store = new DurableStore();
  const market = new LiveMarketFeed(store.getState().config.risk.maxPriceStaleMs);
  const jupiter = new JupiterPerpsAdapter();
  const alerts = new AlertWebhookService(store);
  const worker = new AutopilotWorker(store, market, jupiter, undefined, alerts);
  worker.startLoop();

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

  function buildDashboardPayload() {
    const state = store.getState();
    return {
      mainnetLock: state.mainnetLock,
      ownerApprovedMainnet: state.ownerApprovedMainnet,
      geminiConfigured: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      config: state.config,
      capital: state.capital,
      positions: state.positions,
      decisions: state.decisions,
      compoundingHistory: state.compoundingHistory,
      auditLog: state.auditLog.slice(-150).reverse(),
      auditTotalCount: state.auditLog.length,
      worker: state.worker,
      releaseGates: state.releaseGates,
      markets: market.getAllSnapshots(),
      signer: getSignerStatus(state.config, state.capital),
      protocol: jupiter.getProtocolMetadata(),
      alerts: alerts.getPublicStatus(),
      backtestRuns: (state.backtestRuns ?? []).slice(0, 12),
      updatedAt: state.updatedAt,
    };
  }

  // Health
  app.get('/api/health', (_req, res) => {
    const s = store.getState();
    res.json({
      ok: true,
      mainnetLock: true,
      mode: 'PAPER',
      workerId: s.worker.workerId,
      tickCount: s.worker.tickCount,
      lastHeartbeatAt: s.worker.lastHeartbeatAt,
    });
  });

  // Full state snapshot
  app.get('/api/state', (_req, res) => {
    res.json(buildDashboardPayload());
  });

  // Live SSE event stream (never required to keep worker alive)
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

  // Update Autopilot / Risk configuration (server-side enforced)
  app.patch('/api/config', rateLimit, (req, res) => {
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
          s.config.status = patch.status;
        }
        if (patch.directionMode) s.config.directionMode = patch.directionMode;
        if (patch.selectedAssets) s.config.selectedAssets = patch.selectedAssets;
        if (typeof patch.useGeminiAnalysis === 'boolean') {
          s.config.useGeminiAnalysis = patch.useGeminiAnalysis;
        }
        if (patch.risk) {
          const nextRisk = { ...s.config.risk, ...patch.risk };
          if (!nextRisk.experimentalX250Enabled && nextRisk.maxLeverageCap > 50) {
            nextRisk.maxLeverageCap = 50;
          }
          if (!nextRisk.experimentalX250Enabled && nextRisk.defaultLeverage > 50) {
            nextRisk.defaultLeverage = 50;
          }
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
      message: 'Updated Autopilot / deterministic risk configuration.',
      data: patch as Record<string, unknown>,
    });
    res.json(buildDashboardPayload());
  });

  // Kill switch toggle / reset
  app.post('/api/kill-switch', rateLimit, (req, res) => {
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
        parsed.data.reason || 'Operator activated global kill switch'
      );
      res.json({ ok: true, ...result, state: buildDashboardPayload() });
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
      message: 'Global kill switch cleared by operator. Autopilot left PAUSED.',
    });
    res.json({ ok: true, state: buildDashboardPayload() });
  });

  // Emergency signer revocation toggle
  app.post('/api/signer/revoke', rateLimit, (req, res) => {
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
        ? 'Isolated signer authority REVOKED by operator. Autopilot halted.'
        : 'Isolated signer revocation lifted (mainnet lock remains active).',
    });
    if (parsed.data.revoked) {
      void alerts.dispatch({
        eventKey: 'emergencyShutdown',
        severity: 'CRITICAL',
        title: 'Isolated Signer Revoked',
        body: 'Operator revoked trading signer authority. Autopilot stopped immediately.',
      });
    }
    res.json(buildDashboardPayload());
  });

  // Reset consecutive loss counter after manual review
  app.post('/api/risk/reset-cooldown', rateLimit, (_req, res) => {
    store.mutate((s) => {
      s.capital.consecutiveLosses = 0;
      s.capital.cooldownUntil = null;
    });
    store.appendAudit({
      category: 'RISK_INTERVENTION',
      severity: 'WARN',
      message: 'Operator cleared consecutive loss brake and cooldown timer after manual review.',
    });
    res.json(buildDashboardPayload());
  });

  // Force live market refresh + optional tick
  app.post('/api/market/refresh', rateLimit, async (_req, res) => {
    await worker.runTick({ analyzeAi: false });
    res.json(buildDashboardPayload());
  });

  // Run hybrid AI analysis immediately for one asset (or all selected)
  app.post('/api/ai/analyze', rateLimit, async (req, res) => {
    const parsed = z
      .object({ asset: z.enum(['SOL', 'BTC', 'ETH']).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid asset parameter' });
      return;
    }
    const assets: AssetSymbol[] = parsed.data.asset
      ? [parsed.data.asset]
      : store.getState().config.selectedAssets;
    const decisions = [];
    for (const a of assets) {
      decisions.push(await worker.runAnalysisForAsset(a, true));
    }
    res.json({ ok: true, decisions, state: buildDashboardPayload() });
  });

  // Manual paper order (routed through identical deterministic risk engine)
  app.post('/api/positions/paper-open', rateLimit, async (req, res) => {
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
      confidence: 100, // Operator manual entry bypasses AI confidence floor ONLY; all risk rules still apply
      engineSource: 'DETERMINISTIC_ONLY' as const,
      aiModel: null,
      aiError: null,
      entryPrice: snap.price,
      entryConditions: 'Operator manual paper order',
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
      res.status(409).json({
        ok: false,
        reasons: result.reasons,
        state: buildDashboardPayload(),
      });
      return;
    }
    res.json({ ok: true, position: result.position, state: buildDashboardPayload() });
  });

  // Update TP/SL on open paper position
  app.patch('/api/positions/:id/tpsl', rateLimit, (req, res) => {
    const parsed = z
      .object({
        stopLossPrice: z.number().positive(),
        takeProfitPrice: z.number().positive(),
      })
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
    res.json({ ok: true, state: buildDashboardPayload() });
  });

  // Close open paper position
  app.post('/api/positions/:id/close', rateLimit, (req, res) => {
    const result = worker.closePosition(String(req.params.id), undefined, 'OPERATOR_MANUAL_CLOSE');
    if (!result.ok) {
      res.status(404).json({ error: result.error });
      return;
    }
    res.json({ ok: true, position: result.position, state: buildDashboardPayload() });
  });

  // Attempt mainnet order — strictly BLOCKED and recorded in hash-chained audit log
  app.post('/api/mainnet/attempt-order', rateLimit, (req, res) => {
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
      data: parsed.data as Record<string, unknown>,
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
      state: buildDashboardPayload(),
    });
  });

  // Live Jupiter / Solana Mainnet RPC read-only health check
  app.post('/api/jupiter/rpc-check', rateLimit, async (_req, res) => {
    const health = await worker.checkRpc();
    const pubkey = (process.env.TRADING_SIGNER_PUBKEY ?? '').trim();
    const onChain = pubkey
      ? await jupiter.readOnChainPositions(pubkey)
      : {
          verified: false,
          positionsFound: 0,
          checkedPdas: [],
          error: 'TRADING_SIGNER_PUBKEY not set (read-only lookup skipped).',
        };
    res.json({ ok: true, health, onChain, state: buildDashboardPayload() });
  });

  // Audit log hash chain integrity check
  app.get('/api/audit/verify', (_req, res) => {
    const result = store.verifyChain();
    res.json(result);
  });

  // Export full audit log
  app.get('/api/audit/export', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', 'attachment; filename="gods-perps-audit-log.json"');
    res.send(JSON.stringify(store.getState().auditLog, null, 2));
  });

  // Reset paper trading account (preserves audit hash chain)
  app.post('/api/paper/reset', rateLimit, (req, res) => {
    const parsed = z
      .object({ initialCapitalUsd: z.number().min(100).max(1_000_000).optional() })
      .safeParse(req.body ?? {});
    store.resetPaperAccount(parsed.data?.initialCapitalUsd ?? 10_000);
    res.json(buildDashboardPayload());
  });

  // Historical backtesting simulation (SOL / BTC / ETH)
  app.post('/api/backtest/run', rateLimit, async (req, res) => {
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
      const mergedRisk = {
        ...currentState.config.risk,
        ...(parsed.data.riskOverrides ?? {}),
      };
      if (!mergedRisk.experimentalX250Enabled && mergedRisk.maxLeverageCap > 50) {
        mergedRisk.maxLeverageCap = 50;
      }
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
        message: `Backtest completed (${result.assets.join(', ')} ${result.timeframe}, ${result.lookbackBars} bars): ${result.totalTrades} trades, ${result.winRatePct}% win rate, ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return, ${result.maxDrawdownPct}% max DD.`,
        data: { backtestId: result.id, aiEngine: result.aiReview.engineSource },
      });
      void alerts.dispatch({
        eventKey: 'backtestComplete',
        severity: 'INFO',
        title: `Backtest Complete · ${result.assets.join('/')}`,
        body: `${result.timeframe} (${result.lookbackBars} bars): ${result.totalReturnPct >= 0 ? '+' : ''}${result.totalReturnPct}% return, ${result.winRatePct}% win rate, ${result.maxDrawdownPct}% max drawdown.`,
      });
      res.json({ ok: true, result, state: buildDashboardPayload() });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch historical candles for backtest.',
      });
    }
  });

  // Alerting webhook configuration & testing (never echoes plaintext secrets)
  app.get('/api/alerts/status', (_req, res) => {
    res.json(alerts.getPublicStatus());
  });

  app.put('/api/alerts/preferences', rateLimit, (req, res) => {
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
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload() });
  });

  app.post('/api/alerts/discord', rateLimit, (req, res) => {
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
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload() });
  });

  app.post('/api/alerts/telegram', rateLimit, (req, res) => {
    const parsed = z
      .object({
        botToken: z.string().max(200).nullable(),
        chatId: z.string().max(100).nullable(),
      })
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
    res.json({ ok: true, alerts: alerts.getPublicStatus(), state: buildDashboardPayload() });
  });

  app.post('/api/alerts/test', rateLimit, async (req, res) => {
    const parsed = z
      .object({ channel: z.enum(['DISCORD', 'TELEGRAM']).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid test channel' });
      return;
    }
    const records = await alerts.sendTest(parsed.data.channel);
    res.json({ ok: true, records, alerts: alerts.getPublicStatus(), state: buildDashboardPayload() });
  });

  // Single-source-of-truth markdown docs viewer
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

  // Vite dev middleware vs production static serve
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[GODS PERPS AI] Control Center listening on http://localhost:${PORT} (MAINNET_LOCK=ACTIVE)`
    );
  });
}

bootstrap().catch((err) => {
  console.error('[GODS PERPS AI] Fatal boot error:', err);
  process.exit(1);
});
