import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import {
  calculateLiquidationPrice,
  evaluateTradeRisk,
} from './risk.ts';
import { JUPITER_OPEN_CLOSE_FEE_BPS } from './jupiter.ts';
import { SmartMoneyProvider } from './smartMoney.ts';
import {
  AIDecision,
  AutopilotConfig,
  CapitalState,
  DecisionAction,
  MarketSnapshot,
  MAX_LEVERAGE,
  Position,
} from './types.ts';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export interface DeterministicSignal {
  action: DecisionAction;
  confidence: number;
  score: number; // -100..+100
  recommendedLeverage: number;
  reason: string;
  entryConditions: string;
}

export function computeDeterministicSignal(
  market: MarketSnapshot,
  config: AutopilotConfig,
  openPosition?: Position
): DeterministicSignal {
  const ind = market.indicators;
  if (market.price <= 0 || market.stale || market.candles.length < 30) {
    return {
      action: openPosition ? 'HOLD' : 'HOLD',
      confidence: 0,
      score: 0,
      recommendedLeverage: config.risk.defaultLeverage,
      reason: market.error
        ? `Market feed degraded (${market.error}). Holding safely.`
        : 'Insufficient fresh candle data for signal validation.',
      entryConditions: 'Requires fresh non-stale 15m candle feed (>=30 bars).',
    };
  }

  let score = 0;
  const factors: string[] = [];

  // 1. EMA trend stack (9 / 21 / 50 / 200)
  if (ind.ema9 !== null && ind.ema21 !== null) {
    if (ind.ema9 > ind.ema21) {
      score += 22;
      factors.push('EMA9 > EMA21');
    } else {
      score -= 22;
      factors.push('EMA9 < EMA21');
    }
  }
  if (ind.ema21 !== null && ind.ema50 !== null) {
    if (ind.ema21 > ind.ema50) {
      score += 18;
      factors.push('EMA21 > EMA50');
    } else {
      score -= 18;
      factors.push('EMA21 < EMA50');
    }
  }
  if (ind.ema200 !== null) {
    if (market.price > ind.ema200) {
      score += 14;
      factors.push('Price > EMA200');
    } else {
      score -= 14;
      factors.push('Price < EMA200');
    }
  }

  // 2. RSI momentum / mean reversion filter
  if (ind.rsi14 !== null) {
    if (ind.rsi14 >= 52 && ind.rsi14 <= 68) {
      score += 15;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} bullish momentum`);
    } else if (ind.rsi14 <= 48 && ind.rsi14 >= 32) {
      score -= 15;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} bearish momentum`);
    } else if (ind.rsi14 > 74) {
      score -= 16;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} overbought fade`);
    } else if (ind.rsi14 < 26) {
      score += 16;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} oversold bounce`);
    }
  }

  // 3. MACD histogram direction
  if (ind.macd.histogram !== null) {
    if (ind.macd.histogram > 0) {
      score += 14;
      factors.push('MACD hist positive');
    } else if (ind.macd.histogram < 0) {
      score -= 14;
      factors.push('MACD hist negative');
    }
  }

  // 4. Volume confirmation
  if (ind.volumeRatio20 !== null && ind.volumeRatio20 > 1.25) {
    score = Math.round(score * 1.12);
    factors.push(`Volume ${ind.volumeRatio20.toFixed(2)}x avg`);
  }

  // 5. Reversal warning dampener
  if (ind.reversalWarning) {
    score = Math.round(score * 0.72);
    factors.push('reversal caution active');
  }

  score = Math.max(-100, Math.min(100, score));
  const absScore = Math.abs(score);

  // If position is already open, check exit reversal condition
  if (openPosition) {
    const againstLong = openPosition.side === 'LONG' && score <= -48;
    const againstShort = openPosition.side === 'SHORT' && score >= 48;
    if (againstLong || againstShort) {
      return {
        action: 'CLOSE',
        confidence: Math.min(92, Math.max(55, absScore)),
        score,
        recommendedLeverage: openPosition.leverage,
        reason: `Trend reversal detected against open ${openPosition.side}: ${factors.join(', ')}.`,
        entryConditions: 'Active position exit triggered by opposing multi-indicator alignment.',
      };
    }
    return {
      action: 'HOLD',
      confidence: Math.min(85, Math.max(40, absScore)),
      score,
      recommendedLeverage: openPosition.leverage,
      reason: `Maintaining ${openPosition.side} position; TP/SL active (${factors.join(', ')}).`,
      entryConditions: 'Wait for TP, SL, or opposing signal reversal.',
    };
  }

  // Entry direction decision
  let action: DecisionAction = 'HOLD';
  if (score >= 42 && (config.directionMode === 'LONG' || config.directionMode === 'BOTH')) {
    action = 'LONG';
  } else if (
    score <= -42 &&
    (config.directionMode === 'SHORT' || config.directionMode === 'BOTH')
  ) {
    action = 'SHORT';
  }

  // Dynamic conservative leverage scaled by volatility and confidence (V1.0 max 5x; X250 disabled)
  let lev = Math.min(config.risk.defaultLeverage, 5);
  if (ind.volatilityRegime === 'LOW' && absScore >= 75) {
    lev = Math.min(config.risk.maxLeverageCap, 3, 5);
  } else if (ind.volatilityRegime === 'ELEVATED' || ind.volatilityRegime === 'EXTREME') {
    lev = Math.max(1.2, Math.min(lev, 1.5));
  }
  lev = Math.min(lev, Math.min(config.risk.maxLeverageCap, 5));

  const confidence = Math.min(95, Math.max(20, Math.round(35 + absScore * 0.6)));
  const entryConditions =
    action === 'LONG'
      ? 'EMA alignment bullish, positive MACD momentum, RSI below overbought ceiling, fresh oracle feed.'
      : action === 'SHORT'
      ? 'EMA alignment bearish, negative MACD momentum, RSI above oversold floor, fresh oracle feed.'
      : 'Waiting for |score| >= 42 across EMA 9/21/50/200, RSI, MACD, and volume.';

  return {
    action,
    confidence,
    score,
    recommendedLeverage: Number(lev.toFixed(1)),
    reason: factors.length > 0 ? factors.join(', ') : 'Neutral structure across indicators.',
    entryConditions,
  };
}

export async function generateHybridDecision(params: {
  market: MarketSnapshot;
  config: AutopilotConfig;
  capital: CapitalState;
  openPositions: Position[];
  seenIdempotencyKeys: Set<string>;
  forceGemini?: boolean;
  smartMoney?: SmartMoneyProvider;
}): Promise<AIDecision> {
  const { market, config, capital, openPositions, seenIdempotencyKeys, forceGemini, smartMoney } = params;
  const openPos = openPositions.find(
    (p) => p.asset === market.asset && p.status !== 'CLOSED'
  );
  const det = computeDeterministicSignal(market, config, openPos);

  let action: DecisionAction = det.action;
  let confidence = det.confidence;
  let recommendedLeverage = det.recommendedLeverage;
  let reason = det.reason;
  let entryConditions = det.entryConditions;
  let engineSource: AIDecision['engineSource'] = 'DETERMINISTIC_ONLY';
  let aiModel: string | null = null;
  let aiError: string | null = null;

  const shouldCallGemini =
    config.useGeminiAnalysis &&
    !market.stale &&
    market.price > 0 &&
    (forceGemini || Math.abs(det.score) >= 35 || Boolean(openPos));

  if (shouldCallGemini) {
    const ai = getGeminiClient();
    if (!ai) {
      aiError = 'GEMINI_API_KEY not configured on server; running deterministic analysis only.';
    } else {
      try {
        aiModel = 'gemini-helium';
        const prompt = JSON.stringify({
          asset: market.asset,
          price: market.price,
          change24hPct: Number(market.change24hPct.toFixed(2)),
          indicators: market.indicators,
          fundingRateHourlyBps: market.fundingRateHourlyBps,
          borrowRateHourlyBps: market.borrowRateHourlyBps,
          estimatedSlippageBps: market.estimatedSlippageBps,
          liquidityTier: market.liquidityTier,
          jupiterPrice: market.jupiterPrice ?? null,
          priceDivergencePct: market.priceDivergencePct ?? null,
          poolInfo: market.poolInfo
            ? {
                longAvailableLiquidityUsd: market.poolInfo.longAvailableLiquidityUsd,
                shortAvailableLiquidityUsd: market.poolInfo.shortAvailableLiquidityUsd,
                longUtilizationPercent: market.poolInfo.longUtilizationPercent,
                shortUtilizationPercent: market.poolInfo.shortUtilizationPercent,
                openFeePercent: market.poolInfo.openFeePercent,
              }
            : null,
          deterministicBaseline: det,
          openPosition: openPos
            ? {
                side: openPos.side,
                entryPrice: openPos.entryPrice,
                leverage: openPos.leverage,
                unrealizedPnlUsd: Number(openPos.unrealizedPnlUsd.toFixed(2)),
              }
            : null,
          directionMode: config.directionMode,
          defaultLeverage: Math.min(config.risk.defaultLeverage, 2),
          maxLeverageCap: Math.min(config.risk.maxLeverageCap, 5),
        });

        const interaction = await ai.interactions.create({
          model: 'gemini-helium',
          system_instruction:
            'You are the GODS PERPS AI market analyst. Evaluate the JSON market telemetry and deterministic baseline. Return a disciplined perpetuals trading proposal (LONG, SHORT, HOLD, or CLOSE). Never recommend reckless leverage, martingale, or ignoring stop-losses. Keep reason concise (1-2 sentences) grounded strictly in the provided indicators.',
          input: prompt,
          generation_config: { thinking_level: 'low' },
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                action: {
                  type: 'string',
                  enum: ['LONG', 'SHORT', 'HOLD', 'CLOSE'],
                },
                confidence: { type: 'integer' },
                recommendedLeverage: { type: 'number' },
                entryConditions: { type: 'string' },
                reason: { type: 'string' },
              },
              required: [
                'action',
                'confidence',
                'recommendedLeverage',
                'entryConditions',
                'reason',
              ],
            },
          },
        });

        const text = interaction.output_text?.trim();
        if (!text) {
          throw new Error('Gemini returned empty response');
        }
        const parsed = JSON.parse(text) as {
          action: DecisionAction;
          confidence: number;
          recommendedLeverage: number;
          entryConditions: string;
          reason: string;
        };
        if (['LONG', 'SHORT', 'HOLD', 'CLOSE'].includes(parsed.action)) {
          action = parsed.action;
          confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || det.confidence)));
          recommendedLeverage = Math.max(
            1.1,
            Math.min(5, Number(parsed.recommendedLeverage) || det.recommendedLeverage)
          );
          entryConditions = String(parsed.entryConditions || det.entryConditions).slice(0, 240);
          reason = String(parsed.reason || det.reason).slice(0, 320);
          engineSource = 'HYBRID_GEMINI';
        }
      } catch (err) {
        aiError =
          err instanceof Error
            ? err.message
            : 'Gemini analysis request failed';
        engineSource = 'DETERMINISTIC_ONLY';
      }
    }
  }

  // Deterministic ATR-based stop-loss and take-profit
  const atrPct =
    market.indicators.atrPct !== null && market.indicators.atrPct > 0
      ? market.indicators.atrPct
      : config.risk.defaultStopLossPct / 1.5;
  const slPct = Math.max(0.8, Math.min(config.risk.defaultStopLossPct, atrPct * 1.5));
  const tpPct = Math.max(slPct * 1.9, config.risk.defaultTakeProfitPct);

  const rawStopLoss =
    market.price > 0 && (action === 'LONG' || action === 'SHORT')
      ? action === 'LONG'
        ? market.price * (1 - slPct / 100)
        : market.price * (1 + slPct / 100)
      : null;
  const rawTakeProfit =
    market.price > 0 && (action === 'LONG' || action === 'SHORT')
      ? action === 'LONG'
        ? market.price * (1 + tpPct / 100)
        : market.price * (1 - tpPct / 100)
      : null;

  // Run every AI proposal through deterministic risk controls
  const riskEval = evaluateTradeRisk({
    decision: {
      asset: market.asset,
      action,
      confidence,
      recommendedLeverage,
      stopLossPrice: rawStopLoss,
      takeProfitPrice: rawTakeProfit,
    },
    market,
    config,
    capital,
    openPositions,
    seenIdempotencyKeys,
  });

  const estSize = riskEval.positionSizeUsd || 0;
  const openFeeBps = market.poolInfo
    ? Math.round(market.poolInfo.openFeePercent * 100)
    : JUPITER_OPEN_CLOSE_FEE_BPS;
  const expectedFeeBps = openFeeBps * 2 + market.estimatedSlippageBps;
  const expectedFeeUsd = Number(((estSize * expectedFeeBps) / 10_000).toFixed(2));
  const estLiqPrice =
    riskEval.liquidationPrice ??
    (market.price > 0 && (action === 'LONG' || action === 'SHORT')
      ? calculateLiquidationPrice(market.price, recommendedLeverage, action)
      : null);

  // Optional Smart Money confirmation gate (advisory when off; mandatory block when requireSmartMoneyConfirmation=true)
  let smartMoneyConfirmed: boolean | null = null;
  let smartMoneyNote: string | null = null;
  const smReasons: string[] = [];
  if ((action === 'LONG' || action === 'SHORT') && smartMoney) {
    const check = smartMoney.evaluateConfirmation(market.asset, action);
    smartMoneyConfirmed = check.confirmed;
    smartMoneyNote = check.reason;
    if (config.risk.requireSmartMoneyConfirmation && !check.confirmed) {
      smReasons.push(`Smart Money confirmation required: ${check.reason}`);
    }
  } else if ((action === 'LONG' || action === 'SHORT') && config.risk.requireSmartMoneyConfirmation) {
    smartMoneyConfirmed = false;
    smartMoneyNote = 'Smart Money provider is NOT_CONFIGURED.';
    smReasons.push('Smart Money confirmation required, but provider is NOT_CONFIGURED.');
  }

  const allRejectionReasons = [...riskEval.reasons, ...smReasons];

  return {
    id: `dec-${crypto.randomBytes(4).toString('hex')}`,
    asset: market.asset,
    timestamp: Date.now(),
    action,
    confidence,
    engineSource,
    aiModel,
    aiError,
    entryPrice: market.price,
    entryConditions,
    stopLossPrice: riskEval.stopLossPrice ?? rawStopLoss,
    takeProfitPrice: riskEval.takeProfitPrice ?? rawTakeProfit,
    recommendedLeverage: Math.min(riskEval.effectiveLeverage || recommendedLeverage, MAX_LEVERAGE),
    expectedFeeUsd,
    expectedFeeBps,
    estimatedLiquidationPrice: estLiqPrice,
    maxPermittedPositionUsd: estSize,
    reason,
    riskApproved:
      action === 'CLOSE'
        ? Boolean(openPos)
        : action === 'HOLD'
        ? false
        : allRejectionReasons.length === 0,
    riskRejectionReasons:
      action === 'CLOSE' || action === 'HOLD' ? [] : allRejectionReasons,
    deterministicScore: det.score,
    smartMoneyConfirmed,
    smartMoneyNote,
  };
}
