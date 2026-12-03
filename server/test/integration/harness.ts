/**
 * Integration-test harness. Each test file gets its own freshly migrated database and app
 * instance. All people and branches created here are synthetic test fixtures that exist only in
 * the throwaway test database.
 */
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { inject } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { migrate } from '../../src/db/migrate.js';
import { closePool, db, initPool } from '../../src/db/pool.js';
import { addDays, todayLocal, weekStartOf } from '../../src/lib/time.js';

export const ORIGIN = 'http://localhost:3000';
export const SETUP_TOKEN = 'test-setup-token-0123456789abcdef';
export const ADMIN_PASSWORD = 'Fresh-Setup-Passw0rd!';

let counter = 0;

export async function startApp(name: string): Promise<{ app: FastifyInstance; url: string; stop: () => Promise<void> }> {
  const adminUrl = inject('adminDbUrl');
  const dbName = `fc_${name}_${process.pid}_${Date.now()}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const url = adminUrl.replace(/\/[^/]*$/, `/${dbName}`);
  await migrate(url, () => {});
  initPool(url, 10);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: url,
    PUBLIC_ORIGIN: ORIGIN,
    SETUP_TOKEN,
    LOG_LEVEL: 'silent',
    RATE_LIMIT_PER_MINUTE: '100000',
  } as any);
  const app = await buildApp(config);
  await app.ready();
  return {
    app,
    url,
    stop: async () => {
      await app.close();
      await closePool();
    },
  };
}

export interface Res<T = any> {
  status: number;
  body: T;
}

export class Client {
  cookie = '';
  csrf = '';
  ip: string;
  constructor(private app: FastifyInstance) {
    counter++;
    this.ip = `10.0.${Math.floor(counter / 250)}.${(counter % 250) + 1}`;
  }

  async req<T = any>(method: string, url: string, payload?: unknown, extra: Record<string, string> = {}): Promise<Res<T>> {
    const headers: Record<string, string> = { origin: ORIGIN, ...extra };
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf && method !== 'GET' && !('x-csrf-token' in extra)) headers['x-csrf-token'] = this.csrf;
    const res = await this.app.inject({ method: method as any, url, payload: payload as any, headers, remoteAddress: this.ip });
    const set = res.headers['set-cookie'];
    for (const c of set ? (Array.isArray(set) ? set : [set]) : []) {
      const kv = c.split(';')[0];
      this.cookie = kv.endsWith('=') ? '' : kv;
    }
    let body: any = res.body;
    try {
      body = res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.statusCode, body };
  }

  get = <T = any>(url: string) => this.req<T>('GET', url);
  post = <T = any>(url: string, body?: unknown) => this.req<T>('POST', url, body ?? {});
  put = <T = any>(url: string, body?: unknown) => this.req<T>('PUT', url, body);
  patch = <T = any>(url: string, body?: unknown) => this.req<T>('PATCH', url, body);
  del = <T = any>(url: string) => this.req<T>('DELETE', url);

  async login(identifier: string, password: string) {
    const r = await this.post('/api/auth/login', { identifier, password });
    if (r.status === 200) this.csrf = r.body.csrfToken;
    return r;
  }

  async refresh() {
    const r = await this.get('/api/auth/me');
    if (r.status === 200) this.csrf = r.body.csrfToken;
    return r;
  }
}

export interface World {
  admin: Client;
  branches: { id: string; name: string }[];
  skills: { id: string; name: string }[];
}

/** Runs first-run setup and returns an authenticated admin client. */
export async function setupWorld(app: FastifyInstance, branchCount = 2, minStaff = 2): Promise<World> {
  const admin = new Client(app);
  const r = await admin.post('/api/setup', {
    setupToken: SETUP_TOKEN,
    admin: { employeeNumber: 'ADM-1', firstName: 'Test', lastName: 'Admin', email: 'admin@test.invalid', password: ADMIN_PASSWORD },
    branches: Array.from({ length: branchCount }, (_, i) => ({ name: `Test Branch ${String.fromCharCode(65 + i)}`, defaultMinStaff: minStaff })),
    skills: ['Cashier', 'Bakery'],
  });
  if (r.status !== 200) throw new Error(`setup failed: ${JSON.stringify(r.body)}`);
  await admin.refresh();
  const branches = (await admin.get('/api/branches')).body;
  const skills = (await admin.get('/api/skills')).body;
  return { admin, branches, skills };
}

export async function createEmployee(
  creator: Client,
  data: { employeeNumber: string; homeBranchId: string; extraBranchIds?: string[]; skills?: { skillId: string; isPrimary?: boolean }[]; accountType?: string; managerBranchIds?: string[]; schedulable?: boolean },
) {
  const r = await creator.post('/api/employees', {
    firstName: 'Test',
    lastName: data.employeeNumber,
    email: `${data.employeeNumber.toLowerCase()}@test.invalid`,
    skills: [],
    ...data,
  });
  if (r.status !== 200) throw new Error(`create employee failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; temporaryPassword: string };
}

/** Creates an employee and completes their first login; returns a logged-in client. */
export async function activeEmployee(app: FastifyInstance, creator: Client, data: Parameters<typeof createEmployee>[1]) {
  const created = await createEmployee(creator, data);
  const c = new Client(app);
  await c.login(data.employeeNumber, created.temporaryPassword);
  const pw = 'Tulip-garden-77!';
  const r = await c.post('/api/auth/change-password', { currentPassword: created.temporaryPassword, newPassword: pw });
  if (r.status !== 200) throw new Error(`password change failed: ${JSON.stringify(r.body)}`);
  c.csrf = r.body.csrfToken;
  return { id: created.id, client: c, password: pw };
}

/** A Monday at least two weeks ahead, so all shifts are in the future. */
export function futureWeek(offsetWeeks = 2): string {
  return addDays(weekStartOf(todayLocal()), 7 * offsetWeeks);
}

export async function setAllRequirements(admin: Client, branchId: string, minStaff: number, skills: { skillId: string; minCount: number }[] = []) {
  const staffing = [];
  const sk = [];
  for (let wd = 1; wd <= 7; wd++)
    for (let slot = 1; slot <= 4; slot++) {
      staffing.push({ weekday: wd, slot, minStaff });
      for (const s of skills) sk.push({ weekday: wd, slot, skillId: s.skillId, minCount: s.minCount });
    }
  const r = await admin.put(`/api/branches/${branchId}/requirements`, { staffing, skills: sk });
  if (r.status !== 200) throw new Error(`requirements failed: ${JSON.stringify(r.body)}`);
}

export async function submitWeek(c: Client, weekStart: string, status: 'available' | 'unavailable' = 'available', slots = [1, 2, 3, 4]) {
  const entries = [];
  for (let i = 0; i < 7; i++) for (const slot of slots) entries.push({ date: addDays(weekStart, i), slot, status });
  return c.post('/api/me/availability', { periodType: 'week', startDate: weekStart, entries });
}

export { db };
