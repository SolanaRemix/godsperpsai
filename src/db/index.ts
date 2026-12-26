import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

const isTransientIdleError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false;
  const e = err as { message?: unknown; code?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  if (['57P01', '57P02', '57P03', '08003', '08006', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code)) {
    return true;
  }
  const msg = typeof e.message === 'string' ? e.message : '';
  return /connection terminated unexpectedly|server closed the connection unexpectedly|terminating connection due to administrator command|connection reset by peer|socket hang up/i.test(
    msg
  );
};

function buildDrizzlePoolConfig(): PoolConfig {
  const host = (process.env['SQL_HOST'] ?? '').trim();
  const user = (process.env['SQL_USER'] ?? '').trim();
  const password = (process.env['SQL_PASSWORD'] ?? '').trim();
  const database = (process.env['SQL_DB_NAME'] ?? '').trim();

  if (host && user && password && database) {
    const isUnixSocket = host.startsWith('/');
    const port = Number(process.env['SQL_PORT'] || 5432);
    const sslEnabled = (process.env['SQL_SSL'] ?? '').trim().toLowerCase() === 'true';
    return {
      host,
      user,
      password,
      database,
      ...(isUnixSocket ? {} : { port: Number.isInteger(port) && port > 0 ? port : 5432 }),
      ssl: isUnixSocket ? false : sslEnabled ? { rejectUnauthorized: true } : false,
      max: 10,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxUses: 500,
    };
  }

  const databaseUrl = (process.env['DATABASE_URL'] ?? '').trim();
  if (/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    const sslEnabled =
      (process.env['SQL_SSL'] ?? '').trim().toLowerCase() === 'true' ||
      /sslmode=(require|verify-full|verify-ca)/i.test(databaseUrl);
    return {
      connectionString: databaseUrl,
      ssl: sslEnabled ? { rejectUnauthorized: true } : false,
      max: 8,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxUses: 500,
    };
  }

  // Unconfigured fallback (lazy Pool; never opened in PAPER JSON WAL mode unless queried)
  return {
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildDrizzlePoolConfig());

    global._postgresPool.on('error', (err) => {
      if (isTransientIdleError(err)) {
        return;
      }
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });
