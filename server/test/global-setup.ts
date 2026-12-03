/**
 * Starts a throwaway PostgreSQL server (real server, embedded binaries) for integration tests,
 * unless TEST_DATABASE_URL points at an existing *test* server. Never point this at production:
 * every test file creates and fills its own database.
 */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestProject } from 'vitest/node';
import { startLocalPostgres, type LocalPostgres } from '../scripts/local-postgres.js';

let server: LocalPostgres | null = null;
let dataDir = '';

export async function setup(project: TestProject) {
  if (process.env.TEST_DATABASE_URL) {
    project.provide('adminDbUrl', process.env.TEST_DATABASE_URL);
    return;
  }
  dataDir = path.join(tmpdir(), `fc-test-pg-${process.pid}`, 'data');
  const port = 55000 + Math.floor(Math.random() * 2000);
  server = await startLocalPostgres({ dataDir, port, user: 'test', password: 'test-only', fresh: true });
  project.provide('adminDbUrl', server.url('postgres'));
}

export async function teardown() {
  if (server) await server.stop();
  if (dataDir) rmSync(path.dirname(dataDir), { recursive: true, force: true });
}

declare module 'vitest' {
  export interface ProvidedContext {
    adminDbUrl: string;
  }
}
