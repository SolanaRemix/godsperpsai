import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { logStructured, parseSqlPort, parseSqlSsl } from './env.ts';
import { sanitizeRiskConfigFromDb } from './store.ts';
import { AuditEvent, DbHealthStatus, NetworkMode, RiskConfig } from './types.ts';

export const MIGRATION_FILES = [
  'migrations/001_init.sql',
  'migrations/002_v1_risk_consistency.sql',
  'migrations/003_v1_1_notional_capacity.sql',
  'migrations/004_v1_2_multi_user_wallets.sql',
  'migrations/005_v1_3_native_wallet_vault.sql',
  'migrations/006_v1_4_production_completion.sql',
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
] as const;

const { Pool } = pg;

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
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    };
  } catch {
    return null;
  }
}

function readPgConfig(): pg.PoolConfig | null {
  const fromUrl = parseDatabaseUrlConfig(process.env.DATABASE_URL);
  if (fromUrl) return fromUrl;

  const host = (process.env.SQL_HOST ?? '').trim();
  const user = (process.env.SQL_USER ?? '').trim();
  const password = (process.env.SQL_PASSWORD ?? '').trim();
  const database = (process.env.SQL_DB_NAME ?? '').trim();
  if (!host || !user || !password || !database) return null;
  const { port, valid: portValid } = parseSqlPort(process.env.SQL_PORT);
  const { ssl } = parseSqlSsl(process.env.SQL_SSL);
  return {
    host,
    user,
    password,
    database,
    port: portValid ? port : 5432,
    ssl: ssl ? { rejectUnauthorized: true } : false,
    max: 8,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  };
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
        logStructured('error', 'postgres_pool_error', {
          message: err instanceof Error ? err.message : 'Unknown pool error',
        });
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
      const res = await this.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
        [Array.from(EXPECTED_PG_TABLES)]
      );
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

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
  }
}
