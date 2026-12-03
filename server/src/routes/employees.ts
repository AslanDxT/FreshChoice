import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { z } from 'zod';
import { assertCanManageEmployee, requireAdmin, requireManager, requireUser, type Principal } from '../auth/principal.js';
import { db, many, one, tx, type Db } from '../db/pool.js';
import { audit, securityEvent } from '../lib/audit.js';
import { randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { emit } from '../lib/events.js';
import type { Services } from '../services/context.js';
import { createUserRecord, issueTemporaryPassword } from '../services/users.js';

const uuid = z.string().uuid();
const IdParam = z.object({ id: uuid });
const name = z.string().trim().min(1).max(80);
const optText = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === '' ? null : v));
const email = z.string().trim().toLowerCase().email().max(254);

const SkillAssign = z.object({ skillId: uuid, isPrimary: z.boolean().default(false), validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null) });

async function isPrivileged(client: Db, userId: string): Promise<boolean> {
  const r = await one(client, `SELECT 1 FROM user_roles WHERE user_id = $1 AND role_code IN ('system_admin', 'branch_manager')`, [userId]);
  return Boolean(r);
}

/** Managers may only act on regular employees; managers and admins are managed by admins. */
async function assertCanAdministerAccount(client: Db, p: Principal, targetId: string) {
  await assertCanManageEmployee(client, p, targetId, 'employees');
  if (targetId === p.id) throw forbidden('You cannot change your own account here.');
  if (!p.isAdmin && (await isPrivileged(client, targetId))) throw forbidden('Only a system administrator can change manager or administrator accounts.');
}

async function setSkills(client: Db, userId: string, skills: z.infer<typeof SkillAssign>[], actorId: string) {
  const ids = skills.map((s) => s.skillId);
  if (new Set(ids).size !== ids.length) throw badRequest('Each skill can only be listed once.');
  if (skills.filter((s) => s.isPrimary).length > 1) throw badRequest('Choose at most one primary skill.');
  const known = await many(client, 'SELECT id FROM skills WHERE id = ANY($1::uuid[]) AND is_active', [ids]);
  if (known.length !== ids.length) throw badRequest('One of the skills does not exist or is inactive.');
  await client.query(
    `UPDATE employee_skills SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND NOT (skill_id = ANY($2::uuid[]))`,
    [userId, ids],
  );
  for (const s of skills) {
    await client.query(
      `INSERT INTO employee_skills (user_id, skill_id, is_primary, valid_until, assigned_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, skill_id) DO UPDATE SET is_primary = $3, valid_until = $4, revoked_at = NULL, assigned_by = $5, assigned_at = now()`,
      [userId, s.skillId, s.isPrimary, s.validUntil, actorId],
    );
  }
}

async function employeeDetail(client: Db, p: Principal, id: string) {
  const u = await one(
    client,
    `SELECT u.id, u.employee_number, u.first_name, u.last_name, u.email, u.email_verified_at, u.status, u.must_change_password,
            u.temp_password_expires_at, u.last_login_at, u.created_at, u.is_anonymized,
            p.phone, p.address_street, p.address_postal_code, p.address_city, p.home_branch_id, p.contract_weekly_minutes,
            p.working_time_profile_id, (ph.user_id IS NOT NULL) AS has_photo
       FROM users u LEFT JOIN employee_profiles p ON p.user_id = u.id LEFT JOIN profile_photos ph ON ph.user_id = u.id
      WHERE u.id = $1`,
    [id],
  );
  if (!u) throw notFound('Employee');
  const roles = await many(client, 'SELECT role_code FROM user_roles WHERE user_id = $1', [id]);
  const memberships = await many(
    client,
    `SELECT m.branch_id, b.name, m.membership_role, m.is_active, m.can_edit_requirements, m.can_manage_employees
       FROM branch_memberships m JOIN branches b ON b.id = m.branch_id WHERE m.user_id = $1 ORDER BY b.name`,
    [id],
  );
  const skills = await many(
    client,
    `SELECT es.skill_id, s.name, s.kind, s.color_index, es.is_primary, es.valid_until FROM employee_skills es JOIN skills s ON s.id = es.skill_id
      WHERE es.user_id = $1 AND es.revoked_at IS NULL ORDER BY es.is_primary DESC, s.name`,
    [id],
  );
  const prefBranches = await many(client, 'SELECT branch_id, rank FROM employee_preferred_branches WHERE user_id = $1 ORDER BY rank', [id]);
  const prefShifts = await many(client, 'SELECT shift_slot, preference FROM employee_shift_preferences WHERE user_id = $1', [id]);
  const self = p.id === id;
  // Residential address: the employee and administrators only (data minimisation).
  const showAddress = self || p.isAdmin;
  return {
    id: u.id,
    employeeNumber: u.employee_number,
    firstName: u.first_name,
    lastName: u.last_name,
    email: u.email,
    emailVerified: Boolean(u.email_verified_at),
    phone: u.phone,
    address: showAddress ? { street: u.address_street, postalCode: u.address_postal_code, city: u.address_city } : null,
    status: u.status,
    isAnonymized: u.is_anonymized,
    pendingFirstLogin: u.must_change_password,
    tempPasswordExpiresAt: u.must_change_password ? u.temp_password_expires_at : null,
    lastLoginAt: u.last_login_at,
    createdAt: u.created_at,
    homeBranchId: u.home_branch_id,
    contractWeeklyMinutes: u.contract_weekly_minutes,
    workingTimeProfileId: u.working_time_profile_id,
    hasPhoto: u.has_photo,
    roles: roles.map((r) => r.role_code),
    memberships: memberships.map((m) => ({
      branchId: m.branch_id,
      branchName: m.name,
      role: m.membership_role,
      isActive: m.is_active,
      canEditRequirements: m.can_edit_requirements,
      canManageEmployees: m.can_manage_employees,
    })),
    skills: skills.map((s) => ({ skillId: s.skill_id, name: s.name, kind: s.kind, colorIndex: s.color_index, isPrimary: s.is_primary, validUntil: s.valid_until })),
    preferredBranches: prefBranches.map((b) => ({ branchId: b.branch_id, rank: b.rank })),
    shiftPreferences: prefShifts.map((s) => ({ slot: s.shift_slot, preference: s.preference })),
  };
}

const MAGIC = [
  { mime: 'image/jpeg', test: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', test: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', test: (b: Buffer) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP' },
];

export async function employeeRoutes(app: FastifyInstance, s: Services) {
  // ------------------------------------------------------- manager directory
  app.get('/api/employees', async (req) => {
    const p = requireManager(req);
    const q = z
      .object({
        branchId: uuid.optional(),
        q: z.string().trim().max(80).optional(),
        skillId: uuid.optional(),
        status: z.enum(['active', 'suspended', 'deactivated', 'all']).default('all'),
      })
      .parse(req.query);
    if (q.branchId && !p.canManageBranch(q.branchId)) throw forbidden('You do not manage this branch.');
    const scope = q.branchId ? [q.branchId] : p.isAdmin ? null : p.managerBranchIds();
    const rows = await many(
      db(),
      `SELECT u.id, u.employee_number, u.first_name, u.last_name, u.email, u.status, u.must_change_password, u.last_login_at,
              p.phone, p.home_branch_id, p.contract_weekly_minutes, (ph.user_id IS NOT NULL) AS has_photo,
              (SELECT coalesce(json_agg(json_build_object('branchId', m.branch_id, 'branchName', b.name, 'role', m.membership_role) ORDER BY b.name), '[]')
                 FROM branch_memberships m JOIN branches b ON b.id = m.branch_id WHERE m.user_id = u.id AND m.is_active) AS memberships,
              (SELECT coalesce(json_agg(json_build_object('skillId', es.skill_id, 'name', sk.name, 'colorIndex', sk.color_index, 'isPrimary', es.is_primary) ORDER BY es.is_primary DESC, sk.name), '[]')
                 FROM employee_skills es JOIN skills sk ON sk.id = es.skill_id WHERE es.user_id = u.id AND es.revoked_at IS NULL) AS skills,
              (SELECT array_agg(role_code) FROM user_roles r WHERE r.user_id = u.id) AS roles
         FROM users u
         LEFT JOIN employee_profiles p ON p.user_id = u.id
         LEFT JOIN profile_photos ph ON ph.user_id = u.id
        WHERE ($1::uuid[] IS NULL OR EXISTS (SELECT 1 FROM branch_memberships m WHERE m.user_id = u.id AND m.branch_id = ANY($1::uuid[]) AND m.is_active))
          AND ($2::text IS NULL OR u.first_name || ' ' || u.last_name ILIKE '%' || $2 || '%' OR u.employee_number ILIKE $2 || '%')
          AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM employee_skills es WHERE es.user_id = u.id AND es.skill_id = $3 AND es.revoked_at IS NULL))
          AND ($4 = 'all' OR u.status = $4)
        ORDER BY u.last_name, u.first_name
        LIMIT 1000`,
      [scope, q.q ? q.q.replace(/[%_\\]/g, (m) => `\\${m}`) : null, q.skillId ?? null, q.status],
    );
    return rows.map((r) => ({
      id: r.id,
      employeeNumber: r.employee_number,
      firstName: r.first_name,
      lastName: r.last_name,
      email: r.email,
      phone: r.phone,
      status: r.status,
      pendingFirstLogin: r.must_change_password,
      lastLoginAt: r.last_login_at,
      homeBranchId: r.home_branch_id,
      contractWeeklyMinutes: r.contract_weekly_minutes,
      hasPhoto: r.has_photo,
      memberships: r.memberships,
      skills: r.skills,
      roles: r.roles ?? [],
    }));
  });

  app.get('/api/employees/:id', async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    await assertCanManageEmployee(db(), p, id);
    return employeeDetail(db(), p, id);
  });

  const CreateBody = z.object({
    employeeNumber: z.string().trim().regex(/^[A-Za-z0-9._-]{1,32}$/, 'Use letters, numbers, dot, dash or underscore (max 32).'),
    firstName: name,
    lastName: name,
    email: email.nullable().optional().or(z.literal('').transform(() => null)),
    phone: optText(32),
    homeBranchId: uuid,
    extraBranchIds: z.array(uuid).max(20).default([]),
    skills: z.array(SkillAssign).max(30).default([]),
    contractWeeklyMinutes: z.number().int().min(0).max(4800).nullable().optional(),
    workingTimeProfileId: uuid.nullable().optional(),
    accountType: z.enum(['employee', 'branch_manager']).default('employee'),
    managerBranchIds: z.array(uuid).max(20).default([]),
    schedulable: z.boolean().default(true),
  });

  app.post('/api/employees', async (req) => {
    const p = requireManager(req);
    const b = CreateBody.parse(req.body);
    if (!p.canManageBranch(b.homeBranchId, 'employees')) throw forbidden('You cannot create employees for this branch.');
    if (!p.isAdmin && (b.extraBranchIds.length || b.accountType !== 'employee' || b.managerBranchIds.length)) {
      throw forbidden('Only a system administrator can grant other branches or manager access.');
    }
    if (b.accountType === 'branch_manager' && !b.managerBranchIds.length) throw badRequest('Choose at least one branch this manager manages.');
    const result = await tx(async (c) => {
      const branches = await many(c, 'SELECT id FROM branches WHERE id = ANY($1::uuid[]) AND is_active', [[b.homeBranchId, ...b.extraBranchIds, ...b.managerBranchIds]]);
      if (branches.length !== new Set([b.homeBranchId, ...b.extraBranchIds, ...b.managerBranchIds]).size) throw badRequest('One of the branches does not exist or is inactive.');
      const roles: ('employee' | 'branch_manager')[] = [];
      if (b.accountType === 'employee' || b.schedulable) roles.push('employee');
      if (b.accountType === 'branch_manager') roles.push('branch_manager');
      const created = await createUserRecord(c, {
        employeeNumber: b.employeeNumber,
        firstName: b.firstName,
        lastName: b.lastName,
        email: b.email ?? null,
        phone: b.phone ?? null,
        roles,
        homeBranchId: b.homeBranchId,
        createdBy: p.id,
      });
      if (roles.includes('employee')) {
        for (const br of new Set([b.homeBranchId, ...b.extraBranchIds])) {
          await c.query(`INSERT INTO branch_memberships (user_id, branch_id, membership_role, created_by) VALUES ($1, $2, 'employee', $3)`, [created.id, br, p.id]);
        }
      }
      for (const br of new Set(b.managerBranchIds)) {
        await c.query(`INSERT INTO branch_memberships (user_id, branch_id, membership_role, created_by) VALUES ($1, $2, 'manager', $3)`, [created.id, br, p.id]);
      }
      await setSkills(c, created.id, b.skills, p.id);
      await c.query('UPDATE employee_profiles SET contract_weekly_minutes = $2, working_time_profile_id = $3 WHERE user_id = $1', [
        created.id,
        b.contractWeeklyMinutes ?? null,
        b.workingTimeProfileId ?? null,
      ]);
      await audit(c, {
        actorId: p.id,
        action: 'employee.created',
        entityType: 'user',
        entityId: created.id,
        branchId: b.homeBranchId,
        ip: req.ip,
        details: { employeeNumber: b.employeeNumber, accountType: b.accountType },
      });
      await emit(c, { t: 'employees', b: b.homeBranchId });
      return created;
    });
    // The temporary password is returned exactly once and is never logged or stored in plaintext.
    return { id: result.id, temporaryPassword: result.temporaryPassword, expiresAt: result.expiresAt };
  });

  const UpdateBody = z.object({
    firstName: name.optional(),
    lastName: name.optional(),
    email: email.nullable().optional().or(z.literal('').transform(() => null)),
    phone: optText(32),
    homeBranchId: uuid.optional(),
    contractWeeklyMinutes: z.number().int().min(0).max(4800).nullable().optional(),
    workingTimeProfileId: uuid.nullable().optional(),
  });

  app.patch('/api/employees/:id', async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    const b = UpdateBody.parse(req.body);
    await tx(async (c) => {
      await assertCanAdministerAccount(c, p, id);
      if (b.homeBranchId && !p.canManageBranch(b.homeBranchId, 'employees')) throw forbidden();
      if (b.email !== undefined && b.email) {
        const dup = await one(c, 'SELECT 1 FROM users WHERE lower(email) = lower($1) AND id <> $2', [b.email, id]);
        if (dup) throw conflict('This email address is already in use.', 'EMAIL_TAKEN');
      }
      await c.query(
        `UPDATE users SET first_name = coalesce($2, first_name), last_name = coalesce($3, last_name),
                email = CASE WHEN $4 THEN $5 ELSE email END,
                email_verified_at = CASE WHEN $4 AND lower(coalesce($5, '')) <> lower(coalesce(email, '')) THEN NULL ELSE email_verified_at END,
                updated_at = now()
          WHERE id = $1`,
        [id, b.firstName ?? null, b.lastName ?? null, b.email !== undefined, b.email ?? null],
      );
      await c.query(
        `UPDATE employee_profiles SET phone = CASE WHEN $2 THEN $3 ELSE phone END, home_branch_id = coalesce($4, home_branch_id),
                contract_weekly_minutes = CASE WHEN $5 THEN $6 ELSE contract_weekly_minutes END,
                working_time_profile_id = CASE WHEN $7 THEN $8 ELSE working_time_profile_id END, updated_at = now()
          WHERE user_id = $1`,
        [id, b.phone !== undefined, b.phone ?? null, b.homeBranchId ?? null, b.contractWeeklyMinutes !== undefined, b.contractWeeklyMinutes ?? null, b.workingTimeProfileId !== undefined, b.workingTimeProfileId ?? null],
      );
      await audit(c, { actorId: p.id, action: 'employee.updated', entityType: 'user', entityId: id, ip: req.ip, details: { fields: Object.keys(b) } });
      await emit(c, { t: 'employees', u: [id] });
    });
    return employeeDetail(db(), p, id);
  });

  app.put('/api/employees/:id/skills', async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    const b = z.object({ skills: z.array(SkillAssign).max(30) }).parse(req.body);
    await tx(async (c) => {
      await assertCanManageEmployee(c, p, id, 'employees');
      if (!p.isAdmin && id === p.id) throw forbidden('You cannot change your own skills.');
      await setSkills(c, id, b.skills, p.id);
      await audit(c, { actorId: p.id, action: 'employee.skills_updated', entityType: 'user', entityId: id, ip: req.ip, details: { skills: b.skills.map((x) => x.skillId) } });
      await emit(c, { t: 'employees', u: [id] });
    });
    return { ok: true };
  });

  app.put('/api/employees/:id/branches', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    const b = z
      .object({
        memberships: z
          .array(z.object({ branchId: uuid, role: z.enum(['employee', 'manager']), canEditRequirements: z.boolean().default(true), canManageEmployees: z.boolean().default(true) }))
          .max(40),
      })
      .parse(req.body);
    await tx(async (c) => {
      const exists = await one(c, 'SELECT 1 FROM users WHERE id = $1', [id]);
      if (!exists) throw notFound('Employee');
      await c.query('UPDATE branch_memberships SET is_active = false, updated_at = now() WHERE user_id = $1', [id]);
      for (const m of b.memberships) {
        await c.query(
          `INSERT INTO branch_memberships (user_id, branch_id, membership_role, can_edit_requirements, can_manage_employees, created_by)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (user_id, branch_id, membership_role)
           DO UPDATE SET is_active = true, can_edit_requirements = $4, can_manage_employees = $5, updated_at = now()`,
          [id, m.branchId, m.role, m.canEditRequirements, m.canManageEmployees, p.id],
        );
      }
      const hasManager = b.memberships.some((m) => m.role === 'manager');
      const hasEmployee = b.memberships.some((m) => m.role === 'employee');
      if (hasManager) await c.query(`INSERT INTO user_roles (user_id, role_code, granted_by) VALUES ($1, 'branch_manager', $2) ON CONFLICT DO NOTHING`, [id, p.id]);
      else await c.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_code = 'branch_manager'`, [id]);
      if (hasEmployee) await c.query(`INSERT INTO user_roles (user_id, role_code, granted_by) VALUES ($1, 'employee', $2) ON CONFLICT DO NOTHING`, [id, p.id]);
      // Preferred branches must stay within eligible branches.
      await c.query(
        `DELETE FROM employee_preferred_branches WHERE user_id = $1 AND NOT (branch_id = ANY($2::uuid[]))`,
        [id, b.memberships.filter((m) => m.role === 'employee').map((m) => m.branchId)],
      );
      await audit(c, { actorId: p.id, action: 'employee.branches_updated', entityType: 'user', entityId: id, ip: req.ip, details: b });
      await emit(c, { t: 'employees', u: [id] });
    });
    return { ok: true };
  });

  app.post('/api/employees/:id/status', async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    const b = z.object({ status: z.enum(['active', 'suspended', 'deactivated']), reason: z.string().trim().max(300).optional() }).parse(req.body);
    await tx(async (c) => {
      await assertCanAdministerAccount(c, p, id);
      const u = await one(c, 'SELECT status, is_anonymized FROM users WHERE id = $1 FOR UPDATE', [id]);
      if (u.is_anonymized) throw conflict('This account has been anonymised and cannot be reactivated.');
      if (u.status === b.status) return;
      await c.query('UPDATE users SET status = $2, updated_at = now() WHERE id = $1', [id, b.status]);
      await c.query('INSERT INTO account_status_history (user_id, old_status, new_status, reason, changed_by) VALUES ($1, $2, $3, $4, $5)', [id, u.status, b.status, b.reason ?? null, p.id]);
      if (b.status !== 'active') {
        await c.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'account_${b.status}' WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
      }
      await audit(c, { actorId: p.id, action: 'employee.status_changed', entityType: 'user', entityId: id, ip: req.ip, details: { from: u.status, to: b.status } });
      await securityEvent(c, { userId: id, type: `account_${b.status}`, ip: req.ip, details: { by: p.id } });
      await emit(c, { t: 'employees', u: [id] });
    });
    return { ok: true };
  });

  app.post('/api/employees/:id/temporary-password', { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    const r = await tx(async (c) => {
      await assertCanAdministerAccount(c, p, id);
      const u = await one(c, 'SELECT status FROM users WHERE id = $1', [id]);
      if (u.status !== 'active') throw conflict('Reactivate the account before issuing a temporary password.');
      const issued = await issueTemporaryPassword(c, id, p.id);
      await audit(c, { actorId: p.id, action: 'employee.temporary_password_issued', entityType: 'user', entityId: id, ip: req.ip });
      await securityEvent(c, { userId: id, type: 'temporary_password_issued', ip: req.ip, details: { by: p.id } });
      return issued;
    });
    return r;
  });

  app.post('/api/employees/:id/revoke-sessions', async (req) => {
    const p = requireManager(req);
    const { id } = IdParam.parse(req.params);
    await tx(async (c) => {
      await assertCanAdministerAccount(c, p, id);
      await c.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'revoked_by_manager' WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
      await audit(c, { actorId: p.id, action: 'employee.sessions_revoked', entityType: 'user', entityId: id, ip: req.ip });
      await securityEvent(c, { userId: id, type: 'sessions_revoked_by_manager', ip: req.ip });
    });
    return { ok: true };
  });

  // GDPR erasure for a former employee: clears personal data, keeps anonymous schedule history.
  app.post('/api/employees/:id/anonymize', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    const b = z.object({ confirmEmployeeNumber: z.string() }).parse(req.body);
    await tx(async (c) => {
      const u = await one(c, 'SELECT employee_number, status, is_anonymized FROM users WHERE id = $1 FOR UPDATE', [id]);
      if (!u) throw notFound('Employee');
      if (id === p.id) throw forbidden();
      if (u.status !== 'deactivated') throw conflict('Deactivate the account before anonymising it.');
      if (u.is_anonymized) throw conflict('This account is already anonymised.');
      if (b.confirmEmployeeNumber.toLowerCase() !== u.employee_number.toLowerCase()) throw badRequest('The confirmation does not match the employee number.');
      const placeholder = `anon-${id.slice(0, 8)}`;
      await c.query(
        `UPDATE users SET employee_number = $2, first_name = 'Former', last_name = 'employee', email = NULL, email_verified_at = NULL,
                password_hash = NULL, is_anonymized = true, updated_at = now() WHERE id = $1`,
        [id, placeholder],
      );
      await c.query(`UPDATE employee_profiles SET phone = NULL, address_street = NULL, address_postal_code = NULL, address_city = NULL WHERE user_id = $1`, [id]);
      await c.query('DELETE FROM profile_photos WHERE user_id = $1', [id]);
      await c.query('DELETE FROM employee_preferred_branches WHERE user_id = $1', [id]);
      await c.query('DELETE FROM employee_shift_preferences WHERE user_id = $1', [id]);
      await c.query('DELETE FROM auth_tokens WHERE user_id = $1', [id]);
      await c.query('UPDATE availability_entries SET note = NULL WHERE user_id = $1', [id]);
      await c.query('UPDATE sickness_reports SET note = NULL WHERE user_id = $1', [id]);
      await c.query('UPDATE security_events SET ip = NULL, user_agent = NULL WHERE user_id = $1', [id]);
      await c.query('UPDATE auth_sessions SET ip = NULL, user_agent = NULL WHERE user_id = $1', [id]);
      await audit(c, { actorId: p.id, action: 'employee.anonymized', entityType: 'user', entityId: id, ip: req.ip });
    });
    return { ok: true };
  });

  // ------------------------------------------------------------- self-service
  app.get('/api/me/profile', async (req) => {
    const p = requireUser(req);
    const d = await employeeDetail(db(), p, p.id);
    const profile = d.workingTimeProfileId ? await one(db(), 'SELECT name FROM working_time_profiles WHERE id = $1', [d.workingTimeProfileId]) : null;
    return { ...d, workingTimeProfileName: profile?.name ?? null };
  });

  app.patch('/api/me/profile', async (req) => {
    const p = requireUser(req);
    const b = z
      .object({
        firstName: name.optional(),
        lastName: name.optional(),
        phone: optText(32),
        addressStreet: optText(160),
        addressPostalCode: optText(16),
        addressCity: optText(80),
      })
      .parse(req.body);
    await tx(async (c) => {
      if (b.firstName || b.lastName) {
        const st = await one(c, 'SELECT allow_employee_name_edit FROM system_settings');
        if (!st.allow_employee_name_edit && !p.isAdmin) throw forbidden('Name changes are made by your manager.');
        await c.query('UPDATE users SET first_name = coalesce($2, first_name), last_name = coalesce($3, last_name), updated_at = now() WHERE id = $1', [p.id, b.firstName ?? null, b.lastName ?? null]);
      }
      await c.query(
        `UPDATE employee_profiles SET
            phone = CASE WHEN $2 THEN $3 ELSE phone END,
            address_street = CASE WHEN $4 THEN $5 ELSE address_street END,
            address_postal_code = CASE WHEN $6 THEN $7 ELSE address_postal_code END,
            address_city = CASE WHEN $8 THEN $9 ELSE address_city END,
            updated_at = now()
          WHERE user_id = $1`,
        [p.id, b.phone !== undefined, b.phone ?? null, b.addressStreet !== undefined, b.addressStreet ?? null, b.addressPostalCode !== undefined, b.addressPostalCode ?? null, b.addressCity !== undefined, b.addressCity ?? null],
      );
      await audit(c, { actorId: p.id, action: 'profile.updated', entityType: 'user', entityId: p.id, ip: req.ip, details: { fields: Object.keys(b) } });
    });
    return { ok: true };
  });

  app.post('/api/me/email', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req) => {
    const p = requireUser(req);
    const b = z.object({ email: email, currentPassword: z.string().min(1).max(256) }).parse(req.body);
    const row = await one(db(), 'SELECT password_hash FROM users WHERE id = $1', [p.id]);
    if (!(await verifyPassword(row.password_hash, b.currentPassword))) throw new AppError(400, 'WRONG_PASSWORD', 'Your current password is not correct.');
    const token = randomToken(32);
    await tx(async (c) => {
      const dup = await one(c, 'SELECT 1 FROM users WHERE lower(email) = lower($1) AND id <> $2', [b.email, p.id]);
      if (dup) throw conflict('This email address is already in use.', 'EMAIL_TAKEN');
      await c.query('UPDATE users SET email = $2, email_verified_at = NULL, updated_at = now() WHERE id = $1', [p.id, b.email]);
      await c.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND purpose = 'email_verification' AND used_at IS NULL`, [p.id]);
      if (s.mailer.enabled) {
        await c.query(
          `INSERT INTO auth_tokens (user_id, purpose, token_hash, email, expires_at, requested_ip) VALUES ($1, 'email_verification', $2, $3, now() + interval '24 hours', $4)`,
          [p.id, sha256(token), b.email, req.ip],
        );
      }
      await securityEvent(c, { userId: p.id, type: 'email_changed', ip: req.ip });
    });
    if (s.mailer.enabled) {
      await s.mailer
        .send(b.email, 'Confirm your email address for Fresh Choice', `Open this link within 24 hours to confirm your email address:\n${s.config.PUBLIC_ORIGIN}/verify-email#token=${token}\n\nIf you did not change your email address, contact your manager.`)
        .catch((err) => req.log.error({ err: err.message }, 'verification email failed'));
    }
    return { ok: true, verificationSent: s.mailer.enabled };
  });

  app.put('/api/me/preferences', async (req) => {
    const p = requireUser(req);
    const b = z
      .object({
        preferredBranches: z.array(z.object({ branchId: uuid, rank: z.number().int().min(1).max(3) })).max(3),
        shiftPreferences: z.array(z.object({ slot: z.number().int().min(1).max(4), preference: z.union([z.literal(-1), z.literal(0), z.literal(1)]) })).max(4),
      })
      .parse(req.body);
    const eligible = new Set(p.employeeBranchIds());
    if (b.preferredBranches.some((x) => !eligible.has(x.branchId))) throw badRequest('You can only prefer branches you are eligible to work at.');
    if (new Set(b.preferredBranches.map((x) => x.rank)).size !== b.preferredBranches.length) throw badRequest('Each preference rank can be used once.');
    await tx(async (c) => {
      await c.query('DELETE FROM employee_preferred_branches WHERE user_id = $1', [p.id]);
      for (const x of b.preferredBranches) await c.query('INSERT INTO employee_preferred_branches (user_id, branch_id, rank) VALUES ($1, $2, $3)', [p.id, x.branchId, x.rank]);
      await c.query('DELETE FROM employee_shift_preferences WHERE user_id = $1', [p.id]);
      for (const x of b.shiftPreferences) await c.query('INSERT INTO employee_shift_preferences (user_id, shift_slot, preference) VALUES ($1, $2, $3)', [p.id, x.slot, x.preference]);
      await audit(c, { actorId: p.id, action: 'profile.preferences_updated', entityType: 'user', entityId: p.id, ip: req.ip });
    });
    return { ok: true };
  });

  app.put('/api/me/photo', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req) => {
    const p = requireUser(req);
    const file = await req.file();
    if (!file) throw badRequest('Choose an image to upload.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw new AppError(413, 'TOO_LARGE', 'The image is larger than 5 MB.');
    const kind = MAGIC.find((m) => m.test(buf));
    if (!kind) throw new AppError(415, 'UNSUPPORTED_TYPE', 'Upload a JPEG, PNG or WebP image.');
    let out: Buffer;
    try {
      // Decode and re-encode: drops metadata (EXIF location etc.) and anything that is not image data.
      out = await sharp(buf, { limitInputPixels: 40_000_000, failOn: 'error' }).rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
    } catch {
      throw new AppError(415, 'UNSUPPORTED_TYPE', 'This file could not be read as an image.');
    }
    await db().query(
      `INSERT INTO profile_photos (user_id, content, mime_type, byte_size) VALUES ($1, $2, 'image/webp', $3)
       ON CONFLICT (user_id) DO UPDATE SET content = $2, byte_size = $3, updated_at = now()`,
      [p.id, out, out.length],
    );
    await audit(db(), { actorId: p.id, action: 'profile.photo_updated', entityType: 'user', entityId: p.id, ip: req.ip });
    return { ok: true };
  });

  app.delete('/api/me/photo', async (req) => {
    const p = requireUser(req);
    await db().query('DELETE FROM profile_photos WHERE user_id = $1', [p.id]);
    return { ok: true };
  });

  app.get('/api/users/:id/photo', async (req, reply) => {
    const p = requireUser(req);
    const { id } = IdParam.parse(req.params);
    if (id !== p.id) {
      if (!p.isManager) throw notFound('Photo');
      await assertCanManageEmployee(db(), p, id);
    }
    const row = await one(db(), 'SELECT content, updated_at FROM profile_photos WHERE user_id = $1', [id]);
    if (!row) throw notFound('Photo');
    reply.header('Content-Type', 'image/webp').header('Cache-Control', 'private, max-age=300').header('X-Content-Type-Options', 'nosniff');
    return reply.send(row.content);
  });
}
