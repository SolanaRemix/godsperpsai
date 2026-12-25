import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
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

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      maxUses: 500,
    });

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
