import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));


async function resolveDir(): Promise<string> {
  const candidates = process.env.MIGRATIONS_DIR
    ? [process.env.MIGRATIONS_DIR]
    : [path.resolve(here, '../../migrations'), path.resolve(here, '../../../migrations')];
  for (const c of candidates) {
    try {
      await readdir(c);
      return c;
    } catch {
      /* try next */
    }
  }
  throw new Error('Migrations directory not found');
}

/**
 * Applies pending *.sql migrations in filename order. Each migration runs in its own
 * transaction; an advisory lock stops two app instances migrating at the same time.
 * Applied files are checksummed so an edited, already-applied migration is detected.
 */
export async function migrate(connectionString: string, log: (m: string) => void = console.log): Promise<string[]> {
  const dir = await resolveDir();
  const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const client = new pg.Client({ connectionString, options: '-c TimeZone=UTC' });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Map<string, string>(
      (await client.query('SELECT filename, checksum FROM schema_migrations')).rows.map((r) => [r.filename, r.checksum]),
    );
    for (const file of files) {
      const sql = await readFile(path.join(dir, file), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      if (done.has(file)) {
        if (done.get(file) !== checksum) {
          throw new Error(`Migration ${file} was modified after it was applied. Create a new migration instead.`);
        }
        continue;
      }
      log(`Applying migration ${file}`);
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [file, checksum]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    await client.end();
  }
  return applied;
}
