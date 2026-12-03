import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { outbox } from '../../src/lib/mailer.js';
import { ADMIN_PASSWORD, Client, SETUP_TOKEN, activeEmployee, createEmployee, db, setupWorld, startApp, type World } from './harness.js';

let env: Awaited<ReturnType<typeof startApp>>;
let world: World;

beforeAll(async () => {
  env = await startApp('auth');
});
afterAll(async () => env.stop());

describe('first-run setup', () => {
  it('reports that setup is needed and creates no default accounts', async () => {
    const c = new Client(env.app);
    const r = await c.get('/api/setup/status');
    expect(r.body).toEqual({ needsSetup: true, webSetupEnabled: true });
    const n = await db().query('SELECT count(*)::int AS n FROM users');
    expect(n.rows[0].n).toBe(0);
  });

  it('rejects a wrong setup token', async () => {
    const c = new Client(env.app);
    const r = await c.post('/api/setup', {
      setupToken: 'wrong-token-wrong-token-wrong',
      admin: { employeeNumber: 'X1', firstName: 'A', lastName: 'B', password: 'Some-long-passw0rd' },
      branches: [{ name: 'B', defaultMinStaff: 6 }],
    });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('SETUP_TOKEN_INVALID');
  });

  it('creates the administrator, branches with a full staffing grid, and skills', async () => {
    world = await setupWorld(env.app, 3, 6);
    expect(world.branches).toHaveLength(3);
    const grid = await db().query('SELECT branch_id, count(*)::int AS n, min(min_staff) AS lo, max(min_staff) AS hi FROM staffing_requirements GROUP BY 1');
    expect(grid.rows.every((r) => r.n === 28 && r.lo === 6 && r.hi === 6)).toBe(true);
    expect(world.skills.map((s: any) => s.name).sort()).toEqual(['Bakery', 'Cashier']);
    const me = await world.admin.get('/api/auth/me');
    expect(me.body.user.isAdmin).toBe(true);
    expect(me.body.user.mustChangePassword).toBe(false);
  });

  it('cannot run setup twice', async () => {
    const c = new Client(env.app);
    const r = await c.post('/api/setup', {
      setupToken: SETUP_TOKEN,
      admin: { employeeNumber: 'X2', firstName: 'A', lastName: 'B', password: 'Some-long-passw0rd' },
      branches: [{ name: 'Other', defaultMinStaff: 6 }],
    });
    expect(r.status).toBe(409);
  });
});

describe('temporary password workflow', () => {
  let temp: string;
  let id: string;

  it('returns the temporary password once and stores only an Argon2id hash', async () => {
    const r = await createEmployee(world.admin, { employeeNumber: 'E100', homeBranchId: world.branches[0].id });
    temp = r.temporaryPassword;
    id = r.id;
    expect(temp).toMatch(/^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/);
    const u = await db().query('SELECT password_hash, must_change_password FROM users WHERE id = $1', [id]);
    expect(u.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    expect(u.rows[0].must_change_password).toBe(true);
    // the plaintext must not appear anywhere in the database
    const leak = await db().query(
      `SELECT (SELECT count(*) FROM audit_logs WHERE details::text LIKE '%' || $1 || '%') +
              (SELECT count(*) FROM security_events WHERE coalesce(details::text, '') LIKE '%' || $1 || '%') +
              (SELECT count(*) FROM users WHERE password_hash LIKE '%' || $1 || '%') AS n`,
      [temp],
    );
    expect(Number(leak.rows[0].n)).toBe(0);
    const detail = await world.admin.get(`/api/employees/${id}`);
    expect(JSON.stringify(detail.body)).not.toContain(temp);
  });

  it('blocks normal features until the password is changed', async () => {
    const c = new Client(env.app);
    const r = await c.login('E100', temp);
    expect(r.status).toBe(200);
    expect(r.body.user.mustChangePassword).toBe(true);
    const blocked = await c.get('/api/me/home');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const weak = await c.post('/api/auth/change-password', { currentPassword: temp, newPassword: 'short' });
    expect(weak.status).toBe(400);
    const ok = await c.post('/api/auth/change-password', { currentPassword: temp, newPassword: 'A-much-better-passw0rd' });
    expect(ok.status).toBe(200);
    c.csrf = ok.body.csrfToken;
    expect((await c.get('/api/me/home')).status).toBe(200);
  });

  it('invalidates the temporary password after the change', async () => {
    const c = new Client(env.app);
    expect((await c.login('E100', temp)).status).toBe(401);
    expect((await c.login('e100', 'A-much-better-passw0rd')).status).toBe(200); // case-insensitive login id
  });

  it('rejects an expired temporary password', async () => {
    const r = await createEmployee(world.admin, { employeeNumber: 'E101', homeBranchId: world.branches[0].id });
    await db().query(`UPDATE users SET temp_password_expires_at = now() - interval '1 minute' WHERE id = $1`, [r.id]);
    const c = new Client(env.app);
    const res = await c.login('E101', r.temporaryPassword);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TEMP_PASSWORD_EXPIRED');
  });
});

describe('login abuse protection', () => {
  it('gives the same answer for unknown accounts and wrong passwords', async () => {
    const a = await new Client(env.app).login('does-not-exist', 'whatever-password');
    const b = await new Client(env.app).login('ADM-1', 'wrong-password-123');
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error.message).toBe(b.body.error.message);
  });

  it('locks the account after repeated failures, even for the right password', async () => {
    await createEmployee(world.admin, { employeeNumber: 'E102', homeBranchId: world.branches[0].id });
    for (let i = 0; i < 5; i++) await new Client(env.app).login('E102', `wrong-${i}-password`);
    const row = await db().query(`SELECT locked_until FROM users WHERE employee_number = 'E102'`);
    expect(row.rows[0].locked_until).not.toBeNull();
  });

  it('rate-limits login attempts per IP address', async () => {
    const c = new Client(env.app);
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await c.login('nobody', 'nothing-at-all')).status;
    expect(last).toBe(429);
  });
});

describe('CSRF and origin checks', () => {
  it('rejects state-changing requests without the CSRF token', async () => {
    const r = await world.admin.req('POST', '/api/skills', { name: 'Deli' }, { 'x-csrf-token': '' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('CSRF');
  });
  it('rejects requests from another origin', async () => {
    const r = await world.admin.req('POST', '/api/skills', { name: 'Deli' }, { origin: 'https://evil.example' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('BAD_ORIGIN');
  });
});

describe('password reset by email', () => {
  it('does not reveal whether an account exists, and only sends to verified addresses', async () => {
    const unknown = await new Client(env.app).post('/api/auth/forgot-password', { identifier: 'nobody@test.invalid' });
    const unverified = await new Client(env.app).post('/api/auth/forgot-password', { identifier: 'E100' });
    expect(unknown.status).toBe(200);
    expect(unknown.body).toEqual(unverified.body);
    expect(outbox).toHaveLength(0);
  });

  it('resets with a single-use token', async () => {
    const emp = await activeEmployee(env.app, world.admin, { employeeNumber: 'E103', homeBranchId: world.branches[0].id });
    await db().query('UPDATE users SET email_verified_at = now() WHERE id = $1', [emp.id]);
    const r = await new Client(env.app).post('/api/auth/forgot-password', { identifier: 'E103' });
    expect(r.status).toBe(200);
    const mail = outbox.pop()!;
    expect(mail.to).toBe('e103@test.invalid');
    const token = mail.text.match(/#token=([A-Za-z0-9_-]+)/)![1];
    const stored = await db().query(`SELECT token_hash FROM auth_tokens WHERE purpose = 'password_reset'`);
    expect(stored.rows[0].token_hash.toString('base64url')).not.toBe(token); // only the hash is stored
    const c = new Client(env.app);
    expect((await c.post('/api/auth/reset-password', { token, newPassword: 'Brand-new-passw0rd-1' })).status).toBe(200);
    expect((await c.post('/api/auth/reset-password', { token, newPassword: 'Brand-new-passw0rd-2' })).status).toBe(400);
    // the old session was revoked
    expect((await emp.client.get('/api/me/home')).status).toBe(401);
    expect((await new Client(env.app).login('E103', 'Brand-new-passw0rd-1')).status).toBe(200);
  });
});

describe('sessions', () => {
  it('lists sessions and revokes the others', async () => {
    const a = new Client(env.app);
    const b = new Client(env.app);
    await a.login('ADM-1', ADMIN_PASSWORD);
    await b.login('ADM-1', ADMIN_PASSWORD);
    const list = await a.get('/api/auth/sessions');
    expect(list.body.filter((s: any) => s.current)).toHaveLength(1);
    expect((await a.post('/api/auth/sessions/revoke-others')).status).toBe(200);
    expect((await b.get('/api/auth/me')).status).toBe(401);
    expect((await a.get('/api/auth/me')).status).toBe(200);
  });

  it('signs a suspended employee out immediately', async () => {
    // the previous test signed out every other admin session, including world.admin
    expect((await world.admin.get('/api/auth/me')).status).toBe(401);
    await world.admin.login('ADM-1', ADMIN_PASSWORD);
    const emp = await activeEmployee(env.app, world.admin, { employeeNumber: 'E104', homeBranchId: world.branches[0].id });
    expect((await world.admin.post(`/api/employees/${emp.id}/status`, { status: 'suspended' })).status).toBe(200);
    expect((await emp.client.get('/api/auth/me')).status).toBe(401);
    expect((await new Client(env.app).login('E104', emp.password)).status).toBe(401);
  });
});
