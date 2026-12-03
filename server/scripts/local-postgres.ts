/**
 * Runs a real PostgreSQL server from the embedded-postgres binaries, for tests and local
 * development only (production uses the PostgreSQL container).
 *
 * On Windows the binaries are first copied to a short folder, because initdb cannot read its
 * share files when the project lives in a deep folder (Windows 260-character path limit).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';

const require = createRequire(import.meta.url);

function binaryRoot(): string {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const pkgDir = path.resolve(path.dirname(require.resolve(`@embedded-postgres/${platform}-${process.arch}`)), '..');
  const native = path.join(pkgDir, 'native');
  if (process.platform !== 'win32') return native;
  const short = path.join(tmpdir(), 'fc-pg-bin-17');
  if (!existsSync(path.join(short, 'bin', 'postgres.exe'))) cpSync(native, short, { recursive: true });
  return short;
}

export interface LocalPostgres {
  url: (database?: string) => string;
  stop: () => Promise<void>;
}

export async function startLocalPostgres(opts: { dataDir: string; port: number; user: string; password: string; fresh?: boolean }): Promise<LocalPostgres> {
  const root = binaryRoot();
  const exe = (name: string) => path.join(root, 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  if (opts.fresh && existsSync(opts.dataDir)) rmSync(opts.dataDir, { recursive: true, force: true });
  if (!existsSync(path.join(opts.dataDir, 'PG_VERSION'))) {
    mkdirSync(opts.dataDir, { recursive: true });
    const pwfile = path.join(opts.dataDir, '..', `.pw-${process.pid}`);
    writeFileSync(pwfile, opts.password);
    const r = spawnSync(exe('initdb'), ['-D', opts.dataDir, '-U', opts.user, `--pwfile=${pwfile}`, '--auth=scram-sha-256', '-E', 'UTF8', '--locale=C'], { encoding: 'utf8' });
    rmSync(pwfile, { force: true });
    if (r.status !== 0) throw new Error(`initdb failed: ${r.stderr || r.stdout}`);
  }
  const proc: ChildProcess = spawn(exe('postgres'), ['-D', opts.dataDir, '-p', String(opts.port), '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=200'], {
    stdio: 'ignore',
  });
  const url = (database = 'postgres') => `postgres://${opts.user}:${encodeURIComponent(opts.password)}@127.0.0.1:${opts.port}/${database}`;
  for (let i = 0; i < 100; i++) {
    const c = new pg.Client({ connectionString: url() });
    try {
      await c.connect();
      await c.end();
      break;
    } catch {
      await c.end().catch(() => {});
      if (proc.exitCode !== null) throw new Error('PostgreSQL exited during startup');
      await new Promise((r) => setTimeout(r, 200));
      if (i === 99) throw new Error('PostgreSQL did not start in time');
    }
  }
  return {
    url,
    stop: async () => {
      spawnSync(exe('pg_ctl'), ['stop', '-D', opts.dataDir, '-m', 'fast', '-w'], { stdio: 'ignore' });
      if (proc.exitCode === null) proc.kill();
    },
  };
}
