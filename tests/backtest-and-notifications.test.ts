import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  FundingRatePoint,
  runBacktestComparison,
  simulateBacktestFromCandles,
} from '../server/backtest.ts';
import {
  AlertWebhookService,
  isPrivateOrBlockedIp,
  signWebhookPayload,
  validateGenericWebhookUrl,
  validateTelegramCredentials,
} from '../server/alerts.ts';
import { LiveMarketFeed } from '../server/market.ts';
import { JupiterPerpsAdapter } from '../server/jupiter.ts';
import { DurableStore, getTodayUtcKey } from '../server/store.ts';
import { AssetSymbol, Candle, RiskConfig } from '../server/types.ts';
import { AutopilotWorker } from '../server/worker.ts';

function makeRiskConfig(overrides?: Partial<RiskConfig>): RiskConfig {
  return {
    targetNotionalUsd: 10_000,
    maxNotionalUsd: 10_000,
    riskPerTradePct: 1.0,
    maxAggregateOpenRiskPct: 2.0,
    maintenanceMarginRatio: 0.005,
    maxLeverageCap: 5,
    defaultLeverage: 3,
    experimentalX250Enabled: false,
    maxPositionExposurePct: 25,
    maxDailyLossPct: 10,
    maxAccountDrawdownPct: 25,
    maxOpenPositions: 2,
    maxConsecutiveLosses: 5,
    cooldownMinutesAfterLoss: 15,
    cooldownMinutesAfterClose: 2,
    minLiquidationDistancePct: 15,
    maxSlippageBps: 50,
    minConfidenceScore: 50,
    maxPriceStaleMs: 120_000,
    defaultStopLossPct: 2,
    defaultTakeProfitPct: 4.5,
    dailySpendingLimitUsd: 50_000,
    trailingStopEnabled: true,
    trailingStopAtrMult: 1.25,
    breakEvenTriggerR: 1.0,
    reinvestRealizedProfitPct: 0,
    ...overrides,
  };
}

function buildSyntheticCandles(
  startPrice: number,
  bars: number,
  timeframeMs: number,
  driftPattern: (i: number) => number,
  volScale = 0.008
): Candle[] {
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const candles: Candle[] = [];
  let price = startPrice;
  for (let i = 0; i < bars; i++) {
    const ret = driftPattern(i);
    const open = price;
    const close = Math.max(1, open * (1 + ret));
    const range = Math.max(Math.abs(close - open), open * volScale);
    const high = Math.max(open, close) + range * 0.45;
    const low = Math.max(0.5, Math.min(open, close) - range * 0.45);
    candles.push({
      timestamp: baseTs + i * timeframeMs,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 100_000 + (i % 15) * 8_000 + Math.abs(ret) * 2_000_000,
    });
    price = close;
  }
  return candles;
}

function buildConstantFunding(candles: Candle[], fundingBps8h: number): FundingRatePoint[] {
  const stepMs = 8 * 3600_000;
  const start = candles[0].timestamp;
  const end = candles[candles.length - 1].timestamp;
  const out: FundingRatePoint[] = [];
  for (let ts = start; ts <= end; ts += stepMs) {
    out.push({ timestamp: ts, fundingBps8h });
  }
  return out;
}

describe('Comprehensive Backtesting Engine (SOL/BTC/ETH + Funding + Volatility + Hybrid AI)', () => {
  it('simulates SOL, BTC, and ETH with funding, realized volatility, and extended risk-adjusted metrics', () => {
    const tfMs = 3600_000;
    const bars = 240;
    const drift = (i: number) => {
      // Alternating clean trends so both LONG and SHORT signals can emerge
      const cycle = Math.sin(i / 18);
      return cycle * 0.006 + (i % 7 === 0 ? 0.001 : -0.0004);
    };

    const sol = buildSyntheticCandles(150, bars, tfMs, drift, 0.01);
    const btc = buildSyntheticCandles(90_000, bars, tfMs, (i) => drift(i) * 0.6, 0.006);
    const eth = buildSyntheticCandles(3_200, bars, tfMs, (i) => drift(i) * 0.85, 0.008);

    const risk = makeRiskConfig();
    const res = simulateBacktestFromCandles(
      {
        assets: ['SOL', 'BTC', 'ETH'],
        timeframe: '1h',
        lookbackBars: bars,
        initialCapitalUsd: 10_000,
        directionMode: 'BOTH',
        strategyMode: 'DETERMINISTIC',
        risk,
      },
      [
        {
          asset: 'SOL',
          candles: sol,
          source: 'SYNTHETIC_SOL',
          fundingRates: buildConstantFunding(sol, 2.5),
          fundingSource: 'LIVE_BINANCE_FUNDING',
        },
        {
          asset: 'BTC',
          candles: btc,
          source: 'SYNTHETIC_BTC',
          fundingRates: buildConstantFunding(btc, 1.0),
          fundingSource: 'LIVE_BINANCE_FUNDING',
        },
        {
          asset: 'ETH',
          candles: eth,
          source: 'SYNTHETIC_ETH',
          fundingRates: buildConstantFunding(eth, -0.5),
          fundingSource: 'MODELED_FROM_VOLATILITY',
        },
      ]
    );

    assert.deepEqual(res.assets, ['SOL', 'BTC', 'ETH']);
    assert.equal(res.strategyMode, 'DETERMINISTIC');
    assert.equal(res.assetSummaries.length, 3);
    assert.ok(res.dateRangeStart != null && res.dateRangeEnd != null);
    assert.ok(res.dateRangeEnd! > res.dateRangeStart!);
    assert.ok((res.avgAnnualizedVolPct ?? 0) > 0);
    assert.ok((res.peakAnnualizedVolPct ?? 0) >= (res.avgAnnualizedVolPct ?? 0));
    assert.equal(res.volatilityBreakdown?.length, 4);
    assert.equal(
      res.volatilityBreakdown?.map((b) => b.regime).join(','),
      'LOW,NORMAL,ELEVATED,EXTREME'
    );
    assert.ok(Number.isFinite(res.totalFundingPaidUsd));
    assert.ok(Number.isFinite(res.totalFeesUsd));
    assert.ok((res.maxConsecutiveWins ?? 0) >= 0);
    assert.ok((res.maxConsecutiveLosses ?? 0) >= 0);
    assert.equal(res.assetSummaries[0].fundingSource, 'LIVE_BINANCE_FUNDING');
    assert.equal(res.assetSummaries[2].fundingSource, 'MODELED_FROM_VOLATILITY');
    assert.ok(res.equityCurve.length > 0);
    assert.ok(res.equityCurve.some((pt) => typeof pt.volatilityPct === 'number' && pt.volatilityPct > 0));
    assert.ok(res.equityCurve.some((pt) => typeof pt.fundingBps8h === 'number'));
    assert.ok(
      res.equityCurve.every(
        (pt) =>
          (pt.volatilityPct === undefined || Number.isFinite(pt.volatilityPct)) &&
          (pt.fundingBps8h === undefined || Number.isFinite(pt.fundingBps8h))
      )
    );
    assert.ok(res.totalTrades > 0, 'expected synthetic trending candles to generate at least 1 trade');
    assert.ok(res.sortinoRatio === null || Number.isFinite(res.sortinoRatio));
    assert.ok(res.calmarRatio === null || Number.isFinite(res.calmarRatio));
    assert.ok(res.payoffRatio === null || Number.isFinite(res.payoffRatio));
  });

  it('accrues signed funding correctly: LONG pays positive funding, SHORT receives positive funding', () => {
    const tfMs = 3600_000;
    const bars = 240;
    const cyclicDrift = (i: number) => Math.sin(i / 18) * 0.006 + (i % 7 === 0 ? 0.001 : -0.0004);
    const candles = buildSyntheticCandles(150, bars, tfMs, cyclicDrift, 0.01);
    const highPosFunding = buildConstantFunding(candles, 12.0); // 12 bps / 8h

    const longRes = simulateBacktestFromCandles(
      {
        assets: ['SOL'],
        timeframe: '1h',
        lookbackBars: bars,
        initialCapitalUsd: 5_000,
        directionMode: 'LONG',
        risk: makeRiskConfig({ minConfidenceScore: 40, defaultTakeProfitPct: 12, defaultStopLossPct: 5, trailingStopEnabled: false }),
      },
      [{ asset: 'SOL', candles, source: 'TEST_LONG', fundingRates: highPosFunding, fundingSource: 'LIVE_BINANCE_FUNDING' }]
    );

    const shortRes = simulateBacktestFromCandles(
      {
        assets: ['SOL'],
        timeframe: '1h',
        lookbackBars: bars,
        initialCapitalUsd: 5_000,
        directionMode: 'SHORT',
        risk: makeRiskConfig({ minConfidenceScore: 40, defaultTakeProfitPct: 12, defaultStopLossPct: 5, trailingStopEnabled: false }),
      },
      [{ asset: 'SOL', candles, source: 'TEST_SHORT', fundingRates: highPosFunding, fundingSource: 'LIVE_BINANCE_FUNDING' }]
    );

    assert.ok(longRes.totalTrades > 0, 'expected LONG trades to open');
    assert.ok(shortRes.totalTrades > 0, 'expected SHORT trades to open');
    assert.ok((longRes.totalFundingPaidUsd ?? 0) > 0, `expected LONG to pay positive funding, got ${longRes.totalFundingPaidUsd}`);
    assert.ok((shortRes.totalFundingPaidUsd ?? 0) < 0, `expected SHORT to receive positive funding (negative paid), got ${shortRes.totalFundingPaidUsd}`);
  });

  it('compares HYBRID_AI vs DETERMINISTIC over identical SOL/BTC/ETH data and returns exact deltas', async () => {
    const tfMs = 3600_000;
    const bars = 220;
    const choppyDrift = (i: number) => Math.sin(i / 14) * 0.009 + Math.cos(i / 5) * 0.005;
    const preloadedCandles: Partial<Record<AssetSymbol, { candles: Candle[]; source: string }>> = {
      SOL: { candles: buildSyntheticCandles(160, bars, tfMs, choppyDrift, 0.015), source: 'TEST_SOL' },
      BTC: { candles: buildSyntheticCandles(92_000, bars, tfMs, (i) => choppyDrift(i) * 0.7, 0.011), source: 'TEST_BTC' },
      ETH: { candles: buildSyntheticCandles(3_100, bars, tfMs, (i) => choppyDrift(i) * 0.85, 0.013), source: 'TEST_ETH' },
    };
    const preloadedFunding = {
      SOL: { rates: buildConstantFunding(preloadedCandles.SOL!.candles, 4.0), source: 'LIVE_BINANCE_FUNDING' as const },
      BTC: { rates: buildConstantFunding(preloadedCandles.BTC!.candles, 1.5), source: 'LIVE_BINANCE_FUNDING' as const },
      ETH: { rates: buildConstantFunding(preloadedCandles.ETH!.candles, 2.0), source: 'LIVE_BINANCE_FUNDING' as const },
    };

    const comparison = await runBacktestComparison({
      assets: ['SOL', 'BTC', 'ETH'],
      timeframe: '1h',
      lookbackBars: bars,
      initialCapitalUsd: 10_000,
      directionMode: 'BOTH',
      risk: makeRiskConfig({ minConfidenceScore: 45 }),
      includeAiReview: false,
      preloadedCandles,
      preloadedFunding,
    });

    assert.equal(comparison.deterministic.strategyMode, 'DETERMINISTIC');
    assert.equal(comparison.hybridAi.strategyMode, 'HYBRID_AI');
    assert.equal(
      comparison.deltas.returnPctDelta,
      Number((comparison.hybridAi.totalReturnPct - comparison.deterministic.totalReturnPct).toFixed(2))
    );
    assert.equal(
      comparison.deltas.winRatePctDelta,
      Number((comparison.hybridAi.winRatePct - comparison.deterministic.winRatePct).toFixed(1))
    );
    assert.equal(
      comparison.deltas.maxDrawdownPctDelta,
      Number((comparison.hybridAi.maxDrawdownPct - comparison.deterministic.maxDrawdownPct).toFixed(2))
    );
    assert.equal(
      comparison.deltas.tradesDelta,
      comparison.hybridAi.totalTrades - comparison.deterministic.totalTrades
    );
    assert.ok((comparison.hybridAi.aiFilteredSignals ?? 0) >= 0);
  });
});

describe('Real-Time Notification Worker (Telegram, Signed HTTPS Webhooks, Retry Queue, Daily PnL)', () => {
  it('blocks unsafe webhook targets (http, loopback, private ranges, cloud metadata, internal suffixes, creds, fragments)', () => {
    const blockedUrls = [
      'http://example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://10.0.0.5/hook',
      'https://172.16.10.2/hook',
      'https://192.168.1.50/hook',
      'https://100.64.0.1/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://svc.cluster.local/hook',
      'https://billing.internal/hook',
      'https://user:pass@example.com/hook',
      'https://example.com/hook#frag',
    ];
    for (const url of blockedUrls) {
      const check = validateGenericWebhookUrl(url);
      assert.equal(check.valid, false, `expected URL to be rejected: ${url}`);
    }

    assert.equal(isPrivateOrBlockedIp('93.184.216.34'), false);
    assert.equal(isPrivateOrBlockedIp('10.25.0.1'), true);
    assert.equal(isPrivateOrBlockedIp('::ffff:169.254.169.254'), true);

    const valid = validateGenericWebhookUrl('https://93.184.216.34/api/gods-alerts');
    assert.equal(valid.valid, true);
    assert.equal(valid.hostname, '93.184.216.34');

    const badTg = validateTelegramCredentials('not-a-token', '12345');
    assert.equal(badTg.valid, false);
    const goodTg = validateTelegramCredentials('123456789:ABCDEF1234567890abcdefghij', '-1001234567890');
    assert.equal(goodTg.valid, true);
  });

  it('produces deterministic HMAC-SHA256 webhook signatures', () => {
    const secret = 'super-strong-signing-secret-123';
    const ts = '2026-12-27T18:00:00.000Z';
    const body = JSON.stringify({ event: 'positionOpened', asset: 'SOL' });
    const sig = signWebhookPayload(secret, ts, body);
    const expected =
      'sha256=' +
      crypto.createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex');
    assert.equal(sig, expected);
  });

  it('signs outbound webhooks, sends plain-text Telegram alerts, retries 500/429, skips retry on 400, and deduplicates bursts', async () => {
    const store = new DurableStore('/tmp/gods-test-alerts-unused.json', false);
    const service = new AlertWebhookService(store);
    const secret = 'whsec_test_secret_123456789';
    assert.equal(service.setMemoryGenericWebhook('https://93.184.216.34/hooks/alerts', secret).ok, true);
    assert.equal(service.setMemoryTelegram('123456789:ABCDEF1234567890abcdefghij', '-1001234567890').ok, true);
    // Reject short secrets
    assert.equal(service.setMemoryGenericWebhook('https://93.184.216.34/hooks/alerts', 'short').ok, false);

    const captured: Array<{ url: string; init: RequestInit }> = [];
    let nextWebhookStatuses: number[] = [500, 200]; // fail first with 500, succeed on retry flush
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      captured.push({ url, init: init ?? {} });
      if (url.includes('93.184.216.34')) {
        const status = nextWebhookStatuses.shift() ?? 200;
        return new Response(JSON.stringify({ ok: status < 300 }), { status });
      }
      if (url.includes('api.telegram.org')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('unexpected', { status: 404 });
    }) as typeof fetch;

    try {
      // 1. Dispatch positionOpened -> Telegram succeeds, Webhook gets 500 -> RETRYING queued
      const first = await service.dispatch({
        eventKey: 'positionOpened',
        severity: 'INFO',
        title: 'Opened SOL LONG',
        body: '3x LONG SOL entered at $150.00',
        dedupeKey: 'open:sol:1',
        fields: [{ name: 'Leverage', value: '3x' }],
      });
      const whRec = first.find((r) => r.channel === 'WEBHOOK')!;
      const tgRec = first.find((r) => r.channel === 'TELEGRAM')!;
      assert.equal(tgRec.status, 'SENT');
      assert.equal(whRec.status, 'RETRYING');
      assert.equal(service.getWorkerStats().queueDepth, 1);

      // Verify webhook HMAC header and redirect:'error'
      const whCall = captured.find((c) => c.url.includes('93.184.216.34'))!;
      assert.equal(whCall.init.redirect, 'error');
      const headers = whCall.init.headers as Record<string, string>;
      const rawBody = String(whCall.init.body);
      assert.equal(
        headers['X-GodsPerps-Signature'],
        signWebhookPayload(secret, headers['X-GodsPerps-Timestamp'], rawBody)
      );
      assert.equal(headers['X-GodsPerps-Event'], 'positionOpened');

      // Verify Telegram sends plain text (no parse_mode HTML)
      const tgCall = captured.find((c) => c.url.includes('api.telegram.org'))!;
      assert.equal(tgCall.init.redirect, 'error');
      const tgBody = JSON.parse(String(tgCall.init.body)) as Record<string, unknown>;
      assert.equal('parse_mode' in tgBody, false);
      assert.ok(String(tgBody.text).includes('Opened SOL LONG'));

      // 2. Duplicate dedupeKey is suppressed
      const dup = await service.dispatch({
        eventKey: 'positionOpened',
        severity: 'INFO',
        title: 'Opened SOL LONG',
        body: 'duplicate burst',
        dedupeKey: 'open:sol:1',
      });
      assert.equal(dup.length, 0);
      assert.equal(service.getWorkerStats().dedupedCount, 1);

      // 3. Flush retry queue -> webhook retries and succeeds
      const flushed = await service.flushQueue({ ignoreBackoff: true });
      assert.equal(flushed.processed, 1);
      assert.equal(flushed.sent, 1);
      assert.equal(service.getWorkerStats().queueDepth, 0);

      // 4. HTTP 400 is non-retryable
      nextWebhookStatuses = [400];
      const badReq = await service.dispatch(
        {
          eventKey: 'stopLossOrTakeProfit',
          severity: 'WARN',
          title: 'SL Triggered',
          body: 'SOL stopped out',
        },
        { channel: 'WEBHOOK' }
      );
      assert.equal(badReq[0].status, 'FAILED');
      assert.equal(service.getWorkerStats().queueDepth, 0);

      // 5. HTTP 429 is retryable
      nextWebhookStatuses = [429];
      const rateLimited = await service.dispatch(
        {
          eventKey: 'riskBreach',
          severity: 'RISK',
          title: 'Daily loss cap hit',
          body: 'Blocked new entry',
        },
        { channel: 'WEBHOOK' }
      );
      assert.equal(rateLimited[0].status, 'RETRYING');
      assert.equal(service.getWorkerStats().queueDepth, 1);

      // 6. Risk breach throttling (same title within 30s)
      const throttled = await service.dispatch(
        {
          eventKey: 'riskBreach',
          severity: 'RISK',
          title: 'Daily loss cap hit',
          body: 'Blocked again',
        },
        { channel: 'WEBHOOK' }
      );
      assert.equal(throttled.length, 0);

      // 7. Daily PnL Summary dedupes per dayKey unless forced
      nextWebhookStatuses = [200, 200];
      const summary = {
        dayKey: '2026-12-27',
        network: 'PAPER',
        realizedPnlUsd: 245.5,
        unrealizedPnlUsd: -18.25,
        totalEquityUsd: 10227.25,
        drawdownPct: 0.4,
        openPositionsCount: 1,
        tradesClosedToday: 4,
        winsToday: 3,
        lossesToday: 1,
        feesPaidTotalUsd: 12.4,
        consecutiveLosses: 0,
      };
      const firstSummary = await service.sendDailyPnlSummary(summary, { channel: 'WEBHOOK' });
      assert.equal(firstSummary.length, 1);
      assert.equal(firstSummary[0].status, 'SENT');
      const dupSummary = await service.sendDailyPnlSummary(summary, { channel: 'WEBHOOK' });
      assert.equal(dupSummary.length, 0);
      const forcedSummary = await service.sendDailyPnlSummary(summary, { channel: 'WEBHOOK', force: true });
      assert.equal(forcedSummary.length, 1);
      assert.equal(forcedSummary[0].status, 'SENT');
    } finally {
      globalThis.fetch = originalFetch;
      service.stopWorker();
    }
  });

  it('builds accurate daily PnL summaries from AutopilotWorker state', () => {
    const today = getTodayUtcKey();
    const store = new DurableStore('/tmp/gods-test-worker-summary.json', false);
    store.mutate((s) => {
      s.capital.realizedProfitDayKey = today;
      s.capital.realizedProfitTodayUsd = 180.75;
      s.capital.unrealizedPnlUsd = 22.5;
      s.capital.totalFeesPaidUsd = 14.2;
      s.capital.consecutiveLosses = 1;
      s.capital.currentDrawdownPct = 1.25;
      s.positions = [
        {
          id: 'pos-win',
          asset: 'SOL',
          side: 'LONG',
          status: 'CLOSED',
          mode: 'PAPER',
          entryPrice: 140,
          markPrice: 150,
          exitPrice: 150,
          collateralUsd: 500,
          sizeUsd: 1500,
          leverage: 3,
          liquidationPrice: 95,
          stopLossPrice: 135,
          takeProfitPrice: 155,
          unrealizedPnlUsd: 0,
          realizedPnlUsd: 210,
          feesPaidUsd: 6,
          openedAt: Date.now() - 3600_000,
          closedAt: Date.now() - 1000,
          closeReason: 'TAKE_PROFIT',
        } as unknown as typeof s.positions[number],
        {
          id: 'pos-loss',
          asset: 'BTC',
          side: 'SHORT',
          status: 'CLOSED',
          mode: 'PAPER',
          entryPrice: 90000,
          markPrice: 90500,
          exitPrice: 90500,
          collateralUsd: 500,
          sizeUsd: 1500,
          leverage: 3,
          liquidationPrice: 118000,
          stopLossPrice: 91000,
          takeProfitPrice: 87000,
          unrealizedPnlUsd: 0,
          realizedPnlUsd: -29.25,
          feesPaidUsd: 8.2,
          openedAt: Date.now() - 7200_000,
          closedAt: Date.now() - 500,
          closeReason: 'STOP_LOSS',
        } as unknown as typeof s.positions[number],
      ];
    });

    const market = new LiveMarketFeed();
    const jupiter = new JupiterPerpsAdapter();
    const alerts = new AlertWebhookService(store);
    const worker = new AutopilotWorker(store, market, jupiter, 30_000, alerts);
    const summary = worker.buildDailyPnlSummary(today);

    assert.equal(summary.dayKey, today);
    assert.equal(summary.realizedPnlUsd, 180.75);
    assert.equal(summary.unrealizedPnlUsd, 22.5);
    assert.equal(summary.tradesClosedToday, 2);
    assert.equal(summary.winsToday, 1);
    assert.equal(summary.lossesToday, 1);
    assert.equal(summary.openPositionsCount, 0);
    assert.equal(summary.feesPaidTotalUsd, 14.2);
    assert.equal(summary.consecutiveLosses, 1);
  });
});

describe('Server Route Wiring & Role Guards (Backtest Compare + Notification Worker)', () => {
  it('enforces 401 auth guards on new mutating routes and exposes worker telemetry on alerts status', async () => {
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
    const base = `http://127.0.0.1:${port}`;
    try {
      const statusRes = await fetch(`${base}/api/alerts/status`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        webhookConfigured: boolean;
        worker: { workerRunning: boolean; queueDepth: number };
        preferences: { webhookEnabled: boolean; events: { dailyPnlSummary: boolean } };
      };
      assert.equal(typeof statusBody.webhookConfigured, 'boolean');
      assert.equal(typeof statusBody.worker.queueDepth, 'number');
      assert.equal(statusBody.preferences.events.dailyPnlSummary, true);

      for (const route of [
        '/api/backtest/compare',
        '/api/alerts/webhook',
        '/api/alerts/daily-summary',
        '/api/alerts/queue/flush',
      ]) {
        const res = await fetch(`${base}${route}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 401, `expected 401 for unauthenticated POST ${route}, got ${res.status}`);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.stop();
    }
  });
});
