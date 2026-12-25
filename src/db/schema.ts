import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// ===== 1. Identity, RBAC & Firebase Authentication =====
export const roles = pgTable('roles', {
  role: text('role').primaryKey(),
  description: text('description').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  firebaseUid: text('firebase_uid').unique(),
  email: text('email'),
  emailVerified: boolean('email_verified').default(false).notNull(),
  role: text('role').default('USER').notNull(),
  passwordHash: text('password_hash').notNull(),
  passwordSalt: text('password_salt').notNull(),
  tokenVersion: integer('token_version').default(1).notNull(),
  active: boolean('active').default(true).notNull(),
  suspended: boolean('suspended').default(false).notNull(),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspensionReason: text('suspension_reason'),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ===== 2. Network, Wallets & Accounts =====
export const wallets = pgTable('wallets', {
  id: text('id').primaryKey(),
  network: text('network').notNull(),
  publicKey: text('public_key').notNull(),
  label: text('label').notNull(),
  kmsKeyRef: text('kms_key_ref'),
  revoked: boolean('revoked').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const networkConfigurations = pgTable('network_configurations', {
  network: text('network').primaryKey(),
  rpcUrlMasked: text('rpc_url_masked').notNull(),
  jupiterApiOrigin: text('jupiter_api_origin').notNull(),
  mainnetLock: boolean('mainnet_lock').default(true).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const tradingAccounts = pgTable('trading_accounts', {
  id: text('id').primaryKey(),
  userId: text('user_id').references(() => users.id),
  network: text('network').notNull(),
  initialCapitalUsd: numeric('initial_capital_usd', { precision: 18, scale: 6 }).notNull(),
  availableCollateralUsd: numeric('available_collateral_usd', { precision: 18, scale: 6 }).notNull(),
  lockedCollateralUsd: numeric('locked_collateral_usd', { precision: 18, scale: 6 }).default('0').notNull(),
  realizedProfitTotalUsd: numeric('realized_profit_total_usd', { precision: 18, scale: 6 }).default('0').notNull(),
  peakEquityUsd: numeric('peak_equity_usd', { precision: 18, scale: 6 }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const tradingStrategies = pgTable('trading_strategies', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  version: text('version').notNull(),
  directionMode: text('direction_mode').default('BOTH').notNull(),
  active: boolean('active').default(true).notNull(),
  configJson: jsonb('config_json'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const riskConfigurations = pgTable('risk_configurations', {
  network: text('network').primaryKey(),
  targetNotionalUsd: numeric('target_notional_usd', { precision: 18, scale: 4 }).default('5000').notNull(),
  maxNotionalUsd: numeric('max_notional_usd', { precision: 18, scale: 4 }).default('5000').notNull(),
  riskPerTradePct: numeric('risk_per_trade_pct', { precision: 8, scale: 4 }).default('0.25').notNull(),
  maxAggregateOpenRiskPct: numeric('max_aggregate_open_risk_pct', { precision: 8, scale: 4 }).default('0.50').notNull(),
  maintenanceMarginRatio: numeric('maintenance_margin_ratio', { precision: 8, scale: 5 }).default('0.01').notNull(),
  maxAccountDrawdownPct: numeric('max_account_drawdown_pct', { precision: 8, scale: 4 }).default('5').notNull(),
  maxDailyLossPct: numeric('max_daily_loss_pct', { precision: 8, scale: 4 }).default('1.5').notNull(),
  maxPositionExposurePct: numeric('max_position_exposure_pct', { precision: 8, scale: 4 }).default('10').notNull(),
  maxOpenPositions: integer('max_open_positions').default(1).notNull(),
  maxConsecutiveLosses: integer('max_consecutive_losses').default(2).notNull(),
  cooldownMinutesAfterLoss: integer('cooldown_minutes_after_loss').default(30).notNull(),
  cooldownMinutesAfterClose: integer('cooldown_minutes_after_close').default(5).notNull(),
  defaultLeverage: numeric('default_leverage', { precision: 8, scale: 3 }).default('2').notNull(),
  maxLeverageCap: numeric('max_leverage_cap', { precision: 8, scale: 3 }).default('5').notNull(),
  experimentalX250Enabled: boolean('experimental_x250_enabled').default(false).notNull(),
  minConfidenceScore: integer('min_confidence_score').default(72).notNull(),
  minLiquidationDistancePct: numeric('min_liquidation_distance_pct', { precision: 8, scale: 4 }).default('15').notNull(),
  maxSlippageBps: integer('max_slippage_bps').default(20).notNull(),
  maxPriceStaleMs: integer('max_price_stale_ms').default(30000).notNull(),
  reinvestRealizedProfitPct: numeric('reinvest_realized_profit_pct', { precision: 8, scale: 4 }).default('0').notNull(),
  defaultStopLossPct: numeric('default_stop_loss_pct', { precision: 8, scale: 4 }).default('1.2').notNull(),
  defaultTakeProfitPct: numeric('default_take_profit_pct', { precision: 8, scale: 4 }).default('2.6').notNull(),
  dailySpendingLimitUsd: numeric('daily_spending_limit_usd', { precision: 18, scale: 4 }).default('5000').notNull(),
  requireSmartMoneyConfirmation: boolean('require_smart_money_confirmation').default(false).notNull(),
  trailingStopEnabled: boolean('trailing_stop_enabled').default(true).notNull(),
  trailingStopAtrMult: numeric('trailing_stop_atr_mult', { precision: 8, scale: 4 }).default('1.8').notNull(),
  breakEvenTriggerR: numeric('break_even_trigger_r', { precision: 8, scale: 4 }).default('1.0').notNull(),
  partialTakeProfitEnabled: boolean('partial_take_profit_enabled').default(true).notNull(),
  partialTakeProfitFraction: numeric('partial_take_profit_fraction', { precision: 8, scale: 4 }).default('0.5').notNull(),
  partialTakeProfitR: numeric('partial_take_profit_r', { precision: 8, scale: 4 }).default('1.5').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// ===== 3. Markets, Decisions, Orders, Positions & Audit =====
export const marketSnapshots = pgTable('market_snapshots', {
  id: serial('id').primaryKey(),
  asset: text('asset').notNull(),
  price: numeric('price', { precision: 18, scale: 6 }).notNull(),
  source: text('source').notNull(),
  payload: jsonb('payload'),
  capturedAt: timestamp('captured_at', { withTimezone: true }).defaultNow().notNull(),
});

export const tradingDecisions = pgTable('trading_decisions', {
  id: text('id').primaryKey(),
  asset: text('asset').notNull(),
  action: text('action').notNull(),
  confidence: numeric('confidence', { precision: 8, scale: 4 }).notNull(),
  engineSource: text('engine_source').notNull(),
  riskApproved: boolean('risk_approved').default(false).notNull(),
  payload: jsonb('payload'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orders = pgTable('orders', {
  id: text('id').primaryKey(),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  userId: text('user_id').references(() => users.id),
  network: text('network').notNull(),
  asset: text('asset').notNull(),
  side: text('side').notNull(),
  sizeUsd: numeric('size_usd', { precision: 18, scale: 6 }).notNull(),
  leverage: numeric('leverage', { precision: 8, scale: 3 }).notNull(),
  status: text('status').notNull(),
  txSignature: text('tx_signature'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const positions = pgTable('positions', {
  id: text('id').primaryKey(),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  userId: text('user_id').references(() => users.id),
  mode: text('mode').notNull(),
  asset: text('asset').notNull(),
  side: text('side').notNull(),
  status: text('status').notNull(),
  entryPrice: numeric('entry_price', { precision: 18, scale: 6 }).notNull(),
  markPrice: numeric('mark_price', { precision: 18, scale: 6 }).notNull(),
  sizeUsd: numeric('size_usd', { precision: 18, scale: 6 }).notNull(),
  collateralUsd: numeric('collateral_usd', { precision: 18, scale: 6 }).notNull(),
  leverage: numeric('leverage', { precision: 8, scale: 3 }).notNull(),
  liquidationPrice: numeric('liquidation_price', { precision: 18, scale: 6 }).notNull(),
  stopLossPrice: numeric('stop_loss_price', { precision: 18, scale: 6 }).notNull(),
  takeProfitPrice: numeric('take_profit_price', { precision: 18, scale: 6 }).notNull(),
  realizedPnlUsd: numeric('realized_pnl_usd', { precision: 18, scale: 6 }),
  openedAt: timestamp('opened_at', { withTimezone: true }).defaultNow().notNull(),
  closedAt: timestamp('closed_at', { withTimezone: true }),
});

export const positionRequests = pgTable('position_requests', {
  id: text('id').primaryKey(),
  positionId: text('position_id').notNull(),
  network: text('network').notNull(),
  requestType: text('request_type').notNull(),
  status: text('status').notNull(),
  asset: text('asset').notNull(),
  side: text('side').notNull(),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  txSignature: text('tx_signature'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const transactionRecords = pgTable('transaction_records', {
  id: text('id').primaryKey(),
  network: text('network').notNull(),
  txSignature: text('tx_signature'),
  status: text('status').notNull(),
  payload: jsonb('payload'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const realizedPnl = pgTable('realized_pnl', {
  id: text('id').primaryKey(),
  positionId: text('position_id').notNull(),
  userId: text('user_id').references(() => users.id),
  asset: text('asset').notNull(),
  grossPnlUsd: numeric('gross_pnl_usd', { precision: 18, scale: 6 }).notNull(),
  feesUsd: numeric('fees_usd', { precision: 18, scale: 6 }).notNull(),
  netPnlUsd: numeric('net_pnl_usd', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const capitalLedger = pgTable('capital_ledger', {
  id: text('id').primaryKey(),
  userId: text('user_id').references(() => users.id),
  network: text('network').notNull(),
  entryType: text('entry_type').notNull(),
  amountUsd: numeric('amount_usd', { precision: 18, scale: 6 }).notNull(),
  balanceAfterUsd: numeric('balance_after_usd', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const compoundingHistory = pgTable('compounding_history', {
  id: text('id').primaryKey(),
  positionId: text('position_id').notNull(),
  realizedPnlUsd: numeric('realized_pnl_usd', { precision: 18, scale: 6 }).notNull(),
  reinvestPct: numeric('reinvest_pct', { precision: 8, scale: 4 }).notNull(),
  reinvestedUsd: numeric('reinvested_usd', { precision: 18, scale: 6 }).notNull(),
  reservedUsd: numeric('reserved_usd', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const idempotencyKeys = pgTable('idempotency_keys', {
  key: text('key').primaryKey(),
  scope: text('scope').notNull(),
  responseHash: text('response_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const auditEvents = pgTable('audit_events', {
  seq: bigint('seq', { mode: 'number' }).primaryKey(),
  id: text('id').notNull(),
  network: text('network').default('PAPER').notNull(),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  asset: text('asset'),
  message: text('message').notNull(),
  data: jsonb('data'),
  prevHash: text('prev_hash').notNull(),
  hash: text('hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const alerts = pgTable('alerts', {
  id: text('id').primaryKey(),
  channel: text('channel').notNull(),
  eventKey: text('event_key').notNull(),
  severity: text('severity').notNull(),
  status: text('status').notNull(),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const workerHeartbeats = pgTable('worker_heartbeats', {
  workerId: text('worker_id').primaryKey(),
  workerRole: text('worker_role').default('ALL').notNull(),
  tickCount: integer('tick_count').default(0).notNull(),
  lifecycleState: text('lifecycle_state').notNull(),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true }).defaultNow().notNull(),
});

export const releaseGates = pgTable('release_gates', {
  id: integer('id').primaryKey(),
  gateKey: text('gate_key').notNull().unique(),
  title: text('title').notNull(),
  status: text('status').notNull(),
  evidence: text('evidence').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const automationSessions = pgTable('automation_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  durationHours: integer('duration_hours').notNull(),
  directionMode: text('direction_mode').notNull(),
  expirationPolicy: text('expiration_policy').notNull(),
  status: text('status').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

// ===== 4. Multi-User Native Smart Wallet Vault Tables (12) =====
export const userWallets = pgTable(
  'user_wallets',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').references(() => users.id).notNull(),
    network: text('network').notNull(),
    provider: text('provider').notNull(),
    publicKey: text('public_key').notNull(),
    tradingAuthorityPublicKey: text('trading_authority_public_key').notNull(),
    encryptionVersion: integer('encryption_version').default(1).notNull(),
    status: text('status').default('ACTIVE').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('user_wallets_user_network_idx').on(t.userId, t.network)]
);

export const walletNetworks = pgTable('wallet_networks', {
  network: text('network').primaryKey(),
  rpcEndpointMasked: text('rpc_endpoint_masked').notNull(),
  genesisHash: text('genesis_hash').notNull(),
  enabled: boolean('enabled').default(true).notNull(),
});

export const walletEncryptedKeys = pgTable('wallet_encrypted_keys', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  keyRole: text('key_role').notNull(),
  algorithm: text('algorithm').default('AES-256-GCM').notNull(),
  encryptionVersion: integer('encryption_version').default(1).notNull(),
  kmsKeyRef: text('kms_key_ref'),
  saltB64: text('salt_b64').notNull(),
  nonceB64: text('nonce_b64').notNull(),
  authTagB64: text('auth_tag_b64').notNull(),
  ciphertextB64: text('ciphertext_b64').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletPermissions = pgTable('wallet_permissions', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  policyJson: jsonb('policy_json').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletSessions = pgTable('wallet_sessions', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  status: text('status').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletDeposits = pgTable('wallet_deposits', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  txSignature: text('tx_signature').notNull().unique(),
  asset: text('asset').notNull(),
  amount: numeric('amount', { precision: 24, scale: 9 }).notNull(),
  usdValue: numeric('usd_value', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletWithdrawals = pgTable('wallet_withdrawals', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  recipientAddress: text('recipient_address').notNull(),
  asset: text('asset').notNull(),
  amount: numeric('amount', { precision: 24, scale: 9 }).notNull(),
  status: text('status').notNull(),
  txSignature: text('tx_signature'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletTransactions = pgTable('wallet_transactions', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  txType: text('tx_type').notNull(),
  status: text('status').notNull(),
  txSignature: text('tx_signature'),
  asset: text('asset').notNull(),
  amount: numeric('amount', { precision: 24, scale: 9 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletFeeLedger = pgTable('wallet_fee_ledger', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  feeType: text('fee_type').notNull(),
  asset: text('asset').notNull(),
  amount: numeric('amount', { precision: 24, scale: 9 }).notNull(),
  usdValue: numeric('usd_value', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletProfitLedger = pgTable('wallet_profit_ledger', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  positionId: text('position_id').notNull(),
  grossPnlUsd: numeric('gross_pnl_usd', { precision: 18, scale: 6 }).notNull(),
  netProfitUsd: numeric('net_profit_usd', { precision: 18, scale: 6 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletRecoveryEvents = pgTable('wallet_recovery_events', {
  id: text('id').primaryKey(),
  walletId: text('wallet_id').references(() => userWallets.id).notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  recoveryMethod: text('recovery_method').notNull(),
  status: text('status').notNull(),
  reason: text('reason').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const walletAuditEvents = pgTable('wallet_audit_events', {
  seq: serial('seq').primaryKey(),
  id: text('id').notNull(),
  walletId: text('wallet_id').references(() => userWallets.id),
  userId: text('user_id').references(() => users.id).notNull(),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  message: text('message').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ===== 5. V1.5 Double-Entry Ledger, Distributed Locks, Reconciliations & Backups (5) =====
export const ledgerJournalEntries = pgTable('ledger_journal_entries', {
  id: text('id').primaryKey(),
  idempotencyKey: text('idempotency_key').notNull().unique(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  entryType: text('entry_type').notNull(),
  referenceId: text('reference_id'),
  description: text('description').notNull(),
  totalDebitUsd: numeric('total_debit_usd', { precision: 18, scale: 6 }).notNull(),
  totalCreditUsd: numeric('total_credit_usd', { precision: 18, scale: 6 }).notNull(),
  balancedVerified: boolean('balanced_verified').default(true).notNull(),
  metadata: jsonb('metadata').default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const ledgerJournalLines = pgTable('ledger_journal_lines', {
  id: serial('id').primaryKey(),
  entryId: text('entry_id')
    .references(() => ledgerJournalEntries.id, { onDelete: 'cascade' })
    .notNull(),
  userId: text('user_id').references(() => users.id).notNull(),
  accountCode: text('account_code').notNull(),
  debitUsd: numeric('debit_usd', { precision: 18, scale: 6 }).default('0').notNull(),
  creditUsd: numeric('credit_usd', { precision: 18, scale: 6 }).default('0').notNull(),
  assetSymbol: text('asset_symbol').default('USD').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const workerExecutionLocks = pgTable('worker_execution_locks', {
  lockKey: text('lock_key').primaryKey(),
  workerId: text('worker_id').notNull(),
  workerRole: text('worker_role').default('ALL').notNull(),
  acquiredAt: timestamp('acquired_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const financialReconciliations = pgTable('financial_reconciliations', {
  id: text('id').primaryKey(),
  userId: text('user_id').references(() => users.id).notNull(),
  network: text('network').notNull(),
  ledgerBalanceUsd: numeric('ledger_balance_usd', { precision: 18, scale: 6 }).notNull(),
  walletBalanceUsd: numeric('wallet_balance_usd', { precision: 18, scale: 6 }).notNull(),
  discrepancyUsd: numeric('discrepancy_usd', { precision: 18, scale: 6 }).notNull(),
  doubleEntryBalanced: boolean('double_entry_balanced').notNull(),
  status: text('status').notNull(),
  details: jsonb('details').default({}).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const backupSnapshots = pgTable('backup_snapshots', {
  id: text('id').primaryKey(),
  storageUri: text('storage_uri'),
  checksumSha256: text('checksum_sha256').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  rowCounts: jsonb('row_counts').default({}).notNull(),
  status: text('status').default('VERIFIED').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});
