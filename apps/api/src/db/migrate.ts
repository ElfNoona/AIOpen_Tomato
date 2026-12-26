import fs from 'node:fs/promises';
import path from 'node:path';
import { closeDb, pool, withTransaction } from '../config/db';
import { logger } from '../utils/logger';

function resolveMigrationsDir(): string {
  const localDir = path.join(__dirname, 'migrations');
  return localDir;
}

export async function runMigrations(): Promise<string[]> {
  const migrationsDir = resolveMigrationsDir();
  const files = (await fs.readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedResult = await pool.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations',
  );
  const applied = new Set(appliedResult.rows.map((r) => r.filename));

  const newlyApplied: string[] = [];
  for (const filename of files) {
    if (applied.has(filename)) {
      continue;
    }

    const sql = await fs.readFile(path.join(migrationsDir, filename), 'utf8');
    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [
        filename,
      ]);
    });
    newlyApplied.push(filename);
    logger.info({ filename }, 'Applied SQL migration');
  }

  return newlyApplied;
}

if (require.main === module) {
  runMigrations()
    .then((applied) => {
      logger.info({ applied }, 'Database migrations complete');
      return closeDb();
    })
    .catch(async (err) => {
      logger.error({ err }, 'Database migration failed');
      await closeDb();
      process.exit(1);
    });
}

