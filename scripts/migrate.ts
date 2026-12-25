import 'dotenv/config';
import { PostgresRepository } from '../server/db.ts';

async function main() {
  const repo = new PostgresRepository();
  if (!repo.isConfigured()) {
    console.error('PostgreSQL is not configured. Set SQL_HOST, SQL_USER, SQL_PASSWORD, and SQL_DB_NAME.');
    process.exit(1);
  }
  const result = await repo.runMigrations();
  const health = await repo.checkHealth();
  await repo.close();
  if (!result.ok) {
    console.error('Migration failed:', result.error);
    process.exit(1);
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        applied: true,
        appliedMigrations: result.applied ?? [],
        status: health.status,
        verifiedTables: health.verifiedTables,
        expectedTables: health.expectedTables,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
