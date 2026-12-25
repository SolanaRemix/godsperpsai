import {
  AIDecision,
  AssetSymbol,
  AutopilotConfig,
  CapitalState,
  JUPITER_CUSTODY_INFO,
  MarketSnapshot,
  Position,
  RiskEvaluationResult,
  TradeSide,
} from './types.ts';

export function getMaxLeverageForSize(asset: AssetSymbol, sizeUsd: number): number {
  const tiers = JUPITER_CUSTODY_INFO[asset].maxSizeTierTable;
  for (const tier of tiers) {
    if (sizeUsd <= tier.maxSizeUsd) {
      return tier.maxLeverage;
    }
  }
  return 10;
}

export function calculateLiquidationPrice(
  entryPrice: number,
  leverage: number,
  side: TradeSide,
  maintenanceMarginRatio?: number
): number {
  if (entryPrice <= 0 || leverage <= 0) return 0;
  const mmr = maintenanceMarginRatio ?? (leverage > 50 ? 0.0015 : 0.005);
  const maxMove = Math.max(0.001, 1 / leverage - mmr);
  if (side === 'LONG') {
    return Math.max(0, entryPrice * (1 - maxMove));
  }
  return entryPrice * (1 + maxMove);
}

export function calculateLiquidationDistancePct(
  markPrice: number,
  liquidationPrice: number,
  side: TradeSide
): number {
  if (markPrice <= 0) return 0;
  if (side === 'LONG') {
    return ((markPrice - liquidationPrice) / markPrice) * 100;
  }
  return ((liquidationPrice - markPrice) / markPrice) * 100;
}

export function computeEquityUsd(capital: CapitalState): number {
  return (
    capital.availableCollateralUsd +
    capital.lockedCollateralUsd +
    capital.unrealizedPnlUsd
  );
}

export function computeVerifiedRealizedEquityUsd(capital: CapitalState): number {
  // Compounding base uses ONLY verified realized capital, never unrealized gains
  return capital.availableCollateralUsd + capital.lockedCollateralUsd;
}

export interface RiskCheckInput {
  decision: Pick<
    AIDecision,
    'asset' | 'action' | 'confidence' | 'recommendedLeverage' | 'stopLossPrice' | 'takeProfitPrice'
  >;
  market: MarketSnapshot | undefined;
  config: AutopilotConfig;
  capital: CapitalState;
  openPositions: Position[];
  idempotencyKey?: string;
  seenIdempotencyKeys?: Set<string>;
  requestedCollateralUsd?: number;
  requestedLeverage?: number;
  now?: number;
}

/**
 * Deterministic capital protection engine.
 * AI proposals can NEVER bypass or override these rules.
 */
export function evaluateTradeRisk(input: RiskCheckInput): RiskEvaluationResult {
  const {
    decision,
    market,
    config,
    capital,
    openPositions,
    idempotencyKey,
    seenIdempotencyKeys,
    requestedCollateralUsd,
    requestedLeverage,
    now = Date.now(),
  } = input;
  const reasons: string[] = [];
  const risk = config.risk;

  // Non-entry actions pass cleanly without sizing
  if (decision.action !== 'LONG' && decision.action !== 'SHORT') {
    return {
      approved: false,
      reasons: ['Action is not an entry signal.'],
      effectiveLeverage: 0,
      collateralUsd: 0,
      positionSizeUsd: 0,
      liquidationPrice: null,
      liquidationDistancePct: null,
      stopLossPrice: null,
      takeProfitPrice: null,
    };
  }

  const side: TradeSide = decision.action;

  // 1. Kill switch & signer revocation
  if (config.killSwitchActive) {
    reasons.push(`Global kill switch active: ${config.killSwitchReason ?? 'manual halt'}`);
  }
  if (config.signerRevoked) {
    reasons.push('Isolated signer authority has been revoked.');
  }

  // 2. Duplicate order idempotency
  if (idempotencyKey && seenIdempotencyKeys?.has(idempotencyKey)) {
    reasons.push(`Duplicate order blocked (idempotency key already processed: ${idempotencyKey}).`);
  }

  // 3. Asset & direction permissions
  if (!config.selectedAssets.includes(decision.asset)) {
    reasons.push(`Asset ${decision.asset} is not enabled in Autopilot selection.`);
  }
  if (config.directionMode === 'LONG' && side === 'SHORT') {
    reasons.push('SHORT entries disabled (direction mode set to LONG only).');
  }
  if (config.directionMode === 'SHORT' && side === 'LONG') {
    reasons.push('LONG entries disabled (direction mode set to SHORT only).');
  }

  // 4. Market feed & oracle freshness
  if (!market || market.price <= 0) {
    reasons.push(`Live market data unavailable for ${decision.asset}.`);
  } else {
    if (market.stale || now - market.timestamp > risk.maxPriceStaleMs) {
      reasons.push(`Market price feed for ${decision.asset} is stale or degraded.`);
    }
    if (market.error) {
      reasons.push(`Upstream price feed error: ${market.error}`);
    }
    if (market.estimatedSlippageBps > risk.maxSlippageBps) {
      reasons.push(
        `Estimated slippage (${market.estimatedSlippageBps} bps) exceeds cap (${risk.maxSlippageBps} bps).`
      );
    }
    if (
      market.priceDivergencePct !== undefined &&
      market.priceDivergencePct !== null &&
      Math.abs(market.priceDivergencePct) > 2.5
    ) {
      reasons.push(
        `Price divergence (${market.priceDivergencePct.toFixed(2)}%) between Jupiter mark and analytical feed exceeds 2.5% safety limit.`
      );
    }
    if (market.poolInfo) {
      const availLiq =
        side === 'LONG'
          ? market.poolInfo.longAvailableLiquidityUsd
          : market.poolInfo.shortAvailableLiquidityUsd;
      if (availLiq < 10_000) {
        reasons.push(
          `Insufficient Jupiter ${side} pool liquidity ($${availLiq.toFixed(0)} < $10,000 minimum).`
        );
      }
    }
  }

  // 5. Open position count & no-averaging-down / no-reopen-before-close
  const activePositions = openPositions.filter((p) => p.status !== 'CLOSED');
  if (activePositions.length >= risk.maxOpenPositions) {
    reasons.push(
      `Max open positions reached (${activePositions.length}/${risk.maxOpenPositions}).`
    );
  }
  const sameAssetPos = activePositions.find((p) => p.asset === decision.asset);
  if (sameAssetPos) {
    reasons.push(
      `Existing ${sameAssetPos.status} ${sameAssetPos.side} position on ${decision.asset} must be verified CLOSED before reopening (no averaging down).`
    );
  }

  // 6. Confidence floor
  if (decision.confidence < risk.minConfidenceScore) {
    reasons.push(
      `Signal confidence (${decision.confidence}%) below minimum threshold (${risk.minConfidenceScore}%).`
    );
  }

  // 7. Cooldown & consecutive loss brake
  if (capital.cooldownUntil && now < capital.cooldownUntil) {
    const minsLeft = Math.ceil((capital.cooldownUntil - now) / 60_000);
    reasons.push(`Cooldown active (${minsLeft}m remaining).`);
  }
  if (capital.consecutiveLosses >= risk.maxConsecutiveLosses) {
    reasons.push(
      `Consecutive loss limit hit (${capital.consecutiveLosses}/${risk.maxConsecutiveLosses}). Manual review or cooldown reset required.`
    );
  }

  // 8. Drawdown & daily realized loss limits
  const equity = computeEquityUsd(capital);
  const drawdownPct =
    capital.peakEquityUsd > 0
      ? Math.max(0, ((capital.peakEquityUsd - equity) / capital.peakEquityUsd) * 100)
      : 0;
  if (drawdownPct >= risk.maxAccountDrawdownPct) {
    reasons.push(
      `Max account drawdown reached (${drawdownPct.toFixed(2)}% >= ${risk.maxAccountDrawdownPct}%).`
    );
  }

  const realizedBase = Math.max(1, capital.initialCapitalUsd);
  const dailyLossPct =
    capital.realizedProfitTodayUsd < 0
      ? (Math.abs(capital.realizedProfitTodayUsd) / realizedBase) * 100
      : 0;
  if (dailyLossPct >= risk.maxDailyLossPct) {
    reasons.push(
      `Max daily realized loss reached (${dailyLossPct.toFixed(2)}% >= ${risk.maxDailyLossPct}%).`
    );
  }

  // 9. Position sizing — strictly from verified realized equity (NEVER unrealized gains, NEVER martingale)
  const realizedCapital = computeVerifiedRealizedEquityUsd(capital);
  const maxCollateralByExposure = (realizedCapital * risk.maxPositionExposurePct) / 100;
  const rawCollateral =
    requestedCollateralUsd !== undefined
      ? requestedCollateralUsd
      : Math.min(maxCollateralByExposure, capital.availableCollateralUsd * 0.9);
  // Anti-martingale: downscale sizing slightly after consecutive losses instead of increasing
  const lossDecayFactor =
    capital.consecutiveLosses === 0
      ? 1
      : capital.consecutiveLosses === 1
      ? 0.8
      : 0.6;
  const cappedCollateral = Math.max(
    0,
    Math.min(
      rawCollateral * lossDecayFactor,
      maxCollateralByExposure,
      capital.availableCollateralUsd
    )
  );
  const collateralUsd = Number(cappedCollateral.toFixed(2));

  if (collateralUsd < 25) {
    reasons.push(
      `Insufficient available collateral ($${collateralUsd.toFixed(2)} below $25 minimum).`
    );
  }

  // 10. Dynamic leverage engine with experimental X250 guard
  const desiredLev = requestedLeverage ?? decision.recommendedLeverage ?? risk.defaultLeverage;
  const hardSystemMaxLev = risk.experimentalX250Enabled ? 250 : Math.min(risk.maxLeverageCap, 50);
  const effectiveUserCap = Math.min(risk.maxLeverageCap, hardSystemMaxLev);

  if (desiredLev > 50 && !risk.experimentalX250Enabled) {
    reasons.push(
      `Requested leverage ${desiredLev}x blocked: Experimental X250 mode is disabled.`
    );
  }

  let effectiveLeverage = Math.max(1.1, Math.min(desiredLev, effectiveUserCap));

  // Volatility-aware automatic step-down
  if (market?.indicators.volatilityRegime === 'EXTREME') {
    effectiveLeverage = Math.min(effectiveLeverage, 3);
  } else if (market?.indicators.volatilityRegime === 'ELEVATED') {
    effectiveLeverage = Math.min(effectiveLeverage, 10);
  }

  // Enforce Jupiter market size-tier inverse leverage cap
  const tentativeSize = collateralUsd * effectiveLeverage;
  const protocolTierMax = getMaxLeverageForSize(decision.asset, tentativeSize);
  if (effectiveLeverage > protocolTierMax) {
    effectiveLeverage = protocolTierMax;
  }
  effectiveLeverage = Number(effectiveLeverage.toFixed(1));

  const positionSizeUsd = Number((collateralUsd * effectiveLeverage).toFixed(2));

  // Jupiter pool liquidity capacity check (size must not exceed live available liquidity)
  if (market?.poolInfo) {
    const availLiq =
      side === 'LONG'
        ? market.poolInfo.longAvailableLiquidityUsd
        : market.poolInfo.shortAvailableLiquidityUsd;
    if (availLiq >= 10_000 && positionSizeUsd > availLiq) {
      reasons.push(
        `Position size ($${positionSizeUsd.toFixed(0)}) exceeds live Jupiter ${side} pool liquidity ($${availLiq.toFixed(0)}).`
      );
    }
  }

  // Daily signer spending limit check
  if (capital.dailyNotionalUsedUsd + positionSizeUsd > risk.dailySpendingLimitUsd) {
    reasons.push(
      `Daily notional spending limit exceeded ($${(
        capital.dailyNotionalUsedUsd + positionSizeUsd
      ).toFixed(0)} > $${risk.dailySpendingLimitUsd.toFixed(0)}).`
    );
  }

  // 11. Liquidation distance check
  const price = market?.price ?? 0;
  const liquidationPrice =
    price > 0 ? calculateLiquidationPrice(price, effectiveLeverage, side) : null;
  const liquidationDistancePct =
    price > 0 && liquidationPrice !== null
      ? calculateLiquidationDistancePct(price, liquidationPrice, side)
      : null;

  // For experimental X250 high leverage (>50x), require tight stop-loss instead of impossible 5% liq distance,
  // while still blocking instant wipeout configurations (<0.20% liquidation distance).
  const minLiqReq =
    risk.experimentalX250Enabled && effectiveLeverage > 50
      ? 0.2
      : risk.minLiquidationDistancePct;
  if (liquidationDistancePct !== null && liquidationDistancePct < minLiqReq) {
    reasons.push(
      `Liquidation distance (${liquidationDistancePct.toFixed(2)}%) below safety floor (${minLiqReq.toFixed(2)}%).`
    );
  }

  // 12. Stop-loss / take-profit sanity
  let stopLossPrice = decision.stopLossPrice;
  let takeProfitPrice = decision.takeProfitPrice;
  if (price > 0) {
    const slPct =
      risk.experimentalX250Enabled && effectiveLeverage > 50
        ? Math.min(risk.defaultStopLossPct, (100 / effectiveLeverage) * 0.55)
        : risk.defaultStopLossPct;
    const tpPct = Math.max(risk.defaultTakeProfitPct, slPct * 1.8);
    if (!stopLossPrice) {
      stopLossPrice =
        side === 'LONG' ? price * (1 - slPct / 100) : price * (1 + slPct / 100);
    }
    if (!takeProfitPrice) {
      takeProfitPrice =
        side === 'LONG' ? price * (1 + tpPct / 100) : price * (1 - tpPct / 100);
    }
    if (side === 'LONG') {
      if (stopLossPrice >= price) {
        reasons.push(`LONG stop-loss ($${stopLossPrice.toFixed(2)}) must be below entry price ($${price.toFixed(2)}).`);
      }
      if (takeProfitPrice <= price) {
        reasons.push(`LONG take-profit ($${takeProfitPrice.toFixed(2)}) must be above entry price ($${price.toFixed(2)}).`);
      }
    } else {
      if (stopLossPrice <= price) {
        reasons.push(`SHORT stop-loss ($${stopLossPrice.toFixed(2)}) must be above entry price ($${price.toFixed(2)}).`);
      }
      if (takeProfitPrice >= price) {
        reasons.push(`SHORT take-profit ($${takeProfitPrice.toFixed(2)}) must be below entry price ($${price.toFixed(2)}).`);
      }
    }
  }

  return {
    approved: reasons.length === 0,
    reasons,
    effectiveLeverage,
    collateralUsd,
    positionSizeUsd,
    liquidationPrice,
    liquidationDistancePct,
    stopLossPrice,
    takeProfitPrice,
  };
}
