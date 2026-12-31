import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  NATIVE_SMART_AI_MODEL,
  computeDeterministicSignal,
  evaluateIndependentSideScores,
  generateHybridDecision,
} from '../server/aiEngine.ts';
import { AuthService, getPrimaryAdminEmail } from '../server/auth.ts';
import { PostgresRepository } from '../server/db.ts';
import {
  SOLANA_GENESIS_HASHES,
  isPostgresEnabledByConfig,
  resolveAutoStartAutomation,
  resolveMainnetExecutionLock,
  validateEnvironment,
} from '../server/env.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { NetworkController, verifyClusterGenesisHash } from '../server/network.ts';
import { DurableStore, createDefaultState } from '../server/store.ts';
import { Candle, JUPITER_PERPS_PROGRAM_ID, MarketSnapshot } from '../server/types.ts';
import {
  parseDashboardCache,
  sanitizeDashboardForCache,
  serializeDashboardCache,
} from '../src/lib/browserCache.ts';
import type { DashboardState } from '../src/types.ts';

function buildTrendingCandles(count: number, startPrice: number, stepPct: number): Candle[] {
  const now = Date.now();
  const candles: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = Number((open * (1 + stepPct)).toFixed(4));
    const high = Number((Math.max(open, close) * 1.002).toFixed(4));
    const low = Number((Math.min(open, close) * 0.998).toFixed(4));
    candles.push({
      timestamp: now - (count - i) * 15 * 60 * 1000,
      open,
      high,
      low,
      close,
      volume: 1000 + i * 25,
    });
    price = close;
  }
  return candles;
}

function makeBullishJupiterSnapshot(): MarketSnapshot {
  const candles = buildTrendingCandles(120, 140, 0.0025);
  const lastPrice = candles[candles.length - 1].close;
  return {
    asset: 'SOL',
    price: lastPrice,
    change24hPct: 4.2,
    high24h: lastPrice * 1.01,
    low24h: 140,
    volume24hUsd: 85_000_000,
    source: 'Jupiter Perps v1 (Native)',
    fundingRateHourlyBps: 0.25,
    borrowRateHourlyBps: 0.4,
    liquidityTier: 'DEEP',
    estimatedSlippageBps: 5,
    timestamp: Date.now(),
    stale: false,
    error: null,
    indicators: {
      ema9: lastPrice * 0.995,
      ema21: lastPrice * 0.985,
      ema50: lastPrice * 0.96,
      ema200: lastPrice * 0.91,
      rsi14: 61.5,
      macd: { line: 1.2, signal: 0.7, histogram: 0.5 },
      adx14: 31.4,
      plusDi14: 34,
      minusDi14: 14,
      atr14: lastPrice * 0.008,
      atrPct: 0.8,
      vwap: lastPrice * 0.99,
      volumeRatio20: 1.45,
      volumeDeltaPct: 16.5,
      marketStructure: 'UPTREND_HH_HL',
      spreadBps: 4,
      openInterestUsd: null,
      trendBias: 'BULLISH',
      volatilityRegime: 'NORMAL',
      reversalWarning: false,
    },
    candles,
    jupiterPrice: lastPrice,
    analyticalPrice: lastPrice,
    priceDivergencePct: 0,
    poolInfo: {
      mint: 'So11111111111111111111111111111111111111112',
      longAvailableLiquidityUsd: 25_000_000,
      shortAvailableLiquidityUsd: 18_000_000,
      longUtilizationPercent: 42,
      shortUtilizationPercent: 58,
      longBorrowRatePercentPerHour: 0.003,
      shortBorrowRatePercentPerHour: 0.006,
      openFeePercent: 0.06,
      maxRequestExecutionSec: 45,
      maxPriceImpactFeePercent: 0.15,
      fetchedAt: Date.now(),
    },
    rateSource: 'JUPITER_POOL_INFO',
    slippageVerified: true,
    multiTimeframe: {
      timeframes: [],
      bullishCount: 4,
      bearishCount: 0,
      neutralCount: 1,
      availableCount: 5,
      agreementPct: 80,
      dominantBias: 'BULLISH',
    },
    transport: 'REST_FALLBACK',
  };
}

describe('V1.6.0 Stable Release — Native Jupiter Smart AI, All-3-Network Support (PAPER/DEVNET/MAINNET), Zero-DB Browser Cache & Lean .env', () => {
  it('runs Native Jupiter Perps Smart AI engine locally with JLP carry alpha, regime-adaptive leverage <= 5x, and zero external AI calls', async () => {
    const state = createDefaultState();
    assert.equal(state.config.useGeminiAnalysis, false, 'Default config must run native engine without external Gemini API');

    const market = makeBullishJupiterSnapshot();
    const sideEval = evaluateIndependentSideScores(market);
    assert.ok(sideEval.longScore >= 75, `Expected strong native LONG score, got ${sideEval.longScore}`);
    assert.ok(sideEval.longFamilies.includes('MICROSTRUCTURE'));
    assert.ok(sideEval.factors.some((f) => f.includes('JLP Long Carry')));

    const sig = computeDeterministicSignal(market, state.config);
    assert.equal(sig.action, 'LONG');
    assert.ok(sig.recommendedLeverage >= 1.1 && sig.recommendedLeverage <= 5);
    assert.ok(sig.entryConditions.includes('Native Jupiter AI [TRENDING_BULL]'));

    const decision = await generateHybridDecision({
      market,
      config: state.config,
      capital: state.capital,
      openPositions: [],
      seenIdempotencyKeys: new Set(),
    });
    assert.equal(decision.action, 'LONG');
    assert.equal(decision.aiModel, NATIVE_SMART_AI_MODEL);
    assert.equal(decision.aiError, null);
    assert.equal(decision.riskApproved, true, `Expected positive-EV approved trade, got reasons: ${decision.riskRejectionReasons.join('; ')}`);
    assert.ok(decision.takeProfitPrice !== null && decision.stopLossPrice !== null);
    const rewardPct = ((decision.takeProfitPrice! - market.price) / market.price) * 100;
    const riskPct = ((market.price - decision.stopLossPrice!) / market.price) * 100;
    assert.ok(rewardPct / riskPct >= 2.0, 'Trending regime should unlock >= 2R profit target');
  });

  it('defaults to zero-database BROWSER_CACHE mode, AUTO_START_AUTOMATION=true, and Mainnet enabled with zero spurious DB warnings', () => {
    const prevEnable = process.env.ENABLE_POSTGRES;
    const prevRequire = process.env.REQUIRE_POSTGRES;
    const prevStorage = process.env.STORAGE_MODE;
    const prevAuto = process.env.AUTO_START_AUTOMATION;
    const prevLock = process.env.MAINNET_EXECUTION_LOCK;
    try {
      delete process.env.ENABLE_POSTGRES;
      delete process.env.REQUIRE_POSTGRES;
      delete process.env.STORAGE_MODE;
      delete process.env.AUTO_START_AUTOMATION;
      delete process.env.MAINNET_EXECUTION_LOCK;

      assert.equal(isPostgresEnabledByConfig(), false);
      assert.equal(resolveAutoStartAutomation(), true);
      assert.equal(resolveMainnetExecutionLock(), false);

      const envReport = validateEnvironment();
      assert.equal(envReport.storageMode, 'BROWSER_CACHE');
      assert.equal(envReport.postgresConfigured, false);
      assert.equal(envReport.autoStartAutomation, true);
      assert.equal(envReport.mainnetExecutionLock, false);
      assert.equal(
        envReport.warnings.some((w) => w.includes('Cloud SQL PostgreSQL not yet provisioned')),
        false,
        'Zero-DB browser cache mode should not emit Cloud SQL warnings'
      );

      const repo = new PostgresRepository();
      assert.equal(repo.isConfigured(), false, 'PostgresRepository must stay disabled in default zero-DB BROWSER_CACHE mode');
    } finally {
      if (prevEnable === undefined) delete process.env.ENABLE_POSTGRES;
      else process.env.ENABLE_POSTGRES = prevEnable;
      if (prevRequire === undefined) delete process.env.REQUIRE_POSTGRES;
      else process.env.REQUIRE_POSTGRES = prevRequire;
      if (prevStorage === undefined) delete process.env.STORAGE_MODE;
      else process.env.STORAGE_MODE = prevStorage;
      if (prevAuto === undefined) delete process.env.AUTO_START_AUTOMATION;
      else process.env.AUTO_START_AUTOMATION = prevAuto;
      if (prevLock === undefined) delete process.env.MAINNET_EXECUTION_LOCK;
      else process.env.MAINNET_EXECUTION_LOCK = prevLock;
    }
  });

  it('verifies all 3 networks (PAPER, DEVNET, MAINNET): isolated state switching, live genesis-hash checks, and Jupiter Perps Mainnet program', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-3net-'));
    try {
      const store = new DurableStore(path.join(tmpDir, 'state.json'));
      const netCtrl = new NetworkController(store);

      // PAPER -> DEVNET -> MAINNET -> PAPER switching with strictly isolated state buckets
      assert.equal(netCtrl.getActiveNetwork(), 'PAPER');
      assert.equal(netCtrl.switchNetwork('DEVNET', 'release-test').ok, true);
      assert.equal(netCtrl.getActiveNetwork(), 'DEVNET');
      assert.equal(netCtrl.switchNetwork('MAINNET', 'release-test').ok, true);
      assert.equal(netCtrl.getActiveNetwork(), 'MAINNET');
      assert.equal(store.getState().capital.initialCapitalUsd, 0, 'MAINNET bucket must never inherit PAPER virtual balance');
      assert.equal(netCtrl.switchNetwork('PAPER', 'release-test').ok, true);
      assert.equal(netCtrl.getActiveNetwork(), 'PAPER');

      // Live genesis hash & Jupiter Perps program verification on DEVNET and MAINNET
      const jupiter = new JupiterPerpsAdapter();
      const [devGenesis, mainGenesis, mainHealth] = await Promise.all([
        verifyClusterGenesisHash('DEVNET'),
        verifyClusterGenesisHash('MAINNET'),
        jupiter.checkRpcHealth('MAINNET'),
      ]);

      assert.equal(devGenesis.ok, true, `Devnet genesis verification failed: ${devGenesis.error}`);
      assert.equal(devGenesis.genesisHash, SOLANA_GENESIS_HASHES.DEVNET);
      assert.equal(mainGenesis.ok, true, `Mainnet genesis verification failed: ${mainGenesis.error}`);
      assert.equal(mainGenesis.genesisHash, SOLANA_GENESIS_HASHES.MAINNET);
      assert.equal(mainHealth.healthy, true, `Mainnet RPC unhealthy: ${mainHealth.error}`);
      assert.equal(
        mainHealth.programAccountExists,
        true,
        `Jupiter Perps program ${JUPITER_PERPS_PROGRAM_ID} must be executable on Solana Mainnet`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sanitizes browser cache snapshots to strip auth credentials and expires stale entries safely', () => {
    const fakeState = {
      mainnetLock: false,
      ownerApprovedMainnet: true,
      activeNetwork: 'MAINNET',
      auth: {
        setupRequired: false,
        authenticated: true,
        user: { id: 'u1', username: 'owner', role: 'OWNER' },
        envOwnerConfigured: false,
        enforcementActive: true,
      },
      positions: Array.from({ length: 60 }, (_, i) => ({ id: `pos-${i}` })),
      positionRequests: [],
      decisions: Array.from({ length: 60 }, (_, i) => ({ id: `dec-${i}` })),
      compoundingHistory: [],
      auditLog: [],
      backtestRuns: [],
      markets: [{ asset: 'SOL', candles: Array.from({ length: 120 }, (_, i) => ({ timestamp: i })) }],
    } as unknown as DashboardState;

    const sanitized = sanitizeDashboardForCache(fakeState);
    assert.equal(sanitized.auth.authenticated, false);
    assert.equal(sanitized.auth.user, null);
    assert.equal(sanitized.positions.length, 40);
    assert.equal(sanitized.decisions.length, 40);
    assert.equal(sanitized.markets[0].candles.length, 48);

    const now = Date.now();
    const raw = serializeDashboardCache(fakeState, now);
    const parsedFresh = parseDashboardCache(raw, now + 60_000);
    assert.ok(parsedFresh);
    assert.equal(parsedFresh!.state.auth.user, null);

    const parsedExpired = parseDashboardCache(raw, now + 25 * 60 * 60 * 1000);
    assert.equal(parsedExpired, null, 'Browser cache entries older than 24h must expire');
  });

  it('keeps .env.example strictly clean for Jupiter Perpetuals leverage trading without 3rd-party API or DB bloat and dead files removed', () => {
    const root = process.cwd();
    const envFile = fs.readFileSync(path.resolve(root, '.env.example'), 'utf8');
    assert.ok(envFile.includes('JUPITER_PERPS_API_URL=https://perps-api.jup.ag'));
    assert.ok(envFile.includes('AUTO_START_AUTOMATION=true'));
    assert.ok(envFile.includes('STORAGE_MODE=BROWSER_CACHE'));
    assert.ok(envFile.includes('MAINNET_EXECUTION_LOCK=false'));
    assert.ok(!envFile.includes('GEMINI_API_KEY'));
    assert.ok(!envFile.includes('DATABASE_URL'));
    assert.ok(!envFile.includes('DISCORD_WEBHOOK_URL'));
    assert.ok(!envFile.includes('TELEGRAM_BOT_TOKEN'));
    const activeLines = envFile
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    assert.ok(activeLines.length <= 12, `Expected lean .env.example (<=12 keys), got ${activeLines.length}`);

    // Dead files cleaned up
    for (const dead of [
      'docker-compose.yml',
      'scripts/backup.ts',
      'scripts/migrate.ts',
      'WALLET_PROVIDER_SETUP.md',
      'RELEASE_POLICY.md',
    ]) {
      assert.equal(fs.existsSync(path.join(root, dead)), false, `Dead file should be removed: ${dead}`);
    }
  });

  it('assigns OWNER/Admin privileges to verified gxqstudio@gmail.com and blocks spoofed self-registration', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-admin-'));
    try {
      assert.equal(getPrimaryAdminEmail(), 'gxqstudio@gmail.com');
      const storePath = path.join(tmpDir, 'state.json');
      const store = new DurableStore(storePath);

      // Seed a legacy USER record for verified Firebase gxqstudio@gmail.com to verify startup upgrade
      store.mutate((s) => {
        s.authUsers = [
          {
            id: 'usr-legacy-owner',
            username: 'gxqstudio@gmail.com',
            firebaseUid: 'fb-uid-owner-1',
            email: 'gxqstudio@gmail.com',
            emailVerified: true,
            tokenVersion: 1,
            passwordChangedAt: null,
            role: 'USER',
            passwordHash: 'deadbeef',
            passwordSalt: 'cafebabe',
            createdAt: Date.now() - 10_000,
            lastLoginAt: Date.now() - 5_000,
            active: true,
          },
        ];
      });

      const auth = new AuthService(store);
      const users = auth.listUsersPublic();
      assert.equal(users[0]?.role, 'OWNER', 'Verified Firebase gxqstudio@gmail.com must be upgraded to OWNER on startup');
      assert.equal(auth.isSetupRequired(), false);

      // Re-syncing verified Firebase token keeps OWNER role
      const syncedAdmin = auth.syncFirebaseUser({
        uid: 'fb-uid-owner-1',
        email: 'gxqstudio@gmail.com',
        emailVerified: true,
        name: 'Admin',
        roleClaim: null,
        suspendedClaim: false,
        authTime: Math.floor(Date.now() / 1000),
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        signInProvider: 'google.com',
      });
      assert.equal(syncedAdmin.ok, true);
      assert.equal(syncedAdmin.user?.role, 'OWNER');

      // Non-admin verified Firebase user stays strictly USER
      const syncedUser = auth.syncFirebaseUser({
        uid: 'fb-uid-guest-2',
        email: 'trader@example.com',
        emailVerified: true,
        name: 'Trader',
        roleClaim: null,
        suspendedClaim: false,
        authTime: Math.floor(Date.now() / 1000),
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        signInProvider: 'google.com',
      });
      assert.equal(syncedUser.ok, true);
      assert.equal(syncedUser.user?.role, 'USER');

      // Self-registration cannot hijack gxqstudio@gmail.com
      const spoof = auth.registerUser('gxqstudio@gmail.com', 'Str0ng!Pass#99');
      assert.equal(spoof.ok, false);
      assert.equal(spoof.status, 409);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

