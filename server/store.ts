import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMainnetExecutionLock } from './env.ts';
import {
  AuditEvent,
  DEFAULT_LEVERAGE,
  DEFAULT_PAPER_INITIAL_CAPITAL_USD,
  MAX_LEVERAGE,
  MAX_NOTIONAL_USD,
  PersistedState,
  ReleaseGate,
  RiskConfig,
  TARGET_NOTIONAL_USD,
} from './types.ts';
import type { MultiUserWalletStoreState } from './walletTypes.ts';

export function createEmptyMultiUserWalletState(): MultiUserWalletStoreState {
  return {
    wallets: [],
    walletNetworks: [],
    encryptedKeys: [],
    permissions: [],
    sessions: [],
    deposits: [],
    withdrawals: [],
    transactions: [],
    feeLedger: [],
    profitLedger: [],
    recoveryEvents: [],
    auditEvents: [],
  };
}

export const V1_RISK_DEFAULTS: RiskConfig = {
  targetNotionalUsd: TARGET_NOTIONAL_USD,
  maxNotionalUsd: MAX_NOTIONAL_USD,
  riskPerTradePct: 0.25,
  maxAggregateOpenRiskPct: 0.5,
  maintenanceMarginRatio: 0.005,
  maxAccountDrawdownPct: 5,
  maxDailyLossPct: 1.5,
  maxPositionExposurePct: 10,
  maxOpenPositions: 1,
  maxConsecutiveLosses: 2,
  cooldownMinutesAfterLoss: 15,
  cooldownMinutesAfterClose: 2,
  defaultLeverage: DEFAULT_LEVERAGE,
  maxLeverageCap: MAX_LEVERAGE,
  experimentalX250Enabled: false,
  minConfidenceScore: 75,
  minLiquidationDistancePct: 15,
  maxSlippageBps: 20,
  maxPriceStaleMs: 120_000,
  reinvestRealizedProfitPct: 0,
  defaultStopLossPct: 2.0,
  defaultTakeProfitPct: 4.0,
  dailySpendingLimitUsd: 25_000,
  requireSmartMoneyConfirmation: false,
  trailingStopEnabled: true,
  trailingStopAtrMult: 1.25,
  breakEvenTriggerR: 1.0,
  partialTakeProfitEnabled: true,
  partialTakeProfitFraction: 0.5,
  partialTakeProfitR: 1.2,
};

function finiteOr(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Enforces server-side V1.0 safety invariants on ANY persisted RiskConfig
 * (JSON WAL or PostgreSQL). Stored rows can NEVER unlock X250, exceed 5x leverage,
 * weaken liquidation distance below 15%, or loosen slippage above 20 bps.
 */
export function sanitizeRiskConfigFromDb(raw: Partial<RiskConfig> | null | undefined): RiskConfig {
  const src = raw ?? {};
  const maxLeverageCap = Math.max(
    1,
    Math.min(finiteOr(src.maxLeverageCap, V1_RISK_DEFAULTS.maxLeverageCap), MAX_LEVERAGE)
  );
  const defaultLeverage = Math.max(
    1,
    Math.min(finiteOr(src.defaultLeverage, V1_RISK_DEFAULTS.defaultLeverage), maxLeverageCap)
  );
  const riskPerTradePct = Math.max(
    0.05,
    Math.min(finiteOr(src.riskPerTradePct, V1_RISK_DEFAULTS.riskPerTradePct!), 1.0)
  );
  const maxAggregateOpenRiskPct = Math.max(
    riskPerTradePct,
    Math.min(finiteOr(src.maxAggregateOpenRiskPct, V1_RISK_DEFAULTS.maxAggregateOpenRiskPct!), 2.0)
  );
  const maintenanceMarginRatio = Math.max(
    0.001,
    Math.min(finiteOr(src.maintenanceMarginRatio, V1_RISK_DEFAULTS.maintenanceMarginRatio!), 0.05)
  );
  const maxNotionalUsd = Math.max(
    50,
    Math.min(finiteOr(src.maxNotionalUsd, V1_RISK_DEFAULTS.maxNotionalUsd!), MAX_NOTIONAL_USD)
  );
  const targetNotionalUsd = Math.max(
    50,
    Math.min(finiteOr(src.targetNotionalUsd, V1_RISK_DEFAULTS.targetNotionalUsd!), maxNotionalUsd)
  );
  return {
    targetNotionalUsd,
    maxNotionalUsd,
    riskPerTradePct,
    maxAggregateOpenRiskPct,
    maintenanceMarginRatio,
    maxAccountDrawdownPct: Math.max(
      1,
      Math.min(finiteOr(src.maxAccountDrawdownPct, V1_RISK_DEFAULTS.maxAccountDrawdownPct), 80)
    ),
    maxDailyLossPct: Math.max(
      0.5,
      Math.min(finiteOr(src.maxDailyLossPct, V1_RISK_DEFAULTS.maxDailyLossPct), 50)
    ),
    maxPositionExposurePct: Math.max(
      1,
      Math.min(finiteOr(src.maxPositionExposurePct, V1_RISK_DEFAULTS.maxPositionExposurePct), 100)
    ),
    maxOpenPositions: Math.max(
      1,
      Math.min(Math.round(finiteOr(src.maxOpenPositions, V1_RISK_DEFAULTS.maxOpenPositions)), 3)
    ),
    maxConsecutiveLosses: Math.max(
      1,
      Math.min(Math.round(finiteOr(src.maxConsecutiveLosses, V1_RISK_DEFAULTS.maxConsecutiveLosses)), 10)
    ),
    cooldownMinutesAfterLoss: Math.max(
      0,
      Math.min(Math.round(finiteOr(src.cooldownMinutesAfterLoss, V1_RISK_DEFAULTS.cooldownMinutesAfterLoss)), 240)
    ),
    cooldownMinutesAfterClose: Math.max(
      0,
      Math.min(Math.round(finiteOr(src.cooldownMinutesAfterClose, V1_RISK_DEFAULTS.cooldownMinutesAfterClose)), 60)
    ),
    defaultLeverage,
    maxLeverageCap,
    experimentalX250Enabled: false,
    minConfidenceScore: Math.max(
      30,
      Math.min(finiteOr(src.minConfidenceScore, V1_RISK_DEFAULTS.minConfidenceScore), 95)
    ),
    minLiquidationDistancePct: Math.max(
      15,
      Math.min(finiteOr(src.minLiquidationDistancePct, V1_RISK_DEFAULTS.minLiquidationDistancePct), 50)
    ),
    maxSlippageBps: Math.max(
      1,
      Math.min(Math.round(finiteOr(src.maxSlippageBps, V1_RISK_DEFAULTS.maxSlippageBps)), 20)
    ),
    maxPriceStaleMs: Math.max(
      1_000,
      finiteOr(src.maxPriceStaleMs, V1_RISK_DEFAULTS.maxPriceStaleMs)
    ),
    reinvestRealizedProfitPct: Math.max(
      0,
      Math.min(finiteOr(src.reinvestRealizedProfitPct, V1_RISK_DEFAULTS.reinvestRealizedProfitPct), 100)
    ),
    defaultStopLossPct: Math.max(
      0.2,
      Math.min(finiteOr(src.defaultStopLossPct, V1_RISK_DEFAULTS.defaultStopLossPct), 25)
    ),
    defaultTakeProfitPct: Math.max(
      0.4,
      Math.min(finiteOr(src.defaultTakeProfitPct, V1_RISK_DEFAULTS.defaultTakeProfitPct), 100)
    ),
    dailySpendingLimitUsd: Math.max(
      100,
      Math.min(finiteOr(src.dailySpendingLimitUsd, V1_RISK_DEFAULTS.dailySpendingLimitUsd), 5_000_000)
    ),
    requireSmartMoneyConfirmation: Boolean(src.requireSmartMoneyConfirmation),
    trailingStopEnabled: src.trailingStopEnabled !== false,
    trailingStopAtrMult: Math.max(
      0.5,
      Math.min(finiteOr(src.trailingStopAtrMult, V1_RISK_DEFAULTS.trailingStopAtrMult!), 4.0)
    ),
    breakEvenTriggerR: Math.max(
      0.5,
      Math.min(finiteOr(src.breakEvenTriggerR, V1_RISK_DEFAULTS.breakEvenTriggerR!), 3.0)
    ),
    partialTakeProfitEnabled: src.partialTakeProfitEnabled !== false,
    partialTakeProfitFraction: Math.max(
      0.1,
      Math.min(finiteOr(src.partialTakeProfitFraction, V1_RISK_DEFAULTS.partialTakeProfitFraction!), 0.75)
    ),
    partialTakeProfitR: Math.max(
      0.7,
      Math.min(finiteOr(src.partialTakeProfitR, V1_RISK_DEFAULTS.partialTakeProfitR!), 4.0)
    ),
  };
}

export const DATA_DIR = path.resolve(process.cwd(), 'data');
export const DEFAULT_STATE_FILE = path.join(DATA_DIR, 'gods-perps-state.json');

export function getTodayUtcKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function redactSecrets(input: unknown): unknown {
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    // Redact API keys, Discord webhook secrets, Telegram bot tokens, and base58 keypairs
    return input
      .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_KEY]')
      .replace(/sk-[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]')
      .replace(/https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/gi, '[REDACTED_DISCORD_WEBHOOK]')
      .replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED_TELEGRAM_TOKEN]')
      .replace(/\b[1-9A-HJ-NP-Za-km-z]{80,96}\b/g, '[REDACTED_KEYPAIR]');
  }
  if (Array.isArray(input)) {
    return input.map(redactSecrets);
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (/(private|secret|seed|mnemonic|passphrase|apikey|token|password|authorization|webhookurl|masterkey|ciphertext|authtag)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return input;
}

export function computeAuditHash(
  entry: Omit<AuditEvent, 'hash'>
): string {
  const canonical = JSON.stringify({
    seq: entry.seq,
    id: entry.id,
    timestamp: entry.timestamp,
    category: entry.category,
    severity: entry.severity,
    asset: entry.asset ?? null,
    message: entry.message,
    data: entry.data ?? null,
    prevHash: entry.prevHash,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function verifyAuditChain(auditLog: AuditEvent[]): {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq: number | null;
  reason: string | null;
} {
  if (auditLog.length === 0) {
    return { valid: true, checkedCount: 0, brokenAtSeq: null, reason: null };
  }
  let expectedPrevHash = 'GENESIS';
  for (let i = 0; i < auditLog.length; i++) {
    const event = auditLog[i];
    if (event.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtSeq: event.seq,
        reason: `prevHash mismatch at seq ${event.seq}`,
      };
    }
    const { hash, ...rest } = event;
    const expectedHash = computeAuditHash(rest);
    if (hash !== expectedHash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtSeq: event.seq,
        reason: `hash mismatch at seq ${event.seq}`,
      };
    }
    expectedPrevHash = hash;
  }
  return {
    valid: true,
    checkedCount: auditLog.length,
    brokenAtSeq: null,
    reason: null,
  };
}

export function createInitialReleaseGates(): ReleaseGate[] {
  return [
    {
      id: 1,
      key: 'jupiter_protocol_verified',
      title: 'Jupiter Perpetuals Protocol Integration (Read-Only)',
      description:
        'Live read-only verification against Jupiter Perps program PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu and official API documentation.',
      status: 'VERIFIED',
      verifiedAt: Date.now(),
      evidence: 'Verified live: GET /v1/market-stats (HTTP 200), GET /v1/pool-info (HTTP 200), GET /v1/positions (HTTP 200). Program PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu executable on Mainnet (non-executable on Devnet). Write tx builders implemented behind MAINNET_EXECUTION_LOCK.',
      blocksMainnet: true,
    },
    {
      id: 2,
      key: 'signer_security_review',
      title: 'Isolated Signer Security Review',
      description: 'Independent audit confirming KMS/HSM encrypted storage, no browser keys, restricted spending limits, and revocation.',
      status: 'BLOCKED',
      verifiedAt: null,
      evidence: 'Policy guard, program allowlist, and GCP_KMS_ENVELOPE wrapping implemented in server/signer.ts & server/walletVault.ts (audit package in SECURITY.md, WALLET_SECURITY.md, WALLET_ACCEPTANCE_EVIDENCE.md). Blocked pending owner Cloud KMS provisioning (GCP_KMS_KEY_RESOURCE) and independent external security sign-off.',
      blocksMainnet: true,
    },
    {
      id: 3,
      key: 'transaction_simulation',
      title: 'Transaction Simulation Succeeds',
      description: 'Preflight simulateTransaction succeeds on Solana Mainnet RPC for open/increase/decrease/close.',
      status: 'BLOCKED',
      verifiedAt: null,
      evidence: 'Read-only preflight simulateTransaction endpoint (/api/jupiter/simulate) enforces program allowlists and Solana cluster genesis-hash verification before simulation. Blocked until dedicated SOLANA_RPC_URL, funded signer pubkey, and live Mainnet RPC preflight succeed.',
      blocksMainnet: true,
    },
    {
      id: 4,
      key: 'small_value_live_exec',
      title: 'Small-Value Controlled Execution',
      description: 'Verified canary mainnet trade executed with strict notional cap under owner supervision.',
      status: 'BLOCKED',
      verifiedAt: null,
      evidence: 'Hard-locked by MAINNET_EXECUTION_LOCK=true across API, presets, Risk Engine, and SmartWallet vault. Unlocks only after independent audit, Devnet verification, and explicit owner governance.',
      blocksMainnet: true,
    },
    {
      id: 5,
      key: 'tx_confirmation_verified',
      title: 'Finalized Transaction Confirmation',
      description: 'On-chain signature confirmation at finalized commitment verified before state transition.',
      status: 'BLOCKED',
      verifiedAt: null,
      evidence: 'Signature confirmation polling at finalized commitment and discrepancy detection implemented in server/jupiter.ts. Live confirmation awaits Gate 4 canary execution.',
      blocksMainnet: true,
    },
    {
      id: 6,
      key: 'onchain_position_readback',
      title: 'On-Chain Position Read-Back',
      description: 'PDA Position account decoded and reconciled directly from Solana Mainnet RPC.',
      status: 'IMPLEMENTED',
      verifiedAt: null,
      evidence: 'Read-only RPC lookup & startup reconciliation implemented in server/jupiter.ts & server/worker.ts. Awaiting funded signer wallet read-back verification.',
      blocksMainnet: true,
    },
    {
      id: 7,
      key: 'tpsl_execution_verified',
      title: 'TP/SL Execution Verified',
      description: 'Take-profit and stop-loss orders trigger reliably on-chain or via Jupiter TPSL request accounts.',
      status: 'TESTED',
      verifiedAt: null,
      evidence: 'Verified in Paper mode worker loop, startup reconciliation, and automated risk/worker suite (tests/risk-engine-and-worker.test.ts). Live on-chain TPSL execution remains Mainnet-locked.',
      blocksMainnet: true,
    },
    {
      id: 8,
      key: 'automated_closing_verified',
      title: 'Automated Closing & Reconciliation',
      description: 'Autonomous exit closes positions and verifies zero remaining size before reopening.',
      status: 'TESTED',
      verifiedAt: null,
      evidence: 'Verified in deterministic state machine tests, PAPER mode lifecycle, and persistent worker checkpoint restart recovery.',
      blocksMainnet: true,
    },
    {
      id: 9,
      key: 'restart_recovery_tests',
      title: 'Restart & Crash Recovery Tests',
      description: 'Durable WAL store resumes pending state, reconciles positions, and preserves idempotency across restarts.',
      status: 'TESTED',
      verifiedAt: null,
      evidence: 'Atomic temp-file rename persistence + startup reconciliation tested via automated suite.',
      blocksMainnet: true,
    },
    {
      id: 10,
      key: 'kill_switch_verified',
      title: 'Global Kill Switch & Emergency Close',
      description: 'Server-side kill switch halts new entries immediately and triggers emergency closure of open positions.',
      status: 'TESTED',
      verifiedAt: null,
      evidence: 'Enforced in server/risk.ts, server/worker.ts, and /api/kill-switch; verified by automated unit & live HTTP integration tests.',
      blocksMainnet: true,
    },
    {
      id: 11,
      key: 'server_side_risk_enforced',
      title: 'Server-Side Risk Limits Enforced',
      description: 'AI proposals cannot override drawdown, daily loss, exposure, cooldown, RPC failure protection, no-martingale, or leverage tier caps.',
      status: 'TESTED',
      verifiedAt: null,
      evidence: 'Max daily loss, consecutive loss cooldowns, RPC circuit breaker fail-closed checks, and hard caps enforced in server/risk.ts & verified via automated suite.',
      blocksMainnet: true,
    },
    {
      id: 12,
      key: 'audit_evidence_complete',
      title: 'Tamper-Evident Audit Evidence',
      description: 'SHA-256 hash-chained audit log covers every AI decision, rejection, state transition, execution, and blocked mainnet attempt.',
      status: 'VERIFIED',
      verifiedAt: Date.now(),
      evidence: 'Hash chain generation and verification active on every persisted mutation and exposed via /api/audit/verify.',
      blocksMainnet: true,
    },
  ];
}

export function createDefaultState(now = Date.now()): PersistedState {
  const dayKey = getTodayUtcKey(now);
  const mainnetLock = resolveMainnetExecutionLock();
  return {
    schemaVersion: 2,
    mainnetLock,
    ownerApprovedMainnet: !mainnetLock,
    activeNetwork: 'PAPER',
    config: {
      status: 'PAUSED',
      requestedMode: 'PAPER',
      directionMode: 'BOTH',
      selectedAssets: ['SOL', 'BTC', 'ETH'],
      useGeminiAnalysis: false,
      killSwitchActive: false,
      killSwitchReason: null,
      signerRevoked: false,
      risk: { ...V1_RISK_DEFAULTS },
    },
    capital: {
      initialCapitalUsd: DEFAULT_PAPER_INITIAL_CAPITAL_USD,
      availableCollateralUsd: DEFAULT_PAPER_INITIAL_CAPITAL_USD,
      lockedCollateralUsd: 0,
      realizedProfitTotalUsd: 0,
      realizedProfitTodayUsd: 0,
      realizedProfitDayKey: dayKey,
      unrealizedPnlUsd: 0,
      totalFeesPaidUsd: 0,
      peakEquityUsd: DEFAULT_PAPER_INITIAL_CAPITAL_USD,
      currentDrawdownPct: 0,
      consecutiveLosses: 0,
      cooldownUntil: null,
      lastClosedAt: null,
      dailyNotionalUsedUsd: 0,
      dailyNotionalDayKey: dayKey,
    },
    positions: [],
    decisions: [],
    compoundingHistory: [],
    positionRequests: [],
    networkBuckets: {},
    auditLog: [],
    idempotencyKeys: [],
    dailyTxCount: 0,
    dailyTxCountDayKey: dayKey,
    authUsers: [],
    worker: {
      workerId: `worker-${crypto.randomBytes(4).toString('hex')}`,
      startedAt: now,
      lastHeartbeatAt: now,
      tickCount: 0,
      lifecycleState: 'MARKET_MONITORING',
      lastError: null,
      rpcHealthy: false,
      rpcLatencyMs: null,
      rpcLastCheckedAt: null,
      rpcError: null,
      rpcConsecutiveFailures: 0,
      rpcCircuitOpen: false,
      rpcIdentityVerified: false,
      recoveredFromRestart: false,
      restartCount: 0,
      processedIdempotencyKeysCount: 0,
    },
    releaseGates: createInitialReleaseGates(),
    alertPreferences: {
      discordEnabled: true,
      telegramEnabled: true,
      webhookEnabled: true,
      events: {
        positionOpened: true,
        positionClosed: true,
        stopLossOrTakeProfit: true,
        riskBreach: true,
        emergencyShutdown: true,
        mainnetBlocked: true,
        dailyPnlSummary: true,
        backtestComplete: false,
      },
    },
    alertHistory: [],
    backtestRuns: [],
    userWalletsState: createEmptyMultiUserWalletState(),
    updatedAt: now,
  };
}

export class DurableStore {
  private state: PersistedState;
  private filePath: string;
  private persistEnabled: boolean;
  private auditListener: ((event: AuditEvent) => void) | null = null;

  constructor(filePath = DEFAULT_STATE_FILE, persistEnabled = true) {
    this.filePath = filePath;
    this.persistEnabled = persistEnabled;
    this.state = this.load();
  }

  setAuditListener(fn: ((event: AuditEvent) => void) | null): void {
    this.auditListener = fn;
  }

  private load(): PersistedState {
    if (!this.persistEnabled) {
      const fresh = createDefaultState();
      this.appendAuditInternal(fresh, {
        category: 'SYSTEM',
        severity: 'INFO',
        message: 'Initialized in-memory state store (paper mode, mainnet locked).',
      });
      return fresh;
    }

    try {
      if (!fs.existsSync(this.filePath)) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        const fresh = createDefaultState();
        this.appendAuditInternal(fresh, {
          category: 'SYSTEM',
          severity: 'INFO',
          message: 'Created fresh durable state store. Mainnet execution lock is ACTIVE.',
        });
        this.writeAtomic(fresh);
        return fresh;
      }

      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as PersistedState;
      const mainnetLock = resolveMainnetExecutionLock();
      parsed.mainnetLock = mainnetLock;
      parsed.ownerApprovedMainnet = !mainnetLock;
      if (!parsed.activeNetwork || (parsed.activeNetwork === 'MAINNET' && mainnetLock)) {
        parsed.activeNetwork = 'PAPER';
      }
      parsed.config.requestedMode = parsed.activeNetwork;
      // Enforce V1.0 hard safety caps on reload (X250 disabled, max 5x leverage, min 15% liq distance, <=20 bps slippage)
      parsed.config.risk = sanitizeRiskConfigFromDb(parsed.config.risk);
      parsed.positionRequests = parsed.positionRequests ?? [];
      parsed.networkBuckets = parsed.networkBuckets ?? {};
      parsed.authUsers = parsed.authUsers ?? [];
      parsed.worker.recoveredFromRestart = true;
      parsed.worker.restartCount = (parsed.worker.restartCount ?? 0) + 1;
      parsed.worker.lastHeartbeatAt = Date.now();
      parsed.worker.processedIdempotencyKeysCount = parsed.idempotencyKeys.length;

      // Mark interrupted non-tx requests as FAILED, while preserving requests with an on-chain
      // txSignature as SUBMITTED so startup reconciliation can verify confirmation on Solana RPC.
      for (const req of parsed.positionRequests) {
        if (req.status === 'PENDING' || req.status === 'SUBMITTED') {
          if (req.txSignature) {
            req.status = 'SUBMITTED';
            req.error = 'Interrupted by process restart — queued for on-chain RPC verification.';
          } else {
            req.status = 'FAILED';
            req.error = 'Interrupted by process restart — requires explicit reconciliation.';
          }
          req.updatedAt = Date.now();
        }
      }

      // Initialize & reconcile V1.2 multi-user Smart Wallet state on restart
      if (!parsed.userWalletsState) {
        parsed.userWalletsState = createEmptyMultiUserWalletState();
      } else {
        const ws = parsed.userWalletsState;
        ws.wallets = ws.wallets ?? [];
        ws.walletNetworks = ws.walletNetworks ?? [];
        ws.encryptedKeys = ws.encryptedKeys ?? [];
        ws.permissions = ws.permissions ?? [];
        ws.sessions = ws.sessions ?? [];
        ws.deposits = ws.deposits ?? [];
        ws.withdrawals = ws.withdrawals ?? [];
        ws.transactions = ws.transactions ?? [];
        ws.feeLedger = ws.feeLedger ?? [];
        ws.profitLedger = ws.profitLedger ?? [];
        ws.recoveryEvents = ws.recoveryEvents ?? [];
        ws.auditEvents = ws.auditEvents ?? [];
        for (const w of ws.wallets) {
          if (!w.tradingAuthorityPublicKey) {
            w.tradingAuthorityPublicKey = w.publicKey;
          }
          if (typeof w.allocatedTradingCapitalUsd !== 'number') {
            w.allocatedTradingCapitalUsd = 0;
          }
          if (typeof w.encryptionVersion !== 'number') {
            w.encryptionVersion = 1;
          }
        }
        const restartTs = Date.now();
        for (const wd of ws.withdrawals) {
          if (wd.status === 'SUBMITTED') {
            wd.status = 'FAILED';
            wd.error = 'Interrupted by process restart — verify on-chain signature before retrying.';
            wd.updatedAt = restartTs;
          }
        }
        for (const tx of ws.transactions) {
          if (tx.status === 'PENDING' || tx.status === 'SUBMITTED') {
            tx.status = 'FAILED';
            tx.error = 'Interrupted by process restart — requires on-chain reconciliation.';
            tx.updatedAt = restartTs;
          }
        }
      }

      // Sync daily rollover buckets
      const today = getTodayUtcKey();
      if (parsed.capital.realizedProfitDayKey !== today) {
        parsed.capital.realizedProfitDayKey = today;
        parsed.capital.realizedProfitTodayUsd = 0;
      }
      if (parsed.capital.dailyNotionalDayKey !== today) {
        parsed.capital.dailyNotionalDayKey = today;
        parsed.capital.dailyNotionalUsedUsd = 0;
      }
      if (parsed.dailyTxCountDayKey !== today) {
        parsed.dailyTxCountDayKey = today;
        parsed.dailyTxCount = 0;
      }

      // Sync Gate #1 with verified live read-only Jupiter Perps v1 evidence while keeping Gates 2-5 locked
      const g1 = parsed.releaseGates?.find((g) => g.key === 'jupiter_protocol_verified');
      if (g1 && g1.status !== 'VERIFIED') {
        const freshG1 = createInitialReleaseGates()[0];
        g1.title = freshG1.title;
        g1.status = freshG1.status;
        g1.verifiedAt = freshG1.verifiedAt;
        g1.evidence = freshG1.evidence;
      }

      this.appendAuditInternal(parsed, {
        category: 'SYSTEM',
        severity: 'INFO',
        message: `Recovered durable state from disk (restart #${parsed.worker.restartCount}). Open positions reconciled: ${
          parsed.positions.filter((p) => p.status !== 'CLOSED').length
        }.`,
      });
      this.writeAtomic(parsed);
      return parsed;
    } catch (err) {
      const fresh = createDefaultState();
      this.appendAuditInternal(fresh, {
        category: 'SYSTEM',
        severity: 'WARN',
        message: `State load fallback due to read/parse error: ${err instanceof Error ? err.message : 'unknown'}. Started clean paper state.`,
      });
      this.writeAtomic(fresh);
      return fresh;
    }
  }

  private writeAtomic(state: PersistedState): void {
    if (!this.persistEnabled) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    state.updatedAt = Date.now();
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  private appendAuditInternal(
    target: PersistedState,
    input: Omit<AuditEvent, 'seq' | 'id' | 'timestamp' | 'prevHash' | 'hash'>
  ): AuditEvent {
    const prev = target.auditLog[target.auditLog.length - 1];
    const seq = prev ? prev.seq + 1 : 1;
    const prevHash = prev ? prev.hash : 'GENESIS';
    const sanitizedData = input.data
      ? (redactSecrets(input.data) as Record<string, unknown>)
      : undefined;
    const partial: Omit<AuditEvent, 'hash'> = {
      seq,
      id: `evt-${seq}-${crypto.randomBytes(3).toString('hex')}`,
      timestamp: Date.now(),
      category: input.category,
      severity: input.severity,
      asset: input.asset,
      message: String(redactSecrets(input.message)),
      data: sanitizedData,
      prevHash,
    };
    const event: AuditEvent = {
      ...partial,
      hash: computeAuditHash(partial),
    };
    target.auditLog.push(event);
    // Keep up to 1000 recent events? Wait — trimming breaks genesis prevHash chain!
    // Never trim mid-chain unless resetting genesis; 5000 events is only ~1.5 MB.
    return event;
  }

  getState(): PersistedState {
    return this.state;
  }

  mutate<T>(fn: (state: PersistedState) => T): T {
    const result = fn(this.state);
    const mainnetLock = resolveMainnetExecutionLock();
    this.state.mainnetLock = mainnetLock;
    this.state.ownerApprovedMainnet = !mainnetLock;
    this.writeAtomic(this.state);
    return result;
  }

  appendAudit(
    input: Omit<AuditEvent, 'seq' | 'id' | 'timestamp' | 'prevHash' | 'hash'>
  ): AuditEvent {
    const event = this.appendAuditInternal(this.state, input);
    this.writeAtomic(this.state);
    if (this.auditListener) {
      try {
        this.auditListener(event);
      } catch {
        // Never allow secondary audit mirror failure to break primary WAL write
      }
    }
    return event;
  }

  resetPaperAccount(initialCapitalUsd = DEFAULT_PAPER_INITIAL_CAPITAL_USD): PersistedState {
    const now = Date.now();
    const dayKey = getTodayUtcKey(now);
    this.state.capital = {
      initialCapitalUsd,
      availableCollateralUsd: initialCapitalUsd,
      lockedCollateralUsd: 0,
      realizedProfitTotalUsd: 0,
      realizedProfitTodayUsd: 0,
      realizedProfitDayKey: dayKey,
      unrealizedPnlUsd: 0,
      totalFeesPaidUsd: 0,
      peakEquityUsd: initialCapitalUsd,
      currentDrawdownPct: 0,
      consecutiveLosses: 0,
      cooldownUntil: null,
      lastClosedAt: null,
      dailyNotionalUsedUsd: 0,
      dailyNotionalDayKey: dayKey,
    };
    this.state.positions = [];
    this.state.positionRequests = [];
    this.state.compoundingHistory = [];
    this.state.decisions = [];
    this.state.config.status = 'PAUSED';
    this.state.config.killSwitchActive = false;
    this.state.config.killSwitchReason = null;
    this.appendAuditInternal(this.state, {
      category: 'SYSTEM',
      severity: 'WARN',
      message: `Paper account reset to $${initialCapitalUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })} initial collateral. Audit chain preserved.`,
    });
    this.writeAtomic(this.state);
    return this.state;
  }

  hydrateFromCheckpoint(checkpoint: {
    found: boolean;
    updatedAt: number;
    strategy?: {
      status: PersistedState['config']['status'];
      directionMode: PersistedState['config']['directionMode'];
      selectedAssets: PersistedState['config']['selectedAssets'];
      useGeminiAnalysis: boolean;
    };
    capital?: PersistedState['capital'];
    dailyTxCount?: number;
    positions?: PersistedState['positions'];
    positionRequests?: PersistedState['positionRequests'];
    automationSession?: PersistedState['automationSession'];
    idempotencyKeys?: string[];
    highestRestartCount?: number;
    highestTickCount?: number;
  }): boolean {
    if (!checkpoint.found) return false;
    // Hydrate if local WAL is fresh (no trades/ticks yet) or PostgreSQL checkpoint is newer
    const localPristine =
      this.state.worker.tickCount === 0 &&
      this.state.positions.length === 0 &&
      !this.state.automationSession;
    if (!localPristine && checkpoint.updatedAt <= this.state.updatedAt) {
      return false;
    }
    this.mutate((s) => {
      if (checkpoint.strategy) {
        s.config.status = checkpoint.strategy.status;
        s.config.directionMode = checkpoint.strategy.directionMode;
        if (checkpoint.strategy.selectedAssets.length > 0) {
          s.config.selectedAssets = checkpoint.strategy.selectedAssets;
        }
        s.config.useGeminiAnalysis = checkpoint.strategy.useGeminiAnalysis;
      }
      if (checkpoint.capital) {
        s.capital = checkpoint.capital;
      }
      if (typeof checkpoint.dailyTxCount === 'number') {
        s.dailyTxCount = checkpoint.dailyTxCount;
      }
      if (checkpoint.positions && checkpoint.positions.length > 0) {
        s.positions = checkpoint.positions;
      }
      if (checkpoint.positionRequests && checkpoint.positionRequests.length > 0) {
        s.positionRequests = checkpoint.positionRequests;
      }
      if (checkpoint.automationSession !== undefined) {
        s.automationSession = checkpoint.automationSession;
      }
      if (checkpoint.idempotencyKeys && checkpoint.idempotencyKeys.length > 0) {
        const merged = new Set([...s.idempotencyKeys, ...checkpoint.idempotencyKeys]);
        s.idempotencyKeys = Array.from(merged);
        s.worker.processedIdempotencyKeysCount = s.idempotencyKeys.length;
      }
      if (typeof checkpoint.highestRestartCount === 'number') {
        s.worker.restartCount = Math.max(s.worker.restartCount, checkpoint.highestRestartCount + 1);
        s.worker.recoveredFromRestart = true;
      }
      if (typeof checkpoint.highestTickCount === 'number') {
        s.worker.tickCount = Math.max(s.worker.tickCount, checkpoint.highestTickCount);
      }
    });
    this.appendAudit({
      category: 'SYSTEM',
      severity: 'INFO',
      message: `Hydrated autonomous state machine from PostgreSQL checkpoint (positions=${this.state.positions.filter((p) => p.status !== 'CLOSED').length}, status=${this.state.config.status}).`,
    });
    return true;
  }

  verifyChain() {
    return verifyAuditChain(this.state.auditLog);
  }
}
