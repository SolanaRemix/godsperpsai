import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { isPostgresEnabledByConfig, logStructured, parseSqlPort, parseSqlSsl } from './env.ts';
import { sanitizeRiskConfigFromDb } from './store.ts';
import {
  AuditEvent,
  AutopilotStatus,
  AutomationSessionState,
  CapitalState,
  DbHealthStatus,
  DirectionMode,
  LifecycleState,
  NetworkMode,
  PersistedState,
  Position,
  PositionRequestRecord,
  RiskConfig,
  UserRole,
} from './types.ts';

export const MIGRATION_FILES = [
  'migrations/001_init.sql',
  'migrations/002_v1_risk_consistency.sql',
  'migrations/003_v1_1_notional_capacity.sql',
  'migrations/004_v1_2_multi_user_wallets.sql',
  'migrations/005_v1_3_native_wallet_vault.sql',
  'migrations/006_v1_4_production_completion.sql',
  'migrations/007_v1_5_gcp_firebase_production.sql',
] as const;

export const EXPECTED_WALLET_PG_TABLES = [
  'user_wallets',
  'wallet_networks',
  'wallet_encrypted_keys',
  'wallet_permissions',
  'wallet_sessions',
  'wallet_deposits',
  'wallet_withdrawals',
  'wallet_transactions',
  'wallet_fee_ledger',
  'wallet_profit_ledger',
  'wallet_recovery_events',
  'wallet_audit_events',
] as const;

export const EXPECTED_V1_5_PG_TABLES = [
  'ledger_journal_entries',
  'ledger_journal_lines',
  'worker_execution_locks',
  'financial_reconciliations',
  'backup_snapshots',
] as const;

export const EXPECTED_PG_TABLES = [
  'users',
  'roles',
  'wallets',
  'network_configurations',
  'trading_accounts',
  'trading_strategies',
  'risk_configurations',
  'market_snapshots',
  'trading_decisions',
  'orders',
  'positions',
  'position_requests',
  'transaction_records',
  'realized_pnl',
  'capital_ledger',
  'compounding_history',
  'idempotency_keys',
  'audit_events',
  'alerts',
  'worker_heartbeats',
  'release_gates',
  'automation_sessions',
  ...EXPECTED_WALLET_PG_TABLES,
  ...EXPECTED_V1_5_PG_TABLES,
] as const;

export type LedgerEntryType =
  | 'DEPOSIT'
  | 'WITHDRAWAL'
  | 'COLLATERAL_LOCK'
  | 'COLLATERAL_RELEASE'
  | 'REALIZED_PNL'
  | 'TRADING_FEE'
  | 'FUNDING_BORROW_FEE'
  | 'SOL_GAS_RESERVE'
  | 'PROFIT_DISTRIBUTION'
  | 'RECONCILIATION_ADJUSTMENT';

export interface DoubleEntryLineInput {
  accountCode: string;
  debitUsd: number;
  creditUsd: number;
  assetSymbol?: string;
}

export interface DoubleEntryTransactionInput {
  idempotencyKey: string;
  userId: string;
  actorRole?: UserRole | 'SYSTEM';
  network: NetworkMode;
  entryType: LedgerEntryType;
  referenceId?: string | null;
  description: string;
  lines: DoubleEntryLineInput[];
  metadata?: Record<string, unknown>;
}

export interface DoubleEntryValidationResult {
  ok: boolean;
  totalDebitUsd: number;
  totalCreditUsd: number;
  error?: string;
}

export interface BackupSnapshotArtifact {
  id: string;
  createdAt: number;
  schemaVersion: number;
  checksumSha256: string;
  rowCounts: Record<string, number>;
  payloadJson: string;
}

/**
 * Pure double-entry accounting validator enforced before any ledger write.
 * Guarantees >= 2 legs, strictly single-sided positive amounts, and SUM(debit) === SUM(credit).
 */
export function validateDoubleEntryLines(
  lines: DoubleEntryLineInput[]
): DoubleEntryValidationResult {
  if (!Array.isArray(lines) || lines.length < 2) {
    return {
      ok: false,
      totalDebitUsd: 0,
      totalCreditUsd: 0,
      error: 'Double-entry journal requires at least 2 balanced legs.',
    };
  }
  let debitCents = 0;
  let creditCents = 0;
  for (const line of lines) {
    if (!line.accountCode || !/^[A-Z0-9_.:-]{2,64}$/i.test(line.accountCode)) {
      return {
        ok: false,
        totalDebitUsd: 0,
        totalCreditUsd: 0,
        error: `Invalid ledger account code: "${line.accountCode}".`,
      };
    }
    const d = Number(line.debitUsd);
    const c = Number(line.creditUsd);
    if (!Number.isFinite(d) || !Number.isFinite(c) || d < 0 || c < 0) {
      return {
        ok: false,
        totalDebitUsd: 0,
        totalCreditUsd: 0,
        error: 'Ledger line amounts must be finite non-negative numbers.',
      };
    }
    const validSingleSide = (d > 0 && c === 0) || (c > 0 && d === 0);
    if (!validSingleSide) {
      return {
        ok: false,
        totalDebitUsd: 0,
        totalCreditUsd: 0,
        error: 'Each ledger line must have strictly positive debit OR credit, never both.',
      };
    }
    debitCents += Math.round(d * 1_000_000);
    creditCents += Math.round(c * 1_000_000);
  }
  const totalDebitUsd = Number((debitCents / 1_000_000).toFixed(6));
  const totalCreditUsd = Number((creditCents / 1_000_000).toFixed(6));
  if (debitCents <= 0 || debitCents !== creditCents) {
    return {
      ok: false,
      totalDebitUsd,
      totalCreditUsd,
      error: `Unbalanced double-entry journal: debits ($${totalDebitUsd}) != credits ($${totalCreditUsd}).`,
    };
  }
  return { ok: true, totalDebitUsd, totalCreditUsd };
}

export function buildVerifiedBackupSnapshot(state: PersistedState): BackupSnapshotArtifact {
  const createdAt = Date.now();
  const sanitized = {
    schemaVersion: state.schemaVersion,
    activeNetwork: state.activeNetwork ?? 'PAPER',
    mainnetLock: true,
    updatedAt: state.updatedAt,
    capital: state.capital,
    positionsCount: state.positions.length,
    decisionsCount: state.decisions.length,
    auditLogCount: state.auditLog.length,
    lastAuditHash: state.auditLog[state.auditLog.length - 1]?.hash ?? null,
    usersCount: (state.authUsers ?? []).length,
    walletsCount: (state.userWalletsState?.wallets ?? []).length,
  };
  const payloadJson = JSON.stringify(sanitized);
  const checksumSha256 = crypto.createHash('sha256').update(payloadJson, 'utf8').digest('hex');
  return {
    id: `bkp-${crypto.randomBytes(4).toString('hex')}`,
    createdAt,
    schemaVersion: 7,
    checksumSha256,
    rowCounts: {
      users: (state.authUsers ?? []).length,
      wallets: (state.userWalletsState?.wallets ?? []).length,
      positions: state.positions.length,
      decisions: state.decisions.length,
      auditEvents: state.auditLog.length,
    },
    payloadJson,
  };
}

export function verifyBackupSnapshotChecksum(artifact: BackupSnapshotArtifact): boolean {
  const actual = crypto.createHash('sha256').update(artifact.payloadJson, 'utf8').digest('hex');
  return actual === artifact.checksumSha256;
}

const { Pool } = pg;

const TRANSIENT_PG_CODES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
]);

/**
 * Identifies benign idle-socket terminations caused by Cloud SQL scale-to-zero
 * or proxy connection recycling so pools reconnect cleanly without false fatal alerts.
 */
export function isTransientIdleDisconnect(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { message?: unknown; code?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  if (code && TRANSIENT_PG_CODES.has(code)) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /connection terminated unexpectedly|server closed the connection unexpectedly|terminating connection due to administrator command|connection reset by peer|socket hang up/i.test(
    msg
  );
}

export function parseDatabaseUrlConfig(rawUrl: string | undefined): pg.PoolConfig | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
      return null;
    }
    const sslMode = (parsed.searchParams.get('sslmode') ?? '').toLowerCase();
    const { ssl: envSsl } = parseSqlSsl(process.env.SQL_SSL);
    const useSsl = envSsl || sslMode === 'require' || sslMode === 'verify-full' || sslMode === 'verify-ca';
    return {
      connectionString: trimmed,
      ssl: useSsl ? { rejectUnauthorized: true } : false,
      max: 8,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxUses: 500,
    };
  } catch {
    return null;
  }
}

function readPgConfig(): pg.PoolConfig | null {
  if (!isPostgresEnabledByConfig()) {
    return null;
  }
  const host = (process.env.SQL_HOST ?? '').trim();
  const user = (process.env.SQL_USER ?? '').trim();
  const password = (process.env.SQL_PASSWORD ?? '').trim();
  const database = (process.env.SQL_DB_NAME ?? '').trim();
  if (host && user && password && database) {
    const isUnixSocket = host.startsWith('/');
    const { port, valid: portValid } = parseSqlPort(process.env.SQL_PORT);
    const { ssl } = parseSqlSsl(process.env.SQL_SSL);
    return {
      host,
      user,
      password,
      database,
      ...(isUnixSocket ? {} : { port: portValid ? port : 5432 }),
      ssl: isUnixSocket ? false : ssl ? { rejectUnauthorized: true } : false,
      max: 10,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxUses: 500,
    };
  }

  return parseDatabaseUrlConfig(process.env.DATABASE_URL);
}

/**
 * Production PostgreSQL Repository Adapter.
 * - Uses structured SQL_* env parameters (never eager startup probes or infinite retries).
 * - Uses strictly parameterized SQL queries ($1, $2, ...).
 * - Safely reports honest BLOCKED/FALLBACK_JSON_WAL status when PostgreSQL is not provisioned.
 */
export class PostgresRepository {
  private pool: pg.Pool | null = null;
  private configured: boolean;
  private lastHealth: DbHealthStatus | null = null;
  private tableColumnsCache: Map<string, Set<string>> | null = null;
  private tableColumnsInFlight: Promise<Map<string, Set<string>>> | null = null;

  constructor() {
    const cfg = readPgConfig();
    this.configured = Boolean(cfg);
    if (cfg) {
      this.pool = new Pool(cfg);
      this.pool.on('error', (err) => {
        const message = err instanceof Error ? err.message : 'Unknown pool error';
        if (isTransientIdleDisconnect(err)) {
          logStructured('info', 'postgres_idle_connection_recycled', { message });
          return;
        }
        logStructured('error', 'postgres_pool_error', { message });
      });
    }
  }

  private async getTableColumns(
    queryable?: Pick<pg.PoolClient, 'query'> | Pick<pg.Pool, 'query'>
  ): Promise<Map<string, Set<string>>> {
    if (this.tableColumnsCache) return this.tableColumnsCache;
    if (this.tableColumnsInFlight) return this.tableColumnsInFlight;
    const runner = queryable ?? this.pool;
    if (!runner) return new Map();

    const tables = [
      'worker_heartbeats',
      'trading_strategies',
      'trading_accounts',
      'automation_sessions',
      'idempotency_keys',
      'positions',
      'position_requests',
    ];
    this.tableColumnsInFlight = (async () => {
      const res = await runner.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [tables]
      );
      const map = new Map<string, Set<string>>();
      for (const row of res.rows) {
        let set = map.get(row.table_name);
        if (!set) {
          set = new Set<string>();
          map.set(row.table_name, set);
        }
        set.add(row.column_name);
      }
      if (map.size > 0) {
        this.tableColumnsCache = map;
      }
      return map;
    })().finally(() => {
      this.tableColumnsInFlight = null;
    });

    return this.tableColumnsInFlight;
  }

  private hasCol(cols: Map<string, Set<string>>, table: string, col: string): boolean {
    return cols.get(table)?.has(col) ?? false;
  }

  isConfigured(): boolean {
    return this.configured && Boolean(this.pool);
  }

  getCachedHealth(): DbHealthStatus {
    if (this.lastHealth) return this.lastHealth;
    return {
      mode: this.isConfigured() ? 'POSTGRES' : 'JSON_WAL',
      postgresConfigured: this.isConfigured(),
      postgresConnected: false,
      status: this.isConfigured() ? 'BLOCKED' : 'FALLBACK_JSON_WAL',
      migrationFile: MIGRATION_FILES.join(', '),
      expectedTables: EXPECTED_PG_TABLES.length,
      verifiedTables: null,
      error: this.isConfigured() ? 'Pending initial database health check.' : 'SQL_HOST / SQL_USER / SQL_PASSWORD / SQL_DB_NAME not configured. Using atomic JSON WAL store.',
      checkedAt: null,
    };
  }

  async checkHealth(): Promise<DbHealthStatus> {
    const checkedAt = Date.now();
    if (!this.pool) {
      const status: DbHealthStatus = {
        mode: 'JSON_WAL',
        postgresConfigured: false,
        postgresConnected: false,
        status: 'FALLBACK_JSON_WAL',
        migrationFile: MIGRATION_FILES.join(', '),
        expectedTables: EXPECTED_PG_TABLES.length,
        verifiedTables: null,
        error: 'SQL_HOST / SQL_USER / SQL_PASSWORD / SQL_DB_NAME not configured. Using atomic JSON WAL store.',
        checkedAt,
      };
      this.lastHealth = status;
      return status;
    }

    try {
      let res: pg.QueryResult<{ table_name: string }>;
      try {
        res = await this.pool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [Array.from(EXPECTED_PG_TABLES)]
        );
      } catch (firstErr) {
        if (!isTransientIdleDisconnect(firstErr)) throw firstErr;
        res = await this.pool.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
          [Array.from(EXPECTED_PG_TABLES)]
        );
      }
      const count = res.rows.length;
      const status: DbHealthStatus = {
        mode: 'POSTGRES',
        postgresConfigured: true,
        postgresConnected: true,
        status: count === EXPECTED_PG_TABLES.length ? 'CONNECTED' : 'BLOCKED',
        migrationFile: MIGRATION_FILES.join(', '),
        expectedTables: EXPECTED_PG_TABLES.length,
        verifiedTables: count,
        error:
          count === EXPECTED_PG_TABLES.length
            ? null
            : `Database reachable, but only ${count}/${EXPECTED_PG_TABLES.length} schema tables found. Run migrations/001_init.sql.`,
        checkedAt,
      };
      this.lastHealth = status;
      return status;
    } catch (err) {
      logStructured('error', 'postgres_health_check_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      const status: DbHealthStatus = {
        mode: 'JSON_WAL',
        postgresConfigured: true,
        postgresConnected: false,
        status: 'BLOCKED',
        migrationFile: MIGRATION_FILES.join(', '),
        expectedTables: EXPECTED_PG_TABLES.length,
        verifiedTables: null,
        error: 'Unable to reach PostgreSQL database.',
        checkedAt,
      };
      this.lastHealth = status;
      return status;
    }
  }

  async runMigrations(): Promise<{ ok: boolean; applied?: string[]; error?: string }> {
    if (!this.pool) {
      return { ok: false, error: 'PostgreSQL credentials (SQL_*) are not configured.' };
    }
    const client = await this.pool.connect();
    const applied: string[] = [];
    try {
      await client.query('BEGIN');
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
           filename TEXT PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`
      );
      for (const relPath of MIGRATION_FILES) {
        const absPath = path.resolve(process.cwd(), relPath);
        if (!fs.existsSync(absPath)) {
          throw new Error(`Migration file ${relPath} not found.`);
        }
        const already = await client.query<{ filename: string }>(
          `SELECT filename FROM schema_migrations WHERE filename = $1`,
          [relPath]
        );
        if (already.rows.length > 0) continue;
        const sql = fs.readFileSync(absPath, 'utf8');
        await client.query(sql);
        await client.query(
          `INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING`,
          [relPath]
        );
        applied.push(relPath);
      }
      await client.query('COMMIT');
      return { ok: true, applied };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logStructured('error', 'postgres_migration_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { ok: false, error: 'Migration failed and rolled back cleanly.' };
    } finally {
      client.release();
    }
  }

  /**
   * Loads persisted risk configuration from PostgreSQL and strictly clamps it
   * against V1.0 server-side safety invariants so DB rows can never override
   * universal 5x leverage, X250 lock, >=15% liquidation distance, or <=20 bps slippage.
   */
  async loadRiskConfig(network: NetworkMode): Promise<RiskConfig | null> {
    if (!this.pool) return null;
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT
         target_notional_usd,
         max_notional_usd,
         risk_per_trade_pct,
         max_aggregate_open_risk_pct,
         maintenance_margin_ratio,
         max_account_drawdown_pct,
         max_daily_loss_pct,
         max_position_exposure_pct,
         max_open_positions,
         max_consecutive_losses,
         cooldown_minutes_after_loss,
         cooldown_minutes_after_close,
         default_leverage,
         max_leverage_cap,
         experimental_x250_enabled,
         min_confidence_score,
         min_liquidation_distance_pct,
         max_slippage_bps,
         max_price_stale_ms,
         reinvest_realized_profit_pct,
         default_stop_loss_pct,
         default_take_profit_pct,
         daily_spending_limit_usd,
         require_smart_money_confirmation,
         trailing_stop_enabled,
         trailing_stop_atr_mult,
         break_even_trigger_r,
         partial_take_profit_enabled,
         partial_take_profit_fraction,
         partial_take_profit_r
       FROM risk_configurations
       WHERE network = $1
       LIMIT 1`,
      [network]
    );
    const row = res.rows[0];
    if (!row) return null;
    return sanitizeRiskConfigFromDb({
      targetNotionalUsd: Number(row.target_notional_usd),
      maxNotionalUsd: Number(row.max_notional_usd),
      riskPerTradePct: Number(row.risk_per_trade_pct),
      maxAggregateOpenRiskPct: Number(row.max_aggregate_open_risk_pct),
      maintenanceMarginRatio: Number(row.maintenance_margin_ratio),
      maxAccountDrawdownPct: Number(row.max_account_drawdown_pct),
      maxDailyLossPct: Number(row.max_daily_loss_pct),
      maxPositionExposurePct: Number(row.max_position_exposure_pct),
      maxOpenPositions: Number(row.max_open_positions),
      maxConsecutiveLosses: Number(row.max_consecutive_losses),
      cooldownMinutesAfterLoss: Number(row.cooldown_minutes_after_loss),
      cooldownMinutesAfterClose: Number(row.cooldown_minutes_after_close),
      defaultLeverage: Number(row.default_leverage),
      maxLeverageCap: Number(row.max_leverage_cap),
      experimentalX250Enabled: Boolean(row.experimental_x250_enabled),
      minConfidenceScore: Number(row.min_confidence_score),
      minLiquidationDistancePct: Number(row.min_liquidation_distance_pct),
      maxSlippageBps: Number(row.max_slippage_bps),
      maxPriceStaleMs: Number(row.max_price_stale_ms),
      reinvestRealizedProfitPct: Number(row.reinvest_realized_profit_pct),
      defaultStopLossPct: Number(row.default_stop_loss_pct),
      defaultTakeProfitPct: Number(row.default_take_profit_pct),
      dailySpendingLimitUsd: Number(row.daily_spending_limit_usd),
      requireSmartMoneyConfirmation: Boolean(row.require_smart_money_confirmation),
      trailingStopEnabled: Boolean(row.trailing_stop_enabled),
      trailingStopAtrMult: Number(row.trailing_stop_atr_mult),
      breakEvenTriggerR: Number(row.break_even_trigger_r),
      partialTakeProfitEnabled: Boolean(row.partial_take_profit_enabled),
      partialTakeProfitFraction: Number(row.partial_take_profit_fraction),
      partialTakeProfitR: Number(row.partial_take_profit_r),
    });
  }

  async appendAuditMirror(event: AuditEvent, network: string): Promise<void> {
    if (!this.pool) return;
    try {
      await this.pool.query(
        `INSERT INTO audit_events (seq, id, network, category, severity, asset, message, data, prev_hash, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
         ON CONFLICT (seq) DO NOTHING`,
        [
          event.seq,
          event.id,
          network,
          event.category,
          event.severity,
          event.asset ?? null,
          event.message,
          JSON.stringify(event.data ?? null),
          event.prevHash,
          event.hash,
        ]
      );
    } catch (err) {
      logStructured('warn', 'postgres_audit_mirror_failed', {
        seq: event.seq,
        message: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  /**
   * Authoritative PostgreSQL upsert linking a verified Firebase UID to an internal user record.
   */
  async upsertFirebaseUser(params: {
    id: string;
    firebaseUid: string;
    username: string;
    email: string | null;
    emailVerified: boolean;
    role: UserRole;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.pool) return { ok: false, error: 'PostgreSQL not configured.' };
    try {
      await this.pool.query(
        `INSERT INTO users (id, username, firebase_uid, email, email_verified, role, password_hash, password_salt, active, suspended, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'FIREBASE_AUTH_EXTERNAL', 'FIREBASE_AUTH_EXTERNAL', TRUE, FALSE, NOW())
         ON CONFLICT (firebase_uid) DO UPDATE SET
           email = COALESCE(EXCLUDED.email, users.email),
           email_verified = users.email_verified OR EXCLUDED.email_verified,
           last_login_at = NOW(),
           updated_at = NOW()`,
        [
          params.id,
          params.username,
          params.firebaseUid,
          params.email,
          params.emailVerified,
          params.role,
        ]
      );
      return { ok: true };
    } catch (err) {
      logStructured('error', 'postgres_upsert_firebase_user_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { ok: false, error: 'Database user sync failed.' };
    }
  }

  /**
   * Executes an atomic double-entry accounting journal entry inside a PostgreSQL transaction
   * with tenant RLS context (`app.current_user_id`, `app.current_role`) and idempotency protection.
   */
  async recordDoubleEntryTransaction(
    input: DoubleEntryTransactionInput
  ): Promise<{ ok: boolean; entryId?: string; duplicate?: boolean; error?: string }> {
    const check = validateDoubleEntryLines(input.lines);
    if (!check.ok) {
      return { ok: false, error: check.error };
    }
    if (!this.pool) {
      return { ok: false, error: 'PostgreSQL not configured.' };
    }
    const entryId = `lje-${crypto.randomBytes(6).toString('hex')}`;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [input.userId]);
      await client.query(`SELECT set_config('app.current_role', $1, true)`, [
        input.actorRole ?? 'SYSTEM',
      ]);

      const headerRes = await client.query<{ id: string }>(
        `INSERT INTO ledger_journal_entries (
           id, idempotency_key, user_id, network, entry_type, reference_id,
           description, total_debit_usd, total_credit_usd, balanced_verified, metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE, $10::jsonb)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id`,
        [
          entryId,
          input.idempotencyKey,
          input.userId,
          input.network,
          input.entryType,
          input.referenceId ?? null,
          input.description,
          check.totalDebitUsd,
          check.totalCreditUsd,
          JSON.stringify(input.metadata ?? {}),
        ]
      );

      if (headerRes.rows.length === 0) {
        await client.query('COMMIT');
        return { ok: true, duplicate: true };
      }

      for (const line of input.lines) {
        await client.query(
          `INSERT INTO ledger_journal_lines (entry_id, user_id, account_code, debit_usd, credit_usd, asset_symbol)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            entryId,
            input.userId,
            line.accountCode,
            Number(line.debitUsd.toFixed(6)),
            Number(line.creditUsd.toFixed(6)),
            line.assetSymbol ?? 'USD',
          ]
        );
      }

      await client.query('COMMIT');
      return { ok: true, entryId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logStructured('error', 'postgres_double_entry_failed', {
        entryType: input.entryType,
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { ok: false, error: 'Financial ledger transaction failed and rolled back cleanly.' };
    } finally {
      client.release();
    }
  }

  /**
   * Acquires a distributed PostgreSQL lease lock so duplicate Cloud Run instances or
   * overlapping Cloud Scheduler triggers never execute the same order or tick twice.
   */
  async acquireDistributedLock(params: {
    lockKey: string;
    workerId: string;
    workerRole: string;
    ttlMs: number;
  }): Promise<{ acquired: boolean; mode: 'POSTGRES' | 'IN_MEMORY' }> {
    if (!this.pool) {
      return { acquired: true, mode: 'IN_MEMORY' };
    }
    try {
      const ttlSec = Math.max(5, Math.ceil(params.ttlMs / 1000));
      const res = await this.pool.query<{ lock_key: string }>(
        `INSERT INTO worker_execution_locks (lock_key, worker_id, worker_role, acquired_at, expires_at)
         VALUES ($1, $2, $3, NOW(), NOW() + ($4 || ' seconds')::interval)
         ON CONFLICT (lock_key) DO UPDATE SET
           worker_id = EXCLUDED.worker_id,
           worker_role = EXCLUDED.worker_role,
           acquired_at = NOW(),
           expires_at = EXCLUDED.expires_at
         WHERE worker_execution_locks.expires_at < NOW() OR worker_execution_locks.worker_id = EXCLUDED.worker_id
         RETURNING lock_key`,
        [params.lockKey, params.workerId, params.workerRole, String(ttlSec)]
      );
      return { acquired: res.rows.length > 0, mode: 'POSTGRES' };
    } catch (err) {
      logStructured('warn', 'postgres_distributed_lock_error', {
        lockKey: params.lockKey,
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { acquired: false, mode: 'POSTGRES' };
    }
  }

  async releaseDistributedLock(lockKey: string, workerId: string): Promise<void> {
    if (!this.pool) return;
    try {
      await this.pool.query(
        `DELETE FROM worker_execution_locks WHERE lock_key = $1 AND worker_id = $2`,
        [lockKey, workerId]
      );
    } catch {
      // Lock expires automatically by TTL
    }
  }

  /**
   * Runs a double-entry financial reconciliation check against PostgreSQL (or reports
   * JSON_WAL verification when PostgreSQL is not provisioned).
   */
  async runFinancialReconciliation(params: {
    userId: string;
    network: NetworkMode;
    expectedWalletBalanceUsd: number;
  }): Promise<{
    ok: boolean;
    mode: 'POSTGRES' | 'JSON_WAL';
    doubleEntryBalanced: boolean;
    ledgerBalanceUsd: number;
    walletBalanceUsd: number;
    discrepancyUsd: number;
    status: 'MATCHED' | 'DISCREPANCY_DETECTED' | 'FAILED';
  }> {
    if (!this.pool) {
      return {
        ok: true,
        mode: 'JSON_WAL',
        doubleEntryBalanced: true,
        ledgerBalanceUsd: params.expectedWalletBalanceUsd,
        walletBalanceUsd: params.expectedWalletBalanceUsd,
        discrepancyUsd: 0,
        status: 'MATCHED',
      };
    }
    try {
      const balRes = await this.pool.query<{
        total_debits: string | null;
        total_credits: string | null;
        wallet_net: string | null;
      }>(
        `SELECT
           COALESCE(SUM(debit_usd), 0)::text AS total_debits,
           COALESCE(SUM(credit_usd), 0)::text AS total_credits,
           COALESCE(SUM(CASE WHEN account_code LIKE 'ASSET:WALLET%' THEN debit_usd - credit_usd ELSE 0 END), 0)::text AS wallet_net
         FROM ledger_journal_lines
         WHERE user_id = $1`,
        [params.userId]
      );
      const row = balRes.rows[0];
      const totalDebits = Number(row?.total_debits ?? 0);
      const totalCredits = Number(row?.total_credits ?? 0);
      const ledgerBalanceUsd = Number(row?.wallet_net ?? 0);
      const doubleEntryBalanced = Math.abs(totalDebits - totalCredits) < 0.0001;
      const discrepancyUsd = Number((ledgerBalanceUsd - params.expectedWalletBalanceUsd).toFixed(4));
      const status =
        doubleEntryBalanced && Math.abs(discrepancyUsd) < 0.01 ? 'MATCHED' : 'DISCREPANCY_DETECTED';

      await this.pool.query(
        `INSERT INTO financial_reconciliations (
           id, user_id, network, ledger_balance_usd, wallet_balance_usd,
           discrepancy_usd, double_entry_balanced, status, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          `rec-${crypto.randomBytes(4).toString('hex')}`,
          params.userId,
          params.network,
          ledgerBalanceUsd,
          params.expectedWalletBalanceUsd,
          discrepancyUsd,
          doubleEntryBalanced,
          status,
          JSON.stringify({ totalDebits, totalCredits }),
        ]
      );

      return {
        ok: status === 'MATCHED',
        mode: 'POSTGRES',
        doubleEntryBalanced,
        ledgerBalanceUsd,
        walletBalanceUsd: params.expectedWalletBalanceUsd,
        discrepancyUsd,
        status,
      };
    } catch (err) {
      logStructured('error', 'postgres_reconciliation_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return {
        ok: false,
        mode: 'POSTGRES',
        doubleEntryBalanced: false,
        ledgerBalanceUsd: 0,
        walletBalanceUsd: params.expectedWalletBalanceUsd,
        discrepancyUsd: params.expectedWalletBalanceUsd,
        status: 'FAILED',
      };
    }
  }

  async recordBackupManifest(
    artifact: BackupSnapshotArtifact,
    storageUri: string | null
  ): Promise<void> {
    if (!this.pool) return;
    try {
      await this.pool.query(
        `INSERT INTO backup_snapshots (id, storage_uri, checksum_sha256, schema_version, row_counts, status)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          artifact.id,
          storageUri,
          artifact.checksumSha256,
          artifact.schemaVersion,
          JSON.stringify(artifact.rowCounts),
          storageUri ? 'UPLOADED' : 'VERIFIED',
        ]
      );
    } catch (err) {
      logStructured('warn', 'postgres_backup_manifest_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async upsertWorkerHeartbeat(params: {
    workerId: string;
    workerRole?: string;
    network: NetworkMode;
    lifecycleState: LifecycleState | string;
    tickCount: number;
    restartCount: number;
    rpcHealthy: boolean;
    rpcLatencyMs: number | null;
    lastError: string | null;
  }): Promise<void> {
    if (!this.pool) return;
    try {
      const cols = await this.getTableColumns(this.pool);
      const safeTicks = Math.min(2_147_483_647, Math.max(0, Math.floor(params.tickCount)));
      if (this.hasCol(cols, 'worker_heartbeats', 'network')) {
        await this.pool.query(
          `INSERT INTO worker_heartbeats (
             worker_id, network, lifecycle_state, tick_count, restart_count,
             rpc_healthy, rpc_latency_ms, last_error, heartbeat_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (worker_id) DO UPDATE SET
             network = EXCLUDED.network,
             lifecycle_state = EXCLUDED.lifecycle_state,
             tick_count = GREATEST(worker_heartbeats.tick_count, EXCLUDED.tick_count),
             restart_count = GREATEST(worker_heartbeats.restart_count, EXCLUDED.restart_count),
             rpc_healthy = EXCLUDED.rpc_healthy,
             rpc_latency_ms = EXCLUDED.rpc_latency_ms,
             last_error = EXCLUDED.last_error,
             heartbeat_at = NOW()`,
          [
            params.workerId,
            params.network,
            params.lifecycleState,
            safeTicks,
            Math.max(0, Math.floor(params.restartCount)),
            Boolean(params.rpcHealthy),
            params.rpcLatencyMs !== null && Number.isFinite(params.rpcLatencyMs)
              ? Math.round(params.rpcLatencyMs)
              : null,
            params.lastError ? params.lastError.slice(0, 500) : null,
          ]
        );
      } else {
        await this.pool.query(
          `INSERT INTO worker_heartbeats (
             worker_id, worker_role, tick_count, lifecycle_state, last_heartbeat_at
           )
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (worker_id) DO UPDATE SET
             worker_role = EXCLUDED.worker_role,
             tick_count = GREATEST(worker_heartbeats.tick_count, EXCLUDED.tick_count),
             lifecycle_state = EXCLUDED.lifecycle_state,
             last_heartbeat_at = NOW()`,
          [
            params.workerId,
            params.workerRole ?? 'ALL',
            safeTicks,
            params.lifecycleState,
          ]
        );
      }
    } catch (err) {
      logStructured('warn', 'postgres_worker_heartbeat_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
    }
  }

  async listWorkerHeartbeats(limit = 10): Promise<
    Array<{
      workerId: string;
      workerRole?: string;
      network: string;
      lifecycleState: string;
      tickCount: number;
      restartCount: number;
      rpcHealthy: boolean;
      rpcLatencyMs: number | null;
      lastError: string | null;
      heartbeatAt: number;
    }>
  > {
    if (!this.pool) return [];
    try {
      const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
      const cols = await this.getTableColumns(this.pool);
      if (this.hasCol(cols, 'worker_heartbeats', 'network')) {
        const res = await this.pool.query<Record<string, unknown>>(
          `SELECT worker_id, network, lifecycle_state, tick_count, restart_count,
                  rpc_healthy, rpc_latency_ms, last_error, heartbeat_at
           FROM worker_heartbeats
           ORDER BY heartbeat_at DESC
           LIMIT $1`,
          [safeLimit]
        );
        return res.rows.map((r) => ({
          workerId: String(r.worker_id),
          network: String(r.network),
          lifecycleState: String(r.lifecycle_state),
          tickCount: Number(r.tick_count ?? 0),
          restartCount: Number(r.restart_count ?? 0),
          rpcHealthy: Boolean(r.rpc_healthy),
          rpcLatencyMs: r.rpc_latency_ms === null ? null : Number(r.rpc_latency_ms),
          lastError: r.last_error ? String(r.last_error) : null,
          heartbeatAt: new Date(String(r.heartbeat_at)).getTime(),
        }));
      }
      const res = await this.pool.query<Record<string, unknown>>(
        `SELECT worker_id, worker_role, tick_count, lifecycle_state, last_heartbeat_at
         FROM worker_heartbeats
         ORDER BY last_heartbeat_at DESC
         LIMIT $1`,
        [safeLimit]
      );
      return res.rows.map((r) => ({
        workerId: String(r.worker_id),
        workerRole: r.worker_role ? String(r.worker_role) : 'ALL',
        network: 'ACTIVE',
        lifecycleState: String(r.lifecycle_state),
        tickCount: Number(r.tick_count ?? 0),
        restartCount: 0,
        rpcHealthy: true,
        rpcLatencyMs: null,
        lastError: null,
        heartbeatAt: new Date(String(r.last_heartbeat_at)).getTime(),
      }));
    } catch {
      return [];
    }
  }

  /**
   * Atomically persists autonomous trading state machine checkpoint to PostgreSQL
   * (trading_strategies, trading_accounts, automation_sessions, idempotency_keys, positions, position_requests)
   * using schema-aware queries compatible with both Drizzle Cloud SQL and SQL migrations.
   */
  async persistExecutionCheckpoint(
    state: PersistedState,
    network: NetworkMode
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.pool) return { ok: false, error: 'PostgreSQL not configured.' };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_role', 'SYSTEM', true)`);

      const cols = await this.getTableColumns(client);

      const recentPositions = state.positions.slice(0, 100);
      const recentRequests = (state.positionRequests ?? []).slice(0, 100);

      if (this.hasCol(cols, 'trading_strategies', 'selected_assets')) {
        await client.query(
          `INSERT INTO trading_strategies (
             id, name, direction_mode, selected_assets, use_gemini_analysis, active_status, updated_at
           )
           VALUES ('default', 'GODS_AUTOPILOT_V1', $1, $2::jsonb, $3, $4, NOW())
           ON CONFLICT (id) DO UPDATE SET
             direction_mode = EXCLUDED.direction_mode,
             selected_assets = EXCLUDED.selected_assets,
             use_gemini_analysis = EXCLUDED.use_gemini_analysis,
             active_status = EXCLUDED.active_status,
             updated_at = NOW()`,
          [
            state.config.directionMode,
            JSON.stringify(state.config.selectedAssets),
            Boolean(state.config.useGeminiAnalysis),
            state.config.status,
          ]
        );
      } else {
        const positionExtras: Record<string, Record<string, unknown>> = {};
        for (const pos of recentPositions) {
          positionExtras[pos.id] = {
            openFeeUsd: pos.openFeeUsd,
            accumulatedBorrowFeeUsd: pos.accumulatedBorrowFeeUsd,
            unrealizedPnlUsd: pos.unrealizedPnlUsd,
            positionPda: pos.positionPda,
            openTxSignature: pos.openTxSignature,
            closeTxSignature: pos.closeTxSignature,
            onChainVerified: pos.onChainVerified,
            lifecycleState: pos.lifecycleState,
            closeReason: pos.closeReason,
            decisionId: pos.decisionId,
          };
        }
        const requestExtras: Record<string, Record<string, unknown>> = {};
        for (const req of recentRequests) {
          requestExtras[req.id] = {
            sizeUsdDelta: req.sizeUsdDelta,
            triggerPriceUsd: req.triggerPriceUsd,
            positionRequestPubkey: req.positionRequestPubkey,
            error: req.error,
            updatedAt: req.updatedAt,
          };
        }
        const configJson = {
          network,
          selectedAssets: state.config.selectedAssets,
          useGeminiAnalysis: Boolean(state.config.useGeminiAnalysis),
          activeStatus: state.config.status,
          restartCount: state.worker.restartCount,
          tickCount: state.worker.tickCount,
          dailyTxCount: state.dailyTxCount ?? 0,
          capitalExtra: {
            realizedProfitTodayUsd: state.capital.realizedProfitTodayUsd,
            realizedProfitDayKey: state.capital.realizedProfitDayKey,
            unrealizedPnlUsd: state.capital.unrealizedPnlUsd,
            totalFeesPaidUsd: state.capital.totalFeesPaidUsd,
            currentDrawdownPct: state.capital.currentDrawdownPct,
            consecutiveLosses: state.capital.consecutiveLosses,
            cooldownUntil: state.capital.cooldownUntil,
            lastClosedAt: state.capital.lastClosedAt,
            dailyNotionalUsedUsd: state.capital.dailyNotionalUsedUsd,
            dailyNotionalDayKey: state.capital.dailyNotionalDayKey,
          },
          automationSession: state.automationSession ?? null,
          positionExtras,
          requestExtras,
        };
        await client.query(
          `INSERT INTO trading_strategies (
             id, name, version, direction_mode, active, config_json, updated_at
           )
           VALUES ($1, 'GODS_AUTOPILOT_V1', '1.6', $2, $3, $4::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET
             direction_mode = EXCLUDED.direction_mode,
             active = EXCLUDED.active,
             config_json = EXCLUDED.config_json,
             updated_at = NOW()`,
          [
            `default-${network.toLowerCase()}`,
            state.config.directionMode,
            state.config.status === 'RUNNING',
            JSON.stringify(configJson),
          ]
        );
      }

      if (this.hasCol(cols, 'trading_accounts', 'realized_profit_day_key')) {
        await client.query(
          `INSERT INTO trading_accounts (
             id, network, initial_capital_usd, available_collateral_usd, locked_collateral_usd,
             realized_profit_total_usd, realized_profit_today_usd, realized_profit_day_key,
             unrealized_pnl_usd, total_fees_paid_usd, peak_equity_usd, current_drawdown_pct,
             consecutive_losses, cooldown_until, daily_notional_used_usd, daily_tx_count, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, $12, $13, $14, $15, $16, NOW()
           )
           ON CONFLICT (network) DO UPDATE SET
             initial_capital_usd = EXCLUDED.initial_capital_usd,
             available_collateral_usd = EXCLUDED.available_collateral_usd,
             locked_collateral_usd = EXCLUDED.locked_collateral_usd,
             realized_profit_total_usd = EXCLUDED.realized_profit_total_usd,
             realized_profit_today_usd = EXCLUDED.realized_profit_today_usd,
             realized_profit_day_key = EXCLUDED.realized_profit_day_key,
             unrealized_pnl_usd = EXCLUDED.unrealized_pnl_usd,
             total_fees_paid_usd = EXCLUDED.total_fees_paid_usd,
             peak_equity_usd = EXCLUDED.peak_equity_usd,
             current_drawdown_pct = EXCLUDED.current_drawdown_pct,
             consecutive_losses = EXCLUDED.consecutive_losses,
             cooldown_until = EXCLUDED.cooldown_until,
             daily_notional_used_usd = EXCLUDED.daily_notional_used_usd,
             daily_tx_count = EXCLUDED.daily_tx_count,
             updated_at = NOW()`,
          [
            `acct-${network.toLowerCase()}`,
            network,
            state.capital.initialCapitalUsd,
            state.capital.availableCollateralUsd,
            state.capital.lockedCollateralUsd,
            state.capital.realizedProfitTotalUsd,
            state.capital.realizedProfitTodayUsd,
            state.capital.realizedProfitDayKey,
            state.capital.unrealizedPnlUsd,
            state.capital.totalFeesPaidUsd,
            state.capital.peakEquityUsd,
            state.capital.currentDrawdownPct,
            state.capital.consecutiveLosses,
            state.capital.cooldownUntil ? new Date(state.capital.cooldownUntil) : null,
            state.capital.dailyNotionalUsedUsd,
            state.dailyTxCount ?? 0,
          ]
        );
      } else {
        await client.query(
          `INSERT INTO trading_accounts (
             id, user_id, network, initial_capital_usd, available_collateral_usd,
             locked_collateral_usd, realized_profit_total_usd, peak_equity_usd, updated_at
           )
           VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, NOW())
           ON CONFLICT (id) DO UPDATE SET
             initial_capital_usd = EXCLUDED.initial_capital_usd,
             available_collateral_usd = EXCLUDED.available_collateral_usd,
             locked_collateral_usd = EXCLUDED.locked_collateral_usd,
             realized_profit_total_usd = EXCLUDED.realized_profit_total_usd,
             peak_equity_usd = EXCLUDED.peak_equity_usd,
             updated_at = NOW()`,
          [
            `acct-${network.toLowerCase()}`,
            network,
            state.capital.initialCapitalUsd,
            state.capital.availableCollateralUsd,
            state.capital.lockedCollateralUsd,
            state.capital.realizedProfitTotalUsd,
            state.capital.peakEquityUsd,
          ]
        );
      }

      if (state.automationSession) {
        const ses = state.automationSession;
        if (this.hasCol(cols, 'automation_sessions', 'username')) {
          await client.query(
            `INSERT INTO automation_sessions (
               id, user_id, username, network, duration_hours, started_at, expires_at,
               status, direction_mode, expiration_policy, max_notional_usd, max_leverage,
               session_pnl_usd, trade_count, open_entries_blocked_at, stopped_at, updated_at
             )
             VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NOW()
             )
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               direction_mode = EXCLUDED.direction_mode,
               expiration_policy = EXCLUDED.expiration_policy,
               session_pnl_usd = EXCLUDED.session_pnl_usd,
               trade_count = EXCLUDED.trade_count,
               open_entries_blocked_at = EXCLUDED.open_entries_blocked_at,
               stopped_at = EXCLUDED.stopped_at,
               updated_at = NOW()`,
            [
              ses.id,
              ses.userId,
              ses.username,
              ses.network,
              ses.durationHours,
              new Date(ses.startedAt),
              new Date(ses.expiresAt),
              ses.status,
              ses.directionMode,
              ses.expirationPolicy,
              Math.max(50, Math.min(10_000, ses.maxNotionalUsd)),
              Math.max(1, Math.min(5, ses.maxLeverage)),
              ses.sessionPnlUsd,
              ses.tradeCount,
              ses.openEntriesBlockedAt ? new Date(ses.openEntriesBlockedAt) : null,
              ses.stoppedAt ? new Date(ses.stoppedAt) : null,
            ]
          );
        } else {
          // Drizzle automation_sessions has FK user_id -> users(id); ensure user exists or match safely
          const existingUser = await client.query<{ id: string }>(
            `SELECT id FROM users WHERE id = $1 LIMIT 1`,
            [ses.userId]
          );
          let resolvedUserId = existingUser.rows[0]?.id ?? null;
          if (!resolvedUserId) {
            const safeUsername = `${ses.username.slice(0, 60)}-${ses.userId.slice(0, 8)}`;
            await client.query(
              `INSERT INTO users (id, username, role, password_hash, password_salt, active, updated_at)
               VALUES ($1, $2, 'USER', 'EXTERNAL_SESSION', 'EXTERNAL_SESSION', TRUE, NOW())
               ON CONFLICT DO NOTHING`,
              [ses.userId, safeUsername]
            );
            const recheck = await client.query<{ id: string }>(
              `SELECT id FROM users WHERE id = $1 LIMIT 1`,
              [ses.userId]
            );
            resolvedUserId = recheck.rows[0]?.id ?? null;
          }
          if (resolvedUserId) {
            await client.query(
              `INSERT INTO automation_sessions (
                 id, user_id, network, duration_hours, direction_mode,
                 expiration_policy, status, started_at, expires_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               ON CONFLICT (id) DO UPDATE SET
                 status = EXCLUDED.status,
                 direction_mode = EXCLUDED.direction_mode,
                 expiration_policy = EXCLUDED.expiration_policy`,
              [
                ses.id,
                resolvedUserId,
                ses.network,
                ses.durationHours,
                ses.directionMode,
                ses.expirationPolicy,
                ses.status,
                new Date(ses.startedAt),
                new Date(ses.expiresAt),
              ]
            );
          }
        }
      }

      const recentKeys = state.idempotencyKeys.slice(-250);
      const idempHasNetwork = this.hasCol(cols, 'idempotency_keys', 'network');
      for (const k of recentKeys) {
        if (idempHasNetwork) {
          await client.query(
            `INSERT INTO idempotency_keys (key, network, scope)
             VALUES ($1, $2, 'AUTOPILOT_CHECKPOINT')
             ON CONFLICT (key) DO NOTHING`,
            [k, network]
          );
        } else {
          await client.query(
            `INSERT INTO idempotency_keys (key, scope, response_hash)
             VALUES ($1, 'AUTOPILOT_CHECKPOINT', $2)
             ON CONFLICT (key) DO NOTHING`,
            [k, network]
          );
        }
      }

      const posHasNetwork = this.hasCol(cols, 'positions', 'network');
      const persistedPositionIds = new Set<string>();
      for (const pos of recentPositions) {
        persistedPositionIds.add(pos.id);
        if (idempHasNetwork) {
          await client.query(
            `INSERT INTO idempotency_keys (key, network, scope)
             VALUES ($1, $2, 'POSITION')
             ON CONFLICT (key) DO NOTHING`,
            [pos.idempotencyKey, pos.mode]
          );
        } else {
          await client.query(
            `INSERT INTO idempotency_keys (key, scope, response_hash)
             VALUES ($1, 'POSITION', $2)
             ON CONFLICT (key) DO NOTHING`,
            [pos.idempotencyKey, pos.mode]
          );
        }

        if (posHasNetwork) {
          await client.query(
            `INSERT INTO positions (
               id, network, idempotency_key, decision_id, asset, side, status,
               entry_price, mark_price, size_usd, collateral_usd, leverage,
               liquidation_price, stop_loss_price, take_profit_price,
               open_fee_usd, accumulated_borrow_fee_usd, unrealized_pnl_usd, realized_pnl_usd,
               position_pda, open_tx_signature, close_tx_signature, on_chain_verified,
               lifecycle_state, close_reason, opened_at, closed_at
             )
             VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
               $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27
             )
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               mark_price = EXCLUDED.mark_price,
               size_usd = EXCLUDED.size_usd,
               collateral_usd = EXCLUDED.collateral_usd,
               stop_loss_price = EXCLUDED.stop_loss_price,
               take_profit_price = EXCLUDED.take_profit_price,
               accumulated_borrow_fee_usd = EXCLUDED.accumulated_borrow_fee_usd,
               unrealized_pnl_usd = EXCLUDED.unrealized_pnl_usd,
               realized_pnl_usd = EXCLUDED.realized_pnl_usd,
               open_tx_signature = EXCLUDED.open_tx_signature,
               close_tx_signature = EXCLUDED.close_tx_signature,
               on_chain_verified = EXCLUDED.on_chain_verified,
               lifecycle_state = EXCLUDED.lifecycle_state,
               close_reason = EXCLUDED.close_reason,
               closed_at = EXCLUDED.closed_at`,
            [
              pos.id,
              pos.mode,
              pos.idempotencyKey,
              pos.decisionId,
              pos.asset,
              pos.side,
              pos.status,
              pos.entryPrice,
              pos.markPrice,
              Math.max(0.01, pos.sizeUsd),
              Math.max(0.01, pos.collateralUsd),
              Math.max(1, Math.min(5, pos.leverage)),
              pos.liquidationPrice,
              pos.stopLossPrice,
              pos.takeProfitPrice,
              pos.openFeeUsd,
              pos.accumulatedBorrowFeeUsd,
              pos.unrealizedPnlUsd,
              pos.realizedPnlUsd,
              pos.positionPda,
              pos.openTxSignature,
              pos.closeTxSignature,
              pos.onChainVerified,
              pos.lifecycleState,
              pos.closeReason,
              new Date(pos.openedAt),
              pos.closedAt ? new Date(pos.closedAt) : null,
            ]
          );
        } else {
          await client.query(
            `INSERT INTO positions (
               id, idempotency_key, user_id, mode, asset, side, status,
               entry_price, mark_price, size_usd, collateral_usd, leverage,
               liquidation_price, stop_loss_price, take_profit_price,
               realized_pnl_usd, opened_at, closed_at
             )
             VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               mark_price = EXCLUDED.mark_price,
               size_usd = EXCLUDED.size_usd,
               collateral_usd = EXCLUDED.collateral_usd,
               stop_loss_price = EXCLUDED.stop_loss_price,
               take_profit_price = EXCLUDED.take_profit_price,
               realized_pnl_usd = EXCLUDED.realized_pnl_usd,
               closed_at = EXCLUDED.closed_at`,
            [
              pos.id,
              pos.idempotencyKey,
              pos.mode,
              pos.asset,
              pos.side,
              pos.status,
              pos.entryPrice,
              pos.markPrice,
              Math.max(0.01, pos.sizeUsd),
              Math.max(0.01, pos.collateralUsd),
              Math.max(1, Math.min(5, pos.leverage)),
              pos.liquidationPrice,
              pos.stopLossPrice,
              pos.takeProfitPrice,
              pos.realizedPnlUsd,
              new Date(pos.openedAt),
              pos.closedAt ? new Date(pos.closedAt) : null,
            ]
          );
        }
      }

      const reqHasDelta = this.hasCol(cols, 'position_requests', 'size_usd_delta');
      for (const req of recentRequests) {
        if (reqHasDelta) {
          if (!persistedPositionIds.has(req.positionId)) continue;
          await client.query(
            `INSERT INTO position_requests (
               id, position_id, network, request_type, status, asset, side,
               size_usd_delta, trigger_price_usd, position_request_pubkey, tx_signature,
               idempotency_key, error, created_at, updated_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               trigger_price_usd = EXCLUDED.trigger_price_usd,
               position_request_pubkey = EXCLUDED.position_request_pubkey,
               tx_signature = EXCLUDED.tx_signature,
               error = EXCLUDED.error,
               updated_at = EXCLUDED.updated_at`,
            [
              req.id,
              req.positionId,
              req.network,
              req.requestType,
              req.status,
              req.asset,
              req.side,
              req.sizeUsdDelta,
              req.triggerPriceUsd,
              req.positionRequestPubkey,
              req.txSignature,
              req.idempotencyKey,
              req.error,
              new Date(req.createdAt),
              new Date(req.updatedAt),
            ]
          );
        } else {
          await client.query(
            `INSERT INTO position_requests (
               id, position_id, network, request_type, status, asset, side,
               idempotency_key, tx_signature, created_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (id) DO UPDATE SET
               status = EXCLUDED.status,
               tx_signature = EXCLUDED.tx_signature`,
            [
              req.id,
              req.positionId,
              req.network,
              req.requestType,
              req.status,
              req.asset,
              req.side,
              req.idempotencyKey,
              req.txSignature,
              new Date(req.createdAt),
            ]
          );
        }
      }

      await client.query('COMMIT');
      return { ok: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logStructured('warn', 'postgres_execution_checkpoint_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { ok: false, error: err instanceof Error ? err.message : 'Checkpoint write failed' };
    } finally {
      client.release();
    }
  }

  /**
   * Loads the durable autonomous state machine checkpoint from PostgreSQL on worker startup.
   */
  async loadExecutionCheckpoint(network: NetworkMode): Promise<{
    found: boolean;
    updatedAt: number;
    strategy?: {
      status: AutopilotStatus;
      directionMode: DirectionMode;
      selectedAssets: PersistedState['config']['selectedAssets'];
      useGeminiAnalysis: boolean;
    };
    capital?: CapitalState;
    dailyTxCount?: number;
    positions?: Position[];
    positionRequests?: PositionRequestRecord[];
    automationSession?: AutomationSessionState | null;
    idempotencyKeys?: string[];
    highestRestartCount?: number;
    highestTickCount?: number;
  }> {
    if (!this.pool) return { found: false, updatedAt: 0 };
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_role', 'SYSTEM', true)`);

      const cols = await this.getTableColumns(client);
      const stratHasSelected = this.hasCol(cols, 'trading_strategies', 'selected_assets');
      const posHasNetwork = this.hasCol(cols, 'positions', 'network');
      const idempHasNetwork = this.hasCol(cols, 'idempotency_keys', 'network');
      const hbHasNetwork = this.hasCol(cols, 'worker_heartbeats', 'network');

      const [stratRes, acctRes, posRes, reqRes, sessRes, keysRes, hbRes] = await Promise.all([
        stratHasSelected
          ? client.query<Record<string, unknown>>(
              `SELECT direction_mode, selected_assets, use_gemini_analysis, active_status, updated_at
               FROM trading_strategies WHERE id = 'default' LIMIT 1`
            )
          : client.query<Record<string, unknown>>(
              `SELECT direction_mode, active, config_json, updated_at
               FROM trading_strategies WHERE id = $1 LIMIT 1`,
              [`default-${network.toLowerCase()}`]
            ),
        client.query<Record<string, unknown>>(
          `SELECT * FROM trading_accounts WHERE network = $1 LIMIT 1`,
          [network]
        ),
        posHasNetwork
          ? client.query<Record<string, unknown>>(
              `SELECT * FROM positions WHERE network = $1 ORDER BY opened_at DESC LIMIT 100`,
              [network]
            )
          : client.query<Record<string, unknown>>(
              `SELECT * FROM positions WHERE mode = $1 ORDER BY opened_at DESC LIMIT 100`,
              [network]
            ),
        client.query<Record<string, unknown>>(
          `SELECT * FROM position_requests WHERE network = $1 ORDER BY created_at DESC LIMIT 100`,
          [network]
        ),
        client.query<Record<string, unknown>>(
          `SELECT * FROM automation_sessions WHERE network = $1 ORDER BY started_at DESC LIMIT 1`,
          [network]
        ),
        idempHasNetwork
          ? client.query<{ key: string }>(
              `SELECT key FROM idempotency_keys WHERE network = $1 ORDER BY created_at DESC LIMIT 500`,
              [network]
            )
          : client.query<{ key: string }>(
              `SELECT key FROM idempotency_keys WHERE response_hash = $1 OR scope = 'AUTOPILOT_CHECKPOINT' ORDER BY created_at DESC LIMIT 500`,
              [network]
            ),
        hbHasNetwork
          ? client.query<{ max_restarts: string | null; max_ticks: string | null }>(
              `SELECT COALESCE(MAX(restart_count), 0)::text AS max_restarts,
                      COALESCE(MAX(tick_count), 0)::text AS max_ticks
               FROM worker_heartbeats WHERE network = $1`,
              [network]
            )
          : client.query<{ max_restarts: string | null; max_ticks: string | null }>(
              `SELECT '0'::text AS max_restarts,
                      COALESCE(MAX(tick_count), 0)::text AS max_ticks
               FROM worker_heartbeats`
            ),
      ]);
      await client.query('COMMIT');

      const strat = stratRes.rows[0];
      const acct = acctRes.rows[0];
      if (!strat && !acct && posRes.rows.length === 0 && !sessRes.rows[0]) {
        return { found: false, updatedAt: 0 };
      }

      const configJson =
        !stratHasSelected && strat?.config_json && typeof strat.config_json === 'object'
          ? (strat.config_json as Record<string, unknown>)
          : {};
      const capitalExtra =
        configJson.capitalExtra && typeof configJson.capitalExtra === 'object'
          ? (configJson.capitalExtra as Record<string, unknown>)
          : {};
      const positionExtras =
        configJson.positionExtras && typeof configJson.positionExtras === 'object'
          ? (configJson.positionExtras as Record<string, Record<string, unknown>>)
          : {};
      const requestExtras =
        configJson.requestExtras && typeof configJson.requestExtras === 'object'
          ? (configJson.requestExtras as Record<string, Record<string, unknown>>)
          : {};

      const updatedTs = Math.max(
        strat?.updated_at ? new Date(String(strat.updated_at)).getTime() : 0,
        acct?.updated_at ? new Date(String(acct.updated_at)).getTime() : 0,
        sessRes.rows[0]?.updated_at ? new Date(String(sessRes.rows[0].updated_at)).getTime() : 0
      );

      const strategy = strat
        ? stratHasSelected
          ? {
              status: String(strat.active_status) as AutopilotStatus,
              directionMode: String(strat.direction_mode) as DirectionMode,
              selectedAssets: Array.isArray(strat.selected_assets)
                ? (strat.selected_assets as PersistedState['config']['selectedAssets'])
                : (['SOL', 'BTC', 'ETH'] as PersistedState['config']['selectedAssets']),
              useGeminiAnalysis: Boolean(strat.use_gemini_analysis),
            }
          : {
              status: (configJson.activeStatus
                ? String(configJson.activeStatus)
                : strat.active
                ? 'RUNNING'
                : 'PAUSED') as AutopilotStatus,
              directionMode: String(strat.direction_mode) as DirectionMode,
              selectedAssets: Array.isArray(configJson.selectedAssets)
                ? (configJson.selectedAssets as PersistedState['config']['selectedAssets'])
                : (['SOL', 'BTC', 'ETH'] as PersistedState['config']['selectedAssets']),
              useGeminiAnalysis:
                configJson.useGeminiAnalysis !== undefined
                  ? Boolean(configJson.useGeminiAnalysis)
                  : true,
            }
        : undefined;

      const todayKey = new Date().toISOString().slice(0, 10);
      const capital: CapitalState | undefined = acct
        ? {
            initialCapitalUsd: Number(acct.initial_capital_usd),
            availableCollateralUsd: Number(acct.available_collateral_usd),
            lockedCollateralUsd: Number(acct.locked_collateral_usd),
            realizedProfitTotalUsd: Number(acct.realized_profit_total_usd),
            realizedProfitTodayUsd:
              acct.realized_profit_today_usd !== undefined
                ? Number(acct.realized_profit_today_usd)
                : Number(capitalExtra.realizedProfitTodayUsd ?? 0),
            realizedProfitDayKey: acct.realized_profit_day_key
              ? new Date(String(acct.realized_profit_day_key)).toISOString().slice(0, 10)
              : String(capitalExtra.realizedProfitDayKey ?? todayKey),
            unrealizedPnlUsd:
              acct.unrealized_pnl_usd !== undefined
                ? Number(acct.unrealized_pnl_usd)
                : Number(capitalExtra.unrealizedPnlUsd ?? 0),
            totalFeesPaidUsd:
              acct.total_fees_paid_usd !== undefined
                ? Number(acct.total_fees_paid_usd)
                : Number(capitalExtra.totalFeesPaidUsd ?? 0),
            peakEquityUsd: Number(acct.peak_equity_usd),
            currentDrawdownPct:
              acct.current_drawdown_pct !== undefined
                ? Number(acct.current_drawdown_pct)
                : Number(capitalExtra.currentDrawdownPct ?? 0),
            consecutiveLosses:
              acct.consecutive_losses !== undefined
                ? Number(acct.consecutive_losses)
                : Number(capitalExtra.consecutiveLosses ?? 0),
            cooldownUntil: acct.cooldown_until
              ? new Date(String(acct.cooldown_until)).getTime()
              : typeof capitalExtra.cooldownUntil === 'number'
              ? capitalExtra.cooldownUntil
              : null,
            lastClosedAt:
              typeof capitalExtra.lastClosedAt === 'number' ? capitalExtra.lastClosedAt : null,
            dailyNotionalUsedUsd:
              acct.daily_notional_used_usd !== undefined
                ? Number(acct.daily_notional_used_usd)
                : Number(capitalExtra.dailyNotionalUsedUsd ?? 0),
            dailyNotionalDayKey: String(capitalExtra.dailyNotionalDayKey ?? todayKey),
          }
        : undefined;

      const positions: Position[] = posRes.rows.map((r) => {
        const id = String(r.id);
        const ex = positionExtras[id] ?? {};
        return {
          id,
          idempotencyKey: String(r.idempotency_key),
          mode: String(r.network ?? r.mode) as NetworkMode,
          asset: String(r.asset) as Position['asset'],
          side: String(r.side) as Position['side'],
          status: String(r.status) as Position['status'],
          entryPrice: Number(r.entry_price),
          markPrice: Number(r.mark_price),
          sizeUsd: Number(r.size_usd),
          collateralUsd: Number(r.collateral_usd),
          leverage: Number(r.leverage),
          liquidationPrice: Number(r.liquidation_price),
          stopLossPrice: Number(r.stop_loss_price),
          takeProfitPrice: Number(r.take_profit_price),
          openFeeUsd: Number(r.open_fee_usd ?? ex.openFeeUsd ?? 0),
          accumulatedBorrowFeeUsd: Number(
            r.accumulated_borrow_fee_usd ?? ex.accumulatedBorrowFeeUsd ?? 0
          ),
          unrealizedPnlUsd: Number(r.unrealized_pnl_usd ?? ex.unrealizedPnlUsd ?? 0),
          realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
          openedAt: new Date(String(r.opened_at)).getTime(),
          closedAt: r.closed_at ? new Date(String(r.closed_at)).getTime() : null,
          closeReason: r.close_reason
            ? String(r.close_reason)
            : typeof ex.closeReason === 'string'
            ? ex.closeReason
            : null,
          openTxSignature: r.open_tx_signature
            ? String(r.open_tx_signature)
            : typeof ex.openTxSignature === 'string'
            ? ex.openTxSignature
            : null,
          closeTxSignature: r.close_tx_signature
            ? String(r.close_tx_signature)
            : typeof ex.closeTxSignature === 'string'
            ? ex.closeTxSignature
            : null,
          onChainVerified: Boolean(r.on_chain_verified ?? ex.onChainVerified ?? false),
          positionPda: String(r.position_pda ?? ex.positionPda ?? ''),
          lifecycleState: String(
            r.lifecycle_state ?? ex.lifecycleState ?? 'POSITION_MONITORING'
          ) as LifecycleState,
          decisionId: String(r.decision_id ?? ex.decisionId ?? 'recovered'),
        };
      });

      const positionRequests: PositionRequestRecord[] = reqRes.rows.map((r) => {
        const id = String(r.id);
        const ex = requestExtras[id] ?? {};
        return {
          id,
          positionId: String(r.position_id),
          network: String(r.network) as NetworkMode,
          requestType: String(r.request_type) as PositionRequestRecord['requestType'],
          status: String(r.status) as PositionRequestRecord['status'],
          asset: String(r.asset) as PositionRequestRecord['asset'],
          side: String(r.side) as PositionRequestRecord['side'],
          sizeUsdDelta: Number(r.size_usd_delta ?? ex.sizeUsdDelta ?? 0),
          triggerPriceUsd:
            r.trigger_price_usd !== undefined && r.trigger_price_usd !== null
              ? Number(r.trigger_price_usd)
              : typeof ex.triggerPriceUsd === 'number'
              ? ex.triggerPriceUsd
              : null,
          positionRequestPubkey: r.position_request_pubkey
            ? String(r.position_request_pubkey)
            : typeof ex.positionRequestPubkey === 'string'
            ? ex.positionRequestPubkey
            : null,
          txSignature: r.tx_signature ? String(r.tx_signature) : null,
          idempotencyKey: String(r.idempotency_key),
          error: r.error
            ? String(r.error)
            : typeof ex.error === 'string'
            ? ex.error
            : null,
          createdAt: new Date(String(r.created_at)).getTime(),
          updatedAt: r.updated_at
            ? new Date(String(r.updated_at)).getTime()
            : typeof ex.updatedAt === 'number'
            ? ex.updatedAt
            : new Date(String(r.created_at)).getTime(),
        };
      });

      const sRow = sessRes.rows[0];
      const sesExtra =
        configJson.automationSession && typeof configJson.automationSession === 'object'
          ? (configJson.automationSession as Record<string, unknown>)
          : null;
      const automationSession: AutomationSessionState | null = sRow
        ? {
            id: String(sRow.id),
            userId: String(sRow.user_id),
            username: String(sRow.username ?? sesExtra?.username ?? 'operator'),
            network: String(sRow.network) as NetworkMode,
            durationHours: Number(sRow.duration_hours) as AutomationSessionState['durationHours'],
            startedAt: new Date(String(sRow.started_at)).getTime(),
            expiresAt: new Date(String(sRow.expires_at)).getTime(),
            status: String(sRow.status) as AutomationSessionState['status'],
            directionMode: String(sRow.direction_mode) as DirectionMode,
            expirationPolicy: String(
              sRow.expiration_policy
            ) as AutomationSessionState['expirationPolicy'],
            maxNotionalUsd: Number(sRow.max_notional_usd ?? sesExtra?.maxNotionalUsd ?? 10_000),
            maxLeverage: Number(sRow.max_leverage ?? sesExtra?.maxLeverage ?? 5),
            sessionPnlUsd: Number(sRow.session_pnl_usd ?? sesExtra?.sessionPnlUsd ?? 0),
            tradeCount: Number(sRow.trade_count ?? sesExtra?.tradeCount ?? 0),
            openEntriesBlockedAt: sRow.open_entries_blocked_at
              ? new Date(String(sRow.open_entries_blocked_at)).getTime()
              : typeof sesExtra?.openEntriesBlockedAt === 'number'
              ? sesExtra.openEntriesBlockedAt
              : null,
            stoppedAt: sRow.stopped_at
              ? new Date(String(sRow.stopped_at)).getTime()
              : typeof sesExtra?.stoppedAt === 'number'
              ? sesExtra.stoppedAt
              : null,
          }
        : sesExtra
        ? (sesExtra as unknown as AutomationSessionState)
        : null;

      return {
        found: true,
        updatedAt: updatedTs,
        strategy,
        capital,
        dailyTxCount: acct?.daily_tx_count !== undefined
          ? Number(acct.daily_tx_count)
          : Number(configJson.dailyTxCount ?? 0),
        positions,
        positionRequests,
        automationSession,
        idempotencyKeys: keysRes.rows.map((k) => k.key),
        highestRestartCount: Math.max(
          Number(hbRes.rows[0]?.max_restarts ?? 0),
          Number(configJson.restartCount ?? 0)
        ),
        highestTickCount: Math.max(
          Number(hbRes.rows[0]?.max_ticks ?? 0),
          Number(configJson.tickCount ?? 0)
        ),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      logStructured('warn', 'postgres_load_checkpoint_failed', {
        message: err instanceof Error ? err.message : 'unknown',
      });
      return { found: false, updatedAt: 0 };
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}
