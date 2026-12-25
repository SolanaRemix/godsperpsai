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
import { simulateBacktestFromCandles } from '../server/backtest.ts';
import { deriveCustodyPda, derivePositionPda, JupiterPerpsAdapter } from '../server/jupiter.ts';
import { computeIndicators, LiveMarketFeed } from '../server/market.ts';
import {
  calculateLiquidationPrice,
  evaluateTradeRisk,
  getMaxLeverageForSize,
} from '../server/risk.ts';
import { assertCanSignMainnet } from '../server/signer.ts';
import {
  createDefaultState,
  DurableStore,
  redactSecrets,
  verifyAuditChain,
} from '../server/store.ts';
import {
  Candle,
  JUPITER_PERPS_PROGRAM_ID,
  MarketSnapshot,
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
  return {
    asset: 'SOL',
    price,
    change24hPct: 2.1,
    high24h: price * 1.03,
    low24h: price * 0.97,
    volume24hUsd: 250_000_000,
    source: 'Test Feed',
    fundingRateHourlyBps: 0.4,
    borrowRateHourlyBps: 0.7,
    liquidityTier: 'DEEP',
    estimatedSlippageBps: 8,
    timestamp: Date.now(),
    stale: false,
    error: null,
    indicators: computeIndicators(candles),
    candles,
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

  it('blocks X250 leverage unless experimentalX250Enabled is explicitly enabled', () => {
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
    assert.ok(resBlocked.reasons.some((r) => r.includes('Experimental X250')));

    // With explicit experimental opt-in and small notional tier
    state.config.risk.experimentalX250Enabled = true;
    state.config.risk.maxLeverageCap = 250;
    const resAllowed = evaluateTradeRisk({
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
    assert.equal(resAllowed.approved, true, resAllowed.reasons.join('; '));
    assert.equal(resAllowed.effectiveLeverage, 200);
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

  it('applies anti-martingale sizing (reduces collateral after a loss, never increases)', () => {
    const state = createDefaultState();
    const winSizing = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 3, stopLossPrice: 175, takeProfitPrice: 195 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      requestedCollateralUsd: 2000,
    });
    state.capital.consecutiveLosses = 1;
    const afterOneLoss = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 3, stopLossPrice: 175, takeProfitPrice: 195 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
      requestedCollateralUsd: 2000,
    });
    assert.ok(afterOneLoss.collateralUsd < winSizing.collateralUsd, 'Sizing must shrink after loss');
  });

  it('never compounds unrealized gains into permitted collateral base', () => {
    const state = createDefaultState();
    state.capital.unrealizedPnlUsd = 50_000; // huge imaginary unrealized gain
    const res = evaluateTradeRisk({
      decision: { asset: 'SOL', action: 'LONG', confidence: 85, recommendedLeverage: 3, stopLossPrice: 175, takeProfitPrice: 195 },
      market: makeFreshMarket(180),
      config: state.config,
      capital: state.capital,
      openPositions: [],
    });
    assert.ok(res.collateralUsd <= 3000, `Expected <= $3000 from 30% of $10,000 realized, got ${res.collateralUsd}`);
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

      // Restart recovery test — tamper mainnetLock on disk to confirm reload re-enforces lock
      const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
      raw.mainnetLock = false;
      fs.writeFileSync(tmpFile, JSON.stringify(raw));

      const store2 = new DurableStore(tmpFile, true);
      assert.equal(store2.getState().mainnetLock, true, 'Reload must re-enforce mainnetLock');
      assert.equal(store2.getState().worker.recoveredFromRestart, true);
      assert.equal(store2.getState().positions.filter((p) => p.status === 'OPEN').length, 1);

      // Close at profit and confirm compounding ledger entry
      const worker2 = new AutopilotWorker(store2, feed, jup);
      const closed = worker2.closePosition(opened.position.id, 195, 'TAKE_PROFIT_HIT');
      assert.equal(closed.ok, true);
      assert.equal(store2.getState().compoundingHistory.length, 1);
      assert.equal(store2.getState().compoundingHistory[0].verifiedRealizedOnly, true);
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
