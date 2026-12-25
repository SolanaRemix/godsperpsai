import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuthService,
  checkAuthRateLimit,
  resetAuthRateLimiter,
  verifySessionToken,
} from '../server/auth.ts';
import { EXPECTED_PG_TABLES, parseDatabaseUrlConfig } from '../server/db.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { LiveMarketFeed } from '../server/market.ts';
import { DurableStore } from '../server/store.ts';
import { DEFAULT_OWNER_EMAIL, MarketSnapshot } from '../server/types.ts';
import { AutopilotWorker } from '../server/worker.ts';

function makeFreshMarket(price: number): MarketSnapshot {
  const now = Date.now();
  return {
    asset: 'SOL',
    price,
    change24hPct: 1.5,
    high24h: price * 1.03,
    low24h: price * 0.97,
    volume24hUsd: 250_000_000,
    source: 'TEST_FIXTURE',
    fundingRateHourlyBps: 0.4,
    borrowRateHourlyBps: 0.25,
    liquidityTier: 'DEEP',
    estimatedSlippageBps: 5,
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
      longUtilizationPercent: 42,
      shortUtilizationPercent: 38,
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
      { timestamp: now - 60_000, open: price * 0.995, high: price * 1.002, low: price * 0.992, close: price, volume: 10_000 },
    ],
  };
}

describe('GODS PERPS AI V1.4 — Owner Bootstrap, Account Security, Timed Automation Sessions & Production Hygiene', () => {
  it('17.1 enforces gxqstudio@gmail.com owner bootstrap, strong passwords, email verification, password change/reset with tokenVersion revocation, and sliding-window rate limiting', () => {
    const store = new DurableStore('', false);
    const prevEnvPass = process.env.GODS_OWNER_PASSCODE;
    delete process.env.GODS_OWNER_PASSCODE;
    resetAuthRateLimiter();
    try {
      const auth = new AuthService(store);
      assert.equal(DEFAULT_OWNER_EMAIL, 'gxqstudio@gmail.com');
      assert.equal(auth.getStatus({} as never).defaultOwnerEmail, 'gxqstudio@gmail.com');

      // Weak password rejected on initial owner bootstrap
      const weakClaim = auth.claimInitialOwner('gxqstudio@gmail.com', 'weakpass');
      assert.equal(weakClaim.ok, false);
      assert.equal(weakClaim.status, 400);

      // Strong password succeeds for gxqstudio@gmail.com & locks bootstrap permanently
      const claimed = auth.claimInitialOwner('gxqstudio@gmail.com', 'OwnerStrong!2026');
      assert.equal(claimed.ok, true);
      assert.equal(claimed.user?.role, 'OWNER');
      assert.equal(claimed.user?.email, 'gxqstudio@gmail.com');
      const tokenV1 = claimed.token!;
      assert.equal(verifySessionToken(tokenV1)?.tv, 1);

      // Second bootstrap attempt is permanently locked (409)
      assert.equal(auth.claimInitialOwner('other@example.com', 'AnotherStrong!2026').status, 409);

      // Public registration cannot impersonate reserved gxqstudio@gmail.com
      assert.equal(auth.registerUser('gxqstudio@gmail.com', 'StealOwner!2026').status, 409);

      // Register standard USER with email & verify 6-digit email verification code
      const reg = auth.registerUser('v14_trader', 'TraderStrong!2026', 'trader@godsperps.test');
      assert.equal(reg.ok, true);
      assert.equal(reg.user?.emailVerified, false);

      const verReq = auth.requestEmailVerification(reg.user!);
      assert.equal(verReq.ok, true);
      assert.ok(verReq.devVerificationCode && verReq.devVerificationCode.length === 6);
      assert.equal(auth.verifyEmailCode(reg.user!, '000000').ok, false);
      const verOk = auth.verifyEmailCode(reg.user!, verReq.devVerificationCode!);
      assert.equal(verOk.ok, true);
      assert.equal(verOk.user?.emailVerified, true);

      // Password change bumps tokenVersion -> revokes prior tokens cleanly
      const oldUserToken = reg.token!;
      const pwChg = auth.changePassword(reg.user!, 'TraderStrong!2026', 'TraderRotated!2027');
      assert.equal(pwChg.ok, true);
      assert.equal(verifySessionToken(pwChg.token!)?.tv, 2);
      const storedUser = (store.getState().authUsers ?? []).find((u) => u.id === reg.user!.id)!;
      assert.equal(storedUser.tokenVersion, 2);
      assert.notEqual(verifySessionToken(oldUserToken)?.tv, storedUser.tokenVersion);
      assert.equal(auth.login('trader@godsperps.test', 'TraderStrong!2026').ok, false);
      assert.equal(auth.login('trader@godsperps.test', 'TraderRotated!2027').ok, true);

      // Password reset flow: request token -> confirm reset -> bumps tokenVersion & rejects reuse
      const resetReq = auth.requestPasswordReset('trader@godsperps.test');
      assert.equal(resetReq.ok, true);
      assert.ok(resetReq.devResetToken);
      const resetOk = auth.confirmPasswordReset('trader@godsperps.test', resetReq.devResetToken!, 'TraderReset!2028');
      assert.equal(resetOk.ok, true);
      assert.equal(
        auth.confirmPasswordReset('trader@godsperps.test', resetReq.devResetToken!, 'TraderReplay!2029').ok,
        false,
        'Single-use reset token must not be reusable'
      );
      assert.equal(auth.login('v14_trader', 'TraderReset!2028').ok, true);

      // Revoke all sessions increments tokenVersion
      const rev = auth.revokeAllSessions(reg.user!);
      assert.equal(rev.ok, true);
      assert.equal(rev.tokenVersion, 4);

      // Sliding-window rate limiter blocks excessive requests with 429 semantics
      const rlKey = 'test:ip:127.0.0.1';
      for (let i = 0; i < 5; i++) {
        assert.equal(checkAuthRateLimit(rlKey, 5, 60_000).allowed, true);
      }
      const blocked = checkAuthRateLimit(rlKey, 5, 60_000);
      assert.equal(blocked.allowed, false);
      assert.ok(blocked.retryAfterSec >= 1);
    } finally {
      resetAuthRateLimiter();
      if (prevEnvPass !== undefined) process.env.GODS_OWNER_PASSCODE = prevEnvPass;
    }
  });

  it('17.2 enforces 1h/4h/8h/24h automation sessions and both safe expiration policies (STOP_NEW_ENTRIES_MANAGE_OPEN & CLOSE_AT_EXPIRATION)', async () => {
    const tmpFile = path.join(os.tmpdir(), `gods-v14-session-${Date.now()}.json`);
    try {
      const store = new DurableStore(tmpFile, true);
      const feed = new LiveMarketFeed();
      (feed as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots.set('SOL', makeFreshMarket(180));
      const jup = new JupiterPerpsAdapter('');
      const worker = new AutopilotWorker(store, feed, jup);
      const actor = { id: 'usr-v14-1', username: 'gxqstudio@gmail.com' };

      // Rejects invalid durations outside 1/4/8/24h
      assert.equal(
        worker.startAutomationSession(actor, {
          durationHours: 6 as never,
          directionMode: 'BOTH',
          expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN',
        }).ok,
        false
      );

      // Rejects maxLeverage > 5 or maxNotionalUsd > 10000
      assert.equal(
        worker.startAutomationSession(actor, {
          durationHours: 4,
          directionMode: 'BOTH',
          expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN',
          maxLeverage: 10,
        }).ok,
        false
      );
      assert.equal(
        worker.startAutomationSession(actor, {
          durationHours: 4,
          directionMode: 'BOTH',
          expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN',
          maxNotionalUsd: 25_000,
        }).ok,
        false
      );

      // Start a 1h session with STOP_NEW_ENTRIES_MANAGE_OPEN & open a PAPER position
      const s1 = worker.startAutomationSession(actor, {
        durationHours: 1,
        directionMode: 'BOTH',
        expirationPolicy: 'STOP_NEW_ENTRIES_MANAGE_OPEN',
        maxNotionalUsd: 10_000,
        maxLeverage: 5,
      });
      assert.equal(s1.ok, true);
      assert.equal(s1.session?.durationHours, 1);
      assert.equal(store.getState().config.status, 'RUNNING');

      const opened = await worker.openPaperPosition({
        asset: 'SOL',
        side: 'LONG',
        decision: {
          id: 'dec-v14-sess-1',
          asset: 'SOL',
          timestamp: Date.now(),
          action: 'LONG',
          confidence: 88,
          engineSource: 'DETERMINISTIC_ONLY',
          aiModel: null,
          aiError: null,
          entryPrice: 180,
          entryConditions: 'session test',
          stopLossPrice: 175,
          takeProfitPrice: 195,
          recommendedLeverage: 2,
          expectedFeeUsd: 1,
          expectedFeeBps: 15,
          estimatedLiquidationPrice: 95,
          maxPermittedPositionUsd: 1000,
          reason: 'session test',
          riskApproved: true,
          riskRejectionReasons: [],
          deterministicScore: 84,
        },
        requestedCollateralUsd: 500,
        requestedLeverage: 2,
      });
      assert.equal(opened.ok, true);

      // Simulate a pending OPEN request + expire session clock
      store.mutate((s) => {
        s.positionRequests = s.positionRequests ?? [];
        s.positionRequests.push({
          id: 'req-pending-open-1',
          positionId: 'pos-pending',
          network: 'PAPER',
          requestType: 'OPEN',
          status: 'PENDING',
          asset: 'BTC',
          side: 'LONG',
          sizeUsdDelta: 500,
          triggerPriceUsd: null,
          positionRequestPubkey: null,
          txSignature: null,
          idempotencyKey: 'idem-pending-1',
          error: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        });
        s.automationSession!.expiresAt = Date.now() - 1_000;
      });

      const exp1 = worker.enforceSessionExpiration();
      assert.equal(exp1.expiredNow, true);
      assert.equal(exp1.cancelledRequests, 1);
      assert.equal(exp1.closedPositions, 0, 'STOP_NEW_ENTRIES_MANAGE_OPEN must preserve open positions');
      assert.equal(store.getState().automationSession?.status, 'EXPIRED');
      assert.ok(store.getState().automationSession?.openEntriesBlockedAt !== null, 'Expired session must block new entries');
      assert.equal(store.getState().config.status, 'RUNNING', 'Worker stays active to manage open position SL/TP/trailing');
      assert.equal(
        store.getState().positions.filter((p) => p.status === 'OPEN').length,
        1,
        'Open position must remain monitored for protective SL/TP'
      );

      // Now test CLOSE_AT_EXPIRATION policy: start 24h session, expire it, and prove open position closes safely
      const s2 = worker.startAutomationSession(actor, {
        durationHours: 24,
        directionMode: 'LONG',
        expirationPolicy: 'CLOSE_AT_EXPIRATION',
      });
      assert.equal(s2.ok, true);
      store.mutate((s) => {
        s.automationSession!.expiresAt = Date.now() - 1_000;
      });
      const exp2 = worker.enforceSessionExpiration();
      assert.equal(exp2.expiredNow, true);
      assert.equal(exp2.closedPositions, 1, 'CLOSE_AT_EXPIRATION must close open positions cleanly');
      assert.equal(store.getState().positions.filter((p) => p.status === 'OPEN').length, 0);
      assert.equal(store.getState().config.status, 'PAUSED');
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('17.3 validates DATABASE_URL parsing, migration 006 non-destructive DDL, 34 expected tables, minimal .env.example, and zero Turnkey/Privy remnants', () => {
    const parsed = parseDatabaseUrlConfig('postgresql://trader:secret@db.example.com:5432/godsperps?sslmode=require');
    assert.ok(parsed);
    assert.equal(parsed.connectionString, 'postgresql://trader:secret@db.example.com:5432/godsperps?sslmode=require');
    assert.deepEqual(parsed.ssl, { rejectUnauthorized: true });
    assert.equal(parseDatabaseUrlConfig('invalid-url'), null);

    assert.equal(EXPECTED_PG_TABLES.length, 34);
    assert.ok(EXPECTED_PG_TABLES.includes('automation_sessions'));

    const mig006 = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations/006_v1_4_production_completion.sql'),
      'utf8'
    );
    assert.ok(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+automation_sessions/i.test(mig006));
    assert.ok(/chk_risk_notional_bounds/i.test(mig006));
    assert.ok(/max_notional_usd\s*<=\s*10000/i.test(mig006));
    assert.ok(/duration_hours\s+IN\s*\(1,\s*4,\s*8,\s*24\)/i.test(mig006));
    assert.ok(!/\bDROP\s+TABLE\b/i.test(mig006));
    assert.ok(!/\bTRUNCATE\b/i.test(mig006));
    assert.ok(!/\bDELETE\s+FROM\b/i.test(mig006));

    const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    for (const reqKey of [
      'NODE_ENV=',
      'PORT=',
      'ACTIVE_NETWORK=',
      'MAINNET_EXECUTION_LOCK=',
      'SOLANA_RPC_URL=',
      'SOLANA_DEVNET_RPC_URL=',
      'JUPITER_PERPS_API_URL=',
      'DATABASE_URL=',
      'SESSION_SECRET=',
      'WALLET_MASTER_KEY=',
      'GEMINI_API_KEY=',
    ]) {
      assert.ok(envExample.includes(reqKey), `.env.example missing ${reqKey}`);
    }
    assert.ok(!/turnkey|privy/i.test(envExample), '.env.example must have zero Turnkey/Privy variables');
  });
});
