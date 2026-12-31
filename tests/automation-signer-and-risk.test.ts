import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AddressLookupTableAccount,
  Blockhash,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { AuthService } from '../server/auth.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { LiveMarketFeed } from '../server/market.ts';
import {
  computeDailyDrawdownMetrics,
  computeRiskTelemetry,
  evaluateLiveCapitalProtection,
  evaluateTradeRisk,
} from '../server/risk.ts';
import {
  AutomationSignerPolicyGuard,
  validateAutomationTransactionInstructions,
} from '../server/signer.ts';
import { DurableStore, getTodayUtcKey } from '../server/store.ts';
import {
  AIDecision,
  AutopilotConfig,
  CapitalState,
  JUPITER_PERPS_PROGRAM_ID,
  MarketSnapshot,
} from '../server/types.ts';
import { NativeSolanaWalletProvider } from '../server/walletProvider.ts';
import { SmartWalletService } from '../server/walletService.ts';
import { AutopilotWorker } from '../server/worker.ts';

const RECENT_BLOCKHASH = '11111111111111111111111111111111' as Blockhash;
const JUP_PROG = new PublicKey(JUPITER_PERPS_PROGRAM_ID);
const SPL_TOKEN_PROG = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

async function buildLegacyTxBase64(payer: PublicKey, instructions: TransactionInstruction[]): Promise<string> {
  const tx = new Transaction();
  tx.feePayer = payer;
  tx.recentBlockhash = RECENT_BLOCKHASH;
  for (const ix of instructions) tx.add(ix);
  const bytes = await tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return Buffer.from(bytes).toString('base64');
}

function makeJupiterIx(payer: PublicKey, nonce = 1): TransactionInstruction {
  return new TransactionInstruction({
    programId: JUP_PROG,
    keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
    data: Buffer.from([0xaa, 0xbb, nonce & 0xff, 0x01]),
  });
}

function makeBaseState() {
  const store = new DurableStore('/tmp/gods-test-signer-risk-unused.json', false);
  const st = store.getState();
  return { store, config: structuredClone(st.config), capital: structuredClone(st.capital) };
}

function makeFreshMarket(price = 150): MarketSnapshot {
  const now = Date.now();
  return {
    asset: 'SOL',
    price,
    change24hPct: 1.2,
    high24h: price * 1.03,
    low24h: price * 0.97,
    volume24hUsd: 250_000_000,
    source: 'TEST_FIXTURE',
    fundingRateHourlyBps: 0.2,
    borrowRateHourlyBps: 0.2,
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
      longBorrowRatePercentPerHour: 0.002,
      shortBorrowRatePercentPerHour: 0.002,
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
      { timestamp: now - 60_000, open: price * 0.995, high: price * 1.002, low: price * 0.992, close: price, volume: 10_000 },
      { timestamp: now, open: price * 0.999, high: price * 1.004, low: price * 0.997, close: price, volume: 12_000 },
    ],
  };
}

function makeDecision(price = 150): AIDecision {
  return {
    id: `dec-${Date.now()}`,
    asset: 'SOL',
    timestamp: Date.now(),
    action: 'LONG',
    confidence: 88,
    engineSource: 'DETERMINISTIC_ONLY',
    aiModel: null,
    aiError: null,
    entryPrice: price,
    entryConditions: 'Test fixture',
    stopLossPrice: price * 0.98,
    takeProfitPrice: price * 1.04,
    recommendedLeverage: 2,
    expectedFeeUsd: 0.6,
    expectedFeeBps: 6,
    estimatedLiquidationPrice: null,
    maxPermittedPositionUsd: 10_000,
    reason: 'Test signal',
    riskApproved: true,
    riskRejectionReasons: [],
    deterministicScore: 72,
  };
}

describe('Backend Secure Automation Signer Policy Engine', () => {
  it('blocks v0 Address Lookup Tables, smuggled SystemProgram SOL transfers, and SPL Token SetAuthority/Approve', async () => {
    const payer = (await Keypair.generate()).publicKey;
    const attacker = (await Keypair.generate()).publicKey;

    // 1. Smuggled SystemProgram.transfer alongside Jupiter Perps
    const solDrainTx = await buildLegacyTxBase64(payer, [
      makeJupiterIx(payer, 1),
      SystemProgram.transfer({ fromPubkey: payer, toPubkey: attacker, lamports: 1_000_000 }),
    ]);
    const drainAudit = validateAutomationTransactionInstructions(solDrainTx);
    assert.equal(drainAudit.valid, false);
    assert.equal(drainAudit.code, 'PROHIBITED_SYSTEM_INSTRUCTION');

    // 2. Smuggled SPL Token SetAuthority (opcode 6) alongside Jupiter Perps
    const splSetAuthTx = await buildLegacyTxBase64(payer, [
      makeJupiterIx(payer, 2),
      new TransactionInstruction({
        programId: SPL_TOKEN_PROG,
        keys: [{ pubkey: payer, isSigner: true, isWritable: true }],
        data: Buffer.from([6, 0, 1, ...attacker.toBytes()]),
      }),
    ]);
    const splAudit = validateAutomationTransactionInstructions(splSetAuthTx);
    assert.equal(splAudit.valid, false);
    assert.equal(splAudit.code, 'PROHIBITED_TOKEN_AUTHORITY_INSTRUCTION');

    // 3. v0 transaction with Address Lookup Table (ALT) -> blocked fail-closed
    const altAccount = new AddressLookupTableAccount({
      key: (await Keypair.generate()).publicKey,
      state: {
        deactivationSlot: BigInt('18446744073709551615'),
        lastExtendedSlot: 100n,
        lastExtendedSlotStartIndex: 0,
        authority: payer,
        addresses: [attacker, JUP_PROG],
      },
    });
    const v0Msg = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: RECENT_BLOCKHASH,
      instructions: [
        new TransactionInstruction({
          programId: JUP_PROG,
          keys: [{ pubkey: attacker, isSigner: false, isWritable: true }],
          data: Buffer.from([1, 2, 3, 4]),
        }),
      ],
    }).compileToV0Message([altAccount]);
    const v0TxBase64 = Buffer.from(new VersionedTransaction(v0Msg).serialize()).toString('base64');
    const altAudit = validateAutomationTransactionInstructions(v0TxBase64);
    assert.equal(altAudit.valid, false);
    assert.equal(altAudit.code, 'ALT_LOOKUP_BLOCKED');

    // 4. Clean Jupiter Perps transaction passes instruction audit
    const cleanTx = await buildLegacyTxBase64(payer, [makeJupiterIx(payer, 3)]);
    const cleanAudit = validateAutomationTransactionInstructions(cleanTx);
    assert.equal(cleanAudit.valid, true);
    assert.equal(cleanAudit.code, 'INSTRUCTIONS_VERIFIED');
  });

  it('enforces global kill switch, signer revocation, daily drawdown, cooldown, MAINNET lock, and SHA-256 replay protection', async () => {
    const payer = (await Keypair.generate()).publicKey;
    const tx1 = await buildLegacyTxBase64(payer, [makeJupiterIx(payer, 10)]);
    const tx2 = await buildLegacyTxBase64(payer, [makeJupiterIx(payer, 11)]);
    const guard = new AutomationSignerPolicyGuard();
    const { config, capital } = makeBaseState();

    // 1. Valid DEVNET open passes and records digest
    const ok = guard.evaluate(
      {
        network: 'DEVNET',
        action: 'OPEN_POSITION',
        serializedTxBase64: tx1,
        notionalUsd: 1_000,
        requestedLeverage: 2,
        config,
        capital,
        idempotencyKey: 'idem-1',
      },
      { recordOnApproval: true }
    );
    assert.equal(ok.allowed, true);
    assert.ok(ok.txDigest);

    // 2. Replaying exact same tx is blocked
    const replay = guard.evaluate({
      network: 'DEVNET',
      action: 'OPEN_POSITION',
      serializedTxBase64: tx1,
      notionalUsd: 1_000,
      requestedLeverage: 2,
      config,
      capital,
      idempotencyKey: 'idem-2',
    });
    assert.equal(replay.allowed, false);
    assert.equal(replay.code, 'REPLAY_TRANSACTION_BLOCKED');

    // 3. Reusing idempotency key on new tx is blocked
    const dupIdem = guard.evaluate({
      network: 'DEVNET',
      action: 'OPEN_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 1_000,
      requestedLeverage: 2,
      config,
      capital,
      idempotencyKey: 'idem-1',
    });
    assert.equal(dupIdem.allowed, false);
    assert.equal(dupIdem.code, 'DUPLICATE_IDEMPOTENCY_KEY');

    // 4. MAINNET respects MAINNET_EXECUTION_LOCK=true when locked and passes policy when enabled
    const prevLock = process.env.MAINNET_EXECUTION_LOCK;
    try {
      process.env.MAINNET_EXECUTION_LOCK = 'true';
      const mainnetLocked = guard.evaluate({
        network: 'MAINNET',
        action: 'OPEN_POSITION',
        serializedTxBase64: tx2,
        notionalUsd: 500,
        requestedLeverage: 2,
        config,
        capital,
      });
      assert.equal(mainnetLocked.allowed, false);
      assert.equal(mainnetLocked.code, 'MAINNET_EXECUTION_LOCKED');

      delete process.env.MAINNET_EXECUTION_LOCK;
      const mainnetEnabled = guard.evaluate({
        network: 'MAINNET',
        action: 'OPEN_POSITION',
        serializedTxBase64: tx2,
        notionalUsd: 500,
        requestedLeverage: 2,
        config,
        capital,
      });
      assert.equal(mainnetEnabled.allowed, true);
      assert.equal(mainnetEnabled.code, 'SIGNING_POLICY_APPROVED');
    } finally {
      if (prevLock === undefined) delete process.env.MAINNET_EXECUTION_LOCK;
      else process.env.MAINNET_EXECUTION_LOCK = prevLock;
    }

    // 5. Global Kill Switch blocks OPEN_POSITION, permits emergency reduce-only CLOSE_POSITION
    const ksConfig: AutopilotConfig = { ...config, killSwitchActive: true, killSwitchReason: 'Emergency test' };
    const ksOpen = guard.evaluate({
      network: 'DEVNET',
      action: 'OPEN_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config: ksConfig,
      capital,
      allowEmergencyReduceOnly: true,
    });
    assert.equal(ksOpen.allowed, false);
    assert.equal(ksOpen.code, 'GLOBAL_KILL_SWITCH_ACTIVE');

    const ksClose = guard.evaluate({
      network: 'DEVNET',
      action: 'CLOSE_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config: ksConfig,
      capital,
      allowEmergencyReduceOnly: true,
    });
    assert.equal(ksClose.allowed, true);

    // 6. Signer Revocation blocks even emergency CLOSE_POSITION
    const revokedConfig: AutopilotConfig = { ...ksConfig, signerRevoked: true };
    const revokedClose = guard.evaluate({
      network: 'DEVNET',
      action: 'CLOSE_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config: revokedConfig,
      capital,
      allowEmergencyReduceOnly: true,
    });
    assert.equal(revokedClose.allowed, false);
    assert.equal(revokedClose.code, 'SIGNER_REVOKED');

    // 7. Intraday daily drawdown breach blocks OPEN_POSITION, permits CLOSE_POSITION
    const ddCapital: CapitalState = {
      ...capital,
      dayStartEquityUsd: 10_000,
      realizedProfitTodayUsd: -50,
      unrealizedPnlUsd: -110, // total -160 = 1.60% >= 1.50% maxDailyLossPct
    };
    const ddOpen = guard.evaluate({
      network: 'DEVNET',
      action: 'OPEN_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config,
      capital: ddCapital,
    });
    assert.equal(ddOpen.allowed, false);
    assert.equal(ddOpen.code, 'MAX_DAILY_DRAWDOWN_REACHED');

    const ddClose = guard.evaluate({
      network: 'DEVNET',
      action: 'CLOSE_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config,
      capital: ddCapital,
    });
    assert.equal(ddClose.allowed, true);

    // 8. Consecutive loss cooldown blocks OPEN_POSITION
    const cdCapital: CapitalState = {
      ...capital,
      cooldownUntil: Date.now() + 10 * 60_000,
    };
    const cdOpen = guard.evaluate({
      network: 'DEVNET',
      action: 'OPEN_POSITION',
      serializedTxBase64: tx2,
      notionalUsd: 500,
      requestedLeverage: 2,
      config,
      capital: cdCapital,
    });
    assert.equal(cdOpen.allowed, false);
    assert.equal(cdOpen.code, 'LOSS_COOLDOWN_ACTIVE');
  });
});

describe('Deterministic Capital Protection Risk Engine (Intraday Daily Drawdown & Auto Kill Switch)', () => {
  it('enforces intraday mark-to-market daily drawdown even when realized loss alone is below limit', () => {
    const { config, capital } = makeBaseState();
    capital.dayStartEquityUsd = 10_000;
    capital.realizedProfitTodayUsd = -60; // 0.60% realized (< 1.50%)
    capital.unrealizedPnlUsd = -100; // combined intraday drawdown = 1.60% >= 1.50%

    const metrics = computeDailyDrawdownMetrics(capital);
    assert.equal(metrics.dailyRealizedLossPct, 0.6);
    assert.equal(metrics.dailyDrawdownPct, 1.6);

    const evalRes = evaluateTradeRisk({
      decision: makeDecision(150),
      market: makeFreshMarket(150),
      config,
      capital,
      openPositions: [],
    });
    assert.equal(evalRes.approved, false);
    assert.ok(
      evalRes.reasons.some((r) => r.includes('Max daily drawdown reached')),
      `expected daily drawdown rejection, got: ${evalRes.reasons.join('; ')}`
    );

    const telemetry = computeRiskTelemetry({
      config,
      capital,
      worker: { rpcHealthy: true, rpcCircuitOpen: false, rpcConsecutiveFailures: 0, rpcIdentityVerified: true, rpcError: null },
      dailyTxCount: 1,
      activeNetwork: 'PAPER',
    });
    assert.equal(telemetry.dailyDrawdownBreached, true);
    assert.equal(telemetry.dailyLossBreached, true);
    assert.equal(telemetry.dailyDrawdownPct, 1.6);
    assert.equal(telemetry.anyRiskBrakeActive, true);

    const liveProt = evaluateLiveCapitalProtection({
      config,
      capital,
      hasOpenPositions: true,
    });
    assert.equal(liveProt.shouldTriggerKillSwitch, true);
    assert.equal(liveProt.breachType, 'MAX_DAILY_DRAWDOWN');
  });

  it('automatically triggers global emergency kill switch in AutopilotWorker when open exposure breaches max daily drawdown', async () => {
    const store = new DurableStore('/tmp/gods-test-worker-dd-unused.json', false);
    const market = new LiveMarketFeed();
    const jupiter = new JupiterPerpsAdapter();
    const worker = new AutopilotWorker(store, market, jupiter, 30_000);

    // Seed an open SOL LONG position whose stop-loss is very wide so mark-to-market loss crosses 1.5% daily drawdown first
    store.mutate((s) => {
      s.config.status = 'RUNNING';
      s.capital.dayStartEquityUsd = 10_000;
      s.capital.availableCollateralUsd = 8_000;
      s.capital.lockedCollateralUsd = 2_000;
      s.capital.realizedProfitDayKey = getTodayUtcKey();
      s.capital.realizedProfitTodayUsd = 0;
      s.positions = [
        {
          id: 'pos-dd-auto',
          idempotencyKey: 'idem-dd-auto',
          mode: 'PAPER',
          asset: 'SOL',
          side: 'LONG',
          status: 'OPEN',
          entryPrice: 150,
          markPrice: 150,
          sizeUsd: 4_000,
          collateralUsd: 2_000,
          leverage: 2,
          liquidationPrice: 80,
          stopLossPrice: 120,
          takeProfitPrice: 200,
          openFeeUsd: 2.4,
          accumulatedBorrowFeeUsd: 0,
          unrealizedPnlUsd: 0,
          realizedPnlUsd: null,
          openedAt: Date.now() - 60_000,
          closedAt: null,
          closeReason: null,
          openTxSignature: null,
          closeTxSignature: null,
          onChainVerified: false,
          positionPda: 'pda-test',
          lifecycleState: 'POSITION_MONITORING',
          decisionId: 'dec-dd',
        },
      ];
    });

    // Inject mark price drop from $150 -> $142 (-5.33% on $4,000 notional = -$213.33 = 2.13% daily drawdown > 1.50%)
    const dropSnap = makeFreshMarket(142);
    (market as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots.set('SOL', dropSnap);

    await worker.evaluateOpenPositionsNow();

    const after = store.getState();
    assert.equal(after.config.killSwitchActive, true, 'expected auto kill switch to activate');
    assert.equal(after.config.status, 'STOPPED');
    assert.ok(after.config.killSwitchReason?.includes('daily drawdown'));
    assert.equal(
      after.positions.filter((p) => p.status !== 'CLOSED').length,
      0,
      'expected open position to be emergency closed'
    );
  });

  it('propagates Global Kill Switch into SmartWalletService.authorizeAndSignDelegatedTrade and enforces 401 on POST /api/signer/evaluate', async () => {
    const store = new DurableStore('/tmp/gods-test-wallet-ks-unused.json', false);
    const auth = new AuthService(store);
    const masterKey = Buffer.alloc(32, 0x42).toString('hex');
    const provider = new NativeSolanaWalletProvider({ masterKeyOverride: masterKey });
    const walletSvc = new SmartWalletService({
      store,
      provider,
      auth,
      priceLookup: () => 150,
    });

    const actor = {
      id: 'usr-1',
      username: 'owner',
      email: 'gxqstudio@gmail.com',
      role: 'OWNER' as const,
      createdAt: Date.now(),
      lastLoginAt: null,
      active: true,
      source: 'DB_CLAIMED' as const,
      emailVerified: true,
      disabled: false,
    };

    const created = await walletSvc.createWalletForUser(actor, 'PAPER');
    assert.equal(created.ok, true);
    const wallet = created.wallet!;
    walletSvc.updateCapitalAllocation(actor, { network: 'PAPER', allocatedTradingCapitalUsd: 2_000 });
    walletSvc.createDelegatedSession(actor, { network: 'PAPER', ttlMinutes: 240 });

    const txBase64 = await buildLegacyTxBase64(new PublicKey(wallet.tradingAuthorityPublicKey), [
      makeJupiterIx(new PublicKey(wallet.tradingAuthorityPublicKey), 77),
    ]);

    // Engage Global Kill Switch -> delegated OPEN_POSITION must be rejected with 403 GLOBAL_KILL_SWITCH_ACTIVE
    store.mutate((s) => {
      s.config.killSwitchActive = true;
      s.config.killSwitchReason = 'Global emergency stop';
    });

    const blocked = await walletSvc.authorizeAndSignDelegatedTrade(actor, {
      walletId: wallet.id,
      network: 'PAPER',
      asset: 'SOL',
      side: 'LONG',
      action: 'OPEN_POSITION',
      notionalUsd: 500,
      collateralUsd: 250,
      requestedLeverage: 2,
      serializedTxBase64: txBase64,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.code, 'GLOBAL_KILL_SWITCH_ACTIVE');

    // Verify POST /api/signer/evaluate enforces 401 when unauthenticated
    const { createServerRuntime } = await import('../server.ts');
    const runtime = await createServerRuntime({
      persistEnabled: false,
      skipVite: true,
      skipPostgres: true,
      skipLoops: true,
      port: 0,
    });
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = runtime.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/signer/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.stop();
    }
  });
});
