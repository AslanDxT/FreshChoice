/**
 * Local development database (no Docker needed). Data lives in server/.dev-db (git-ignored).
 * Production uses the PostgreSQL container from docker-compose.yml instead.
 */
import path from 'node:path';
import pg from 'pg';
import { startLocalPostgres } from './local-postgres.js';

const port = Number(process.env.DEV_DB_PORT ?? 54329);
const password = 'dev-only-password';
const server = await startLocalPostgres({ dataDir: path.resolve(import.meta.dirname, '../.dev-db'), port, user: 'freshchoice', password });
const c = new pg.Client({ connectionString: server.url('postgres') });
await c.connect();
const exists = await c.query(`SELECT 1 FROM pg_database WHERE datname = 'freshchoice'`);
if (!exists.rowCount) await c.query('CREATE DATABASE freshchoice');
await c.end();
console.log(`Dev PostgreSQL running: ${server.url('freshchoice')}`);
const stop = async () => {
  await server.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
