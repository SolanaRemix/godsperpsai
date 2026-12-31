import {
  AIDecision,
  AssetSymbol,
  AutopilotConfig,
  CapitalState,
  JUPITER_CUSTODY_INFO,
  MarketSnapshot,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  NetworkMode,
  Position,
  RiskEvaluationResult,
  RiskTelemetrySnapshot,
  TARGET_NOTIONAL_USD,
  TradeSide,
  WorkerHealth,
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

export interface DailyDrawdownMetrics {
  dailyBaseUsd: number;
  dailyRealizedLossUsd: number;
  dailyRealizedLossPct: number;
  dailyDrawdownUsd: number;
  dailyDrawdownPct: number;
}

/**
 * Computes both realized daily loss and intraday mark-to-market daily drawdown
 * (realized PnL today + negative unrealized PnL) against day-start equity.
 */
export function computeDailyDrawdownMetrics(capital: CapitalState): DailyDrawdownMetrics {
  const realizedBase = Math.max(1, capital.initialCapitalUsd);
  const dailyBaseUsd = Math.max(
    1,
    typeof capital.dayStartEquityUsd === 'number' &&
      Number.isFinite(capital.dayStartEquityUsd) &&
      capital.dayStartEquityUsd > 0
      ? capital.dayStartEquityUsd
      : realizedBase
  );
  const dailyRealizedLossUsd =
    capital.realizedProfitTodayUsd < 0
      ? Number(Math.abs(capital.realizedProfitTodayUsd).toFixed(2))
      : 0;
  const dailyRealizedLossPct = Number(((dailyRealizedLossUsd / realizedBase) * 100).toFixed(2));
  const intradayNetToday = capital.realizedProfitTodayUsd + Math.min(0, capital.unrealizedPnlUsd);
  const dailyDrawdownUsd =
    intradayNetToday < 0 ? Number(Math.abs(intradayNetToday).toFixed(2)) : 0;
  const dailyDrawdownPct = Number(((dailyDrawdownUsd / dailyBaseUsd) * 100).toFixed(2));
  return {
    dailyBaseUsd,
    dailyRealizedLossUsd,
    dailyRealizedLossPct,
    dailyDrawdownUsd,
    dailyDrawdownPct,
  };
}

export interface LiveCapitalProtectionDecision {
  shouldTriggerKillSwitch: boolean;
  shouldHaltNewEntries: boolean;
  breachType: 'NONE' | 'MAX_DAILY_DRAWDOWN' | 'MAX_ACCOUNT_DRAWDOWN' | 'CONSECUTIVE_LOSS_LIMIT';
  reason: string | null;
  dailyDrawdownPct: number;
  accountDrawdownPct: number;
}

/**
 * Evaluates live mark-to-market capital protection bounds on every monitoring tick.
 * When active open exposure pushes intraday daily drawdown >= maxDailyLossPct
 * or peak-to-trough account drawdown >= maxAccountDrawdownPct, returns
 * shouldTriggerKillSwitch=true so the worker automatically halts and protects capital.
 */
export function evaluateLiveCapitalProtection(params: {
  config: AutopilotConfig;
  capital: CapitalState;
  hasOpenPositions: boolean;
}): LiveCapitalProtectionDecision {
  const { config, capital, hasOpenPositions } = params;
  const risk = config.risk;
  const daily = computeDailyDrawdownMetrics(capital);
  const equity = computeEquityUsd(capital);
  const accountDrawdownPct =
    capital.peakEquityUsd > 0
      ? Number(
          Math.max(0, ((capital.peakEquityUsd - equity) / capital.peakEquityUsd) * 100).toFixed(2)
        )
      : 0;

  if (accountDrawdownPct >= risk.maxAccountDrawdownPct) {
    return {
      shouldTriggerKillSwitch: hasOpenPositions && !config.killSwitchActive,
      shouldHaltNewEntries: true,
      breachType: 'MAX_ACCOUNT_DRAWDOWN',
      reason: `Auto capital protection: account drawdown ${accountDrawdownPct.toFixed(2)}% reached hard ceiling ${risk.maxAccountDrawdownPct}%.`,
      dailyDrawdownPct: daily.dailyDrawdownPct,
      accountDrawdownPct,
    };
  }

  if (daily.dailyDrawdownPct >= risk.maxDailyLossPct) {
    return {
      shouldTriggerKillSwitch: hasOpenPositions && !config.killSwitchActive,
      shouldHaltNewEntries: true,
      breachType: 'MAX_DAILY_DRAWDOWN',
      reason: `Auto capital protection: intraday daily drawdown ${daily.dailyDrawdownPct.toFixed(2)}% reached hard ceiling ${risk.maxDailyLossPct}%.`,
      dailyDrawdownPct: daily.dailyDrawdownPct,
      accountDrawdownPct,
    };
  }

  if ((capital.consecutiveLosses ?? 0) >= risk.maxConsecutiveLosses) {
    return {
      shouldTriggerKillSwitch: false,
      shouldHaltNewEntries: true,
      breachType: 'CONSECUTIVE_LOSS_LIMIT',
      reason: `Consecutive loss brake engaged (${capital.consecutiveLosses}/${risk.maxConsecutiveLosses}).`,
      dailyDrawdownPct: daily.dailyDrawdownPct,
      accountDrawdownPct,
    };
  }

  return {
    shouldTriggerKillSwitch: false,
    shouldHaltNewEntries: false,
    breachType: 'NONE',
    reason: null,
    dailyDrawdownPct: daily.dailyDrawdownPct,
    accountDrawdownPct,
  };
}

export interface RpcProtectionInput {
  healthy: boolean;
  networkIdentityVerified?: boolean;
  consecutiveFailures?: number;
  circuitOpen?: boolean;
  error?: string | null;
  checkedAt?: number | null;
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
  activeNetwork?: NetworkMode;
  requireHealthyRpc?: boolean;
  rpcHealth?: RpcProtectionInput;
  /**
   * Strictly for historical backtesting simulation (never pass on live/paper execution paths).
   * Reports costSource as 'BASELINE_ESTIMATE' while keeping all leverage/drawdown/MMR/R:R checks active.
   */
  historicalBacktestCosts?: {
    openFeeBps: number;
    borrowBpsPerHr: number;
    slippageBps: number;
  };
}

export function computeRiskTelemetry(params: {
  config: AutopilotConfig;
  capital: CapitalState;
  worker: Pick<
    WorkerHealth,
    'rpcHealthy' | 'rpcCircuitOpen' | 'rpcConsecutiveFailures' | 'rpcIdentityVerified' | 'rpcError'
  >;
  dailyTxCount: number;
  activeNetwork: NetworkMode;
  now?: number;
}): RiskTelemetrySnapshot {
  const { config, capital, worker, dailyTxCount, activeNetwork, now = Date.now() } = params;
  const risk = config.risk;
  const daily = computeDailyDrawdownMetrics(capital);
  const dailyLossUsd = daily.dailyRealizedLossUsd;
  const dailyLossPct = daily.dailyRealizedLossPct;
  const dailyDrawdownUsd = daily.dailyDrawdownUsd;
  const dailyDrawdownPct = daily.dailyDrawdownPct;
  const maxDailyLossPct = risk.maxDailyLossPct;
  const worstDailyPct = Math.max(dailyLossPct, dailyDrawdownPct);
  const dailyLossRemainingPct = Number(Math.max(0, maxDailyLossPct - worstDailyPct).toFixed(2));
  const dailyDrawdownBreached = dailyDrawdownPct >= maxDailyLossPct;
  const dailyLossBreached = dailyLossPct >= maxDailyLossPct || dailyDrawdownBreached;

  const equity = computeEquityUsd(capital);
  const drawdownPct =
    capital.peakEquityUsd > 0
      ? Number(
          Math.max(0, ((capital.peakEquityUsd - equity) / capital.peakEquityUsd) * 100).toFixed(2)
        )
      : 0;
  const maxDrawdownPct = risk.maxAccountDrawdownPct;

  const consecutiveLosses = capital.consecutiveLosses ?? 0;
  const maxConsecutiveLosses = risk.maxConsecutiveLosses;
  const consecutiveLossBreached = consecutiveLosses >= maxConsecutiveLosses;
  const cooldownRemainingMs =
    capital.cooldownUntil && capital.cooldownUntil > now ? capital.cooldownUntil - now : 0;
  const cooldownActive = cooldownRemainingMs > 0;

  const rpcHealthy = Boolean(worker.rpcHealthy);
  const rpcConsecutiveFailures = worker.rpcConsecutiveFailures ?? 0;
  const rpcCircuitOpen = Boolean(worker.rpcCircuitOpen || rpcConsecutiveFailures >= 3);
  const rpcProtectionEngaged =
    rpcCircuitOpen || (activeNetwork !== 'PAPER' && (!rpcHealthy || worker.rpcIdentityVerified === false));

  const activeBlockers: string[] = [];
  if (config.killSwitchActive) {
    activeBlockers.push(`Kill switch active: ${config.killSwitchReason ?? 'Emergency halt'}`);
  }
  if (config.signerRevoked) {
    activeBlockers.push('Isolated signer revoked');
  }
  if (dailyLossPct >= maxDailyLossPct) {
    activeBlockers.push(`Daily loss limit hit (${dailyLossPct.toFixed(2)}% / ${maxDailyLossPct}%)`);
  } else if (dailyDrawdownBreached) {
    activeBlockers.push(`Daily drawdown limit hit (${dailyDrawdownPct.toFixed(2)}% / ${maxDailyLossPct}%)`);
  }
  if (drawdownPct >= maxDrawdownPct) {
    activeBlockers.push(`Max drawdown reached (${drawdownPct.toFixed(2)}% / ${maxDrawdownPct}%)`);
  }
  if (consecutiveLossBreached) {
    activeBlockers.push(`Consecutive loss limit hit (${consecutiveLosses}/${maxConsecutiveLosses})`);
  }
  if (cooldownActive) {
    activeBlockers.push(`Cooldown active (${Math.ceil(cooldownRemainingMs / 60_000)}m remaining)`);
  }
  if (rpcProtectionEngaged) {
    activeBlockers.push(
      `RPC failure protection (${worker.rpcError ?? 'cluster RPC health unverified / circuit open'})`
    );
  }
  if (capital.dailyNotionalUsedUsd >= risk.dailySpendingLimitUsd) {
    activeBlockers.push(
      `Daily notional limit reached ($${capital.dailyNotionalUsedUsd.toFixed(0)} / $${risk.dailySpendingLimitUsd.toFixed(0)})`
    );
  }

  return {
    dailyLossUsd,
    dailyLossPct,
    dailyDrawdownUsd,
    dailyDrawdownPct,
    dailyDrawdownBreached,
    maxDailyLossPct,
    dailyLossRemainingPct,
    dailyLossBreached,
    drawdownPct,
    maxDrawdownPct,
    consecutiveLosses,
    maxConsecutiveLosses,
    consecutiveLossBreached,
    cooldownActive,
    cooldownRemainingMs,
    dailyNotionalUsedUsd: capital.dailyNotionalUsedUsd,
    dailySpendingLimitUsd: risk.dailySpendingLimitUsd,
    dailyTxCount,
    dailyTxLimit: 25,
    rpcHealthy,
    rpcCircuitOpen,
    rpcConsecutiveFailures,
    rpcProtectionEngaged,
    killSwitchActive: config.killSwitchActive,
    signerRevoked: config.signerRevoked,
    anyRiskBrakeActive: activeBlockers.length > 0,
    activeBlockers,
  };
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
    activeNetwork,
    requireHealthyRpc,
    rpcHealth,
    historicalBacktestCosts,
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

  // 4b. RPC failure protection (fail-closed on unhealthy/mismatched cluster or tripped circuit breaker)
  const enforceRpcProtection =
    requireHealthyRpc === true ||
    activeNetwork === 'DEVNET' ||
    activeNetwork === 'MAINNET' ||
    Boolean(rpcHealth?.circuitOpen) ||
    (rpcHealth?.consecutiveFailures ?? 0) >= 3;
  if (enforceRpcProtection && !historicalBacktestCosts) {
    if (!rpcHealth || !rpcHealth.healthy) {
      reasons.push(
        `RPC failure protection active: Solana cluster RPC unavailable or unhealthy (fail-closed)${
          rpcHealth?.error ? `: ${rpcHealth.error}` : '.'
        }`
      );
    } else if (rpcHealth.networkIdentityVerified === false) {
      reasons.push(
        'RPC failure protection active: Solana cluster genesis hash identity unverified or mismatched.'
      );
    }
    if (rpcHealth?.circuitOpen || (rpcHealth?.consecutiveFailures ?? 0) >= 3) {
      reasons.push(
        `RPC failure protection circuit breaker tripped (${rpcHealth?.consecutiveFailures ?? 3} consecutive RPC failures).`
      );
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

  const dailyMetrics = computeDailyDrawdownMetrics(capital);
  if (dailyMetrics.dailyRealizedLossPct >= risk.maxDailyLossPct) {
    reasons.push(
      `Max daily realized loss reached (${dailyMetrics.dailyRealizedLossPct.toFixed(2)}% >= ${risk.maxDailyLossPct}%).`
    );
  } else if (dailyMetrics.dailyDrawdownPct >= risk.maxDailyLossPct) {
    reasons.push(
      `Max daily drawdown reached (${dailyMetrics.dailyDrawdownPct.toFixed(2)}% >= ${risk.maxDailyLossPct}%).`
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

  // 10. Dynamic leverage engine — Universal GODS V1.0 hard ceiling 5x, X250 strictly disabled
  // (Actual Jupiter protocol size-tier caps are reported separately as protocolMaxLeverageForSize.)
  const desiredLev = requestedLeverage ?? decision.recommendedLeverage ?? risk.defaultLeverage;
  if (risk.experimentalX250Enabled) {
    reasons.push(
      'Experimental X250 is permanently disabled in V1.0 (universal hard max is 5x).'
    );
  }
  if (requestedLeverage !== undefined && (!Number.isFinite(requestedLeverage) || requestedLeverage > MAX_LEVERAGE || requestedLeverage < 1)) {
    reasons.push(
      `Requested leverage ${requestedLeverage}x blocked: universal GODS maximum leverage is ${MAX_LEVERAGE}x (X250 disabled).`
    );
  }
  if (!Number.isFinite(decision.recommendedLeverage) || decision.recommendedLeverage > MAX_LEVERAGE) {
    reasons.push(
      `Decision recommended leverage ${decision.recommendedLeverage}x blocked: universal GODS maximum leverage is ${MAX_LEVERAGE}x (X250 disabled).`
    );
  }
  const effectiveUserCap = Math.min(risk.maxLeverageCap, MAX_LEVERAGE);
  let effectiveLeverage = Math.max(1.1, Math.min(Number.isFinite(desiredLev) ? desiredLev : MAX_LEVERAGE, effectiveUserCap));

  // Volatility-aware automatic step-down
  if (market?.indicators.volatilityRegime === 'EXTREME') {
    effectiveLeverage = Math.min(effectiveLeverage, 1.5);
  } else if (market?.indicators.volatilityRegime === 'ELEVATED') {
    effectiveLeverage = Math.min(effectiveLeverage, 2.0);
  }
  effectiveLeverage = Number(effectiveLeverage.toFixed(1));

  // 11. Strict verified live execution costs (NEVER substitute baseline estimates for live costs)
  const poolInfo = market?.poolInfo ?? null;
  const usingBacktestModel = Boolean(historicalBacktestCosts);
  const openFeePct = poolInfo?.openFeePercent;
  const hasVerifiedFee =
    usingBacktestModel ||
    (typeof openFeePct === 'number' && Number.isFinite(openFeePct) && openFeePct >= 0);
  if (!hasVerifiedFee) {
    reasons.push(
      `Live Jupiter pool fee unavailable for ${decision.asset}. Refusing to substitute baseline estimates.`
    );
  }

  const rawBorrowPct = poolInfo
    ? side === 'LONG'
      ? poolInfo.longBorrowRatePercentPerHour
      : poolInfo.shortBorrowRatePercentPerHour
    : undefined;
  const hasVerifiedBorrow =
    usingBacktestModel ||
    (typeof rawBorrowPct === 'number' && Number.isFinite(rawBorrowPct) && rawBorrowPct >= 0);
  if (!hasVerifiedBorrow) {
    reasons.push(
      `Live Jupiter ${side} borrow rate unavailable for ${decision.asset}. Refusing to substitute baseline estimates.`
    );
  }

  const rawSlippageBps = market?.estimatedSlippageBps;
  const hasVerifiedSlippage =
    usingBacktestModel ||
    (typeof rawSlippageBps === 'number' &&
      Number.isFinite(rawSlippageBps) &&
      rawSlippageBps >= 0 &&
      market?.slippageVerified !== false &&
      market?.rateSource !== 'BASELINE_ESTIMATE');
  if (!hasVerifiedSlippage) {
    reasons.push(
      `Slippage cannot be verified for ${decision.asset}. Blocking entry until live pool telemetry recovers.`
    );
  }

  const hasVerifiedMmr =
    typeof risk.maintenanceMarginRatio === 'number' &&
    Number.isFinite(risk.maintenanceMarginRatio) &&
    risk.maintenanceMarginRatio > 0;
  if (!hasVerifiedMmr) {
    reasons.push(
      'Position-specific maintenance margin ratio is unavailable or invalid. Blocking entry.'
    );
  }

  const costSource: 'LIVE_JUPITER_POOL' | 'BASELINE_ESTIMATE' =
    !usingBacktestModel && hasVerifiedFee && hasVerifiedBorrow && hasVerifiedSlippage
      ? 'LIVE_JUPITER_POOL'
      : 'BASELINE_ESTIMATE';

  const openFeeBps = usingBacktestModel
    ? historicalBacktestCosts!.openFeeBps
    : hasVerifiedFee
    ? openFeePct! * 100
    : 0;
  const borrowBpsPerHr = usingBacktestModel
    ? historicalBacktestCosts!.borrowBpsPerHr
    : hasVerifiedBorrow
    ? rawBorrowPct! * 100
    : 0;
  const slippageBps = usingBacktestModel
    ? historicalBacktestCosts!.slippageBps
    : hasVerifiedSlippage
    ? rawSlippageBps!
    : 0;
  const fundingBpsPerHr =
    !usingBacktestModel && market && Number.isFinite(market.fundingRateHourlyBps)
      ? Math.max(0, market.fundingRateHourlyBps)
      : 0;
  // Reserve 4 hours of borrow + funding cost + round-trip open/close fee + slippage
  const roundTripCostBps = openFeeBps * 2 + slippageBps + (borrowBpsPerHr + fundingBpsPerHr) * 4;
  const roundTripCostFraction = roundTripCostBps / 10_000;
  const roundTripCostPct = roundTripCostBps / 100;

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
  const rewardDistancePct =
    price > 0 && takeProfitPrice !== null
      ? (Math.abs(takeProfitPrice - price) / price) * 100
      : 0;
  const netRewardPct = rewardDistancePct - roundTripCostPct;
  const netRiskPct = stopDistancePct + roundTripCostPct;
  const netRewardToRisk =
    netRiskPct > 0 ? Number((netRewardPct / netRiskPct).toFixed(3)) : null;

  if (price > 0 && (netRewardToRisk === null || netRewardToRisk <= 0)) {
    reasons.push(
      `Net reward-to-risk after all estimated fees/slippage/borrow costs is non-positive (${netRewardPct.toFixed(3)}% reward vs ${netRiskPct.toFixed(3)}% risk).`
    );
  }

  const effectiveRiskPerDollar = Math.max(
    0.002,
    stopDistancePct / 100 + roundTripCostFraction
  );

  // Size notional directly from stop-loss risk budget, collateral, exposure, and $10,000 target/max ceiling.
  // $10,000 is an exposure ceiling, NEVER a forced minimum trade size or guaranteed borrowed capital.
  const configuredMaxNotional = Math.max(
    50,
    Math.min(risk.maxNotionalUsd ?? MAX_NOTIONAL_USD, MAX_NOTIONAL_USD)
  );
  const configuredTargetNotional = Math.max(
    50,
    Math.min(risk.targetNotionalUsd ?? TARGET_NOTIONAL_USD, configuredMaxNotional)
  );
  if (
    risk.targetNotionalUsd !== undefined &&
    (!Number.isFinite(risk.targetNotionalUsd) || risk.targetNotionalUsd > MAX_NOTIONAL_USD)
  ) {
    reasons.push(
      `Configured target notional ($${risk.targetNotionalUsd}) exceeds V1.4 maximum ceiling ($${MAX_NOTIONAL_USD}).`
    );
  }
  if (
    risk.maxNotionalUsd !== undefined &&
    (!Number.isFinite(risk.maxNotionalUsd) || risk.maxNotionalUsd > MAX_NOTIONAL_USD)
  ) {
    reasons.push(
      `Configured max notional ($${risk.maxNotionalUsd}) exceeds V1.4 hard ceiling ($${MAX_NOTIONAL_USD}).`
    );
  }

  const riskSizedNotionalUsd = riskBudgetUsd / effectiveRiskPerDollar;
  const maxCollateralByExposure = (realizedCapital * risk.maxPositionExposurePct) / 100;
  const maxCollateralCap = Math.min(
    maxCollateralByExposure,
    capital.availableCollateralUsd
  );
  const collateralNotionalCap =
    requestedCollateralUsd !== undefined
      ? Math.min(requestedCollateralUsd, maxCollateralCap) * effectiveLeverage
      : maxCollateralCap * effectiveLeverage;

  const rawNotionalUsd = Math.min(
    riskSizedNotionalUsd,
    collateralNotionalCap,
    configuredTargetNotional
  );

  let notionalCappedBy: RiskEvaluationResult['notionalCappedBy'] = 'RISK_BUDGET';
  if (rawNotionalUsd === configuredTargetNotional && configuredTargetNotional < Math.min(riskSizedNotionalUsd, collateralNotionalCap)) {
    notionalCappedBy = 'TARGET_CEILING';
  } else if (collateralNotionalCap <= riskSizedNotionalUsd) {
    notionalCappedBy =
      capital.availableCollateralUsd <= maxCollateralByExposure ? 'COLLATERAL' : 'EXPOSURE_CAP';
  }

  const protocolMaxLeverageForSize = getMaxLeverageForSize(
    decision.asset,
    Math.max(1, rawNotionalUsd)
  );
  // Apply universal GODS ceiling separately from Jupiter protocol tier
  const appliedLeverageCap = Math.min(protocolMaxLeverageForSize, MAX_LEVERAGE);
  if (effectiveLeverage > appliedLeverageCap) {
    effectiveLeverage = Number(appliedLeverageCap.toFixed(1));
  }

  const positionSizeUsd = Number(Math.max(0, rawNotionalUsd).toFixed(2));
  const collateralUsd =
    effectiveLeverage > 0
      ? Number(Math.min(maxCollateralCap, positionSizeUsd / effectiveLeverage).toFixed(2))
      : 0;
  const estimatedRoundTripCostUsd = Number(
    (positionSizeUsd * roundTripCostFraction).toFixed(4)
  );

  if (capital.availableCollateralUsd < 25) {
    reasons.push(
      `Insufficient available collateral ($${capital.availableCollateralUsd.toFixed(2)} < $25 minimum).`
    );
  } else if (collateralUsd < 25) {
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
      notionalCappedBy = 'LIQUIDITY';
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

  // 13. Liquidation distance check using explicit verified maintenance margin ratio
  const liquidationPrice =
    price > 0 && hasVerifiedMmr
      ? calculateLiquidationPrice(price, effectiveLeverage, side, risk.maintenanceMarginRatio!)
      : null;
  const liquidationDistancePct =
    price > 0 && liquidationPrice !== null && Number.isFinite(liquidationPrice)
      ? calculateLiquidationDistancePct(price, liquidationPrice, side)
      : null;

  const minLiqReq = Math.max(risk.minLiquidationDistancePct, 15);
  if (liquidationDistancePct === null || !Number.isFinite(liquidationDistancePct) || liquidationDistancePct <= 0) {
    reasons.push(
      'Liquidation distance cannot be established from verified maintenance margin and entry price.'
    );
  } else if (liquidationDistancePct < minLiqReq) {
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
    netRewardToRisk,
    protocolMaxLeverageForSize,
    targetNotionalUsd: configuredTargetNotional,
    maxNotionalUsd: configuredMaxNotional,
    notionalCappedBy,
  };
}
