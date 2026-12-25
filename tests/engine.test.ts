import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  AlertWebhookService,
  validateDiscordWebhookUrl,
  validateTelegramCredentials,
} from '../server/alerts.ts';
import { AuthService, hasMinRole, securityHeaders, verifySessionToken } from '../server/auth.ts';
import { simulateBacktestFromCandles } from '../server/backtest.ts';
import { MIGRATION_FILES, PostgresRepository } from '../server/db.ts';
import {
  DEFAULT_JUPITER_PERPS_API_ORIGIN,
  DEFAULT_SOLANA_DEVNET_RPC_URL,
  DEFAULT_SOLANA_MAINNET_RPC_URL,
  parseSqlPort,
  parseSqlSsl,
  resolveJupiterPerpsApiBase,
  resolveNetworkRpcUrl,
  SOLANA_GENESIS_HASHES,
  validateEnvironment,
} from '../server/env.ts';
import { deriveCustodyPda, derivePositionPda, JupiterPerpsAdapter } from '../server/jupiter.ts';
import { computeIndicators, LiveMarketFeed } from '../server/market.ts';
import { NetworkController } from '../server/network.ts';
import {
  calculateLiquidationPrice,
  evaluateTradeRisk,
  getMaxLeverageForSize,
} from '../server/risk.ts';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import {
  assertCanSignMainnet,
  decodeSerializedTransactionPrograms,
  DEFAULT_DAILY_TX_LIMIT,
  getKmsSignerAdapter,
  signWithKmsBoundary,
  validateTransactionProgramAllowlist,
  verifyWalletIdentity,
} from '../server/signer.ts';
import { generateHybridDecision } from '../server/aiEngine.ts';
import {
  evaluateWalletHistory,
  isClosedPositionRecord,
  JupiterSmartMoneyProvider,
  RawJupiterPositionRecord,
} from '../server/smartMoney.ts';
import {
  createDefaultState,
  DurableStore,
  redactSecrets,
  sanitizeRiskConfigFromDb,
  V1_RISK_DEFAULTS,
  verifyAuditChain,
} from '../server/store.ts';
import {
  Candle,
  JUPITER_CUSTODY_INFO,
  JUPITER_PERPS_PROGRAM_ID,
  MarketSnapshot,
  MAX_LEVERAGE,
} from '../server/types.ts';
import { AutopilotWorker } from '../server/worker.ts';

function makeCandles(count = 220, startPrice = 150, trend = 0.2): Candle[] {
  const now = Date.now();
  const candles: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const delta = trend + Math.sin(i / 5) * 0.6;
    const open = price;
    const close = Math.max(1, open + delta);
    const high = Math.max(open, close) + 0.5;
    const low = Math.min(open, close) - 0.5;
    candles.push({
      timestamp: now - (count - i) * 900_000,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 7) * 120,
    });
    price = close;
  }
  return candles;
}

function makeFreshMarket(price = 180, overrides: Partial<MarketSnapshot> = {}): MarketSnapshot {
  const candles = makeCandles(220, price - 20, 0.09);
  const asset = overrides.asset ?? 'SOL';
  return {
    asset,
    price,
    change24hPct: 2.1,
    high24h: price * 1.03,
    low24h: price * 0.97,
    volume24hUsd: 250_000_000,
    source: 'Test Feed',
    fundingRateHourlyBps: 0.4,
    borrowRateHourlyBps: 0.4,
    liquidityTier: 'DEEP',
    estimatedSlippageBps: 8,
    timestamp: Date.now(),
    stale: false,
    error: null,
    indicators: computeIndicators(candles),
    candles,
    rateSource: 'JUPITER_POOL_INFO',
    slippageVerified: true,
    poolInfo: {
      mint: JUPITER_CUSTODY_INFO[asset].mint,
      longAvailableLiquidityUsd: 2_500_000,
      shortAvailableLiquidityUsd: 2_500_000,
      longBorrowRatePercentPerHour: 0.004,
      shortBorrowRatePercentPerHour: 0.003,
      longUtilizationPercent: 42,
      shortUtilizationPercent: 28,
      openFeePercent: 0.06,
      maxRequestExecutionSec: 45,
      maxPriceImpactFeePercent: 0.94,
      fetchedAt: Date.now(),
    },
    ...overrides,
  };
}

describe('GODS PERPS AI — Technical Indicators', () => {
  it('computes EMA 9/21/50/200, RSI, MACD, and ATR accurately', () => {
    const candles = makeCandles(220, 100, 0.25);
    const ind = computeIndicators(candles);
    assert.ok(ind.ema9 !== null && ind.ema21 !== null && ind.ema50 !== null && ind.ema200 !== null);
    assert.ok(ind.ema9 > ind.ema21 && ind.ema21 > ind.ema50, 'Uptrend should order EMA9 > EMA21 > EMA50');
    assert.ok(ind.rsi14 !== null && ind.rsi14 > 0 && ind.rsi14 <= 100);
    assert.ok(ind.atr14 !== null && ind.atr14 > 0);
    assert.equal(ind.trendBias, 'BULLISH');
  });
});

describe('GODS PERPS AI — Deterministic Risk Engine', () => {
  it('blocks trades when kill switch or signer revocation is active', () => {
    const state = createDefaultState();
    state.config.killSwitchActive = true;
    state.config.killSwitchReason = 'Test halt';
    const res = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 90,
        recommendedLeverage: 3,
        stopLossPrice: 175,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(res.approved, false);
    assert.ok(res.reasons.some((r) => r.includes('kill switch')));
  });

  it('blocks X250 and >5x leverage unconditionally even if experimentalX250Enabled is forced true', () => {
    const state = createDefaultState();
    const resBlocked = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 88,
        recommendedLeverage: 250,
        stopLossPrice: 179.4,
        takeProfitPrice: 185,
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      requestedLeverage: 250,
    });
    assert.equal(resBlocked.approved, false);
    assert.ok(resBlocked.reasons.some((r) => r.includes('universal GODS maximum leverage is 5x')));

    // Even if someone forces experimentalX250Enabled = true and maxLeverageCap = 250, V1.0 hard ceiling blocks >5x
    state.config.risk.experimentalX250Enabled = true;
    state.config.risk.maxLeverageCap = 250;
    const stillBlocked = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 88,
        recommendedLeverage: 200,
        stopLossPrice: 179.4,
        takeProfitPrice: 184,
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      requestedCollateralUsd: 100,
      requestedLeverage: 200,
    });
    assert.equal(stillBlocked.approved, false);
    assert.ok(stillBlocked.reasons.some((r) => r.includes('universal GODS maximum leverage is 5x')));

    // Valid 5x trade within 0.25% stop-loss risk budget and >=15% liquidation distance passes
    state.config.risk.experimentalX250Enabled = false;
    state.config.risk.maxLeverageCap = 5;
    const resAllowed = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 88,
        recommendedLeverage: 5,
        stopLossPrice: 176.4,
        takeProfitPrice: 188,
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      requestedLeverage: 5,
    });
    assert.equal(resAllowed.approved, true, resAllowed.reasons.join('; '));
    assert.equal(resAllowed.effectiveLeverage, 5);
    assert.ok((resAllowed.liquidationDistancePct ?? 0) >= 15);
    assert.equal(resAllowed.costSource, 'LIVE_JUPITER_POOL');
    assert.equal(resAllowed.protocolMaxLeverageForSize, 250);
    assert.ok((resAllowed.netRewardToRisk ?? 0) > 0);
  });

  it('enforces V1.0 stop-loss-risk-first defaults and aggregate open-risk cap (0.50%)', () => {
    const state = createDefaultState();
    assert.equal(state.config.risk.riskPerTradePct, 0.25);
    assert.equal(state.config.risk.maxAggregateOpenRiskPct, 0.5);
    assert.equal(state.config.risk.defaultLeverage, 2);
    assert.equal(state.config.risk.maxLeverageCap, 5);
    assert.equal(state.config.risk.experimentalX250Enabled, false);
    assert.equal(state.config.risk.maxAccountDrawdownPct, 5);
    assert.equal(state.config.risk.maxDailyLossPct, 1.5);
    assert.equal(state.config.risk.maxOpenPositions, 1);
    assert.equal(state.config.risk.maxConsecutiveLosses, 2);
    assert.equal(state.config.risk.minConfidenceScore, 75);
    assert.equal(state.config.risk.minLiquidationDistancePct, 15);
    assert.equal(state.config.risk.maxSlippageBps, 20);
    assert.equal(state.config.risk.reinvestRealizedProfitPct, 0);

    // Live Jupiter poolInfo sets honest costSource='LIVE_JUPITER_POOL'
    const liveEval = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 85,
        recommendedLeverage: 2,
        stopLossPrice: 176.4,
        takeProfitPrice: 188,
      },
      market: makeFreshMarket(180, {
        poolInfo: {
          mint: 'So11111111111111111111111111111111111111112',
          longAvailableLiquidityUsd: 500_000,
          shortAvailableLiquidityUsd: 500_000,
          longBorrowRatePercentPerHour: 0.004,
          shortBorrowRatePercentPerHour: 0.003,
          longUtilizationPercent: 45,
          shortUtilizationPercent: 30,
          openFeePercent: 0.06,
          maxRequestExecutionSec: 45,
          maxPriceImpactFeePercent: 0.94,
          fetchedAt: Date.now(),
        },
      }),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(liveEval.approved, true, liveEval.reasons.join('; '));
    assert.equal(liveEval.costSource, 'LIVE_JUPITER_POOL');
    assert.equal(liveEval.riskBudgetUsd, 25);
    assert.ok((liveEval.estimatedRoundTripCostUsd ?? 0) > 0);

    // Aggregate open-risk limit (0.50% = $50) blocks a second entry if existing open risk is ~$36
    state.config.risk.maxOpenPositions = 2;
    const aggBlocked = evaluateTradeRisk({
      decision: {
        asset: 'BTC',
        action: 'LONG',
        confidence: 85,
        recommendedLeverage: 2,
        stopLossPrice: 88_000,
        takeProfitPrice: 95_000,
      },
      market: makeFreshMarket(90_000, { asset: 'BTC' }),
      config: state.config,
      capital: state.capital,
      openPositions: [
        {
          id: 'open-agg-1',
          idempotencyKey: 'agg-1',
          mode: 'PAPER',
          asset: 'SOL',
          side: 'LONG',
          status: 'OPEN',
          entryPrice: 180,
          markPrice: 180,
          sizeUsd: 1_500,
          collateralUsd: 750,
          leverage: 2,
          liquidationPrice: 91,
          stopLossPrice: 176.4, // 2% stop = ~$30 + round trip cost (~$34)
          takeProfitPrice: 190,
          openFeeUsd: 0.9,
          accumulatedBorrowFeeUsd: 0,
          unrealizedPnlUsd: 0,
          realizedPnlUsd: null,
          openedAt: Date.now(),
          closedAt: null,
          closeReason: null,
          openTxSignature: null,
          closeTxSignature: null,
          onChainVerified: false,
          positionPda: 'pda-agg',
          lifecycleState: 'POSITION_MONITORING',
          decisionId: 'd-agg',
        },
      ],
    });
    assert.equal(aggBlocked.approved, false);
    assert.ok(aggBlocked.reasons.some((r) => r.includes('Aggregate open risk')));
  });

  it('enforces Jupiter market position-size risk tier leverage caps', () => {
    assert.equal(getMaxLeverageForSize('SOL', 10_000), 250);
    assert.equal(getMaxLeverageForSize('SOL', 50_000), 100);
    assert.equal(getMaxLeverageForSize('SOL', 250_000), 50);
    assert.equal(getMaxLeverageForSize('SOL', 1_000_000), 25);
    assert.equal(getMaxLeverageForSize('SOL', 5_000_000), 10);
  });

  it('blocks stale market prices, consecutive loss limit, daily loss limit, and duplicate idempotency keys', () => {
    const state = createDefaultState();
    const stale = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 85,
        recommendedLeverage: 3,
        stopLossPrice: 175,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180, { stale: true }),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(stale.approved, false);
    assert.ok(stale.reasons.some((r) => r.includes('stale')));

    state.capital.consecutiveLosses = 3;
    state.capital.realizedProfitTodayUsd = -600; // 6% > 5% cap
    const dup = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 85,
        recommendedLeverage: 3,
        stopLossPrice: 175,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      idempotencyKey: 'dup-1',
      seenIdempotencyKeys: new Set(['dup-1']),
    });
    assert.equal(dup.approved, false);
    assert.ok(dup.reasons.some((r) => r.includes('Duplicate')));
    assert.ok(dup.reasons.some((r) => r.includes('Consecutive loss')));
    assert.ok(dup.reasons.some((r) => r.includes('daily realized loss')));
  });

  it('applies anti-martingale sizing (reduces risk budget and collateral after a loss, never increases)', () => {
    const state = createDefaultState();
    const winSizing = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    state.capital.consecutiveLosses = 1;
    const afterOneLoss = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(winSizing.riskBudgetUsd, 25);
    assert.equal(afterOneLoss.riskBudgetUsd, 12.5);
    assert.ok(afterOneLoss.collateralUsd < winSizing.collateralUsd, 'Sizing must shrink after loss');
  });

  it('never compounds unrealized gains into permitted risk budget or collateral base', () => {
    const state = createDefaultState();
    state.capital.unrealizedPnlUsd = 50_000; // huge imaginary unrealized gain
    const res = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(res.riskBudgetUsd, 25, 'Risk budget must come strictly from $10,000 realized equity');
    assert.ok(res.collateralUsd <= 1000, `Expected conservative stop-loss-risk-first collateral from $10k realized, got ${res.collateralUsd}`);
  });
});

describe('GODS PERPS AI — Jupiter Adapter & Signer Lock', () => {
  it('derives deterministic Jupiter Perps custody & position PDAs and refuses mainnet execution', async () => {
    const solCustody = await deriveCustodyPda('SOL');
    const posPda = await derivePositionPda('11111111111111111111111111111111', 'SOL', 'LONG');
    assert.ok(solCustody.length > 30);
    assert.ok(posPda.length > 30);

    const adapter = new JupiterPerpsAdapter('');
    const quote = await adapter.buildQuote({
      market: makeFreshMarket(180),
      side: 'LONG',
      collateralUsd: 500,
      leverage: 5,
    });
    assert.equal(quote.protocolProgramId, JUPITER_PERPS_PROGRAM_ID);
    assert.equal(quote.sizeUsd, 2500);
    assert.ok(quote.openFeeUsd > 0);
    assert.ok(quote.estimatedLiquidationPrice < quote.entryPrice);

    const blocked = adapter.attemptMainnetOrder({ asset: 'SOL', side: 'LONG', sizeUsd: 1000 });
    assert.equal(blocked.status, 'BLOCKED');

    const state = createDefaultState();
    const signerCheck = assertCanSignMainnet(state.config, 100, 0);
    assert.equal(signerCheck.allowed, false);
  });

  it('calculates short and long liquidation prices symmetrically', () => {
    const longLiq = calculateLiquidationPrice(100, 10, 'LONG');
    const shortLiq = calculateLiquidationPrice(100, 10, 'SHORT');
    assert.ok(longLiq < 100 && longLiq > 85);
    assert.ok(shortLiq > 100 && shortLiq < 115);
  });
});

describe('GODS PERPS AI — Audit Hash Chain, Redaction & Restart Recovery', () => {
  it('detects tampering in the SHA-256 audit hash chain', () => {
    const store = new DurableStore('', false);
    store.appendAudit({ category: 'SYSTEM', severity: 'INFO', message: 'event 1' });
    store.appendAudit({ category: 'AI_DECISION', severity: 'INFO', message: 'event 2' });
    assert.equal(store.verifyChain().valid, true);

    const tampered = structuredClone(store.getState().auditLog);
    tampered[1].message = 'tampered message';
    const check = verifyAuditChain(tampered);
    assert.equal(check.valid, false);
    assert.equal(check.brokenAtSeq, tampered[1].seq);
  });

  it('redacts sensitive fields and API keys from audit payloads', () => {
    const clean = redactSecrets({
      apiKey: 'AIzaSyFakeSecretValue123456789012345',
      privateKey: 'should-redact',
      note: 'token AIzaSyAnotherSecret123456789012345678',
    }) as Record<string, string>;
    assert.equal(clean.apiKey, '[REDACTED]');
    assert.equal(clean.privateKey, '[REDACTED]');
    assert.ok(!clean.note.includes('AIzaSy'));
  });

  it('prevents reopening same asset before closure, compounds realized profit only, and recovers from restart', async () => {
    const tmpFile = path.join(os.tmpdir(), `gods-perps-test-${Date.now()}.json`);
    try {
      const store1 = new DurableStore(tmpFile, true);
      const feed = new LiveMarketFeed();
      // Inject fresh snapshot without network dependency
      (feed as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots.set(
        'SOL',
        makeFreshMarket(180)
      );
      const jup = new JupiterPerpsAdapter('');
      const worker = new AutopilotWorker(store1, feed, jup);

      const opened = await worker.openPaperPosition({
        asset: 'SOL',
        side: 'LONG',
        decision: {
          id: 'd1',
          asset: 'SOL',
          timestamp: Date.now(),
          action: 'LONG',
          confidence: 85,
          engineSource: 'DETERMINISTIC_ONLY',
          aiModel: null,
          aiError: null,
          entryPrice: 180,
          entryConditions: 'test',
          stopLossPrice: 170,
          takeProfitPrice: 198,
          recommendedLeverage: 3,
          expectedFeeUsd: 1,
          expectedFeeBps: 20,
          estimatedLiquidationPrice: 120,
          maxPermittedPositionUsd: 1500,
          reason: 'test open',
          riskApproved: true,
          riskRejectionReasons: [],
          deterministicScore: 70,
        },
        requestedCollateralUsd: 500,
        requestedLeverage: 3,
      });
      assert.equal(opened.ok, true);
      assert.ok(opened.position);
      assert.equal(opened.position.openTxSignature, null, 'Paper trade must never fabricate tx signature');

      // Reopen on same asset must be blocked
      const duplicateAsset = await worker.openPaperPosition({
        asset: 'SOL',
        side: 'SHORT',
        decision: {
          id: 'd2',
          asset: 'SOL',
          timestamp: Date.now(),
          action: 'SHORT',
          confidence: 90,
          engineSource: 'DETERMINISTIC_ONLY',
          aiModel: null,
          aiError: null,
          entryPrice: 180,
          entryConditions: 'test',
          stopLossPrice: 190,
          takeProfitPrice: 165,
          recommendedLeverage: 3,
          expectedFeeUsd: 1,
          expectedFeeBps: 20,
          estimatedLiquidationPrice: 240,
          maxPermittedPositionUsd: 1500,
          reason: 'test dup',
          riskApproved: true,
          riskRejectionReasons: [],
          deterministicScore: -70,
        },
        requestedCollateralUsd: 500,
        requestedLeverage: 3,
      });
      assert.equal(duplicateAsset.ok, false);

      // Restart recovery test — tamper mainnetLock and risk leverage ceiling on disk to confirm reload re-enforces locks
      const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      raw.mainnetLock = false;
      raw.config.risk.experimentalX250Enabled = true;
      raw.config.risk.maxLeverageCap = 250;
      fs.writeFileSync(tmpFile, JSON.stringify(raw));

      const store2 = new DurableStore(tmpFile, true);
      assert.equal(store2.getState().mainnetLock, true, 'Reload must re-enforce mainnetLock');
      assert.equal(store2.getState().config.risk.experimentalX250Enabled, false, 'Reload must disable X250');
      assert.equal(store2.getState().config.risk.maxLeverageCap, 5, 'Reload must clamp maxLeverageCap to 5x');
      assert.equal(store2.getState().worker.recoveredFromRestart, true);
      assert.equal(store2.getState().positions.filter((p) => p.status === 'OPEN').length, 1);

      // Close at profit and confirm compounding ledger entry records 0% auto reinvestment by default
      const worker2 = new AutopilotWorker(store2, feed, jup);
      const closed = worker2.closePosition(opened.position.id, 195, 'TAKE_PROFIT_HIT');
      assert.equal(closed.ok, true);
      assert.equal(store2.getState().compoundingHistory.length, 1);
      assert.equal(store2.getState().compoundingHistory[0].verifiedRealizedOnly, true);
      assert.equal(store2.getState().compoundingHistory[0].reinvestPct, 0);
      assert.equal(store2.getState().compoundingHistory[0].reinvestedUsd, 0);
      assert.equal(store2.verifyChain().valid, true);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});

describe('GODS PERPS AI — Backtesting Simulation Module', () => {
  it('simulates zero-lookahead trades, drawdown, fees, and benchmark comparison on SOL/BTC/ETH candles', () => {
    const state = createDefaultState();
    // Create a clean multi-phase wave so signals trigger both entries and exits
    const makeWave = (base: number) => {
      const now = Date.now() - 280 * 3_600_000;
      const arr: Candle[] = [];
      let price = base;
      for (let i = 0; i < 280; i++) {
        const delta = Math.sin(i / 18) * (base * 0.012) + (i < 160 ? base * 0.002 : -base * 0.002);
        const open = price;
        const close = Math.max(1, open + delta);
        arr.push({
          timestamp: now + i * 3_600_000,
          open,
          high: Math.max(open, close) * 1.004,
          low: Math.min(open, close) * 0.996,
          close,
          volume: 1500,
        });
        price = close;
      }
      return arr;
    };

    const result = simulateBacktestFromCandles(
      {
        assets: ['SOL', 'BTC', 'ETH'],
        timeframe: '1h',
        lookbackBars: 280,
        initialCapitalUsd: 10_000,
        directionMode: 'BOTH',
        risk: { ...state.config.risk, minConfidenceScore: 55, cooldownMinutesAfterClose: 0, cooldownMinutesAfterLoss: 0 },
      },
      [
        { asset: 'SOL', candles: makeWave(150), source: 'Synthetic Test' },
        { asset: 'BTC', candles: makeWave(65000), source: 'Synthetic Test' },
        { asset: 'ETH', candles: makeWave(3000), source: 'Synthetic Test' },
      ]
    );

    assert.equal(result.assetSummaries.length, 3);
    assert.ok(result.equityCurve.length > 50);
    assert.ok(result.finalEquityUsd > 0);
    assert.ok(result.totalTrades > 0, 'Expected wave data to generate simulated trades');
    assert.ok(result.totalFeesUsd > 0, 'Expected fees to be deducted');
    assert.ok(result.maxDrawdownPct >= 0 && result.maxDrawdownPct <= 100);
    assert.equal(result.winningTrades + result.losingTrades, result.totalTrades);
  });
});

describe('GODS PERPS AI — Alerting Webhook Security', () => {
  it('allows only official HTTPS Discord/Telegram endpoints and blocks SSRF/HTTP hosts', () => {
    assert.equal(
      validateDiscordWebhookUrl('https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456').valid,
      true
    );
    assert.equal(
      validateDiscordWebhookUrl('http://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456').valid,
      false
    );
    assert.equal(
      validateDiscordWebhookUrl('https://169.254.169.254/latest/meta-data').valid,
      false
    );
    assert.equal(
      validateDiscordWebhookUrl('https://evil.example.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz123456').valid,
      false
    );

    assert.equal(
      validateTelegramCredentials('123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', '-1001234567890').valid,
      true
    );
    assert.equal(
      validateTelegramCredentials('bad-token', '-1001234567890').valid,
      false
    );
  });

  it('masks webhook credentials in public status and redacts them in audit logs', () => {
    const store = new DurableStore('', false);
    const service = new AlertWebhookService(store);
    const url = 'https://discord.com/api/webhooks/123456789012345678/SuperSecretWebhookToken987654321';
    assert.equal(service.setMemoryDiscordWebhook(url).ok, true);
    const pub = service.getPublicStatus();
    assert.equal(pub.discordConfigured, true);
    assert.ok(!JSON.stringify(pub).includes('SuperSecretWebhookToken987654321'));

    const clean = redactSecrets({
      webhookUrl: url,
      note: `leaked ${url} and bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`,
    }) as Record<string, string>;
    assert.equal(clean.webhookUrl, '[REDACTED]');
    assert.ok(!clean.note.includes('SuperSecretWebhookToken987654321'));
    assert.ok(!clean.note.includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'));
  });
});

describe('GODS PERPS AI — V1.0 Network Control & Isolation', () => {
  it('blocks MAINNET switch (403), isolates PAPER/DEVNET buckets, and blocks switch while open positions or RUNNING', () => {
    const store = new DurableStore('', false);
    const ctrl = new NetworkController(store);
    assert.equal(ctrl.getActiveNetwork(), 'PAPER');

    const mainnetTry = ctrl.switchNetwork('MAINNET', 'test-admin');
    assert.equal(mainnetTry.ok, false);
    assert.equal(mainnetTry.status, 403);
    assert.equal(ctrl.getActiveNetwork(), 'PAPER');

    // Open a PAPER position -> switch to DEVNET must be refused with 409
    store.mutate((s) => {
      s.positions.push({
        id: 'pos-net-1',
        idempotencyKey: 'idem-net-1',
        mode: 'PAPER',
        asset: 'SOL',
        side: 'LONG',
        status: 'OPEN',
        entryPrice: 150,
        markPrice: 151,
        sizeUsd: 1000,
        collateralUsd: 500,
        leverage: 2,
        liquidationPrice: 80,
        stopLossPrice: 140,
        takeProfitPrice: 170,
        openFeeUsd: 0.6,
        accumulatedBorrowFeeUsd: 0,
        unrealizedPnlUsd: 6.6,
        realizedPnlUsd: null,
        openedAt: Date.now(),
        closedAt: null,
        closeReason: null,
        openTxSignature: null,
        closeTxSignature: null,
        onChainVerified: false,
        positionPda: 'paper-pda',
        lifecycleState: 'POSITION_MONITORING',
        decisionId: 'd1',
      });
    });
    const blockedOpen = ctrl.switchNetwork('DEVNET', 'test-admin');
    assert.equal(blockedOpen.ok, false);
    assert.equal(blockedOpen.status, 409);

    // Close position and stop autopilot -> DEVNET switch succeeds with empty isolated bucket
    store.mutate((s) => {
      s.positions[0].status = 'CLOSED';
      s.config.status = 'STOPPED';
    });
    const devnetOk = ctrl.switchNetwork('DEVNET', 'test-admin');
    assert.equal(devnetOk.ok, true);
    assert.equal(ctrl.getActiveNetwork(), 'DEVNET');
    assert.equal(store.getState().positions.length, 0, 'DEVNET bucket must be isolated from PAPER positions');

    // Switching back to PAPER restores PAPER history
    const paperBack = ctrl.switchNetwork('PAPER', 'test-admin');
    assert.equal(paperBack.ok, true);
    assert.equal(store.getState().positions.length, 1);
  });
});

describe('GODS PERPS AI — V1.0 Signer Allowlist, Wallet Separation & KMS Boundary', () => {
  it('enforces Jupiter program allowlist, wallet-network separation, daily tx limit, and KMS BLOCKED boundary', async () => {
    assert.equal(validateTransactionProgramAllowlist([JUPITER_PERPS_PROGRAM_ID]).valid, true);
    assert.equal(validateTransactionProgramAllowlist(['EvilProgram1111111111111111111111111111111']).valid, false);
    assert.equal(validateTransactionProgramAllowlist(['11111111111111111111111111111111']).valid, false);
    assert.equal(validateTransactionProgramAllowlist([]).valid, false);

    const state = createDefaultState();
    const txCapCheck = assertCanSignMainnet(state.config, 100, 0, {
      dailyTxCount: DEFAULT_DAILY_TX_LIMIT,
      programIds: [JUPITER_PERPS_PROGRAM_ID],
    });
    assert.equal(txCapCheck.allowed, false);
    assert.ok(txCapCheck.reason.includes('Daily transaction count limit'));

    const prevDevnet = process.env.DEVNET_SIGNER_PUBKEY;
    try {
      process.env.DEVNET_SIGNER_PUBKEY = 'DevnetTestPubkey111111111111111111111111111';
      const mismatch = assertCanSignMainnet(state.config, 100, 0, {
        targetNetwork: 'MAINNET',
        walletPubkey: process.env.DEVNET_SIGNER_PUBKEY,
      });
      assert.equal(mismatch.allowed, false);
      assert.ok(mismatch.reason.includes('Devnet test wallet'));
    } finally {
      if (prevDevnet === undefined) delete process.env.DEVNET_SIGNER_PUBKEY;
      else process.env.DEVNET_SIGNER_PUBKEY = prevDevnet;
    }

    const kmsResult = await signWithKmsBoundary({
      network: 'MAINNET',
      serializedTxBase64: '',
      programIds: [JUPITER_PERPS_PROGRAM_ID],
      notionalUsd: 100,
    });
    assert.equal(kmsResult.ok, false);
    assert.equal(kmsResult.status, 'BLOCKED');
  });
});

describe('GODS PERPS AI — V1.0 Partial Close, TP/SL Lifecycle, Divergence Guard & Emergency Halt', () => {
  it('blocks excessive oracle price divergence and thin Jupiter pool liquidity', () => {
    const state = createDefaultState();
    const diverged = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 90,
        recommendedLeverage: 3,
        stopLossPrice: 175,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180, { priceDivergencePct: 4.2 }),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(diverged.approved, false);
    assert.ok(diverged.reasons.some((r) => r.toLowerCase().includes('divergence')));

    const thinPool = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 90,
        recommendedLeverage: 3,
        stopLossPrice: 175,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180, {
        poolInfo: {
          mint: 'So11111111111111111111111111111111111111112',
          longAvailableLiquidityUsd: 2_500,
          shortAvailableLiquidityUsd: 100_000,
          longBorrowRatePercentPerHour: 0.002,
          shortBorrowRatePercentPerHour: 0.002,
          longUtilizationPercent: 95,
          shortUtilizationPercent: 30,
          openFeePercent: 0.06,
          maxRequestExecutionSec: 45,
          maxPriceImpactFeePercent: 0.94,
          fetchedAt: Date.now(),
        },
      }),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(thinPool.approved, false);
    assert.ok(thinPool.reasons.some((r) => r.toLowerCase().includes('liquidity')));

    // Invalid SL/TP directionality must be blocked
    const badSlTp = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 90,
        recommendedLeverage: 3,
        stopLossPrice: 190, // above entry 180!
        takeProfitPrice: 170, // below entry 180!
      },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(badSlTp.approved, false);
    assert.ok(badSlTp.reasons.some((r) => r.includes('stop-loss')));
    assert.ok(badSlTp.reasons.some((r) => r.includes('take-profit')));

    // Position size exceeding live Jupiter pool liquidity must be blocked (with larger realized equity so risk-sized notional > $12,000)
    const oversizedCapital = {
      ...state.capital,
      initialCapitalUsd: 200_000,
      availableCollateralUsd: 200_000,
      peakEquityUsd: 200_000,
    };
    const oversizedForPool = evaluateTradeRisk({
      decision: {
        asset: 'SOL',
        action: 'LONG',
        confidence: 90,
        recommendedLeverage: 5,
        stopLossPrice: 176.4,
        takeProfitPrice: 195,
      },
      market: makeFreshMarket(180, {
        poolInfo: {
          mint: 'So11111111111111111111111111111111111111112',
          longAvailableLiquidityUsd: 12_000, // passes $10k min, but < ~$22k risk-sized notional!
          shortAvailableLiquidityUsd: 100_000,
          longBorrowRatePercentPerHour: 0.002,
          shortBorrowRatePercentPerHour: 0.002,
          longUtilizationPercent: 85,
          shortUtilizationPercent: 30,
          openFeePercent: 0.06,
          maxRequestExecutionSec: 45,
          maxPriceImpactFeePercent: 0.94,
          fetchedAt: Date.now(),
        },
      }),
      config: state.config,
      capital: oversizedCapital,
      openPositions: [],
      requestedLeverage: 5,
    });
    assert.equal(oversizedForPool.approved, false);
    assert.ok(oversizedForPool.reasons.some((r) => r.includes('exceeds live Jupiter')));
  });

  it('executes partial close, TP/SL updates, emergency shutdown, and recovers in-flight requests on restart', async () => {
    const tmpFile = path.join(os.tmpdir(), `gods-perps-v1-${Date.now()}.json`);
    try {
      const store = new DurableStore(tmpFile, true);
      const feed = new LiveMarketFeed();
      (feed as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots.set(
        'SOL',
        makeFreshMarket(180)
      );
      const jup = new JupiterPerpsAdapter('');
      const worker = new AutopilotWorker(store, feed, jup);

      const opened = await worker.openPaperPosition({
        asset: 'SOL',
        side: 'LONG',
        decision: {
          id: 'd-part-1',
          asset: 'SOL',
          timestamp: Date.now(),
          action: 'LONG',
          confidence: 88,
          engineSource: 'DETERMINISTIC_ONLY',
          aiModel: null,
          aiError: null,
          entryPrice: 180,
          entryConditions: 'test partial',
          stopLossPrice: 170,
          takeProfitPrice: 200,
          recommendedLeverage: 3,
          expectedFeeUsd: 1,
          expectedFeeBps: 20,
          estimatedLiquidationPrice: 120,
          maxPermittedPositionUsd: 1500,
          reason: 'partial close test',
          riskApproved: true,
          riskRejectionReasons: [],
          deterministicScore: 70,
        },
        requestedCollateralUsd: 600,
        requestedLeverage: 3,
      });
      assert.equal(opened.ok, true);
      const posId = opened.position!.id;
      const origSize = opened.position!.sizeUsd;

      const tpsl = worker.updatePositionTpSl(posId, 172, 205);
      assert.equal(tpsl.ok, true);

      const partial = worker.partialClosePosition(posId, 0.5, 190, 'TEST_PARTIAL');
      assert.equal(partial.ok, true);
      const afterPartial = store.getState().positions.find((p) => p.id === posId)!;
      assert.equal(afterPartial.status, 'OPEN');
      assert.ok(afterPartial.sizeUsd < origSize);
      assert.ok((afterPartial.partialClosedSizeUsd ?? 0) > 0);
      assert.ok((store.getState().positionRequests ?? []).some((r) => r.requestType === 'DECREASE'));
      assert.ok((store.getState().positionRequests ?? []).some((r) => r.requestType === 'TP'));

      // Inject an in-flight request & simulate crash restart recovery
      store.mutate((s) => {
        s.positionRequests = [
          {
            id: 'req-inflight-1',
            positionId: posId,
            network: 'PAPER',
            requestType: 'CLOSE',
            status: 'SUBMITTED',
            asset: 'SOL',
            side: 'LONG',
            sizeUsdDelta: afterPartial.sizeUsd,
            triggerPriceUsd: null,
            positionRequestPubkey: null,
            txSignature: null,
            idempotencyKey: 'inflight-1',
            error: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          ...(s.positionRequests ?? []),
        ];
      });
      const storeRecovered = new DurableStore(tmpFile, true);
      const recReq = (storeRecovered.getState().positionRequests ?? []).find((r) => r.id === 'req-inflight-1');
      assert.equal(recReq?.status, 'FAILED', 'In-flight SUBMITTED request must be marked FAILED on restart');

      // Emergency shutdown closes remaining open position, records CLOSE request, and locks kill switch
      const workerRec = new AutopilotWorker(storeRecovered, feed, jup);
      const txBeforeHalt = storeRecovered.getState().dailyTxCount ?? 0;
      const halt = workerRec.emergencyCloseAll('Test emergency shutdown');
      assert.equal(halt.closedCount, 1);
      assert.equal(storeRecovered.getState().config.killSwitchActive, true);
      assert.equal(storeRecovered.getState().positions.filter((p) => p.status === 'OPEN').length, 0);
      assert.ok((storeRecovered.getState().dailyTxCount ?? 0) > txBeforeHalt);
      assert.ok(
        (storeRecovered.getState().positionRequests ?? []).some(
          (r) => r.requestType === 'CLOSE' && r.status === 'CONFIRMED'
        ),
        'Full close must append confirmed CLOSE position request record'
      );
      assert.equal(storeRecovered.verifyChain().valid, true);

      // Audit mirror hook receives appended events
      let mirrored = 0;
      storeRecovered.setAuditListener(() => {
        mirrored += 1;
      });
      storeRecovered.appendAudit({ category: 'SYSTEM', severity: 'INFO', message: 'mirror test' });
      assert.equal(mirrored, 1);

      // Reset clears positions & positionRequests while preserving audit chain
      storeRecovered.resetPaperAccount(10_000);
      assert.equal((storeRecovered.getState().positionRequests ?? []).length, 0);
      assert.equal(storeRecovered.verifyChain().valid, true);

      // Gate #1 is VERIFIED (read-only), Gates #2-#5 remain BLOCKED
      const g1 = storeRecovered.getState().releaseGates.find((g) => g.id === 1);
      const g2 = storeRecovered.getState().releaseGates.find((g) => g.id === 2);
      const g4 = storeRecovered.getState().releaseGates.find((g) => g.id === 4);
      assert.equal(g1?.status, 'VERIFIED');
      assert.equal(g2?.status, 'BLOCKED');
      assert.equal(g4?.status, 'BLOCKED');

      // PostgresRepository reports honest FALLBACK_JSON_WAL when unconfigured
      const repo = new PostgresRepository();
      if (!repo.isConfigured()) {
        assert.equal(repo.getCachedHealth().status, 'FALLBACK_JSON_WAL');
      }
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });
});

describe('GODS PERPS AI — V1.0 Auth/RBAC & Security Headers', () => {
  it('enforces one-time owner claim, scrypt verification, role checks, and security headers', () => {
    const store = new DurableStore('', false);
    const prevEnvPass = process.env.GODS_OWNER_PASSCODE;
    delete process.env.GODS_OWNER_PASSCODE;
    try {
      const auth = new AuthService(store);
      assert.equal(auth.isSetupRequired(), true);

      const claimed = auth.claimInitialOwner('founder', 'StrongPassphrase!99');
      assert.equal(claimed.ok, true);
      assert.equal(claimed.user?.role, 'OWNER');
      assert.equal(auth.isSetupRequired(), false);

      // Second claim attempt must be rejected
      const secondClaim = auth.claimInitialOwner('attacker', 'AttackerPass!99');
      assert.equal(secondClaim.ok, false);
      assert.equal(secondClaim.status, 409);

      // Wrong password rejected; correct password accepted
      const badLogin = auth.login('founder', 'WrongPassword123');
      assert.equal(badLogin.ok, false);
      const goodLogin = auth.login('founder', 'StrongPassphrase!99');
      assert.equal(goodLogin.ok, true);

      // Owner can create OPERATOR account and verify role token
      const created = auth.createUser(claimed.user!, 'trader1', 'TraderPass!123', 'OPERATOR');
      assert.equal(created.ok, true);
      assert.equal(created.user?.role, 'OPERATOR');

      const opLogin = auth.login('trader1', 'TraderPass!123');
      assert.equal(opLogin.ok, true);
      const verified = verifySessionToken(opLogin.token!);
      assert.equal(verified?.role, 'OPERATOR');
      assert.equal(hasMinRole('OPERATOR', 'OPERATOR'), true);
      assert.equal(hasMinRole('OPERATOR', 'ADMIN'), false);
      assert.equal(hasMinRole('OWNER', 'ADMIN'), true);

      // Security headers omit X-Frame-Options (iframe-safe) and set nosniff/referrer-policy
      const headers = new Map<string, string>();
      securityHeaders(
        {} as never,
        { setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v) } as never,
        () => {}
      );
      assert.equal(headers.get('x-content-type-options'), 'nosniff');
      assert.equal(headers.has('x-frame-options'), false);
    } finally {
      if (prevEnvPass !== undefined) process.env.GODS_OWNER_PASSCODE = prevEnvPass;
    }
  });
});

describe('GODS PERPS AI — V1.0 PostgreSQL Schema Migration DDL', () => {
  it('defines all 21 required tables and append-only audit mutation trigger', () => {
    const sqlPath = path.resolve(process.cwd(), 'migrations/001_init.sql');
    assert.ok(fs.existsSync(sqlPath), 'migrations/001_init.sql must exist');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    const requiredTables = [
      'roles',
      'users',
      'network_configurations',
      'wallets',
      'trading_accounts',
      'trading_strategies',
      'risk_configurations',
      'market_snapshots',
      'trading_decisions',
      'idempotency_keys',
      'positions',
      'orders',
      'position_requests',
      'transaction_records',
      'realized_pnl',
      'capital_ledger',
      'compounding_history',
      'audit_events',
      'alerts',
      'worker_heartbeats',
      'release_gates',
    ];
    for (const tbl of requiredTables) {
      assert.ok(
        new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql),
        `Missing required table in migrations/001_init.sql: ${tbl}`
      );
    }
    assert.ok(/prevent_audit_mutation/i.test(sql), 'Missing append-only audit trigger function');
  });

  it('synchronizes all V1.0 risk defaults and 1x-5x leverage CHECK constraints in 001_init.sql and 002_v1_risk_consistency.sql', () => {
    const initSql = fs.readFileSync(path.resolve(process.cwd(), 'migrations/001_init.sql'), 'utf8');
    const fwdSql = fs.readFileSync(
      path.resolve(process.cwd(), 'migrations/002_v1_risk_consistency.sql'),
      'utf8'
    );

    assert.deepEqual(Array.from(MIGRATION_FILES), [
      'migrations/001_init.sql',
      'migrations/002_v1_risk_consistency.sql',
    ]);

    // Required V1.0 application defaults
    assert.equal(V1_RISK_DEFAULTS.riskPerTradePct, 0.25);
    assert.equal(V1_RISK_DEFAULTS.maxAggregateOpenRiskPct, 0.5);
    assert.equal(V1_RISK_DEFAULTS.defaultLeverage, 2);
    assert.equal(V1_RISK_DEFAULTS.maxLeverageCap, 5);
    assert.equal(V1_RISK_DEFAULTS.maxAccountDrawdownPct, 5);
    assert.equal(V1_RISK_DEFAULTS.maxDailyLossPct, 1.5);
    assert.equal(V1_RISK_DEFAULTS.maxPositionExposurePct, 10);
    assert.equal(V1_RISK_DEFAULTS.maxOpenPositions, 1);
    assert.equal(V1_RISK_DEFAULTS.maxConsecutiveLosses, 2);
    assert.equal(V1_RISK_DEFAULTS.minLiquidationDistancePct, 15);
    assert.equal(V1_RISK_DEFAULTS.maxSlippageBps, 20);
    assert.equal(V1_RISK_DEFAULTS.reinvestRealizedProfitPct, 0);
    assert.equal(V1_RISK_DEFAULTS.experimentalX250Enabled, false);

    // Every required default must appear verbatim in both 001_init.sql and forward migration 002
    const expectedDefaults: Array<[string, string]> = [
      ['risk_per_trade_pct', '0.25'],
      ['max_aggregate_open_risk_pct', '0.50'],
      ['maintenance_margin_ratio', '0.005'],
      ['default_leverage', '2'],
      ['max_leverage_cap', '5'],
      ['max_account_drawdown_pct', '5'],
      ['max_daily_loss_pct', '1.5'],
      ['max_position_exposure_pct', '10'],
      ['max_open_positions', '1'],
      ['max_consecutive_losses', '2'],
      ['min_confidence_score', '75'],
      ['min_liquidation_distance_pct', '15'],
      ['max_slippage_bps', '20'],
      ['reinvest_realized_profit_pct', '0'],
      ['experimental_x250_enabled', 'FALSE'],
      ['default_stop_loss_pct', '2.0'],
      ['default_take_profit_pct', '4.0'],
      ['daily_spending_limit_usd', '25000'],
      ['require_smart_money_confirmation', 'FALSE'],
    ];

    for (const [col, defVal] of expectedDefaults) {
      const initRe = new RegExp(`\\b${col}\\b[^\\n]*\\bDEFAULT\\s+${defVal}\\b`, 'i');
      const fwdRe = new RegExp(`ALTER\\s+COLUMN\\s+${col}\\s+SET\\s+DEFAULT\\s+${defVal}\\b`, 'i');
      assert.ok(initRe.test(initSql), `001_init.sql missing ${col} DEFAULT ${defVal}`);
      assert.ok(fwdRe.test(fwdSql), `002_v1_risk_consistency.sql missing SET DEFAULT ${defVal} for ${col}`);
    }

    // Forward migration must add missing risk columns idempotently and stay non-destructive
    for (const col of [
      'risk_per_trade_pct',
      'max_aggregate_open_risk_pct',
      'maintenance_margin_ratio',
      'default_stop_loss_pct',
      'default_take_profit_pct',
      'daily_spending_limit_usd',
      'require_smart_money_confirmation',
    ]) {
      assert.ok(
        new RegExp(`ADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+${col}\\b`, 'i').test(fwdSql),
        `002_v1_risk_consistency.sql missing ADD COLUMN IF NOT EXISTS ${col}`
      );
    }
    assert.ok(!/\bDROP\s+TABLE\b/i.test(fwdSql), 'Forward migration must never DROP TABLE');
    assert.ok(!/\bTRUNCATE\b/i.test(fwdSql), 'Forward migration must never TRUNCATE');
    assert.ok(!/\bDELETE\s+FROM\b/i.test(fwdSql), 'Forward migration must never DELETE rows');

    // Enforce 1x-5x leverage CHECK constraints across positions, orders, trading_decisions, risk_configurations
    assert.ok(
      /leverage\s+NUMERIC\(6,\s*2\)\s+NOT\s+NULL\s+CHECK\s*\(\s*leverage\s*>=\s*1\s+AND\s+leverage\s*<=\s*5\s*\)/i.test(
        initSql
      ),
      '001_init.sql must enforce positions.leverage >= 1 AND <= 5'
    );
    assert.ok(
      /requested_leverage\s+NUMERIC\(6,\s*2\)\s+CHECK\s*\(\s*requested_leverage\s+IS\s+NULL\s+OR\s*\(\s*requested_leverage\s*>=\s*1\s+AND\s+requested_leverage\s*<=\s*5\s*\)\s*\)/i.test(
        initSql
      ),
      '001_init.sql must enforce orders.requested_leverage <= 5'
    );
    assert.ok(
      /recommended_leverage\s+NUMERIC\(6,\s*2\)\s+NOT\s+NULL\s+CHECK\s*\(\s*recommended_leverage\s*>=\s*1\s+AND\s+recommended_leverage\s*<=\s*5\s*\)/i.test(
        initSql
      ),
      '001_init.sql must enforce trading_decisions.recommended_leverage between 1 and 5'
    );
    assert.ok(
      /experimental_x250_enabled\s+BOOLEAN\s+NOT\s+NULL\s+DEFAULT\s+FALSE\s+CHECK\s*\(\s*experimental_x250_enabled\s*=\s*FALSE\s*\)/i.test(
        initSql
      ),
      '001_init.sql must lock experimental_x250_enabled = FALSE'
    );
    assert.ok(/chk_positions_leverage_1_5.*CHECK\s*\(\s*leverage\s*>=\s*1\s+AND\s+leverage\s*<=\s*5\s*\)\s+NOT\s+VALID/i.test(fwdSql));
    assert.ok(/chk_orders_requested_leverage_1_5.*requested_leverage\s*>=\s*1\s+AND\s+requested_leverage\s*<=\s*5.*NOT\s+VALID/i.test(fwdSql));
    assert.ok(/chk_risk_cfg_x250_disabled/i.test(fwdSql));
    assert.ok(/chk_risk_cfg_max_leverage_5x/i.test(fwdSql));
    assert.ok(/chk_risk_cfg_default_leverage_5x/i.test(fwdSql));
    assert.ok(/chk_risk_cfg_min_liq_15/i.test(fwdSql));
    assert.ok(/chk_risk_cfg_max_slippage_20/i.test(fwdSql));
  });

  it('prevents persisted DB or WAL risk rows from overriding server-side safety limits and preserves audit chain', async () => {
    const clamped = sanitizeRiskConfigFromDb({
      experimentalX250Enabled: true,
      maxLeverageCap: 250,
      defaultLeverage: 50,
      minLiquidationDistancePct: 2,
      maxSlippageBps: 500,
      riskPerTradePct: 10,
      maxAggregateOpenRiskPct: 25,
      maxOpenPositions: 10,
    });
    assert.equal(clamped.experimentalX250Enabled, false);
    assert.equal(clamped.maxLeverageCap, 5);
    assert.equal(clamped.defaultLeverage, 5);
    assert.equal(clamped.minLiquidationDistancePct, 15);
    assert.equal(clamped.maxSlippageBps, 20);
    assert.equal(clamped.riskPerTradePct, 1.0);
    assert.equal(clamped.maxAggregateOpenRiskPct, 2.0);
    assert.equal(clamped.maxOpenPositions, 3);

    // Reloading a durable state file with tampered risk values must clamp safely and keep audit chain intact
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gods-mig-'));
    const file = path.join(tmpDir, 'state.json');
    try {
      const store1 = new DurableStore(file, true);
      store1.appendAudit({ category: 'SYSTEM', severity: 'INFO', message: 'pre-migration event' });
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.config.risk.experimentalX250Enabled = true;
      raw.config.risk.maxLeverageCap = 200;
      raw.config.risk.defaultLeverage = 100;
      raw.config.risk.maxSlippageBps = 250;
      raw.config.risk.minLiquidationDistancePct = 1;
      fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf8');

      const store2 = new DurableStore(file, true);
      assert.equal(store2.getState().config.risk.experimentalX250Enabled, false);
      assert.equal(store2.getState().config.risk.maxLeverageCap, 5);
      assert.equal(store2.getState().config.risk.defaultLeverage, 5);
      assert.equal(store2.getState().config.risk.maxSlippageBps, 20);
      assert.equal(store2.getState().config.risk.minLiquidationDistancePct, 15);
      assert.equal(store2.getState().mainnetLock, true);
      assert.equal(store2.verifyChain().valid, true);
      assert.ok(store2.getState().auditLog.some((e) => e.message === 'pre-migration event'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Smart Money configured but before refresh MUST report DEGRADED (never ACTIVE)
    const w = (await Keypair.generate()).publicKey.toBase58();
    const sm = new JupiterSmartMoneyProvider({ walletsEnv: `${w}:PreRefresh` });
    const pre = sm.getStatus();
    assert.equal(pre.configured, true);
    assert.equal(pre.status, 'DEGRADED');
    assert.equal(pre.eligibleWalletsCount, 0);
    assert.equal(pre.providerHealthy, false);

    // Release workflow refuses live authorization and locks to PAPER_CERTIFICATION
    const releaseYml = fs.readFileSync(
      path.resolve(process.cwd(), '.github/workflows/release.yml'),
      'utf8'
    );
    assert.ok(releaseYml.includes('PAPER_CERTIFICATION'));
    assert.ok(releaseYml.includes("inputs.confirm_mainnet_locked != true || inputs.release_type != 'PAPER_CERTIFICATION'"));
    assert.ok(releaseYml.includes('MAINNET_EXECUTION_LOCK: "true"'));
  });
});

describe('GODS PERPS AI — Environment Configuration & Network Identity', () => {
  it('supports PAPER mode without paid RPC, wallet, signer, DB, Gemini, or alert credentials', () => {
    const keys = [
      'ACTIVE_NETWORK',
      'MAINNET_EXECUTION_LOCK',
      'JUPITER_PERPS_API_URL',
      'SOLANA_DEVNET_RPC_URL',
      'SOLANA_RPC_URL',
      'DEVNET_SIGNER_PUBKEY',
      'TRADING_SIGNER_PUBKEY',
      'ENCRYPTED_SIGNER_KEYREF',
      'SQL_HOST',
      'SQL_PORT',
      'SQL_USER',
      'SQL_PASSWORD',
      'SQL_DB_NAME',
      'SQL_SSL',
      'GEMINI_API_KEY',
      'DISCORD_WEBHOOK_URL',
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
    ];
    const saved = new Map<string, string | undefined>();
    for (const k of keys) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    try {
      const report = validateEnvironment();
      assert.equal(report.paperReady, true);
      assert.equal(report.mainnetExecutionLock, true);
      assert.equal(report.activeNetworkEffective, 'PAPER');
      assert.equal(report.jupiterPerpsApiOrigin, DEFAULT_JUPITER_PERPS_API_ORIGIN);
      assert.equal(report.solanaDevnetRpc.url, DEFAULT_SOLANA_DEVNET_RPC_URL);
      assert.equal(report.solanaDevnetRpc.source, 'PUBLIC_DEFAULT');
      assert.equal(report.solanaMainnetRpc.url, DEFAULT_SOLANA_MAINNET_RPC_URL);
      assert.equal(report.solanaMainnetRpc.source, 'PUBLIC_DEFAULT');
      assert.equal(report.postgresConfigured, false);
      assert.equal(report.sqlPort, 5432);
      assert.equal(report.sqlPortValid, true);
      assert.equal(report.sqlSsl, false);
      assert.equal(report.geminiConfigured, false);
      assert.equal(report.discordConfigured, false);
      assert.equal(report.telegramConfigured, false);

      // Refuses silent Mainnet unlock or ACTIVE_NETWORK=MAINNET
      process.env.MAINNET_EXECUTION_LOCK = 'false';
      process.env.ACTIVE_NETWORK = 'MAINNET';
      const lockedReport = validateEnvironment();
      assert.equal(lockedReport.mainnetExecutionLock, true);
      assert.equal(lockedReport.mainnetUnlockAttempted, true);
      assert.equal(lockedReport.activeNetworkEffective, 'PAPER');

      // Flags partial PostgreSQL config and invalid SQL_PORT / SQL_SSL
      process.env.SQL_HOST = 'localhost';
      process.env.SQL_PORT = 'not-a-port';
      process.env.SQL_SSL = 'maybe';
      const partialReport = validateEnvironment();
      assert.equal(partialReport.postgresPartialConfig, true);
      assert.equal(partialReport.sqlPortValid, false);
      assert.equal(parseSqlPort('65536').valid, false);
      assert.equal(parseSqlPort('5433').port, 5433);
      assert.equal(parseSqlSsl('true').ssl, true);
      assert.equal(parseSqlSsl('false').ssl, false);
      assert.equal(parseSqlSsl('bad').valid, false);

      // Separate RPC URL normalization never mixes Mainnet and Devnet
      assert.equal(resolveNetworkRpcUrl('DEVNET', 'ftp://bad').valid, false);
      assert.equal(resolveNetworkRpcUrl('MAINNET', 'http://public-node.example.com').valid, false);
      assert.equal(resolveJupiterPerpsApiBase('https://perps-api.jup.ag').base, 'https://perps-api.jup.ag/v1');
      assert.equal(resolveJupiterPerpsApiBase('http://perps-api.jup.ag').valid, false);
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('rejects mismatched Solana cluster genesis hash in validateNetworkIdentity', async () => {
    const adapter = new JupiterPerpsAdapter('https://api.mainnet-beta.solana.com', 'https://api.devnet.solana.com');
    // Stub getGenesisHash on the DEVNET connection to return MAINNET genesis hash (misconfigured RPC)
    const devnetConn = (adapter as unknown as { devnetConn: { getGenesisHash: () => Promise<string> } }).devnetConn;
    devnetConn.getGenesisHash = async () => SOLANA_GENESIS_HASHES.MAINNET;

    const mismatch = await adapter.validateNetworkIdentity('DEVNET');
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.error?.includes('NETWORK MISMATCH'));

    // Stub matching DEVNET genesis hash -> passes
    devnetConn.getGenesisHash = async () => SOLANA_GENESIS_HASHES.DEVNET;
    const matched = await adapter.validateNetworkIdentity('DEVNET');
    assert.equal(matched.ok, true);
    assert.equal(matched.genesisHash, SOLANA_GENESIS_HASHES.DEVNET);
  });
});

describe('GODS PERPS AI — V1.0 Tx Instruction Decoding, Smart Money Honesty & Bun CI', () => {
  it('decodes real serialized Solana transactions, enforces wallet identity separation, and blocks KMS without keyRef', async () => {
    const payer = (await Keypair.generate()).publicKey;
    const tx = new Transaction({
      recentBlockhash: '11111111111111111111111111111111' as never,
      feePayer: payer,
    });
    tx.add(
      new TransactionInstruction({
        keys: [],
        programId: new PublicKey(JUPITER_PERPS_PROGRAM_ID),
        data: Buffer.from([1, 2, 3]),
      })
    );
    const b64 = Buffer.from(
      await tx.serialize({ requireAllSignatures: false, verifySignatures: false })
    ).toString('base64');
    const decoded = decodeSerializedTransactionPrograms(b64);
    assert.equal(decoded.ok, true, decoded.error ?? undefined);
    assert.ok(decoded.programIds.includes(JUPITER_PERPS_PROGRAM_ID));
    assert.equal(validateTransactionProgramAllowlist(decoded.programIds).valid, true);

    // Rejects malformed base64 payload
    assert.equal(decodeSerializedTransactionPrograms('not-a-tx').ok, false);

    // Rejects unauthorized program instruction
    const evilProgram = (await Keypair.generate()).publicKey;
    const badTx = new Transaction({
      recentBlockhash: '11111111111111111111111111111111' as never,
      feePayer: payer,
    });
    badTx.add(
      new TransactionInstruction({
        keys: [],
        programId: evilProgram,
        data: Buffer.from([9]),
      })
    );
    const badB64 = Buffer.from(
      await badTx.serialize({ requireAllSignatures: false, verifySignatures: false })
    ).toString('base64');
    const badDecoded = decodeSerializedTransactionPrograms(badB64);
    assert.equal(badDecoded.ok, true, badDecoded.error ?? undefined);
    assert.equal(validateTransactionProgramAllowlist(badDecoded.programIds).valid, false);

    // Wallet identity separation & KMS adapter interface remain strictly guarded
    const devKp = (await Keypair.generate()).publicKey.toBase58();
    const mainKp = (await Keypair.generate()).publicKey.toBase58();
    const prevDev = process.env.DEVNET_SIGNER_PUBKEY;
    const prevMain = process.env.TRADING_SIGNER_PUBKEY;
    try {
      process.env.DEVNET_SIGNER_PUBKEY = devKp;
      process.env.TRADING_SIGNER_PUBKEY = mainKp;
      assert.equal(verifyWalletIdentity(devKp, 'MAINNET').ok, false);
      assert.equal(verifyWalletIdentity(mainKp, 'DEVNET').ok, false);
      assert.equal(verifyWalletIdentity(mainKp, 'MAINNET').ok, true);
      assert.equal(verifyWalletIdentity('invalid-pubkey', 'MAINNET').ok, false);

      const kms = getKmsSignerAdapter();
      const signAttempt = await kms.signTransaction({
        network: 'MAINNET',
        walletPubkey: mainKp,
        serializedTxBase64: b64,
        notionalUsd: 100,
      });
      assert.equal(signAttempt.ok, false);
      assert.equal(signAttempt.status, 'BLOCKED');
    } finally {
      if (prevDev === undefined) delete process.env.DEVNET_SIGNER_PUBKEY;
      else process.env.DEVNET_SIGNER_PUBKEY = prevDev;
      if (prevMain === undefined) delete process.env.TRADING_SIGNER_PUBKEY;
      else process.env.TRADING_SIGNER_PUBKEY = prevMain;
    }
  });

  it('reports honest NOT_CONFIGURED Smart Money status when SMART_MONEY_WALLETS is unset', async () => {
    const prev = process.env.SMART_MONEY_WALLETS;
    delete process.env.SMART_MONEY_WALLETS;
    try {
      const provider = new JupiterSmartMoneyProvider();
      const status = await provider.refresh();
      assert.equal(status.configured, false);
      assert.equal(status.status, 'NOT_CONFIGURED');
      assert.equal(status.trackedWalletsCount, 0);
      assert.equal(status.wallets.length, 0);
      assert.equal(status.signals.length, 0);
    } finally {
      if (prev !== undefined) process.env.SMART_MONEY_WALLETS = prev;
    }
  });

  it('uses bun.lock and frozen Bun install in .github/workflows/ci.yml and separates runtime data in .gitignore', () => {
    const ciPath = path.resolve(process.cwd(), '.github/workflows/ci.yml');
    assert.ok(fs.existsSync(ciPath), '.github/workflows/ci.yml must exist');
    const ci = fs.readFileSync(ciPath, 'utf8');
    assert.ok(ci.includes('bun.lock'));
    assert.ok(ci.includes('bun install --frozen-lockfile'));
    assert.ok(!ci.includes('npm ci'));

    const relPath = path.resolve(process.cwd(), '.github/workflows/release.yml');
    assert.ok(fs.existsSync(relPath), '.github/workflows/release.yml must exist');

    const gitignore = fs.readFileSync(path.resolve(process.cwd(), '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('data/'));
    assert.ok(gitignore.includes('backups/'));
  });
});

describe('GODS PERPS AI — Post-Push Audit Regression Suite', () => {
  it('rejects 6x, 10x, 50x, and 250x across risk engine, quote builder, and worker openPaperPosition', async () => {
    const state = createDefaultState();
    const market = makeFreshMarket(180);
    const jup = new JupiterPerpsAdapter('');
    const feed = new LiveMarketFeed();
    (feed as unknown as { snapshots: Map<string, MarketSnapshot> }).snapshots.set('SOL', market);
    const store = new DurableStore('', false);
    const worker = new AutopilotWorker(store, feed, jup);

    assert.equal(MAX_LEVERAGE, 5);

    for (const badLev of [6, 10, 50, 250]) {
      // 1. Risk engine rejects requested leverage > 5x
      const r = evaluateTradeRisk({
        decision: {
          asset: 'SOL',
          action: 'LONG',
          confidence: 88,
          recommendedLeverage: 2,
          stopLossPrice: 176.4,
          takeProfitPrice: 188,
        },
        market,
        config: state.config,
        capital: state.capital,
        openPositions: [],
        requestedLeverage: badLev,
      });
      assert.equal(r.approved, false, `Expected risk engine to block ${badLev}x`);
      assert.ok(r.reasons.some((msg) => msg.includes('maximum leverage is 5x')));

      // 2. Quote builder rejects leverage > 5x
      await assert.rejects(
        () => jup.buildQuote({ market, side: 'LONG', collateralUsd: 250, leverage: badLev }),
        /universal GODS safety ceiling/i
      );

      // 3. Worker openPaperPosition rejects leverage > 5x BEFORE quoting
      const w = await worker.openPaperPosition({
        asset: 'SOL',
        side: 'LONG',
        decision: {
          id: `d-bad-${badLev}`,
          asset: 'SOL',
          timestamp: Date.now(),
          action: 'LONG',
          confidence: 90,
          engineSource: 'DETERMINISTIC_ONLY',
          aiModel: null,
          aiError: null,
          entryPrice: 180,
          entryConditions: 'test',
          stopLossPrice: 176.4,
          takeProfitPrice: 188,
          recommendedLeverage: badLev,
          expectedFeeUsd: 1,
          expectedFeeBps: 20,
          estimatedLiquidationPrice: 170,
          maxPermittedPositionUsd: 1000,
          reason: 'bad leverage test',
          riskApproved: true,
          riskRejectionReasons: [],
          deterministicScore: 80,
        },
        requestedLeverage: badLev,
      });
      assert.equal(w.ok, false, `Expected worker to block ${badLev}x`);
    }

    // Valid quote at 5x still reports actual Jupiter protocol tier cap separately
    const okQuote = await jup.buildQuote({ market, side: 'LONG', collateralUsd: 250, leverage: 5 });
    assert.equal(okQuote.leverage, 5);
    assert.equal(okQuote.godsMaxLeverage, 5);
    assert.equal(okQuote.maxAllowedLeverageForSize, 250);
  });

  it('blocks new entries when live pool fee, borrow rate, slippage, maintenance margin, or net R:R is invalid', async () => {
    const state = createDefaultState();
    const baseMarket = makeFreshMarket(180);

    // Missing live pool fee
    const noFeeMarket = makeFreshMarket(180, { poolInfo: null, rateSource: 'BASELINE_ESTIMATE', slippageVerified: false });
    const noFeeRes = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 88, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: noFeeMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(noFeeRes.approved, false);
    assert.ok(noFeeRes.reasons.some((r) => r.includes('pool fee unavailable')));
    assert.ok(noFeeRes.reasons.some((r) => r.includes('borrow rate unavailable')));
    assert.ok(noFeeRes.reasons.some((r) => r.includes('Slippage cannot be verified')));

    // Missing live borrow rate on poolInfo
    const noBorrowMarket = makeFreshMarket(180, {
      poolInfo: {
        ...baseMarket.poolInfo!,
        longBorrowRatePercentPerHour: Number.NaN,
      },
    });
    const noBorrowRes = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 88, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: noBorrowMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(noBorrowRes.approved, false);
    assert.ok(noBorrowRes.reasons.some((r) => r.includes('borrow rate unavailable')));

    // Quote builder also refuses missing live fee/borrow/slippage
    const jup = new JupiterPerpsAdapter('');
    await assert.rejects(() => jup.buildQuote({ market: noFeeMarket, side: 'LONG', collateralUsd: 250, leverage: 2 }));
    await assert.rejects(() => jup.buildQuote({ market: noBorrowMarket, side: 'LONG', collateralUsd: 250, leverage: 2 }));

    // Missing maintenance margin blocks liquidation establishment
    const badMmrConfig = structuredClone(state.config);
    badMmrConfig.risk.maintenanceMarginRatio = 0;
    const noMmrRes = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 88, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 188 },
      market: baseMarket,
      config: badMmrConfig,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(noMmrRes.approved, false);
    assert.ok(noMmrRes.reasons.some((r) => r.includes('maintenance margin')));
    assert.ok(noMmrRes.reasons.some((r) => r.includes('Liquidation distance cannot be established')));

    // Negative net reward-to-risk after round-trip costs is blocked
    const negRrRes = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 88, recommendedLeverage: 2, stopLossPrice: 176.4, takeProfitPrice: 180.05 },
      market: baseMarket,
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.equal(negRrRes.approved, false);
    assert.ok(negRrRes.reasons.some((r) => r.includes('Net reward-to-risk')));
  });

  it('enforces Smart Money closed-position verification, eligibility, pagination, dedup, stale rejection, refresh failure, and decision gate', async () => {
    const nowMs = Date.now();
    const wGood = (await Keypair.generate()).publicKey.toBase58();
    const wLowTrades = (await Keypair.generate()).publicKey.toBase58();

    // Closed vs open identification
    assert.equal(isClosedPositionRecord({ status: 'open', pnlAfterFeesUsd: 999 }), false);
    assert.equal(isClosedPositionRecord({ closed: false, pnlAfterFeesUsd: 999 }), false);
    assert.equal(isClosedPositionRecord({ closed: true, pnlAfterFeesUsd: 50 }), true);
    assert.equal(isClosedPositionRecord({ status: 'closed', pnlAfterFeesUsd: -10 }), true);

    // Build 55 winning/small-loss closed trades + 2 open positions (must be ignored)
    const buildHistory = (count: number, winAmt: number, lossAmt: number): RawJupiterPositionRecord[] => {
      const list: RawJupiterPositionRecord[] = [];
      for (let i = 0; i < count; i++) {
        list.push({
          asset: 'SOL',
          side: 'long',
          closed: true,
          closeTime: nowMs - (count - i) * 3_600_000,
          pnlAfterFeesUsd: i % 5 === 0 ? -lossAmt : winAmt,
        });
      }
      // Open positions must NOT inflate realized PnL or trade count
      list.push({ asset: 'SOL', side: 'short', status: 'open', pnlAfterFeesUsd: 50_000 });
      return list;
    };

    const goodMetrics = evaluateWalletHistory({
      positions: buildHistory(55, 40, 10),
      historicalTxCount: 80,
      nowMs,
    });
    assert.equal(goodMetrics.eligible, true, goodMetrics.rejectionReasons.join('; '));
    assert.equal(goodMetrics.closedPositionsVerified, 55);
    assert.equal(goodMetrics.openPositionsIgnored, 1);
    assert.ok((goodMetrics.realizedPnlUsd ?? 0) > 0);
    assert.ok((goodMetrics.maxDrawdownPct ?? 100) < 20);

    // High drawdown wallet rejected (+2500 peak -> -1500 drawdown = 60% >= 20%, net +2500 over 55 closed trades)
    const badDdPositions: RawJupiterPositionRecord[] = [
      ...Array.from({ length: 25 }, (_, i) => ({
        asset: 'SOL' as const,
        side: 'long' as const,
        closed: true,
        closeTime: nowMs - (55 - i) * 3_600_000,
        pnlAfterFeesUsd: 100,
      })),
      ...Array.from({ length: 15 }, (_, i) => ({
        asset: 'SOL' as const,
        side: 'long' as const,
        closed: true,
        closeTime: nowMs - (30 - i) * 3_600_000,
        pnlAfterFeesUsd: -100,
      })),
      ...Array.from({ length: 15 }, (_, i) => ({
        asset: 'SOL' as const,
        side: 'long' as const,
        closed: true,
        closeTime: nowMs - (15 - i) * 3_600_000,
        pnlAfterFeesUsd: 100,
      })),
    ];
    const badDd = evaluateWalletHistory({
      positions: badDdPositions,
      historicalTxCount: 80,
      nowMs,
    });
    assert.equal(badDd.eligible, false);
    assert.ok(badDd.rejectionReasons.some((r) => r.includes('drawdown')));

    // Insufficient history wallet rejected
    const shortHist = evaluateWalletHistory({
      positions: buildHistory(20, 50, 5),
      historicalTxCount: 25,
      nowMs,
    });
    assert.equal(shortHist.eligible, false);
    assert.ok(shortHist.rejectionReasons.some((r) => r.includes('Insufficient')));

    // Full provider: deduplication, signature pagination, active confirmation, stale rejection
    let clock = nowMs;
    let pageCalls = 0;
    const provider = new JupiterSmartMoneyProvider({
      walletsEnv: `${wGood}:Alpha,${wGood}:AlphaDuplicate,${wLowTrades}:Rookie`,
      staleAfterMs: 60_000,
      maxSigPages: 3,
      now: () => clock,
      fetchSignaturesPage: async (_addr, before) => {
        pageCalls += 1;
        if (!before) {
          return Array.from({ length: 50 }, (_, i) => ({ signature: `sig-p1-${i}` }));
        }
        return Array.from({ length: 20 }, (_, i) => ({ signature: `sig-p2-${i}` }));
      },
      fetchPositions: async (addr) => {
        if (addr === wGood) return buildHistory(55, 40, 10);
        return buildHistory(12, 20, 5);
      },
    });

    const active = await provider.refresh();
    assert.equal(active.status, 'ACTIVE');
    assert.equal(active.deduplicatedCount, 1);
    assert.equal(active.trackedWalletsCount, 2);
    assert.equal(active.eligibleWalletsCount, 1);
    assert.equal(active.rejectedWalletsCount, 1);
    assert.ok(pageCalls >= 4, 'Expected paginated signature fetches across wallets');
    assert.equal(provider.evaluateConfirmation('SOL', 'LONG').confirmed, true);
    assert.equal(provider.evaluateConfirmation('SOL', 'SHORT').confirmed, false);

    // Advance past stale window -> rejected cleanly
    clock += 120_000;
    const staleStatus = provider.getStatus();
    assert.equal(staleStatus.status, 'DEGRADED');
    assert.equal(provider.evaluateConfirmation('SOL', 'LONG').confirmed, false);

    // Refresh failure reports DEGRADED honestly
    const failProvider = new JupiterSmartMoneyProvider({
      walletsEnv: `${wGood}:Alpha`,
      fetchSignaturesPage: async () => {
        throw new Error('RPC rate limited');
      },
      fetchPositions: async () => [],
    });
    const failed = await failProvider.refresh();
    assert.equal(failed.status, 'DEGRADED');
    assert.equal(failed.providerHealthy, false);
    assert.ok(failed.lastError?.includes('RPC rate limited'));

    // Decision engine blocks automated entry when requireSmartMoneyConfirmation=true and provider is unverified
    const state = createDefaultState();
    state.config.risk.requireSmartMoneyConfirmation = true;
    state.config.useGeminiAnalysis = false;
    const blockedDecision = await generateHybridDecision({
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      seenIdempotencyKeys: new Set(),
      smartMoney: failProvider,
    });
    if (blockedDecision.action === 'LONG' || blockedDecision.action === 'SHORT') {
      assert.equal(blockedDecision.riskApproved, false);
      assert.ok(blockedDecision.riskRejectionReasons.some((r) => r.includes('Smart Money confirmation required')));
    }
  });
});

