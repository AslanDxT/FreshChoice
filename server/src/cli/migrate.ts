import { readFileSync } from 'node:fs';
import { migrate } from '../db/migrate.js';

const url = process.env.DATABASE_URL ?? (process.env.DATABASE_URL_FILE ? readFileSync(process.env.DATABASE_URL_FILE, 'utf8').trim() : undefined);
if (!url) {
  console.error('DATABASE_URL (or DATABASE_URL_FILE) is not set.');
  process.exit(1);
}
migrate(url)
  .then((applied) => console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'Database is up to date.'))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
