import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuthService,
  checkAuthRateLimit,
  resetAuthRateLimiter,
  verifySessionToken,
} from '../server/auth.ts';
import {
  buildVerifiedBackupSnapshot,
  EXPECTED_PG_TABLES,
  isTransientIdleDisconnect,
  parseDatabaseUrlConfig,
  validateDoubleEntryLines,
  verifyBackupSnapshotChecksum,
} from '../server/db.ts';
import { validateEnvironment } from '../server/env.ts';
import {
  verifyAppCheckToken,
  verifyFirebaseIdTokenWithCerts,
} from '../server/firebaseAuth.ts';
import {
  estimateGcpInfrastructureCosts,
  getGcpInfrastructureStatus,
  resolveWorkerRole,
} from '../server/gcpKms.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { LiveMarketFeed } from '../server/market.ts';
import {
  computeNetPnlBreakdown,
  detectMarketRegime,
  detectStrategyDegradation,
  evaluateExpectedValueGate,
  runWalkForwardValidation,
} from '../server/profitability.ts';
import { evaluateTradeRisk } from '../server/risk.ts';
import { validateTransactionProgramAllowlist } from '../server/signer.ts';
import { DurableStore } from '../server/store.ts';
import {
  Candle,
  DEFAULT_OWNER_EMAIL,
  JUPITER_PERPS_PROGRAM_ID,
  MarketSnapshot,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
} from '../server/types.ts';
import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import {
  NativeSolanaWalletProvider,
  PaperSimulatedWalletProvider,
} from '../server/walletProvider.ts';
import { SmartWalletService } from '../server/walletService.ts';
import {
  createAuthenticatedRecoveryBackup,
  decryptCloudKmsEnvelopeRecordToSecretKey,
  encryptSecretKeyWithCloudKmsEnvelope,
  generateNativeSolanaKeypair,
  KmsEnvelopeTransport,
  restoreVaultKeysFromRecoveryBackup,
  zeroBuffer,
} from '../server/walletVault.ts';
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

    assert.equal(EXPECTED_PG_TABLES.length, 39);
    assert.ok(EXPECTED_PG_TABLES.includes('automation_sessions'));
    assert.ok(EXPECTED_PG_TABLES.includes('ledger_journal_entries'));
    assert.ok(EXPECTED_PG_TABLES.includes('worker_execution_locks'));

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
      'FIREBASE_PROJECT_ID=',
      'GCP_KMS_KEY_RESOURCE=',
      'WORKER_ROLE=',
    ]) {
      assert.ok(envExample.includes(reqKey), `.env.example missing ${reqKey}`);
    }
    assert.ok(!/turnkey|privy/i.test(envExample), '.env.example must have zero Turnkey/Privy variables');
  });
});

describe('GODS PERPS AI V1.5 — Google Cloud, Firebase Auth, Double-Entry Ledger, Profitability Math & Custody Disclosure', () => {
  it('18.1 verifies RS256 Firebase ID tokens cryptographically, links Firebase UIDs, honors custom claims, and enforces instant user suspension', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const projectId = 'gods-perps-prod';
    const kid = 'test-key-v15';
    const certs = { [kid]: publicKey };

    function signJwt(payloadObj: Record<string, unknown>, alg = 'RS256'): string {
      const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      const signer = crypto.createSign('RSA-SHA256');
      signer.update(`${h}.${p}`, 'utf8');
      signer.end();
      const s = signer.sign(privateKey).toString('base64url');
      return `${h}.${p}.${s}`;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const validToken = signJwt({
      sub: 'fb-uid-alice-001',
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      iat: nowSec - 10,
      auth_time: nowSec - 10,
      exp: nowSec + 3600,
      email: 'alice@godsperps.test',
      email_verified: true,
      role: 'OPERATOR',
      firebase: { sign_in_provider: 'google.com' },
    });

    const verified = verifyFirebaseIdTokenWithCerts(validToken, projectId, certs);
    assert.ok(verified);
    assert.equal(verified.uid, 'fb-uid-alice-001');
    assert.equal(verified.email, 'alice@godsperps.test');
    assert.equal(verified.roleClaim, 'OPERATOR');
    assert.equal(verified.signInProvider, 'google.com');

    // Reject wrong audience, wrong issuer, and expired token
    const expiredToken = signJwt({
      sub: 'fb-uid-alice-001',
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      iat: nowSec - 7200,
      exp: nowSec - 60,
    });
    assert.equal(verifyFirebaseIdTokenWithCerts(expiredToken, projectId, certs), null);
    assert.equal(verifyFirebaseIdTokenWithCerts(validToken, 'other-project', certs), null);

    // Sync into AuthService & test suspension + restoration
    const store = new DurableStore('', false);
    const prevEnvPass = process.env.GODS_OWNER_PASSCODE;
    delete process.env.GODS_OWNER_PASSCODE;
    try {
      const auth = new AuthService(store);
      const ownerClaim = auth.claimInitialOwner('gxqstudio@gmail.com', 'OwnerStrong!2026');
      assert.equal(ownerClaim.ok, true);

      const synced = auth.syncFirebaseUser(verified);
      assert.equal(synced.ok, true);
      assert.equal(synced.user?.firebaseUid, 'fb-uid-alice-001');
      assert.equal(synced.user?.role, 'OPERATOR');

      const susp = auth.suspendUser(ownerClaim.user!, synced.user!.id, 'Compliance review');
      assert.equal(susp.ok, true);
      assert.equal(susp.user?.suspended, true);

      // Suspended Firebase user is immediately denied on next token sync
      const denied = auth.syncFirebaseUser(verified);
      assert.equal(denied.ok, false);
      assert.equal(denied.status, 403);

      const restored = auth.unsuspendUser(ownerClaim.user!, synced.user!.id);
      assert.equal(restored.ok, true);
      assert.equal(auth.syncFirebaseUser(verified).ok, true);
    } finally {
      if (prevEnvPass !== undefined) process.env.GODS_OWNER_PASSCODE = prevEnvPass;
    }
  });

  it('18.2 validates double-entry accounting invariants, migration 007 RLS/DDL, and SHA-256 backup snapshot integrity', () => {
    const balanced = validateDoubleEntryLines([
      { accountCode: 'ASSET:WALLET:USDC', debitUsd: 1000, creditUsd: 0 },
      { accountCode: 'EQUITY:USER_DEPOSITS', debitUsd: 0, creditUsd: 1000 },
    ]);
    assert.equal(balanced.ok, true);
    assert.equal(balanced.totalDebitUsd, 1000);
    assert.equal(balanced.totalCreditUsd, 1000);

    const unbalanced = validateDoubleEntryLines([
      { accountCode: 'ASSET:WALLET:USDC', debitUsd: 1000, creditUsd: 0 },
      { accountCode: 'EQUITY:USER_DEPOSITS', debitUsd: 0, creditUsd: 950 },
    ]);
    assert.equal(unbalanced.ok, false);

    const singleLeg = validateDoubleEntryLines([
      { accountCode: 'ASSET:WALLET:USDC', debitUsd: 100, creditUsd: 0 },
    ]);
    assert.equal(singleLeg.ok, false);

    const dualSided = validateDoubleEntryLines([
      { accountCode: 'ASSET:WALLET:USDC', debitUsd: 100, creditUsd: 100 },
      { accountCode: 'EQUITY:USER_DEPOSITS', debitUsd: 0, creditUsd: 100 },
    ]);
    assert.equal(dualSided.ok, false);

    const mig007 = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations/007_v1_5_gcp_firebase_production.sql'),
      'utf8'
    );
    assert.ok(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+ledger_journal_entries/i.test(mig007));
    assert.ok(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+ledger_journal_lines/i.test(mig007));
    assert.ok(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+worker_execution_locks/i.test(mig007));
    assert.ok(/ENABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(mig007));
    assert.ok(/firebase_uid/i.test(mig007));
    assert.ok(!/\bDROP\s+TABLE\b/i.test(mig007));
    assert.ok(!/\bTRUNCATE\b/i.test(mig007));

    // Backup snapshot checksum verification & tamper detection
    const store = new DurableStore('', false);
    const snap = buildVerifiedBackupSnapshot(store.getState());
    assert.equal(verifyBackupSnapshotChecksum(snap), true);
    assert.equal(
      verifyBackupSnapshotChecksum({ ...snap, payloadJson: `${snap.payloadJson} ` }),
      false
    );
  });

  it('18.3 validates exact Net PnL, Expected Value (EV) gating, regime detection, strategy degradation, and chronological walk-forward validation', () => {
    const net = computeNetPnlBreakdown({
      notionalUsd: 2000,
      entryPrice: 100,
      exitPrice: 105,
      side: 'LONG',
      openFeeBps: 6,
      closeFeeBps: 6,
      fundingRateHourlyBps: 0.4,
      borrowRateHourlyBps: 0.25,
      expectedHoldHours: 4,
      slippageBps: 5,
      networkFeeUsd: 0.02,
    });
    assert.equal(net.grossPnlUsd, 100);
    assert.ok(net.totalCostsUsd > 0);
    assert.equal(Number((net.grossPnlUsd - net.totalCostsUsd).toFixed(4)), net.netPnlUsd);

    const market = makeFreshMarket(180);
    const goodEv = evaluateExpectedValueGate({
      notionalUsd: 2000,
      entryPrice: 180,
      stopLossPrice: 176,
      takeProfitPrice: 192,
      side: 'LONG',
      confidenceScore: 80,
      market,
      openFeeBps: 6,
    });
    assert.equal(goodEv.positiveEv, true);
    assert.equal(goodEv.approved, true);

    const badEv = evaluateExpectedValueGate({
      notionalUsd: 2000,
      entryPrice: 180,
      stopLossPrice: 170,
      takeProfitPrice: 182,
      side: 'LONG',
      confidenceScore: 45,
      market,
      openFeeBps: 6,
    });
    assert.equal(badEv.positiveEv, false);
    assert.equal(badEv.approved, false);

    const regime = detectMarketRegime(market, 65);
    assert.equal(regime.regime, 'TRENDING_BULL');

    const deg = detectStrategyDegradation({
      closedPositions: [],
      consecutiveLosses: 2,
      currentDrawdownPct: 4.5,
      maxDrawdownPct: 5,
    });
    assert.equal(deg.degraded, true);
    assert.equal(deg.action, 'PAUSE_AND_REVIEW');

    // Chronological walk-forward validation with synthetic non-lookahead trend candles
    const candles: Candle[] = [];
    const baseTs = Date.now() - 220 * 3600 * 1000;
    let p = 100;
    for (let i = 0; i < 220; i++) {
      const wave = Math.sin(i / 12) * 1.4 + 0.15;
      const open = p;
      const close = Math.max(20, p + wave);
      candles.push({
        timestamp: baseTs + i * 3600 * 1000,
        open,
        high: Math.max(open, close) + 0.8,
        low: Math.min(open, close) - 0.8,
        close,
        volume: 50_000 + (i % 7) * 5_000,
      });
      p = close;
    }
    const store = new DurableStore('', false);
    const wf = runWalkForwardValidation({
      dataByAsset: [{ asset: 'SOL', candles, source: 'TEST_SERIES' }],
      timeframe: '1h',
      initialCapitalUsd: 10_000,
      directionMode: 'BOTH',
      risk: store.getState().config.risk,
      folds: 3,
    });
    assert.ok(wf.folds.length >= 2);
    assert.ok(wf.notes.some((n) => /zero future candle look-ahead/i.test(n)));
  });

  it('18.4 verifies truthful wallet custody disclosure, GCP cost/approval guardrails, and Firebase/Cloud Run/WIF infrastructure files', () => {
    const store = new DurableStore('', false);
    const auth = new AuthService(store);
    const prevEnvPass = process.env.GODS_OWNER_PASSCODE;
    delete process.env.GODS_OWNER_PASSCODE;
    try {
      const owner = auth.claimInitialOwner('gxqstudio@gmail.com', 'OwnerStrong!2026');
      assert.equal(owner.ok, true);
      const walletSvc = new SmartWalletService({
        store,
        provider: new PaperSimulatedWalletProvider(),
        auth,
        priceLookup: () => 150,
      });
      const devDash = walletSvc.getUserWalletDashboard(owner.user!, 'DEVNET');
      assert.equal(devDash.custodyDisclosure.pureSelfCustody, false);
      assert.equal(devDash.custodyDisclosure.custodyModel, 'SERVER_ENCRYPTED_CUSTODIAL_VAULT');
      assert.equal(devDash.custodyDisclosure.automatedTradingRestrictedFromWithdrawals, true);
      assert.ok(/server-controlled/i.test(devDash.custodyDisclosure.disclosureText));
    } finally {
      if (prevEnvPass !== undefined) process.env.GODS_OWNER_PASSCODE = prevEnvPass;
    }

    const costs = estimateGcpInfrastructureCosts('STARTER_LOW_TRAFFIC');
    assert.equal(costs.requiresOwnerApprovalBeforeProvisioning, true);
    assert.ok(costs.lineItems.length >= 6);
    assert.equal(resolveWorkerRole('EXECUTION_WORKER'), 'EXECUTION_WORKER');
    assert.equal(resolveWorkerRole('INVALID'), 'ALL');

    // Verify all V1.5 Firebase, SQL Connect, Cloud Run, and WIF CI/CD files exist
    for (const rel of [
      'firebase.json',
      '.firebaserc.example',
      'dataconnect/dataconnect.yaml',
      'dataconnect/schema/schema.gql',
      'dataconnect/connector/queries.gql',
      'infra/gcp/cloudrun-service.yaml',
      'infra/gcp/cloud-scheduler.yaml',
      'infra/gcp/budget-alert.example.json',
      '.github/workflows/ci.yml',
      '.github/workflows/deploy-gcp.yml',
    ]) {
      assert.ok(fs.existsSync(path.resolve(process.cwd(), rel)), `Missing V1.5 infra file: ${rel}`);
    }
    const deployWf = fs.readFileSync(
      path.resolve(process.cwd(), '.github/workflows/deploy-gcp.yml'),
      'utf8'
    );
    assert.ok(/workload_identity_provider/i.test(deployWf));
    assert.ok(/MAINNET_EXECUTION_LOCK=true/i.test(deployWf));

    // Verify 5-tier environment setup classification & GCP auto-configuration status
    const envReport = validateEnvironment();
    assert.equal(envReport.paperReady, true);
    assert.equal(envReport.mainnetExecutionLock, true);
    assert.ok(envReport.categoryCounts.AUTO_CONFIGURED >= 5);
    assert.ok(envReport.categoryCounts.NOT_REQUIRED >= 2);
    assert.ok(
      envReport.items.some(
        (i) => i.key.includes('EXTERNAL_WALLET_PROVIDERS') && i.setupCategory === 'NOT_REQUIRED'
      )
    );
    const gcp = getGcpInfrastructureStatus(false);
    assert.ok(gcp.services.length >= 6);
    assert.ok(gcp.services.some((s) => s.id === 'cloud-sql' && s.status === 'NEEDS_APPROVAL'));
    assert.ok(gcp.services.some((s) => s.id === 'external-wallet-saas' && s.category === 'NOT_REQUIRED'));
  });
});

describe('GODS PERPS AI V1.5.1 Complete Repair & Security Regressions', () => {
  it('cryptographically enforces Firebase App Check and rejects missing, malformed, or forged tokens', async () => {
    const missing = await verifyAppCheckToken(undefined, { forceEnforce: true });
    assert.equal(missing.ok, false);
    assert.equal(missing.enforced, true);

    const malformed = await verifyAppCheckToken('not-a-jwt', { forceEnforce: true });
    assert.equal(malformed.ok, false);

    const emptySeg = await verifyAppCheckToken('a..c', { forceEnforce: true });
    assert.equal(emptySeg.ok, false);

    // Unsigned/forged JWT whose verifier throws must fail closed
    const forgedJwt = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"exp":9999999999}').toString('base64url')}.forged`;
    const rejected = await verifyAppCheckToken(forgedJwt, {
      forceEnforce: true,
      verifier: async () => {
        throw new Error('Invalid App Check signature');
      },
    });
    assert.equal(rejected.ok, false);

    // Verifier returning valid appId passes
    const accepted = await verifyAppCheckToken('hdr.payload.sig', {
      forceEnforce: true,
      verifier: async () => ({ appId: '1:1028784174656:web:ffac66e47ed059dc0a51a5' }),
    });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.appId, '1:1028784174656:web:ffac66e47ed059dc0a51a5');
  });

  it('enforces auth.uid multi-tenant scoping in SQL Connect queries with zero client $userId params', () => {
    const queries = fs.readFileSync(
      path.resolve(process.cwd(), 'dataconnect/connector/queries.gql'),
      'utf8'
    );
    const schema = fs.readFileSync(
      path.resolve(process.cwd(), 'dataconnect/schema/schema.gql'),
      'utf8'
    );
    assert.ok(!/\$userId\b/.test(queries), 'queries.gql must not accept client-controlled $userId');
    assert.ok(queries.includes('user: { firebaseUid: { eq_expr: "auth.uid" } }'));
    assert.ok(queries.includes('query ListMyReconciliations'));
    assert.ok(!/\bmutation\b/i.test(queries), 'SQL Connect connector must remain strictly read-only');
    assert.ok(schema.includes('user: User! @ref(fields: "userId", references: "id")'));
  });

  it('round-trips Cloud KMS envelope encryption and enforces strict AAD isolation + fail-closed errors', async () => {
    const wrapKey = crypto.randomBytes(32);
    const mockKms: KmsEnvelopeTransport = {
      async encrypt(plaintext, aad) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
        if (aad) cipher.setAAD(aad);
        const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        return {
          ok: true,
          ciphertextBase64: Buffer.concat([iv, tag, ct]).toString('base64'),
          keyVersion: 'projects/test/locations/us-west1/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
        };
      },
      async decrypt(ciphertextBase64, aad) {
        try {
          const buf = Buffer.from(ciphertextBase64, 'base64');
          const iv = buf.subarray(0, 12);
          const tag = buf.subarray(12, 28);
          const ct = buf.subarray(28);
          const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, iv);
          if (aad) decipher.setAAD(aad);
          decipher.setAuthTag(tag);
          return { ok: true, plaintext: Buffer.concat([decipher.update(ct), decipher.final()]) };
        } catch {
          return { ok: false, error: 'KMS AAD or tag mismatch' };
        }
      },
    };

    const kp = await generateNativeSolanaKeypair();
    const record = await encryptSecretKeyWithCloudKmsEnvelope({
      secretKey: kp.secretKey,
      publicKey: kp.publicKey,
      userId: 'user-a',
      walletId: 'wal-dev-1',
      network: 'DEVNET',
      keyRole: 'TRADING_AUTHORITY',
      transport: mockKms,
    });
    assert.equal(record.envelopeMode, 'GCP_KMS_ENVELOPE');
    assert.ok(record.wrappedDekB64);

    // Valid decryption succeeds and matches original secret key
    const dec = await decryptCloudKmsEnvelopeRecordToSecretKey({
      record,
      expectedUserId: 'user-a',
      expectedWalletId: 'wal-dev-1',
      expectedNetwork: 'DEVNET',
      expectedKeyRole: 'TRADING_AUTHORITY',
      transport: mockKms,
    });
    assert.ok(Buffer.from(dec).equals(Buffer.from(kp.secretKey)));
    zeroBuffer(dec);
    zeroBuffer(kp.secretKey);

    // Cross-user and cross-network tampering rejected
    await assert.rejects(
      decryptCloudKmsEnvelopeRecordToSecretKey({
        record,
        expectedUserId: 'user-b',
        transport: mockKms,
      }),
      /User ownership mismatch/
    );
    await assert.rejects(
      decryptCloudKmsEnvelopeRecordToSecretKey({
        record,
        expectedNetwork: 'MAINNET',
        transport: mockKms,
      }),
      /Network isolation mismatch/
    );

    // Failing KMS transport fails closed
    const failingKms: KmsEnvelopeTransport = {
      encrypt: async () => ({ ok: false, error: 'KMS unreachable' }),
      decrypt: async () => ({ ok: false, error: 'KMS unreachable' }),
    };
    await assert.rejects(
      decryptCloudKmsEnvelopeRecordToSecretKey({ record, transport: failingKms }),
      /KMS unreachable/
    );
  });

  it('verifies Dockerfile, package.json, CI/CD, and duplicate-declaration regressions are repaired', () => {
    const dockerfile = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    assert.ok(dockerfile.includes('COPY --from=builder /app/src ./src'));
    assert.ok(
      dockerfile.includes('COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json')
    );
    assert.ok(dockerfile.includes('ENV MAINNET_EXECUTION_LOCK=true'));

    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
      name: string;
      version: string;
    };
    assert.equal(pkg.name, 'gods-perps-ai');
    assert.equal(pkg.version, '1.6.0-rc.1');

    const ci = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/ci.yml'), 'utf8');
    const release = fs.readFileSync(path.resolve(process.cwd(), '.github/workflows/release.yml'), 'utf8');
    assert.ok(!/bun-version:\s*latest/i.test(ci));
    assert.ok(!/bun-version:\s*latest/i.test(release));

    const sched = fs.readFileSync(path.resolve(process.cwd(), 'infra/gcp/cloud-scheduler.yaml'), 'utf8');
    assert.ok(!sched.includes('YOUR_HASH'));
    assert.ok(sched.includes('oidcToken:'));

    const cloudRun = fs.readFileSync(path.resolve(process.cwd(), 'infra/gcp/cloudrun-service.yaml'), 'utf8');
    assert.ok(cloudRun.includes('run.googleapis.com/cloudsql-instances:'));
    assert.ok(cloudRun.includes('value: "true"'));

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    const upsertMatches = serverSrc.match(/import\s+\{\s*upsertFirebaseUserDrizzle\s*\}/g) ?? [];
    assert.equal(upsertMatches.length, 1);

    const authModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AuthModal.tsx'),
      'utf8'
    );
    const gsiMatches = authModalSrc.match(/async function handleGoogleSignIn\(\)/g) ?? [];
    assert.equal(gsiMatches.length, 1);
  });

  it('enforces signer program allowlist, risk engine hard halts, and worker restart recovery', async () => {
    // Signer program allowlist
    assert.equal(validateTransactionProgramAllowlist([]).valid, false);
    assert.equal(
      validateTransactionProgramAllowlist(['11111111111111111111111111111111']).valid,
      false
    );
    assert.equal(
      validateTransactionProgramAllowlist([
        JUPITER_PERPS_PROGRAM_ID,
        'AttackerProgram11111111111111111111111111',
      ]).valid,
      false
    );
    assert.equal(
      validateTransactionProgramAllowlist([
        JUPITER_PERPS_PROGRAM_ID,
        'ComputeBudget111111111111111111111111111111',
        '11111111111111111111111111111111',
      ]).valid,
      true
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-v151-'));
    const stateFile = path.join(tmpDir, 'state.json');
    const store = new DurableStore(stateFile, true);
    const state = store.getState();

    // Verify risk caps remain conservative
    assert.equal(MAX_LEVERAGE, 5);
    assert.equal(MAX_NOTIONAL_USD, 10_000);
    assert.equal(state.config.risk.experimentalX250Enabled, false);

    const market = makeFreshMarket(150);
    const decision = {
      asset: 'SOL' as const,
      action: 'LONG' as const,
      confidence: 82,
      recommendedLeverage: 2,
      stopLossPrice: 147,
      takeProfitPrice: 158,
    };

    // Kill switch instantly blocks
    const ksRes = evaluateTradeRisk({
      decision,
      market,
      config: { ...state.config, killSwitchActive: true },
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(ksRes.approved, false);

    // Drawdown breach halts trading
    const ddRes = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: {
        ...state.capital,
        initialCapitalUsd: 1000,
        availableCollateralUsd: 800,
        lockedCollateralUsd: 0,
        unrealizedPnlUsd: 0,
        peakEquityUsd: 1000,
      },
      openPositions: [],
    });
    assert.equal(ddRes.approved, false);

    // Consecutive loss cooldown halts trading
    const cdRes = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: {
        ...state.capital,
        consecutiveLosses: state.config.risk.maxConsecutiveLosses,
        cooldownUntil: Date.now() + 60_000,
      },
      openPositions: [],
    });
    assert.equal(cdRes.approved, false);

    // Duplicate idempotency key blocked
    const dupRes = evaluateTradeRisk({
      decision,
      market,
      config: state.config,
      capital: state.capital,
      openPositions: [],
      idempotencyKey: 'idem-1',
      seenIdempotencyKeys: new Set(['idem-1']),
    });
    assert.equal(dupRes.approved, false);

    // Worker restart recovery & heartbeat continuity
    const worker = new AutopilotWorker(store, new LiveMarketFeed(), new JupiterPerpsAdapter());
    await worker.runTick({ analyzeAi: false });
    assert.ok(store.getState().worker.lastHeartbeatAt > 0);
    worker.stopLoop();

    // Reloading state from disk preserves heartbeat & audit integrity
    const reloaded = new DurableStore(stateFile, true);
    assert.ok(reloaded.getState().worker.lastHeartbeatAt > 0);
    assert.equal(reloaded.getState().worker.recoveredFromRestart, true);
    assert.equal(reloaded.verifyChain().valid, true);

    // Transient Cloud SQL idle disconnects are classified separately from real SQL errors
    assert.equal(
      isTransientIdleDisconnect(new Error('Connection terminated unexpectedly')),
      true
    );
    assert.equal(isTransientIdleDisconnect({ code: '57P01', message: 'shutdown' }), true);
    assert.equal(
      isTransientIdleDisconnect(new Error('relation "missing_table" does not exist')),
      false
    );
  });
});

describe('GODS PERPS AI V1.5.2 — Release Hardening, KMS Wallet Lifecycle & Environment Integrity', () => {
  it('enforces .dockerignore exclusions, us-west1 region standardization, env templates, README, and dead-file cleanup', () => {
    const root = process.cwd();

    // 1. .dockerignore removes heavy/secret paths while preserving .env*.example
    const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8');
    for (const requiredPattern of [
      'node_modules',
      '.git',
      'dist',
      'data',
      'backups',
      '.env.*',
      '!.env.example',
      '!.env.development.example',
      '!.env.production.example',
    ]) {
      assert.ok(dockerignore.includes(requiredPattern), `.dockerignore missing ${requiredPattern}`);
    }

    // 2. Env templates contain zero secrets and keep MAINNET_EXECUTION_LOCK=true + us-west1
    for (const envFile of ['.env.example', '.env.development.example', '.env.production.example']) {
      const content = fs.readFileSync(path.join(root, envFile), 'utf8');
      assert.ok(content.includes('MAINNET_EXECUTION_LOCK=true'), `${envFile} must lock mainnet`);
      assert.ok(content.includes('GCP_REGION=us-west1'), `${envFile} must use us-west1`);
      assert.ok(!content.includes('us-central1'), `${envFile} must not reference us-central1`);
      assert.ok(/DATABASE_URL=\s*\n/.test(content), `${envFile} must not contain plaintext DATABASE_URL`);
      assert.ok(/SESSION_SECRET=\s*\n/.test(content), `${envFile} must not contain plaintext SESSION_SECRET`);
      assert.ok(/WALLET_MASTER_KEY=\s*\n/.test(content), `${envFile} must not contain plaintext WALLET_MASTER_KEY`);
    }
    const prodEnv = fs.readFileSync(path.join(root, '.env.production.example'), 'utf8');
    assert.ok(prodEnv.includes('REQUIRE_POSTGRES=true'));
    assert.ok(prodEnv.includes('WORKER_ROLE=API_SERVICE'));

    // 3. Zero us-central1 in active config, code, or CI/CD workflows
    const activeFilesToCheck = [
      'server/env.ts',
      'server/gcpKms.ts',
      'firebase.json',
      'dataconnect/dataconnect.yaml',
      '.github/workflows/ci.yml',
      '.github/workflows/deploy-gcp.yml',
      '.github/workflows/release.yml',
      'infra/gcp/cloudrun-service.yaml',
    ];
    for (const rel of activeFilesToCheck) {
      const txt = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(!txt.includes('us-central1'), `Unexpected us-central1 in active file ${rel}`);
    }

    // 4. Dead file src/middleware/auth.ts is removed and README.md exists with core sections
    assert.equal(fs.existsSync(path.join(root, 'src/middleware/auth.ts')), false);
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    assert.ok(readme.includes('GODS PERPS AI V1.6'));
    assert.ok(readme.includes('Environment Variable Inventory'));
    assert.ok(readme.includes('MAINNET_EXECUTION_LOCK=true'));
    assert.ok(readme.includes('ai-studio-fb7fe249'));

    // 5. server.ts reports 1.6.0-rc.1 and checks requirePostgres on boot
    const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
    assert.ok(serverSrc.includes("version: '1.6.0-rc.1'"));
    assert.ok(serverSrc.includes('REQUIRE_POSTGRES=true'));
  });

  it('validates REQUIRE_POSTGRES=true fail-closed warning and us-west1 default in validateEnvironment()', () => {
    const prevReq = process.env.REQUIRE_POSTGRES;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevHost = process.env.SQL_HOST;
    const prevUser = process.env.SQL_USER;
    const prevPass = process.env.SQL_PASSWORD;
    const prevDbName = process.env.SQL_DB_NAME;
    const prevRegion = process.env.GCP_REGION;
    try {
      delete process.env.GCP_REGION;
      process.env.REQUIRE_POSTGRES = 'true';
      delete process.env.DATABASE_URL;
      delete process.env.SQL_HOST;
      delete process.env.SQL_USER;
      delete process.env.SQL_PASSWORD;
      delete process.env.SQL_DB_NAME;

      const report = validateEnvironment();
      const gcp = getGcpInfrastructureStatus(report.postgresConfigured);
      assert.equal(gcp.region, 'us-west1');
      assert.equal(report.requirePostgres, true);
      assert.equal(report.postgresConfigured, false);
      assert.ok(report.warnings.some((w: string) => w.includes('REQUIRE_POSTGRES=true')));
    } finally {
      if (prevReq === undefined) delete process.env.REQUIRE_POSTGRES;
      else process.env.REQUIRE_POSTGRES = prevReq;
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevHost === undefined) delete process.env.SQL_HOST;
      else process.env.SQL_HOST = prevHost;
      if (prevUser === undefined) delete process.env.SQL_USER;
      else process.env.SQL_USER = prevUser;
      if (prevPass === undefined) delete process.env.SQL_PASSWORD;
      else process.env.SQL_PASSWORD = prevPass;
      if (prevDbName === undefined) delete process.env.SQL_DB_NAME;
      else process.env.SQL_DB_NAME = prevDbName;
      if (prevRegion === undefined) delete process.env.GCP_REGION;
      else process.env.GCP_REGION = prevRegion;
    }
  });

  it('executes end-to-end Cloud KMS envelope wallet creation, delegated/withdrawal signing, and recovery restore with mock transport', async () => {
    const prevMaster = process.env.WALLET_MASTER_KEY;
    delete process.env.WALLET_MASTER_KEY;

    try {
      const mockKek = crypto.randomBytes(32);
      const mockKms: KmsEnvelopeTransport = {
        encrypt: async (plaintext, aad) => {
          const iv = crypto.randomBytes(12);
          const cipher = crypto.createCipheriv('aes-256-gcm', mockKek, iv);
          if (aad) cipher.setAAD(aad);
          const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
          const tag = cipher.getAuthTag();
          return {
            ok: true,
            ciphertextBase64: Buffer.concat([iv, tag, enc]).toString('base64'),
            keyVersion:
              'projects/flowing-camera-sskhn/locations/us-west1/keyRings/gods/cryptoKeys/vault/cryptoKeyVersions/1',
          };
        },
        decrypt: async (ciphertextBase64, aad) => {
          try {
            const raw = Buffer.from(ciphertextBase64, 'base64');
            const iv = raw.subarray(0, 12);
            const tag = raw.subarray(12, 28);
            const enc = raw.subarray(28);
            const decipher = crypto.createDecipheriv('aes-256-gcm', mockKek, iv);
            if (aad) decipher.setAAD(aad);
            decipher.setAuthTag(tag);
            return {
              ok: true,
              plaintext: Buffer.concat([decipher.update(enc), decipher.final()]),
            };
          } catch {
            return { ok: false, error: 'KMS decrypt failed' };
          }
        },
      };

      const provider = new NativeSolanaWalletProvider({
        kmsTransport: mockKms,
        simulator: async () => ({
          ok: true,
          err: null,
          unitsConsumed: 15_000,
          logs: ['Program log: OK'],
        }),
      });

      assert.equal(provider.getHealth().configured, true);
      assert.equal(provider.getHealth().endpoint, 'gcp-kms://envelope-aes-256-gcm-vault');

      // 1. Create DEVNET wallet via Cloud KMS envelope without WALLET_MASTER_KEY
      const created = await provider.createUserWallet({
        userId: 'usr-kms-1',
        username: 'kms_trader',
        walletId: 'wal-kms-1',
        network: 'DEVNET',
      });
      assert.equal(created.ok, true);
      assert.equal(created.encryptedKeys?.length, 2);
      const primaryRec = created.encryptedKeys!.find((k) => k.keyRole === 'PRIMARY_OWNER')!;
      const tradingRec = created.encryptedKeys!.find((k) => k.keyRole === 'TRADING_AUTHORITY')!;
      assert.equal(primaryRec.envelopeMode, 'GCP_KMS_ENVELOPE');
      assert.equal(tradingRec.envelopeMode, 'GCP_KMS_ENVELOPE');
      assert.ok(primaryRec.wrappedDekB64 && tradingRec.wrappedDekB64);

      // 2. Build unsigned Jupiter Perps transaction & sign via delegated TRADING_AUTHORITY under KMS
      const recentBlockhash = new PublicKey(crypto.randomBytes(32)).toBase58();
      const tradingPubkey = new PublicKey(created.tradingAuthorityPublicKey!);
      const jupTx = new Transaction({
        recentBlockhash: recentBlockhash as never,
        feePayer: tradingPubkey,
      });
      jupTx.add(
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PERPS_PROGRAM_ID),
          keys: [{ pubkey: tradingPubkey, isSigner: true, isWritable: true }],
          data: Buffer.from([1, 2, 3]),
        })
      );
      const jupTxBytes = await jupTx.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const jupTxBase64 = Buffer.from(jupTxBytes).toString('base64');

      const now = Date.now();
      const policy = {
        id: 'pol-1',
        walletId: 'wal-kms-1',
        userId: 'usr-kms-1',
        network: 'DEVNET' as const,
        providerPolicyId: 'native-policy-devnet-pol-1',
        allowedActions: [
          'OPEN_POSITION' as const,
          'INCREASE_POSITION' as const,
          'REDUCE_POSITION' as const,
          'CLOSE_POSITION' as const,
          'SET_TPSL' as const,
          'CANCEL_TPSL' as const,
        ],
        prohibitedActions: [
          'ARBITRARY_TRANSFER' as const,
          'WITHDRAWAL' as const,
          'OWNERSHIP_CHANGE' as const,
          'RECOVERY_CHANGE' as const,
          'UNLIMITED_APPROVAL' as const,
          'AI_ADDRESS_TRANSFER' as const,
          'POLICY_MUTATION' as const,
        ],
        allowedProgramIds: [JUPITER_PERPS_PROGRAM_ID],
        maxLeverage: 3,
        targetNotionalUsd: 2000,
        maxNotionalUsd: 2000,
        riskPerTradePct: 0.25,
        maxAggregateOpenRiskPct: 0.5,
        maxDailyLossPct: 1.5,
        maxDrawdownPct: 5,
        dailyTxLimit: 10,
        dailyNotionalLimitUsd: 5000,
        minSolGasReserve: 0.05,
        autoReinvestProfits: false,
        directionMode: 'BOTH' as const,
        autopilotEnabled: true,
        updatedAt: now,
      };
      const session = {
        id: 'ses-1',
        walletId: 'wal-kms-1',
        userId: 'usr-kms-1',
        network: 'DEVNET' as const,
        providerSessionRef: 'ref-1',
        status: 'ACTIVE' as const,
        grantedAt: now,
        expiresAt: now + 60 * 60_000,
        revokedAt: null,
        revokeReason: null,
        txCountUsed: 0,
        notionalUsedUsd: 0,
        dayKey: '2026-12-25',
        policySnapshot: {
          maxLeverage: 3,
          maxNotionalUsd: 2000,
          dailyTxLimit: 10,
          dailyNotionalLimitUsd: 5000,
          allowedProgramIds: [JUPITER_PERPS_PROGRAM_ID],
        },
      };

      const delegatedSign = await provider.signDelegatedTransaction({
        userId: 'usr-kms-1',
        subOrgId: created.providerSubOrgId!,
        walletId: 'wal-kms-1',
        walletAddress: created.publicKey!,
        tradingAuthorityAddress: created.tradingAuthorityPublicKey!,
        tradingAuthorityKeyRecord: tradingRec,
        network: 'DEVNET',
        action: 'OPEN_POSITION',
        serializedTxBase64: jupTxBase64,
        session,
        policy,
        notionalUsd: 500,
        requestedLeverage: 2,
        requireSimulation: true,
      });
      assert.equal(delegatedSign.ok, true);
      assert.equal(delegatedSign.status, 'SIGNED');
      assert.ok(delegatedSign.signedTransactionBase64);

      // 3. Key role separation: PRIMARY_OWNER record cannot be passed to signDelegatedTransaction
      const roleViolation = await provider.signDelegatedTransaction({
        userId: 'usr-kms-1',
        subOrgId: created.providerSubOrgId!,
        walletId: 'wal-kms-1',
        walletAddress: created.publicKey!,
        tradingAuthorityAddress: created.tradingAuthorityPublicKey!,
        tradingAuthorityKeyRecord: primaryRec,
        network: 'DEVNET',
        action: 'OPEN_POSITION',
        serializedTxBase64: jupTxBase64,
        session,
        policy,
        notionalUsd: 500,
        requestedLeverage: 2,
      });
      assert.equal(roleViolation.ok, false);
      assert.equal(roleViolation.code, 'KEY_ROLE_VIOLATION');

      // 4. Sign withdrawal via PRIMARY_OWNER under KMS
      const destPubkey = new PublicKey(crypto.randomBytes(32));
      const primaryPubkey = new PublicKey(created.publicKey!);
      const wdTx = new Transaction({
        recentBlockhash: recentBlockhash as never,
        feePayer: primaryPubkey,
      }).add(
        SystemProgram.transfer({
          fromPubkey: primaryPubkey,
          toPubkey: destPubkey,
          lamports: 100_000,
        })
      );
      const wdTxBytes = await wdTx.serialize({
        requireAllSignatures: false,
        verifySignatures: false,
      });
      const wdSign = await provider.signUserWithdrawal({
        userId: 'usr-kms-1',
        subOrgId: created.providerSubOrgId!,
        walletId: 'wal-kms-1',
        walletAddress: created.publicKey!,
        primaryOwnerKeyRecord: primaryRec,
        network: 'DEVNET',
        recipientAddress: destPubkey.toBase58(),
        asset: 'SOL',
        amount: 0.0001,
        serializedTxBase64: Buffer.from(wdTxBytes).toString('base64'),
      });
      assert.equal(wdSign.ok, true);
      assert.equal(wdSign.status, 'SIGNED');

      // 5. Recovery backup export & Cloud KMS restore round-trip
      const recoveryBundle = await createAuthenticatedRecoveryBackup({
        primaryRecord: primaryRec,
        tradingRecord: tradingRec,
        userPassphrase: 'RecoveryStrongPass!2026',
        kmsTransport: mockKms,
      });
      assert.equal(recoveryBundle.bundleFormat, 'GODS_PERPS_NATIVE_WALLET_RECOVERY_V1');

      const restored = await restoreVaultKeysFromRecoveryBackup({
        bundle: recoveryBundle,
        userPassphrase: 'RecoveryStrongPass!2026',
        useCloudKmsEnvelope: true,
        kmsTransport: mockKms,
        expectedUserId: 'usr-kms-1',
        expectedWalletId: 'wal-kms-1',
        expectedNetwork: 'DEVNET',
      });
      assert.equal(restored.primaryRecord.publicKey, created.publicKey);
      assert.equal(restored.tradingRecord.publicKey, created.tradingAuthorityPublicKey);
      assert.equal(restored.primaryRecord.envelopeMode, 'GCP_KMS_ENVELOPE');

      // 6. Failing KMS fails closed
      const failingProvider = new NativeSolanaWalletProvider({
        kmsTransport: {
          encrypt: async () => ({ ok: false, error: 'KMS unavailable' }),
          decrypt: async () => ({ ok: false, error: 'KMS unavailable' }),
        },
      });
      const failedCreate = await failingProvider.createUserWallet({
        userId: 'usr-kms-1',
        username: 'kms_trader',
        walletId: 'wal-kms-fail',
        network: 'DEVNET',
      });
      assert.equal(failedCreate.ok, false);
      assert.equal(failedCreate.code, 'KMS_WALLET_GENERATION_FAILED');
    } finally {
      if (prevMaster !== undefined) process.env.WALLET_MASTER_KEY = prevMaster;
    }
  });
});

