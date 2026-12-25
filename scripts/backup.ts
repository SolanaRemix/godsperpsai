import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_STATE_FILE, verifyAuditChain } from '../server/store.ts';
import { PostgresRepository } from '../server/db.ts';

const BACKUP_DIR = path.resolve(process.cwd(), 'backups');

async function main() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  if (fs.existsSync(DEFAULT_STATE_FILE)) {
    const raw = fs.readFileSync(DEFAULT_STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as { auditLog?: Parameters<typeof verifyAuditChain>[0] };
    const auditCheck = verifyAuditChain(parsed.auditLog ?? []);
    const dest = path.join(BACKUP_DIR, `gods-perps-state-${stamp}.json`);
    const tmp = `${dest}.tmp`;
    fs.writeFileSync(tmp, raw, 'utf8');
    fs.renameSync(tmp, dest);
    console.log(
      JSON.stringify({
        ok: true,
        type: 'JSON_WAL_BACKUP',
        file: path.relative(process.cwd(), dest),
        auditChainValid: auditCheck.valid,
        auditCheckedCount: auditCheck.checkedCount,
      })
    );
  } else {
    console.log(JSON.stringify({ ok: true, type: 'JSON_WAL_BACKUP', skipped: 'No JSON WAL state file found.' }));
  }

  const repo = new PostgresRepository();
  if (repo.isConfigured()) {
    console.log(
      JSON.stringify({
        type: 'POSTGRES_BACKUP_HINT',
        command: 'pg_dump --format=custom --no-owner --no-privileges -f backups/gods-perps-pg.dump "$SQL_DB_NAME"',
        note: 'Supply PGHOST/PGPORT/PGUSER/PGPASSWORD via secure environment; never commit dumps to Git.',
      })
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
