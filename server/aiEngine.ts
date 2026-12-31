import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import { JUPITER_OPEN_CLOSE_FEE_BPS } from './jupiter.ts';
import { computeMultiTimeframeConfirmations } from './market.ts';
import {
  detectMarketRegime,
  evaluateExpectedValueGate,
} from './profitability.ts';
import {
  calculateLiquidationPrice,
  evaluateTradeRisk,
} from './risk.ts';
import { SmartMoneyProvider } from './smartMoney.ts';
import {
  AIDecision,
  AutopilotConfig,
  CapitalState,
  DecisionAction,
  MarketSnapshot,
  MAX_LEVERAGE,
  Position,
  TradeSide,
} from './types.ts';

export const NATIVE_SMART_AI_MODEL = 'gods-native-jupiter-quant-v1';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export interface IndependentSideEvaluation {
  longScore: number; // 0..100
  shortScore: number; // 0..100
  longFamilies: string[];
  shortFamilies: string[];
  factors: string[];
  mtfAgreementPct: number;
  mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
}

/**
 * Evaluates LONG and SHORT independently across strictly non-correlated evidence families
 * (max 1 confirmation family credit per category so correlated indicators like RSI+MACD
 * or EMA9/21+EMA21/50 are never double-counted as separate independent confirmations).
 */
export function evaluateIndependentSideScores(
  market: MarketSnapshot,
  smartMoney?: SmartMoneyProvider
): IndependentSideEvaluation {
  const ind = market.indicators;
  let longScore = 0;
  let shortScore = 0;
  const longFamilies: string[] = [];
  const shortFamilies: string[] = [];
  const factors: string[] = [];

  // Family 1: TREND_STRUCTURE (EMA 9/21/50/200 stack + HH/HL vs LH/LL structure + ADX14) — max 30 pts
  let trendLongPts = 0;
  let trendShortPts = 0;
  if (ind.ema9 !== null && ind.ema21 !== null) {
    if (ind.ema9 > ind.ema21) {
      trendLongPts += 11;
      factors.push('EMA9>EMA21');
    } else if (ind.ema9 < ind.ema21) {
      trendShortPts += 11;
      factors.push('EMA9<EMA21');
    }
  }
  if (ind.ema21 !== null && ind.ema50 !== null) {
    if (ind.ema21 > ind.ema50) trendLongPts += 8;
    else if (ind.ema21 < ind.ema50) trendShortPts += 8;
  }
  if (ind.ema200 !== null) {
    if (market.price > ind.ema200) trendLongPts += 5;
    else if (market.price < ind.ema200) trendShortPts += 5;
  }
  if (ind.marketStructure === 'UPTREND_HH_HL') {
    trendLongPts += 6;
    factors.push('Structure HH/HL');
  } else if (ind.marketStructure === 'DOWNTREND_LH_LL') {
    trendShortPts += 6;
    factors.push('Structure LH/LL');
  }
  if (ind.adx14 !== null && ind.adx14 !== undefined && ind.adx14 >= 20) {
    if ((ind.plusDi14 ?? 0) > (ind.minusDi14 ?? 0)) trendLongPts = Math.min(30, trendLongPts + 4);
    else if ((ind.minusDi14 ?? 0) > (ind.plusDi14 ?? 0)) trendShortPts = Math.min(30, trendShortPts + 4);
    factors.push(`ADX ${ind.adx14.toFixed(1)}`);
  }
  longScore += Math.min(30, trendLongPts);
  shortScore += Math.min(30, trendShortPts);
  if (trendLongPts >= 14) longFamilies.push('TREND_STRUCTURE');
  if (trendShortPts >= 14) shortFamilies.push('TREND_STRUCTURE');

  // Family 2: MOMENTUM (RSI + MACD unified as ONE family to prevent correlated double-counting) — max 24 pts
  let momLongPts = 0;
  let momShortPts = 0;
  if (ind.rsi14 !== null) {
    if (ind.rsi14 >= 52 && ind.rsi14 <= 70) {
      momLongPts += 12;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} bullish`);
    } else if (ind.rsi14 <= 48 && ind.rsi14 >= 30) {
      momShortPts += 12;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} bearish`);
    } else if (ind.rsi14 > 75) {
      momShortPts += 10;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} overbought`);
    } else if (ind.rsi14 < 25) {
      momLongPts += 10;
      factors.push(`RSI ${ind.rsi14.toFixed(1)} oversold`);
    }
  }
  if (ind.macd.histogram !== null) {
    if (ind.macd.histogram > 0) {
      momLongPts += 12;
      factors.push('MACD+');
    } else if (ind.macd.histogram < 0) {
      momShortPts += 12;
      factors.push('MACD-');
    }
  }
  longScore += Math.min(24, momLongPts);
  shortScore += Math.min(24, momShortPts);
  if (momLongPts >= 12) longFamilies.push('MOMENTUM');
  if (momShortPts >= 12) shortFamilies.push('MOMENTUM');

  // Family 3: VOLUME_FLOW (VWAP + Volume Delta + Volume Ratio unified as ONE family) — max 18 pts
  let flowLongPts = 0;
  let flowShortPts = 0;
  if (ind.vwap !== null && ind.vwap !== undefined && ind.vwap > 0) {
    if (market.price > ind.vwap) {
      flowLongPts += 8;
      factors.push('Price>VWAP');
    } else if (market.price < ind.vwap) {
      flowShortPts += 8;
      factors.push('Price<VWAP');
    }
  }
  if (ind.volumeDeltaPct !== null && ind.volumeDeltaPct !== undefined) {
    if (ind.volumeDeltaPct >= 8) {
      flowLongPts += 8;
      factors.push(`VolDelta +${ind.volumeDeltaPct.toFixed(1)}%`);
    } else if (ind.volumeDeltaPct <= -8) {
      flowShortPts += 8;
      factors.push(`VolDelta ${ind.volumeDeltaPct.toFixed(1)}%`);
    }
  }
  if (ind.volumeRatio20 !== null && ind.volumeRatio20 >= 1.15) {
    if (flowLongPts > flowShortPts) flowLongPts += 4;
    else if (flowShortPts > flowLongPts) flowShortPts += 4;
    factors.push(`Vol ${ind.volumeRatio20.toFixed(2)}x`);
  }
  longScore += Math.min(18, flowLongPts);
  shortScore += Math.min(18, flowShortPts);
  if (flowLongPts >= 8) longFamilies.push('VOLUME_FLOW');
  if (flowShortPts >= 8) shortFamilies.push('VOLUME_FLOW');

  // Family 4: MTF_ALIGNMENT (1m / 5m / 15m / 1h / 4h confirmation) — max 16 pts
  const mtf =
    market.multiTimeframe ??
    (market.candles.length >= 30 ? computeMultiTimeframeConfirmations(market.candles) : null);
  const mtfAgreementPct = mtf?.agreementPct ?? 0;
  const mtfBias = mtf?.dominantBias ?? 'NEUTRAL';
  if (mtf && mtf.availableCount > 0) {
    if (mtf.dominantBias === 'BULLISH' && mtf.agreementPct >= 50) {
      longScore += Math.round((mtf.agreementPct / 100) * 16);
      longFamilies.push('MTF_ALIGNMENT');
      factors.push(`MTF ${mtf.bullishCount}/${mtf.availableCount} BULL`);
    } else if (mtf.dominantBias === 'BEARISH' && mtf.agreementPct >= 50) {
      shortScore += Math.round((mtf.agreementPct / 100) * 16);
      shortFamilies.push('MTF_ALIGNMENT');
      factors.push(`MTF ${mtf.bearishCount}/${mtf.availableCount} BEAR`);
    }
  }

  // Family 5: MICROSTRUCTURE (Jupiter Perps JLP liquidity + utilization skew + borrow/funding carry) — max 12 pts
  const spreadOk =
    market.liquidityTier !== 'THIN' &&
    market.estimatedSlippageBps <= 20 &&
    (ind.spreadBps === null || ind.spreadBps === undefined || ind.spreadBps <= 25);
  if (spreadOk) {
    let microLongPts = 0;
    let microShortPts = 0;

    // Low/normal funding supports directional carry without crowding
    const longCarryOk = market.fundingRateHourlyBps <= 1.2;
    const shortCarryOk = market.fundingRateHourlyBps >= -1.2;
    if (longCarryOk && longScore >= shortScore) microLongPts += 8;
    if (shortCarryOk && shortScore >= longScore) microShortPts += 8;

    // Live Jupiter Perps pool telemetry: reward deep JLP liquidity & cheaper uncrowded side
    const pool = market.poolInfo;
    if (pool) {
      if (pool.longAvailableLiquidityUsd >= 1_000_000 && pool.longUtilizationPercent < 75) {
        if (pool.longBorrowRatePercentPerHour <= pool.shortBorrowRatePercentPerHour) {
          microLongPts = Math.min(12, microLongPts + 4);
          factors.push(`JLP Long Carry (${pool.longUtilizationPercent.toFixed(0)}% util)`);
        }
      } else if (pool.longUtilizationPercent >= 85) {
        microLongPts = Math.max(0, microLongPts - 4);
        factors.push(`JLP Long Crowded (${pool.longUtilizationPercent.toFixed(0)}%)`);
      }

      if (pool.shortAvailableLiquidityUsd >= 1_000_000 && pool.shortUtilizationPercent < 75) {
        if (pool.shortBorrowRatePercentPerHour <= pool.longBorrowRatePercentPerHour) {
          microShortPts = Math.min(12, microShortPts + 4);
          factors.push(`JLP Short Carry (${pool.shortUtilizationPercent.toFixed(0)}% util)`);
        }
      } else if (pool.shortUtilizationPercent >= 85) {
        microShortPts = Math.max(0, microShortPts - 4);
        factors.push(`JLP Short Crowded (${pool.shortUtilizationPercent.toFixed(0)}%)`);
      }
    }

    if (microLongPts >= 8) {
      longScore += microLongPts;
      longFamilies.push('MICROSTRUCTURE');
    }
    if (microShortPts >= 8) {
      shortScore += microShortPts;
      shortFamilies.push('MICROSTRUCTURE');
    }
  }

  // Family 6: SMART_MONEY (strictly verified, fresh, ACTIVE provider only — never fabricated) — max 12 pts
  if (smartMoney) {
    const smLong = smartMoney.evaluateConfirmation(market.asset, 'LONG');
    const smShort = smartMoney.evaluateConfirmation(market.asset, 'SHORT');
    if (smLong.confirmed) {
      longScore += 12;
      longFamilies.push('SMART_MONEY');
      factors.push(`SmartMoney LONG (${smLong.supportingWallets})`);
    } else if (smShort.confirmed) {
      shortScore += 12;
      shortFamilies.push('SMART_MONEY');
      factors.push(`SmartMoney SHORT (${smShort.supportingWallets})`);
    }
  }

  // Reversal caution dampens chased moves
  if (ind.reversalWarning) {
    longScore = Math.round(longScore * 0.8);
    shortScore = Math.round(shortScore * 0.8);
    factors.push('reversal caution');
  }

  return {
    longScore: Math.max(0, Math.min(100, Math.round(longScore))),
    shortScore: Math.max(0, Math.min(100, Math.round(shortScore))),
    longFamilies,
    shortFamilies,
    factors,
    mtfAgreementPct,
    mtfBias,
  };
}

export interface DeterministicSignal {
  action: DecisionAction;
  confidence: number;
  score: number; // -100..+100
  longScore: number; // 0..100
  shortScore: number; // 0..100
  independentConfirmations: number;
  confirmationFamilies: string[];
  mtfAgreementPct: number;
  mtfBias: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  recommendedLeverage: number;
  reason: string;
  entryConditions: string;
}

export function computeDeterministicSignal(
  market: MarketSnapshot,
  config: AutopilotConfig,
  openPosition?: Position,
  smartMoney?: SmartMoneyProvider
): DeterministicSignal {
  const ind = market.indicators;
  if (market.price <= 0 || market.stale || market.candles.length < 30) {
    return {
      action: 'HOLD',
      confidence: 0,
      score: 0,
      longScore: 0,
      shortScore: 0,
      independentConfirmations: 0,
      confirmationFamilies: [],
      mtfAgreementPct: 0,
      mtfBias: 'NEUTRAL',
      recommendedLeverage: Math.min(config.risk.defaultLeverage, MAX_LEVERAGE),
      reason: market.error
        ? `Market feed degraded (${market.error}). Holding safely.`
        : 'Insufficient fresh candle data for signal validation.',
      entryConditions: 'Requires fresh non-stale candle feed (>=30 bars).',
    };
  }

  const evalSides = evaluateIndependentSideScores(market, smartMoney);
  const netScore = Math.max(-100, Math.min(100, evalSides.longScore - evalSides.shortScore));

  // If position is already open, check exit reversal condition
  if (openPosition) {
    const againstLong =
      openPosition.side === 'LONG' &&
      evalSides.shortScore >= 55 &&
      evalSides.shortScore - evalSides.longScore >= 20 &&
      evalSides.shortFamilies.length >= 2;
    const againstShort =
      openPosition.side === 'SHORT' &&
      evalSides.longScore >= 55 &&
      evalSides.longScore - evalSides.shortScore >= 20 &&
      evalSides.longFamilies.length >= 2;

    if (againstLong || againstShort) {
      const revFamilies = againstLong ? evalSides.shortFamilies : evalSides.longFamilies;
      const revConf = Math.min(92, Math.max(55, againstLong ? evalSides.shortScore : evalSides.longScore));
      return {
        action: 'CLOSE',
        confidence: revConf,
        score: netScore,
        longScore: evalSides.longScore,
        shortScore: evalSides.shortScore,
        independentConfirmations: revFamilies.length,
        confirmationFamilies: revFamilies,
        mtfAgreementPct: evalSides.mtfAgreementPct,
        mtfBias: evalSides.mtfBias,
        recommendedLeverage: Math.min(openPosition.leverage, MAX_LEVERAGE),
        reason: `Independent opposing reversal against open ${openPosition.side} (${revFamilies.join(' + ')}): ${evalSides.factors.join(', ')}.`,
        entryConditions: 'Active position exit triggered by opposing multi-family confirmation.',
      };
    }
    const holdFamilies = openPosition.side === 'LONG' ? evalSides.longFamilies : evalSides.shortFamilies;
    return {
      action: 'HOLD',
      confidence: Math.min(85, Math.max(40, Math.max(evalSides.longScore, evalSides.shortScore))),
      score: netScore,
      longScore: evalSides.longScore,
      shortScore: evalSides.shortScore,
      independentConfirmations: holdFamilies.length,
      confirmationFamilies: holdFamilies,
      mtfAgreementPct: evalSides.mtfAgreementPct,
      mtfBias: evalSides.mtfBias,
      recommendedLeverage: Math.min(openPosition.leverage, MAX_LEVERAGE),
      reason: `Maintaining ${openPosition.side} position; TP/SL & trailing protection active (${evalSides.factors.join(', ')}).`,
      entryConditions: 'Wait for TP, SL, trailing stop, or opposing multi-family reversal.',
    };
  }

  // Independent LONG vs SHORT qualification: require multiple independent evidence families (>=3) and clear directional edge
  const regimeInfo = detectMarketRegime(market, config.risk.minConfidenceScore);
  const minRequiredFamilies = 3;
  const minConfThreshold =
    regimeInfo.regime === 'HIGH_VOLATILITY_STRESS'
      ? Math.min(90, config.risk.minConfidenceScore + 10)
      : config.risk.minConfidenceScore;
  const longLeads =
    evalSides.longScore >= minConfThreshold &&
    evalSides.longScore - evalSides.shortScore >= 12 &&
    evalSides.longFamilies.length >= minRequiredFamilies;
  const shortLeads =
    evalSides.shortScore >= minConfThreshold &&
    evalSides.shortScore - evalSides.longScore >= 12 &&
    evalSides.shortFamilies.length >= minRequiredFamilies;

  let action: DecisionAction = 'HOLD';
  if (longLeads && (config.directionMode === 'LONG' || config.directionMode === 'BOTH')) {
    action = 'LONG';
  } else if (shortLeads && (config.directionMode === 'SHORT' || config.directionMode === 'BOTH')) {
    action = 'SHORT';
  }

  const winningSide: TradeSide | null =
    action === 'LONG' || action === 'SHORT'
      ? action
      : evalSides.longScore >= evalSides.shortScore
      ? 'LONG'
      : 'SHORT';
  const activeFamilies =
    winningSide === 'LONG' ? evalSides.longFamilies : evalSides.shortFamilies;
  const normalizedConfidence =
    action === 'LONG'
      ? evalSides.longScore
      : action === 'SHORT'
      ? evalSides.shortScore
      : Math.max(evalSides.longScore, evalSides.shortScore);

  // Regime- & confidence-scaled dynamic leverage for max risk-adjusted Jupiter Perps profit (strictly capped <= 5x)
  const trendAligned =
    (action === 'LONG' && regimeInfo.regime === 'TRENDING_BULL') ||
    (action === 'SHORT' && regimeInfo.regime === 'TRENDING_BEAR');
  let lev = Math.min(config.risk.defaultLeverage, MAX_LEVERAGE);
  if (trendAligned && normalizedConfidence >= 84 && activeFamilies.length >= 4 && ind.volatilityRegime !== 'EXTREME') {
    lev = Math.min(config.risk.maxLeverageCap, 4, MAX_LEVERAGE);
  } else if (
    (ind.volatilityRegime === 'LOW' || ind.volatilityRegime === 'NORMAL') &&
    normalizedConfidence >= 78 &&
    activeFamilies.length >= 4
  ) {
    lev = Math.min(config.risk.maxLeverageCap, 3, MAX_LEVERAGE);
  } else if (ind.volatilityRegime === 'ELEVATED' || ind.volatilityRegime === 'EXTREME') {
    lev = Math.max(1.2, Math.min(lev, 1.5));
  }
  lev = Math.max(1.1, Math.min(lev, Math.min(config.risk.maxLeverageCap, MAX_LEVERAGE)));

  const entryConditions =
    action === 'LONG'
      ? `Native Jupiter AI [${regimeInfo.regime}] LONG (${evalSides.longScore}/100) across ${evalSides.longFamilies.length} families: ${evalSides.longFamilies.join(', ')}.`
      : action === 'SHORT'
      ? `Native Jupiter AI [${regimeInfo.regime}] SHORT (${evalSides.shortScore}/100) across ${evalSides.shortFamilies.length} families: ${evalSides.shortFamilies.join(', ')}.`
      : `Native Jupiter AI [${regimeInfo.regime}]: waiting for >=${minConfThreshold}/100 & >=${minRequiredFamilies} families (LONG ${evalSides.longScore} [${evalSides.longFamilies.length}f] vs SHORT ${evalSides.shortScore} [${evalSides.shortFamilies.length}f]).`;

  return {
    action,
    confidence: normalizedConfidence,
    score: netScore,
    longScore: evalSides.longScore,
    shortScore: evalSides.shortScore,
    independentConfirmations: activeFamilies.length,
    confirmationFamilies: activeFamilies,
    mtfAgreementPct: evalSides.mtfAgreementPct,
    mtfBias: evalSides.mtfBias,
    recommendedLeverage: Number(lev.toFixed(1)),
    reason: evalSides.factors.length > 0 ? evalSides.factors.join(', ') : 'Neutral structure across indicators.',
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
  const det = computeDeterministicSignal(market, config, openPos, smartMoney);
  const regimeInfo = detectMarketRegime(market, config.risk.minConfidenceScore);

  let action: DecisionAction = det.action;
  let confidence = det.confidence;
  let recommendedLeverage = det.recommendedLeverage;
  let reason = det.reason;
  let entryConditions = det.entryConditions;
  let engineSource: AIDecision['engineSource'] = 'DETERMINISTIC_ONLY';
  let aiModel: string | null = NATIVE_SMART_AI_MODEL;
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

  // Regime-optimized ATR stop-loss & take-profit targets for max net profit on Jupiter Perps
  const atrPct =
    market.indicators.atrPct !== null && market.indicators.atrPct > 0
      ? market.indicators.atrPct
      : config.risk.defaultStopLossPct / 1.5;
  const slPct = Math.max(0.8, Math.min(config.risk.defaultStopLossPct, atrPct * 1.5));
  const trendTargetMult =
    (action === 'LONG' && regimeInfo.regime === 'TRENDING_BULL') ||
    (action === 'SHORT' && regimeInfo.regime === 'TRENDING_BEAR')
      ? 2.4
      : 1.9;
  const tpPct = Math.max(slPct * trendTargetMult, config.risk.defaultTakeProfitPct);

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

  // Run every proposal through deterministic capital protection risk controls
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

  // Native Jupiter Smart AI Expected Value (EV) Gate: ensure net EV after Jupiter fees, borrow, funding & slippage > 0
  const evReasons: string[] = [];
  if (
    (action === 'LONG' || action === 'SHORT') &&
    estSize > 0 &&
    rawStopLoss !== null &&
    rawTakeProfit !== null &&
    market.price > 0
  ) {
    const ev = evaluateExpectedValueGate({
      notionalUsd: estSize,
      entryPrice: market.price,
      stopLossPrice: riskEval.stopLossPrice ?? rawStopLoss,
      takeProfitPrice: riskEval.takeProfitPrice ?? rawTakeProfit,
      side: action,
      confidenceScore: confidence,
      market,
      openFeeBps,
      expectedHoldHours: 4,
      minRewardToRisk: 1.4,
    });
    if (!ev.approved) {
      evReasons.push(...ev.reasons);
    }
  }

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

  const allRejectionReasons = [...riskEval.reasons, ...evReasons, ...smReasons];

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
    longScore: det.longScore,
    shortScore: det.shortScore,
    independentConfirmations: det.independentConfirmations,
    confirmationFamilies: det.confirmationFamilies,
    mtfAgreementPct: det.mtfAgreementPct,
    mtfBias: det.mtfBias,
    smartMoneyConfirmed,
    smartMoneyNote,
  };
}
