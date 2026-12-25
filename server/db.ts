import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { logStructured, parseSqlPort, parseSqlSsl } from './env.ts';
import { AuditEvent, DbHealthStatus } from './types.ts';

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
] as const;

const { Pool } = pg;

function readPgConfig() {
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
      migrationFile: 'migrations/001_init.sql',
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
        migrationFile: 'migrations/001_init.sql',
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
        migrationFile: 'migrations/001_init.sql',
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
        migrationFile: 'migrations/001_init.sql',
        expectedTables: EXPECTED_PG_TABLES.length,
        verifiedTables: null,
        error: 'Unable to reach PostgreSQL database.',
        checkedAt,
      };
      this.lastHealth = status;
      return status;
    }
  }

  async runMigrations(): Promise<{ ok: boolean; error?: string }> {
    if (!this.pool) {
      return { ok: false, error: 'PostgreSQL credentials (SQL_*) are not configured.' };
    }
    const migrationPath = path.resolve(process.cwd(), 'migrations', '001_init.sql');
    if (!fs.existsSync(migrationPath)) {
      return { ok: false, error: 'Migration file migrations/001_init.sql not found.' };
    }
    const sql = fs.readFileSync(migrationPath, 'utf8');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
      return { ok: true };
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
