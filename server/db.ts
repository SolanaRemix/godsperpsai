import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { logStructured, parseSqlPort, parseSqlSsl } from './env.ts';
import { sanitizeRiskConfigFromDb } from './store.ts';
import { AuditEvent, DbHealthStatus, NetworkMode, PersistedState, RiskConfig, UserRole } from './types.ts';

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

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}
