import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activeEmployee, createEmployee, db, futureWeek, setupWorld, startApp, submitWeek, type World } from './harness.js';

let env: Awaited<ReturnType<typeof startApp>>;
let world: World;
let A: string;
let B: string;
let managerA: Awaited<ReturnType<typeof activeEmployee>>;
let managerB: Awaited<ReturnType<typeof activeEmployee>>;
let empA: Awaited<ReturnType<typeof activeEmployee>>;
let empB: Awaited<ReturnType<typeof activeEmployee>>;

beforeAll(async () => {
  env = await startApp('authz');
  world = await setupWorld(env.app, 2, 1);
  [A, B] = world.branches.map((b) => b.id);
  managerA = await activeEmployee(env.app, world.admin, { employeeNumber: 'M-A', homeBranchId: A, accountType: 'branch_manager', managerBranchIds: [A], schedulable: false });
  managerB = await activeEmployee(env.app, world.admin, { employeeNumber: 'M-B', homeBranchId: B, accountType: 'branch_manager', managerBranchIds: [B], schedulable: false });
  empA = await activeEmployee(env.app, world.admin, { employeeNumber: 'EA1', homeBranchId: A });
  empB = await activeEmployee(env.app, world.admin, { employeeNumber: 'EB1', homeBranchId: B });
});
afterAll(async () => env.stop());

describe('branch isolation for managers', () => {
  const week = futureWeek(2);

  it('lets a manager read their own branch', async () => {
    expect((await managerA.client.get(`/api/branches/${A}/weeks/${week}`)).status).toBe(200);
  });

  it('refuses another branch schedule, dashboard, availability and requirements', async () => {
    expect((await managerA.client.get(`/api/branches/${B}/weeks/${week}`)).status).toBe(403);
    expect((await managerA.client.get(`/api/dashboard?branchId=${B}`)).status).toBe(403);
    expect((await managerA.client.get(`/api/availability/overview?branchId=${B}&from=${week}&to=${week}`)).status).toBe(403);
    expect((await managerA.client.get(`/api/branches/${B}/requirements`)).status).toBe(403);
  });

  it('hides employees of other branches (same answer as a missing id)', async () => {
    const other = await managerA.client.get(`/api/employees/${empB.id}`);
    const missing = await managerA.client.get('/api/employees/00000000-0000-4000-8000-000000000000');
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    const list = await managerA.client.get('/api/employees');
    expect(list.body.map((e: any) => e.id)).not.toContain(empB.id);
    expect((await managerA.client.get(`/api/employees?branchId=${B}`)).status).toBe(403);
  });

  it('cannot create employees in, or assign employees to, another branch', async () => {
    const r = await managerA.client.post('/api/employees', { employeeNumber: 'X9', firstName: 'X', lastName: 'Y', homeBranchId: B });
    expect(r.status).toBe(403);
    await submitWeek(empB.client, week);
    const a = await managerA.client.post(`/api/branches/${A}/weeks/${week}/assignments`, { userId: empB.id, date: week, slot: 1 });
    expect(a.status).toBe(422);
    expect(a.body.error.details.violations.map((v: any) => v.code)).toContain('NOT_ELIGIBLE_BRANCH');
  });

  it('cannot escalate privileges', async () => {
    const r = await managerA.client.post('/api/employees', { employeeNumber: 'X10', firstName: 'X', lastName: 'Y', homeBranchId: A, accountType: 'branch_manager', managerBranchIds: [A] });
    expect(r.status).toBe(403);
    expect((await managerA.client.put(`/api/employees/${empA.id}/branches`, { memberships: [{ branchId: B, role: 'manager' }] })).status).toBe(403);
    // a manager cannot suspend the administrator or another manager
    const adminId = (await world.admin.get('/api/auth/me')).body.user.id;
    expect((await managerA.client.post(`/api/employees/${adminId}/status`, { status: 'suspended' })).status).toBe(404);
    expect((await managerA.client.put('/api/policy', {})).status).toBe(403);
    expect((await managerA.client.get('/api/audit')).status).toBe(403);
  });

  it('does not let a manager edit an assignment of another branch by id', async () => {
    await submitWeek(empA.client, week);
    const created = await managerA.client.post(`/api/branches/${A}/weeks/${week}/assignments`, { userId: empA.id, date: week, slot: 1 });
    expect(created.status).toBe(200);
    expect((await managerB.client.del(`/api/assignments/${created.body.id}`)).status).toBe(404);
    expect((await managerB.client.patch(`/api/assignments/${created.body.id}`, { slot: 2 })).status).toBe(404);
  });
});

describe('employees', () => {
  it('cannot use manager endpoints', async () => {
    expect((await empA.client.get('/api/employees')).status).toBe(403);
    expect((await empA.client.get(`/api/branches/${A}/weeks/${futureWeek(2)}`)).status).toBe(403);
    expect((await empA.client.post('/api/announcements', { title: 't', body: 'b', branchIds: [A] })).status).toBe(403);
  });

  it('cannot read another employee photo or profile', async () => {
    expect((await empA.client.get(`/api/users/${empB.id}/photo`)).status).toBe(404);
    expect((await empA.client.get(`/api/employees/${empB.id}`)).status).toBe(403);
  });

  it('cannot change their own restricted fields', async () => {
    const r = await empA.client.patch('/api/me/profile', { firstName: 'Changed' });
    expect(r.status).toBe(403); // name edits are off by default
    const ok = await empA.client.patch('/api/me/profile', { phone: '+31 6 0000 0000', addressCity: 'Teststad' });
    expect(ok.status).toBe(200);
  });

  it('only sees announcements for their branches', async () => {
    const post = await managerB.client.post('/api/announcements', { title: 'Branch B only', body: 'Synthetic test text', branchIds: [B] });
    expect(post.status).toBe(200);
    const a = await empA.client.get('/api/announcements');
    const b = await empB.client.get('/api/announcements');
    expect(a.body.map((x: any) => x.title)).not.toContain('Branch B only');
    expect(b.body.map((x: any) => x.title)).toContain('Branch B only');
  });
});

describe('personal data minimisation', () => {
  it('hides residential addresses from managers, shows them to admins', async () => {
    const m = await managerA.client.get(`/api/employees/${empA.id}`);
    expect(m.body.address).toBeNull();
    expect(m.body.phone).toBe('+31 6 0000 0000');
    const adm = await world.admin.get(`/api/employees/${empA.id}`);
    expect(adm.body.address.city).toBe('Teststad');
  });
});

describe('injection and XSS payloads', () => {
  it('treats SQL in search parameters as plain text', async () => {
    const r = await world.admin.get(`/api/employees?q=${encodeURIComponent("x' OR 1=1; DROP TABLE users; --")}`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
    const n = await db().query('SELECT count(*)::int AS n FROM users');
    expect(n.rows[0].n).toBeGreaterThan(0);
  });

  it('stores markup as text and returns JSON only', async () => {
    const created = await createEmployee(world.admin, { employeeNumber: 'XSS1', homeBranchId: A });
    await world.admin.patch(`/api/employees/${created.id}`, { firstName: '<img src=x onerror=alert(1)>' });
    const res = await env.app.inject({ method: 'GET', url: `/api/employees/${created.id}`, headers: { cookie: world.admin.cookie } });
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json().firstName).toBe('<img src=x onerror=alert(1)>');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
  });

  it('rejects malformed ids without leaking database errors', async () => {
    const r = await world.admin.get("/api/employees/1'%20OR%20'1'='1");
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).not.toMatch(/syntax|postgres|pg_/i);
  });
});

describe('file uploads', () => {
  function multipart(filename: string, type: string, content: Buffer) {
    const boundary = '----fctest';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return { body, contentType: `multipart/form-data; boundary=${boundary}` };
  }

  it('rejects files that are not images even with an image extension', async () => {
    const { body, contentType } = multipart('photo.png', 'image/png', Buffer.from('<?php echo "hi"; ?>'));
    const res = await env.app.inject({ method: 'PUT', url: '/api/me/photo', payload: body, headers: { 'content-type': contentType, cookie: empA.client.cookie, 'x-csrf-token': empA.client.csrf, origin: 'http://localhost:3000' } });
    expect(res.statusCode).toBe(415);
  });

  it('accepts a real image and re-encodes it to WebP', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: { r: 237, g: 127, b: 110 } } }).png().toBuffer();
    const { body, contentType } = multipart('me.png', 'image/png', png);
    const res = await env.app.inject({ method: 'PUT', url: '/api/me/photo', payload: body, headers: { 'content-type': contentType, cookie: empA.client.cookie, 'x-csrf-token': empA.client.csrf, origin: 'http://localhost:3000' } });
    expect(res.statusCode).toBe(200);
    const photo = await env.app.inject({ method: 'GET', url: `/api/users/${empA.id}/photo`, headers: { cookie: empA.client.cookie } });
    expect(photo.headers['content-type']).toBe('image/webp');
    const meta = await sharp(photo.rawPayload).metadata();
    expect([meta.width, meta.height]).toEqual([256, 256]);
  });
});
