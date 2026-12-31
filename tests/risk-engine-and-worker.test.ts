import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SOLANA_GENESIS_HASHES } from '../server/env.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { LiveMarketFeed } from '../server/market.ts';
import { computeRiskTelemetry, evaluateTradeRisk } from '../server/risk.ts';
import { DurableStore, getTodayUtcKey } from '../server/store.ts';
import {
  AIDecision,
  AutopilotConfig,
  CapitalState,
  MarketSnapshot,
  MAX_LEVERAGE,
  Position,
} from '../server/types.ts';
import { AutopilotWorker } from '../server/worker.ts';

function makeFreshMarket(price = 150): MarketSnapshot {
  const now = Date.now();
  return {
    asset: 'SOL',
    price,
    change24hPct: 1.8,
    high24h: price * 1.03,
    low24h: price * 0.97,
    volume24hUsd: 260_000_000,
    source: 'TEST_FIXTURE',
    fundingRateHourlyBps: 0.35,
    borrowRateHourlyBps: 0.25,
    liquidityTier: 'DEEP',
    estimatedSlippageBps: 5,
    slippageVerified: true,
    timestamp: now,
    stale: false,
    error: null,
    jupiterPrice: price,
    analyticalPrice: price,
    priceDivergencePct: 0,
    rateSource: 'JUPITER_POOL_INFO',
    poolInfo: {
      mint: 'So11111111111111111111111111111111111111112',
      longAvailableLiquidityUsd: 25_000_000,
      shortAvailableLiquidityUsd: 25_000_000,
      longBorrowRatePercentPerHour: 0.0025,
      shortBorrowRatePercentPerHour: 0.0025,
      longUtilizationPercent: 40,
      shortUtilizationPercent: 35,
      openFeePercent: 0.06,
      maxRequestExecutionSec: 60,
      maxPriceImpactFeePercent: 0.05,
      fetchedAt: now,
    },
    indicators: {
      ema9: price * 0.998,
      ema21: price * 0.992,
      ema50: price * 0.985,
      ema200: price * 0.96,
      rsi14: 58,
      macd: { line: 0.8, signal: 0.5, histogram: 0.3 },
      adx14: 28,
      plusDi14: 30,
      minusDi14: 15,
      atr14: price * 0.015,
      atrPct: 1.5,
      vwap: price * 0.995,
      volumeRatio20: 1.25,
      volumeDeltaPct: 12,
      marketStructure: 'UPTREND_HH_HL',
      spreadBps: 4,
      openInterestUsd: 120_000_000,
      trendBias: 'BULLISH',
      volatilityRegime: 'NORMAL',
      reversalWarning: false,
    },
    candles: [
      {
        timestamp: now - 60_000,
        open: price * 0.995,
        high: price * 1.002,
        low: price * 0.992,
        close: price,
        volume: 10_000,
      },
      {
        timestamp: now,
        open: price * 0.999,
        high: price * 1.004,
        low: price * 0.997,
        close: price,
        volume: 12_000,
      },
    ],
  };
}

function makeDecision(asset: 'SOL' | 'BTC' | 'ETH' = 'SOL', side: 'LONG' | 'SHORT' = 'LONG', price = 150): AIDecision {
  return {
    id: `dec-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
    asset,
    timestamp: Date.now(),
    action: side,
    confidence: 88,
    engineSource: 'DETERMINISTIC_ONLY',
    aiModel: null,
    aiError: null,
    entryPrice: price,
    entryConditions: 'Deterministic test fixture signal',
    stopLossPrice: side === 'LONG' ? price * 0.98 : price * 1.02,
    takeProfitPrice: side === 'LONG' ? price * 1.04 : price * 0.96,
    recommendedLeverage: 3,
    expectedFeeUsd: 0.6,
    expectedFeeBps: 6,
    estimatedLiquidationPrice: null,
    maxPermittedPositionUsd: 10_000,
    reason: 'Deterministic test trade signal',
    riskApproved: true,
    riskRejectionReasons: [],
    deterministicScore: 82,
  };
}

async function startMockSolanaRpcServer(): Promise<{
  url: string;
  setBehavior: (opts: { httpStatus?: number; genesisHash?: string; slot?: number }) => void;
  close: () => Promise<void>;
}> {
  let behavior: { httpStatus?: number; genesisHash?: string; slot?: number } = {
    httpStatus: 200,
    genesisHash: SOLANA_GENESIS_HASHES.DEVNET,
    slot: 345_678_901,
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (behavior.httpStatus && behavior.httpStatus >= 400) {
        res.statusCode = behavior.httpStatus;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Simulated RPC node outage' }));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'Malformed JSON-RPC request' }));
        return;
      }

      const handleOne = (item: { id?: unknown; method?: string; params?: unknown[] }) => {
        const slot = behavior.slot ?? 345_678_901;
        if (item.method === 'getGenesisHash') {
          return {
            jsonrpc: '2.0',
            id: item.id ?? 1,
            result: behavior.genesisHash ?? SOLANA_GENESIS_HASHES.DEVNET,
          };
        }
        if (item.method === 'getSlot') {
          return { jsonrpc: '2.0', id: item.id ?? 1, result: slot };
        }
        if (item.method === 'getAccountInfo') {
          return {
            jsonrpc: '2.0',
            id: item.id ?? 1,
            result: { context: { slot }, value: null },
          };
        }
        if (item.method === 'getMultipleAccounts') {
          const keys = Array.isArray(item.params?.[0]) ? item.params[0] : [];
          return {
            jsonrpc: '2.0',
            id: item.id ?? 1,
            result: { context: { slot }, value: keys.map(() => null) },
          };
        }
        if (item.method === 'getSignatureStatuses') {
          const sigs = Array.isArray(item.params?.[0]) ? item.params[0] : [];
          return {
            jsonrpc: '2.0',
            id: item.id ?? 1,
            result: { context: { slot }, value: sigs.map(() => null) },
          };
        }
        return { jsonrpc: '2.0', id: item.id ?? 1, result: null };
      };

      res.setHeader('Content-Type', 'application/json');
      if (Array.isArray(parsed)) {
        res.end(JSON.stringify(parsed.map(handleOne)));
      } else {
        res.end(JSON.stringify(handleOne(parsed as { id?: unknown; method?: string; params?: unknown[] })));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    setBehavior: (opts) => {
      behavior = { ...behavior, ...opts };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function seedMarketSnapshots(market: LiveMarketFeed, solPrice = 150) {
  const snaps = (market as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots;
  snaps.set('SOL', makeFreshMarket(solPrice));
  const btcSnap = makeFreshMarket(95_000);
  btcSnap.asset = 'BTC';
  snaps.set('BTC', btcSnap);
  const ethSnap = makeFreshMarket(3_400);
  ethSnap.asset = 'ETH';
  snaps.set('ETH', ethSnap);
}

describe('GODS PERPS AI — Deterministic Risk Engine Unit Tests', () => {
  it('R1.1 enforces maximum daily realized loss limits at boundary, beyond boundary, and across custom capital scales', () => {
    const store = new DurableStore('', false);
    const state = store.getState();
    const market = makeFreshMarket(150);
    const decision = makeDecision('SOL', 'LONG', 150);

    // Just below daily loss limit (-1.49% of $10,000 = -$149 vs 1.5% limit): approved
    const nearLimitCapital: CapitalState = {
      ...state.capital,
      realizedProfitTodayUsd: -149,
    };
    const approved = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: nearLimitCapital,
      openPositions: [],
      activeNetwork: 'PAPER',
    });
    assert.equal(approved.approved, true, `Expected entry near boundary to pass: ${approved.reasons.join(', ')}`);

    // Exact boundary (-1.50% = -$150): fail-closed
    const atBoundaryCapital: CapitalState = {
      ...state.capital,
      realizedProfitTodayUsd: -150,
    };
    const atBoundary = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: atBoundaryCapital,
      openPositions: [],
      activeNetwork: 'PAPER',
    });
    assert.equal(atBoundary.approved, false);
    assert.ok(
      atBoundary.reasons.some((r) => r.includes('Max daily realized loss reached')),
      `Expected daily loss reason, got: ${atBoundary.reasons.join(' | ')}`
    );

    // Beyond boundary (-$220 = -2.20%): telemetry & blocker surface accurately
    const breachedCapital: CapitalState = {
      ...state.capital,
      realizedProfitTodayUsd: -220,
    };
    const telemetry = computeRiskTelemetry({
      config: state.config,
      capital: breachedCapital,
      worker: state.worker,
      dailyTxCount: 2,
      activeNetwork: 'PAPER',
    });
    assert.equal(telemetry.dailyLossBreached, true);
    assert.equal(telemetry.dailyLossPct, 2.2);
    assert.equal(telemetry.dailyLossRemainingPct, 0);
    assert.equal(telemetry.anyRiskBrakeActive, true);
    assert.ok(telemetry.activeBlockers.some((b) => b.includes('Daily loss limit hit')));

    // Scales strictly against initialCapitalUsd ($20,000 -> -$150 is only 0.75% < 1.5%)
    const scaledCapital: CapitalState = {
      ...state.capital,
      initialCapitalUsd: 20_000,
      availableCollateralUsd: 20_000,
      peakEquityUsd: 20_000,
      realizedProfitTodayUsd: -150,
    };
    const scaledRes = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: scaledCapital,
      openPositions: [],
      activeNetwork: 'PAPER',
    });
    assert.equal(scaledRes.approved, true);
  });

  it('R1.2 enforces consecutive loss cooldowns, anti-martingale loss decay, and cooldown expiration', async () => {
    const store = new DurableStore('', false);
    const marketFeed = new LiveMarketFeed(120_000);
    seedMarketSnapshots(marketFeed, 150);
    const worker = new AutopilotWorker(store, marketFeed, new JupiterPerpsAdapter());
    const baseState = store.getState();
    const market = makeFreshMarket(150);
    const decision = makeDecision('SOL', 'LONG', 150);
    const now = Date.now();

    // Baseline risk budget with 0 losses ($10,000 * 0.25% * 1.0 = $25)
    const zeroLossRes = evaluateTradeRisk({
      decision,
      market,
      config: baseState.config,
      capital: baseState.capital,
      openPositions: [],
      now,
    });
    assert.equal(zeroLossRes.approved, true);
    assert.equal(zeroLossRes.riskBudgetUsd, 25);

    // 1 consecutive loss halves risk budget ($12.50) via anti-martingale decay
    const oneLossCapital: CapitalState = {
      ...baseState.capital,
      consecutiveLosses: 1,
      cooldownUntil: now - 1_000,
    };
    const oneLossRes = evaluateTradeRisk({
      decision,
      market,
      config: baseState.config,
      capital: oneLossCapital,
      openPositions: [],
      now,
    });
    assert.equal(oneLossRes.riskBudgetUsd, 12.5);

    // Active cooldown blocks new entry with minutes remaining
    const cooldownCapital: CapitalState = {
      ...baseState.capital,
      consecutiveLosses: 1,
      cooldownUntil: now + 9 * 60_000,
    };
    const cooldownRes = evaluateTradeRisk({
      decision,
      market,
      config: baseState.config,
      capital: cooldownCapital,
      openPositions: [],
      now,
    });
    assert.equal(cooldownRes.approved, false);
    assert.ok(cooldownRes.reasons.some((r) => r.includes('Cooldown active')));

    const cooldownTelemetry = computeRiskTelemetry({
      config: baseState.config,
      capital: cooldownCapital,
      worker: baseState.worker,
      dailyTxCount: 1,
      activeNetwork: 'PAPER',
      now,
    });
    assert.equal(cooldownTelemetry.cooldownActive, true);
    assert.ok(cooldownTelemetry.cooldownRemainingMs > 0);
    assert.equal(cooldownTelemetry.anyRiskBrakeActive, true);

    // Max consecutive losses (2/2) permanently blocks even AFTER cooldown expires until reset
    const streakBreachCapital: CapitalState = {
      ...baseState.capital,
      consecutiveLosses: 2,
      cooldownUntil: now - 5_000,
    };
    const streakBlocked = evaluateTradeRisk({
      decision,
      market,
      config: baseState.config,
      capital: streakBreachCapital,
      openPositions: [],
      now,
    });
    assert.equal(streakBlocked.approved, false);
    assert.ok(streakBlocked.reasons.some((r) => r.includes('Consecutive loss limit hit (2/2)')));

    // Worker closePosition increments consecutiveLosses & applies cooldownMinutesAfterLoss on loss,
    // then resets consecutiveLosses to 0 and applies cooldownMinutesAfterClose on profit
    store.mutate((s) => {
      s.config.risk.maxAccountDrawdownPct = 20;
      s.config.risk.maxDailyLossPct = 20;
    });
    const openLoss = await worker.openPaperPosition({
      asset: 'SOL',
      side: 'LONG',
      decision: makeDecision('SOL', 'LONG', 150),
      requestedCollateralUsd: 200,
      requestedLeverage: 3,
      idempotencyKey: 'loss-streak-open-1',
    });
    assert.equal(openLoss.ok, true);
    const closedLoss = worker.closePosition(openLoss.position!.id, 146, 'TEST_SL_LOSS');
    assert.equal(closedLoss.ok, true);
    assert.equal(store.getState().capital.consecutiveLosses, 1);
    assert.ok((store.getState().capital.cooldownUntil ?? 0) > Date.now() + 10 * 60_000);

    // Clear cooldown manually to open winning trade and verify streak reset to 0
    store.mutate((s) => {
      s.capital.cooldownUntil = null;
    });
    const openWin = await worker.openPaperPosition({
      asset: 'SOL',
      side: 'LONG',
      decision: makeDecision('SOL', 'LONG', 150),
      requestedCollateralUsd: 200,
      requestedLeverage: 3,
      idempotencyKey: 'win-reset-open-2',
    });
    assert.equal(openWin.ok, true);
    const closedWin = worker.closePosition(openWin.position!.id, 160, 'TEST_TP_WIN');
    assert.equal(closedWin.ok, true);
    assert.equal(store.getState().capital.consecutiveLosses, 0);
  });

  it('R1.3 enforces RPC failure protection (fail-closed DEVNET/MAINNET, 3-strike circuit breaker, stale/divergent feeds, missing pool rates)', () => {
    const store = new DurableStore('', false);
    const state = store.getState();
    const market = makeFreshMarket(150);
    const decision = makeDecision('SOL', 'LONG', 150);

    // 1) DEVNET / MAINNET require healthy + genesis-verified RPC
    const noRpcDevnet = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: state.capital,
      openPositions: [],
      activeNetwork: 'DEVNET',
      rpcHealth: undefined,
    });
    assert.equal(noRpcDevnet.approved, false);
    assert.ok(noRpcDevnet.reasons.some((r) => r.includes('RPC failure protection active')));

    const mismatchRpc = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: state.capital,
      openPositions: [],
      activeNetwork: 'DEVNET',
      rpcHealth: {
        healthy: true,
        networkIdentityVerified: false,
        consecutiveFailures: 0,
        circuitOpen: false,
      },
    });
    assert.equal(mismatchRpc.approved, false);
    assert.ok(mismatchRpc.reasons.some((r) => r.includes('genesis hash identity unverified')));

    // 2) Tripped RPC circuit breaker (3+ consecutive failures or circuitOpen) fails closed even on PAPER
    const circuitTrippedPaper = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: state.capital,
      openPositions: [],
      activeNetwork: 'PAPER',
      rpcHealth: {
        healthy: false,
        networkIdentityVerified: false,
        consecutiveFailures: 3,
        circuitOpen: true,
        error: 'HTTP 503 RPC node down',
      },
    });
    assert.equal(circuitTrippedPaper.approved, false);
    assert.ok(circuitTrippedPaper.reasons.some((r) => r.includes('circuit breaker tripped')));

    const telemetry = computeRiskTelemetry({
      config: state.config,
      capital: state.capital,
      worker: {
        rpcHealthy: false,
        rpcCircuitOpen: true,
        rpcConsecutiveFailures: 3,
        rpcIdentityVerified: false,
        rpcError: 'HTTP 503 RPC node down',
      },
      dailyTxCount: 0,
      activeNetwork: 'PAPER',
    });
    assert.equal(telemetry.rpcCircuitOpen, true);
    assert.equal(telemetry.rpcProtectionEngaged, true);
    assert.equal(telemetry.anyRiskBrakeActive, true);

    // 3) Stale feed, upstream error, oracle divergence > 2.5%, missing pool fees/borrow/slippage
    const staleMarket: MarketSnapshot = {
      ...makeFreshMarket(150),
      stale: true,
      timestamp: Date.now() - 300_000,
    };
    const staleRes = evaluateTradeRisk({
      decision,
      market: staleMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(staleRes.approved, false);
    assert.ok(staleRes.reasons.some((r) => r.includes('stale or degraded')));

    const divergentMarket: MarketSnapshot = {
      ...makeFreshMarket(150),
      priceDivergencePct: 3.4,
    };
    const divergentRes = evaluateTradeRisk({
      decision,
      market: divergentMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(divergentRes.approved, false);
    assert.ok(divergentRes.reasons.some((r) => r.includes('exceeds 2.5% safety limit')));

    const missingPoolMarket: MarketSnapshot = {
      ...makeFreshMarket(150),
      poolInfo: null,
      slippageVerified: false,
      rateSource: 'BASELINE_ESTIMATE',
    };
    const missingRatesRes = evaluateTradeRisk({
      decision,
      market: missingPoolMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(missingRatesRes.approved, false);
    assert.ok(missingRatesRes.reasons.some((r) => r.includes('Live Jupiter pool fee unavailable')));
    assert.ok(missingRatesRes.reasons.some((r) => r.includes('Slippage cannot be verified')));
  });

  it('R1.4 enforces global trading kill switch in evaluateTradeRisk, worker protections, and emergencyCloseAll', async () => {
    const store = new DurableStore('', false);
    const marketFeed = new LiveMarketFeed(120_000);
    seedMarketSnapshots(marketFeed, 150);
    const worker = new AutopilotWorker(store, marketFeed, new JupiterPerpsAdapter());

    // Open a position + active automation session
    worker.startAutomationSession(
      { id: 'u-owner', username: 'gxqstudio@gmail.com' },
      { durationHours: 4, directionMode: 'BOTH', expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN' }
    );
    const opened = await worker.openPaperPosition({
      asset: 'SOL',
      side: 'LONG',
      decision: makeDecision('SOL', 'LONG', 150),
      requestedCollateralUsd: 300,
      requestedLeverage: 3,
      idempotencyKey: 'kill-switch-open-1',
    });
    assert.equal(opened.ok, true);

    // 1) evaluateTradeRisk immediately blocks confidence-100 signals when killSwitchActive is true
    const killedConfig: AutopilotConfig = {
      ...store.getState().config,
      killSwitchActive: true,
      killSwitchReason: 'Unit test emergency halt',
    };
    const blockedEntry = evaluateTradeRisk({
      decision: { ...makeDecision('BTC', 'LONG', 95_000), confidence: 100 },
      market: makeFreshMarket(150),
      config: killedConfig,
      capital: store.getState().capital,
      openPositions: [],
    });
    assert.equal(blockedEntry.approved, false);
    assert.ok(blockedEntry.reasons.some((r) => r.includes('Global kill switch active')));

    // 2) emergencyCloseAll halts autopilot, stops active automation session, closes open positions, preserves valid hash chain
    const emergencyResult = worker.emergencyCloseAll('Max drawdown safety drill');
    assert.equal(emergencyResult.closedCount, 1);
    const afterEmergency = store.getState();
    assert.equal(afterEmergency.config.killSwitchActive, true);
    assert.equal(afterEmergency.config.status, 'STOPPED');
    assert.equal(afterEmergency.automationSession?.status, 'STOPPED');
    assert.equal(afterEmergency.positions.filter((p) => p.status !== 'CLOSED').length, 0);
    assert.ok(afterEmergency.positions[0].closeReason?.startsWith('EMERGENCY_CLOSE'));
    assert.equal(store.verifyChain().valid, true);

    // 3) evaluatePositionProtections immediately closes any open position if killSwitchActive is flipped directly
    store.mutate((s) => {
      s.config.killSwitchActive = false;
      s.config.killSwitchReason = null;
      s.capital.cooldownUntil = null;
      s.capital.consecutiveLosses = 0;
    });
    const opened2 = await worker.openPaperPosition({
      asset: 'SOL',
      side: 'LONG',
      decision: makeDecision('SOL', 'LONG', 150),
      requestedCollateralUsd: 250,
      requestedLeverage: 3,
      idempotencyKey: 'kill-switch-open-2',
    });
    assert.equal(opened2.ok, true);
    store.mutate((s) => {
      s.config.killSwitchActive = true;
      s.config.killSwitchReason = 'Protection loop halt';
    });
    worker.evaluatePositionProtections([makeFreshMarket(150)]);
    const afterProt = store.getState();
    assert.equal(afterProt.positions.filter((p) => p.status !== 'CLOSED').length, 0);
    assert.ok(afterProt.positions[0].closeReason?.includes('KILL_SWITCH'));
  });
});

describe('GODS PERPS AI — Live Server Risk Controls, Release Gates & Headless Worker State Machine Integration', () => {
  it('R2.1 integrates risk brakes, RPC 3-failure circuit breaker, kill switch RBAC, and release gates over live HTTP runtime', async () => {
    const mockRpc = await startMockSolanaRpcServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-risk-int-'));
    const stateFile = path.join(tmpDir, 'state.json');

    const prevEnv = {
      GODS_SKIP_AUTO_BOOT: process.env.GODS_SKIP_AUTO_BOOT,
      SOLANA_DEVNET_RPC_URL: process.env.SOLANA_DEVNET_RPC_URL,
      ACTIVE_NETWORK: process.env.ACTIVE_NETWORK,
      TRADING_MODE: process.env.TRADING_MODE,
    };
    process.env.GODS_SKIP_AUTO_BOOT = 'true';
    process.env.SOLANA_DEVNET_RPC_URL = mockRpc.url;
    process.env.ACTIVE_NETWORK = 'PAPER';
    process.env.TRADING_MODE = 'PAPER';

    const { createServerRuntime } = await import('../server.ts');
    const runtime = await createServerRuntime({
      stateFile,
      persistEnabled: true,
      skipVite: true,
      skipPostgres: true,
      skipLoops: true,
    });
    seedMarketSnapshots(runtime.market, 150);

    const httpServer = http.createServer(runtime.app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const callApi = async <T = Record<string, unknown>>(
      method: string,
      urlPath: string,
      body?: unknown,
      token?: string
    ): Promise<{ status: number; data: T }> => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json()) as T;
      return { status: res.status, data };
    };

    try {
      // 1) Bootstrap Owner & create Operator user
      const claimRes = await callApi<{ ok: boolean; token: string }>('POST', '/api/auth/claim-owner', {
        username: 'gxqstudio@gmail.com',
        password: 'OwnerStrong!2026',
      });
      assert.equal(claimRes.status, 201);
      const ownerToken = claimRes.data.token;

      const createOpRes = await callApi('POST', '/api/auth/users', {
        username: 'risk-operator',
        password: 'OperatorStrong!2026',
        role: 'OPERATOR',
      }, ownerToken);
      assert.equal(createOpRes.status, 201);

      const opLogin = await callApi<{ token: string }>('POST', '/api/auth/login', {
        username: 'risk-operator',
        password: 'OperatorStrong!2026',
      });
      assert.equal(opLogin.status, 200);
      const opToken = opLogin.data.token;

      // 2) Release gates #10/#11 verified TESTED and Mainnet enabled with strict notional ceiling enforcement
      const stateRes = await callApi<{
        mainnetLock: boolean;
        releaseGates: Array<{ id: number; key: string; status: string; blocksMainnet: boolean }>;
        riskTelemetry: ReturnType<typeof computeRiskTelemetry>;
      }>('GET', '/api/state', undefined, ownerToken);
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.data.mainnetLock, false);
      const gateKill = stateRes.data.releaseGates.find((g) => g.key === 'kill_switch_verified');
      const gateRisk = stateRes.data.releaseGates.find((g) => g.key === 'server_side_risk_enforced');
      assert.equal(gateKill?.status, 'TESTED');
      assert.equal(gateRisk?.status, 'TESTED');
      assert.equal(gateKill?.blocksMainnet, true);
      assert.equal(gateRisk?.blocksMainnet, true);
      assert.equal(stateRes.data.riskTelemetry.anyRiskBrakeActive, false);

      const mainnetAttempt = await callApi<{ status: string; mainnetLock: boolean }>(
        'POST',
        '/api/mainnet/attempt-order',
        { asset: 'SOL', side: 'LONG', sizeUsd: 500 },
        ownerToken
      );
      assert.equal(mainnetAttempt.status, 200);
      assert.equal(mainnetAttempt.data.status, 'READY');
      assert.equal(mainnetAttempt.data.mainnetLock, false);

      // Oversized Mainnet order above $10,000 universal cap must still fail closed (403 BLOCKED)
      const mainnetOversized = await callApi<{ status: string; mainnetLock: boolean }>(
        'POST',
        '/api/mainnet/attempt-order',
        { asset: 'SOL', side: 'LONG', sizeUsd: 25_000 },
        ownerToken
      );
      assert.equal(mainnetOversized.status, 403);
      assert.equal(mainnetOversized.data.status, 'BLOCKED');

      // 3) RPC Failure Protection 3-strike circuit breaker + live recovery over HTTP
      mockRpc.setBehavior({ httpStatus: 503 });
      for (let i = 1; i <= 2; i++) {
        const failProbe = await callApi<{
          health: { healthy: boolean };
          state: { worker: { rpcConsecutiveFailures: number; rpcCircuitOpen: boolean } };
        }>('POST', '/api/jupiter/rpc-check', { network: 'DEVNET' }, ownerToken);
        assert.equal(failProbe.status, 200);
        assert.equal(failProbe.data.health.healthy, false);
        assert.equal(failProbe.data.state.worker.rpcConsecutiveFailures, i);
        assert.equal(failProbe.data.state.worker.rpcCircuitOpen, false);
      }
      // 3rd failure trips circuit breaker
      const tripProbe = await callApi<{
        state: {
          worker: { rpcConsecutiveFailures: number; rpcCircuitOpen: boolean };
          riskTelemetry: { rpcProtectionEngaged: boolean; anyRiskBrakeActive: boolean };
        };
      }>('POST', '/api/jupiter/rpc-check', { network: 'DEVNET' }, ownerToken);
      assert.equal(tripProbe.data.state.worker.rpcConsecutiveFailures, 3);
      assert.equal(tripProbe.data.state.worker.rpcCircuitOpen, true);
      assert.equal(tripProbe.data.state.riskTelemetry.rpcProtectionEngaged, true);
      assert.equal(tripProbe.data.state.riskTelemetry.anyRiskBrakeActive, true);

      // Paper open is fail-closed when RPC circuit breaker is open (HTTP 409)
      const blockedByRpc = await callApi<{ ok: boolean; reasons: string[] }>(
        'POST',
        '/api/positions/paper-open',
        { asset: 'SOL', side: 'LONG', collateralUsd: 200, leverage: 3 },
        opToken
      );
      assert.equal(blockedByRpc.status, 409);
      assert.ok(blockedByRpc.data.reasons.some((r) => r.includes('circuit breaker tripped')));

      // Recover mock RPC -> 4th probe resets failure counter & clears circuit breaker
      mockRpc.setBehavior({ httpStatus: 200, genesisHash: SOLANA_GENESIS_HASHES.DEVNET });
      const recoverProbe = await callApi<{
        health: { healthy: boolean; networkIdentityVerified: boolean };
        state: {
          worker: { rpcConsecutiveFailures: number; rpcCircuitOpen: boolean; rpcIdentityVerified: boolean };
          riskTelemetry: { rpcProtectionEngaged: boolean };
        };
      }>('POST', '/api/jupiter/rpc-check', { network: 'DEVNET' }, ownerToken);
      assert.equal(recoverProbe.data.health.healthy, true);
      assert.equal(recoverProbe.data.health.networkIdentityVerified, true);
      assert.equal(recoverProbe.data.state.worker.rpcConsecutiveFailures, 0);
      assert.equal(recoverProbe.data.state.worker.rpcCircuitOpen, false);
      assert.equal(recoverProbe.data.state.worker.rpcIdentityVerified, true);
      assert.equal(recoverProbe.data.state.riskTelemetry.rpcProtectionEngaged, false);

      // 4) Open position + Operator activates Kill Switch -> blocks RUNNING & new entries; Operator cannot clear (403); Owner clears (200)
      const opened = await callApi<{ ok: boolean; position: Position }>(
        'POST',
        '/api/positions/paper-open',
        { asset: 'SOL', side: 'LONG', collateralUsd: 200, leverage: 3, idempotencyKey: 'http-kill-test-1' },
        opToken
      );
      assert.equal(opened.status, 200);
      assert.equal(opened.data.position.lifecycleState, 'POSITION_MONITORING');

      const killActivate = await callApi<{ ok: boolean; closedCount: number }>(
        'POST',
        '/api/kill-switch',
        { active: true, reason: 'Operator safety drill' },
        opToken
      );
      assert.equal(killActivate.status, 200);
      assert.equal(killActivate.data.closedCount, 1);

      const blockedRun = await callApi('PATCH', '/api/config', { status: 'RUNNING' }, ownerToken);
      assert.equal(blockedRun.status, 409);

      const blockedOrder = await callApi<{ reasons: string[] }>(
        'POST',
        '/api/positions/paper-open',
        { asset: 'SOL', side: 'LONG', collateralUsd: 200, leverage: 3, idempotencyKey: 'http-kill-blocked' },
        opToken
      );
      assert.equal(blockedOrder.status, 409);
      assert.ok(blockedOrder.data.reasons.some((r) => r.includes('Global kill switch active')));

      const opClearDenied = await callApi('POST', '/api/kill-switch', { active: false }, opToken);
      assert.equal(opClearDenied.status, 403);

      const ownerClear = await callApi<{ ok: boolean; state: { config: { killSwitchActive: boolean } } }>(
        'POST',
        '/api/kill-switch',
        { active: false },
        ownerToken
      );
      assert.equal(ownerClear.status, 200);
      assert.equal(ownerClear.data.state.config.killSwitchActive, false);

      // 5) Consecutive loss & daily loss gate RBAC over HTTP
      const opResetDenied = await callApi('POST', '/api/risk/reset-cooldown', {}, opToken);
      assert.equal(opResetDenied.status, 403);

      const ownerReset = await callApi<{ ok?: boolean; riskTelemetry: { cooldownActive: boolean; consecutiveLosses: number } }>(
        'POST',
        '/api/risk/reset-cooldown',
        {},
        ownerToken
      );
      assert.equal(ownerReset.status, 200);
      assert.equal(ownerReset.data.riskTelemetry.consecutiveLosses, 0);
      assert.equal(ownerReset.data.riskTelemetry.cooldownActive, false);

      // 6) Worker reconcile endpoint succeeds & returns valid telemetry + intact SHA-256 audit chain
      const reconcileRes = await callApi<{
        ok: boolean;
        report: { network: string; discrepancies: unknown[] };
      }>('POST', '/api/worker/reconcile', {}, opToken);
      assert.equal(reconcileRes.status, 200);
      assert.equal(reconcileRes.data.ok, true);
      assert.equal(reconcileRes.data.report.network, 'PAPER');

      const auditVerify = await callApi<{ valid: boolean; brokenAtSeq: number | null }>(
        'GET',
        '/api/audit/verify'
      );
      assert.equal(auditVerify.status, 200);
      assert.equal(auditVerify.data.valid, true);
      assert.equal(auditVerify.data.brokenAtSeq, null);
    } finally {
      await runtime.stop();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevEnv.GODS_SKIP_AUTO_BOOT === undefined) delete process.env.GODS_SKIP_AUTO_BOOT;
      else process.env.GODS_SKIP_AUTO_BOOT = prevEnv.GODS_SKIP_AUTO_BOOT;
      if (prevEnv.SOLANA_DEVNET_RPC_URL === undefined) delete process.env.SOLANA_DEVNET_RPC_URL;
      else process.env.SOLANA_DEVNET_RPC_URL = prevEnv.SOLANA_DEVNET_RPC_URL;
      if (prevEnv.ACTIVE_NETWORK === undefined) delete process.env.ACTIVE_NETWORK;
      else process.env.ACTIVE_NETWORK = prevEnv.ACTIVE_NETWORK;
      if (prevEnv.TRADING_MODE === undefined) delete process.env.TRADING_MODE;
      else process.env.TRADING_MODE = prevEnv.TRADING_MODE;
      await mockRpc.close();
    }
  });

  it('R2.2 headless background worker survives restart via WAL, rolls over UTC daily counters cleanly, enforces expired offline sessions, and resumes state machine', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-worker-wal-'));
    const stateFile = path.join(tmpDir, 'worker-state.json');

    try {
      // Phase A: Worker #1 opens position, triggers partial TP + trailing/BE monitoring, and writes prior-day UTC metrics
      const store1 = new DurableStore(stateFile, true);
      const market1 = new LiveMarketFeed(120_000);
      seedMarketSnapshots(market1, 150);
      const worker1 = new AutopilotWorker(store1, market1, new JupiterPerpsAdapter(), undefined, undefined, undefined, {
        workerRole: 'EXECUTION_WORKER',
        headlessMode: true,
      });

      worker1.startAutomationSession(
        { id: 'u-owner', username: 'gxqstudio@gmail.com' },
        { durationHours: 1, directionMode: 'BOTH', expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN' }
      );
      const opened = await worker1.openPaperPosition({
        asset: 'SOL',
        side: 'LONG',
        decision: makeDecision('SOL', 'LONG', 150),
        requestedCollateralUsd: 300,
        requestedLeverage: 3,
        idempotencyKey: 'restart-survival-pos-1',
      });
      assert.equal(opened.ok, true);
      assert.equal(store1.getState().worker.lifecycleState, 'POSITION_MONITORING');

      // Mark session as expired offline & seed stale yesterday UTC day counters
      const yesterdayUtc = '2020-01-01';
      store1.mutate((s) => {
        s.automationSession!.expiresAt = Date.now() - 10_000;
        s.capital.realizedProfitDayKey = yesterdayUtc;
        s.capital.realizedProfitTodayUsd = -120;
        s.capital.dailyNotionalDayKey = yesterdayUtc;
        s.capital.dailyNotionalUsedUsd = 8_500;
        s.dailyTxCountDayKey = yesterdayUtc;
        s.dailyTxCount = 19;
      });
      await worker1.stopLoopAndDrain(1_000);

      // Phase B: Simulate process restart by instantiating fresh store + worker against same WAL file
      const store2 = new DurableStore(stateFile, true);
      const market2 = new LiveMarketFeed(120_000);
      seedMarketSnapshots(market2, 152);
      const worker2 = new AutopilotWorker(store2, market2, new JupiterPerpsAdapter(), undefined, undefined, undefined, {
        workerRole: 'EXECUTION_WORKER',
        headlessMode: true,
      });

      const recovery = await worker2.recoverAndResumeOnStartup();
      assert.equal(recovery.expiration.expiredNow, true);
      assert.equal(recovery.resumedState, 'POSITION_MONITORING');

      const afterRecovery = store2.getState();
      // STOP_NEW_ENTRIES_MANAGE_OPEN keeps surviving open position active for protective SL/TP management
      const surviving = afterRecovery.positions.find((p) => p.id === opened.position!.id);
      assert.ok(surviving);
      assert.equal(surviving.status, 'OPEN');
      assert.equal(afterRecovery.automationSession?.status, 'EXPIRED');
      assert.ok(afterRecovery.idempotencyKeys.includes('restart-survival-pos-1'));
      assert.equal(afterRecovery.worker.lifecycleState, 'POSITION_MONITORING');

      // Duplicate idempotency key remains blocked across restart!
      const dupAttempt = await worker2.openPaperPosition({
        asset: 'BTC',
        side: 'LONG',
        decision: makeDecision('BTC', 'LONG', 95_000),
        requestedCollateralUsd: 200,
        requestedLeverage: 2,
        idempotencyKey: 'restart-survival-pos-1',
      });
      assert.equal(dupAttempt.ok, false);
      assert.ok(dupAttempt.reasons?.some((r) => r.includes('Duplicate order blocked')));

      // Evaluating position protections rolls over UTC daily counters cleanly to today without dropping open position
      worker2.evaluatePositionProtections([makeFreshMarket(152)]);
      const rolled = store2.getState();
      assert.equal(rolled.capital.realizedProfitDayKey, getTodayUtcKey());
      assert.equal(rolled.capital.realizedProfitTodayUsd, 0);
      assert.equal(rolled.capital.dailyNotionalDayKey, getTodayUtcKey());
      assert.equal(rolled.capital.dailyNotionalUsedUsd, 0);
      assert.equal(rolled.dailyTxCount, 0);
      assert.equal(rolled.positions.filter((p) => p.status !== 'CLOSED').length, 1);

      // Simulate take-profit hit -> transitions through VERIFIED_POSITION_CLOSURE -> COOLDOWN
      const tpPrice = surviving.takeProfitPrice + 0.5;
      worker2.evaluatePositionProtections([makeFreshMarket(tpPrice)]);
      const closedState = store2.getState();
      assert.equal(closedState.positions.filter((p) => p.status !== 'CLOSED').length, 0);
      assert.equal(closedState.worker.lifecycleState, 'COOLDOWN');
      assert.equal(closedState.positions.find((p) => p.id === surviving.id)?.lifecycleState, 'VERIFIED_POSITION_CLOSURE');

      // Verify telemetry snapshot and unbroken SHA-256 audit log across restarts
      const telemetrySnap = worker2.getTelemetrySnapshot();
      assert.equal(telemetrySnap.workerRole, 'EXECUTION_WORKER');
      assert.equal(telemetrySnap.headlessMode, true);
      assert.equal(telemetrySnap.openPositionsCount, 0);
      assert.equal(store2.verifyChain().valid, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
