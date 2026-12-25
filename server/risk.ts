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

  // 9. Determine Stop-Loss / Take-Profit prices BEFORE sizing (stop-loss-risk-first)
  const price = market?.price ?? 0;
  let stopLossPrice = decision.stopLossPrice;
  let takeProfitPrice = decision.takeProfitPrice;
  const mmr = risk.maintenanceMarginRatio ?? 0.005;

  if (price > 0) {
    const slPct = risk.defaultStopLossPct;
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

  // 10. Dynamic leverage engine — V1.0 hard ceiling 5x, X250 strictly disabled
  const desiredLev = requestedLeverage ?? decision.recommendedLeverage ?? risk.defaultLeverage;
  if (risk.experimentalX250Enabled || desiredLev > 5) {
    if (desiredLev > 5) {
      reasons.push(
        `Requested leverage ${desiredLev}x blocked: V1.0 hard maximum leverage is 5x (X250 disabled).`
      );
    }
  }
  const effectiveUserCap = Math.min(risk.maxLeverageCap, 5);
  let effectiveLeverage = Math.max(1.1, Math.min(desiredLev, effectiveUserCap));

  // Volatility-aware automatic step-down
  if (market?.indicators.volatilityRegime === 'EXTREME') {
    effectiveLeverage = Math.min(effectiveLeverage, 1.5);
  } else if (market?.indicators.volatilityRegime === 'ELEVATED') {
    effectiveLeverage = Math.min(effectiveLeverage, 2.0);
  }
  effectiveLeverage = Number(effectiveLeverage.toFixed(1));

  // 11. Compute round-trip costs from live Jupiter pool-info when available (never mislabel estimates as live)
  const hasLivePoolInfo = Boolean(market?.poolInfo);
  const costSource: 'LIVE_JUPITER_POOL' | 'BASELINE_ESTIMATE' = hasLivePoolInfo
    ? 'LIVE_JUPITER_POOL'
    : 'BASELINE_ESTIMATE';
  const openFeeBps = market?.poolInfo
    ? market.poolInfo.openFeePercent * 100
    : 6;
  const borrowBpsPerHr = market?.poolInfo
    ? (side === 'LONG'
        ? market.poolInfo.longBorrowRatePercentPerHour
        : market.poolInfo.shortBorrowRatePercentPerHour) * 100
    : (market?.borrowRateHourlyBps ?? 0.7);
  const slippageBps = market?.estimatedSlippageBps ?? risk.maxSlippageBps;
  // Reserve 4 hours of borrow cost + round-trip open/close fee + slippage
  const roundTripCostBps = openFeeBps * 2 + slippageBps + borrowBpsPerHr * 4;
  const roundTripCostFraction = roundTripCostBps / 10_000;

  // 12. Stop-loss-risk-first position sizing (strictly from verified realized equity)
  const realizedCapital = computeVerifiedRealizedEquityUsd(capital);
  const riskPerTradePct = Math.min(Math.max(risk.riskPerTradePct ?? 0.25, 0.05), 1.0);
  const maxAggregateOpenRiskPct = Math.min(
    Math.max(risk.maxAggregateOpenRiskPct ?? 0.5, riskPerTradePct),
    2.0
  );

  // Anti-martingale decay after consecutive losses
  const lossDecayFactor =
    capital.consecutiveLosses === 0
      ? 1
      : capital.consecutiveLosses === 1
      ? 0.5
      : 0;
  const riskBudgetUsd = Number(
    (realizedCapital * (riskPerTradePct / 100) * lossDecayFactor).toFixed(2)
  );

  // Sum aggregate open stop-loss risk across active positions
  let aggregateOpenRiskUsd = 0;
  for (const pos of activePositions) {
    const posStopDist =
      pos.entryPrice > 0
        ? Math.abs(pos.entryPrice - pos.stopLossPrice) / pos.entryPrice
        : 0.02;
    aggregateOpenRiskUsd += pos.sizeUsd * (posStopDist + roundTripCostFraction);
  }
  aggregateOpenRiskUsd = Number(aggregateOpenRiskUsd.toFixed(2));
  const maxAggregateRiskUsd = realizedCapital * (maxAggregateOpenRiskPct / 100);
  if (aggregateOpenRiskUsd + riskBudgetUsd > maxAggregateRiskUsd) {
    reasons.push(
      `Aggregate open risk ($${(aggregateOpenRiskUsd + riskBudgetUsd).toFixed(2)}) exceeds limit ($${maxAggregateRiskUsd.toFixed(2)} = ${maxAggregateOpenRiskPct.toFixed(2)}% of realized equity).`
    );
  }

  const stopDistancePct =
    price > 0 && stopLossPrice !== null
      ? (Math.abs(price - stopLossPrice) / price) * 100
      : risk.defaultStopLossPct;
  const effectiveRiskPerDollar = Math.max(
    0.002,
    stopDistancePct / 100 + roundTripCostFraction
  );

  // Size notional directly from stop-loss risk budget (never collateral-first)
  const riskSizedNotionalUsd = riskBudgetUsd / effectiveRiskPerDollar;
  const maxCollateralByExposure = (realizedCapital * risk.maxPositionExposurePct) / 100;
  const maxCollateralCap = Math.min(
    maxCollateralByExposure,
    capital.availableCollateralUsd
  );
  const requestedNotionalCap =
    requestedCollateralUsd !== undefined
      ? Math.min(requestedCollateralUsd, maxCollateralCap) * effectiveLeverage
      : maxCollateralCap * effectiveLeverage;

  const rawNotionalUsd = Math.min(riskSizedNotionalUsd, requestedNotionalCap);
  const protocolTierMax = getMaxLeverageForSize(decision.asset, Math.max(1, rawNotionalUsd));
  if (effectiveLeverage > protocolTierMax) {
    effectiveLeverage = Number(protocolTierMax.toFixed(1));
  }

  const positionSizeUsd = Number(Math.max(0, rawNotionalUsd).toFixed(2));
  const collateralUsd =
    effectiveLeverage > 0
      ? Number(Math.min(maxCollateralCap, positionSizeUsd / effectiveLeverage).toFixed(2))
      : 0;
  const estimatedRoundTripCostUsd = Number(
    (positionSizeUsd * roundTripCostFraction).toFixed(4)
  );

  if (collateralUsd < 25) {
    reasons.push(
      `Risk-sized collateral ($${collateralUsd.toFixed(2)} from $${riskBudgetUsd.toFixed(2)} stop-loss risk budget) is below $25 minimum.`
    );
  }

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

  // 13. Liquidation distance check using explicit maintenance margin ratio
  const liquidationPrice =
    price > 0 ? calculateLiquidationPrice(price, effectiveLeverage, side, mmr) : null;
  const liquidationDistancePct =
    price > 0 && liquidationPrice !== null
      ? calculateLiquidationDistancePct(price, liquidationPrice, side)
      : null;

  const minLiqReq = Math.max(risk.minLiquidationDistancePct, 15);
  if (liquidationDistancePct !== null && liquidationDistancePct < minLiqReq) {
    reasons.push(
      `Liquidation distance (${liquidationDistancePct.toFixed(2)}%) below V1.0 safety floor (${minLiqReq.toFixed(2)}%).`
    );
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
    riskBudgetUsd,
    aggregateOpenRiskUsd,
    stopDistancePct: Number(stopDistancePct.toFixed(3)),
    estimatedRoundTripCostUsd,
    costSource,
  };
}
