/** Branches, skills, staffing requirements, policies, working-time profiles, settings, audit. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireBranchManager, requireUser } from '../auth/principal.js';
import { db, many, one, tx } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { emit } from '../lib/events.js';
import { createBranch } from '../services/branches.js';
import type { Services } from '../services/context.js';
import { currentPolicyRow, policyWarnings } from '../services/policy.js';

const uuid = z.string().uuid();
const IdParam = z.object({ id: uuid });

export async function adminRoutes(app: FastifyInstance, _s: Services) {
  // ----------------------------------------------------------------- branches
  app.get('/api/branches', async (req) => {
    const p = requireUser(req);
    const scope = p.isAdmin ? null : [...new Set([...p.managerBranchIds(), ...p.employeeBranchIds()])];
    const rows = await many(
      db(),
      `SELECT b.*,
              (SELECT count(*)::int FROM branch_memberships m JOIN users u ON u.id = m.user_id
                WHERE m.branch_id = b.id AND m.membership_role = 'employee' AND m.is_active AND u.status = 'active') AS employee_count,
              (SELECT coalesce(json_agg(json_build_object('id', u.id, 'name', u.first_name || ' ' || u.last_name) ORDER BY u.last_name), '[]')
                 FROM branch_memberships m JOIN users u ON u.id = m.user_id
                WHERE m.branch_id = b.id AND m.membership_role = 'manager' AND m.is_active AND u.status = 'active') AS managers
         FROM branches b
        WHERE ($1::uuid[] IS NULL OR b.id = ANY($1::uuid[]))
        ORDER BY b.name`,
      [scope],
    );
    const managed = new Set(p.isAdmin ? rows.map((r) => r.id) : p.managerBranchIds());
    return rows.map((r) =>
      managed.has(r.id)
        ? {
            id: r.id,
            name: r.name,
            code: r.code,
            address: r.address,
            defaultMinStaff: r.default_min_staff,
            expectedHeadcount: r.expected_headcount,
            isActive: r.is_active,
            employeeCount: r.employee_count,
            managers: r.managers,
            managed: true,
          }
        : { id: r.id, name: r.name, isActive: r.is_active, managed: false },
    );
  });

  const BranchBody = z.object({
    name: z.string().trim().min(1).max(100),
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{1,12}$/).nullable().optional(),
    address: z.string().trim().max(300).nullable().optional(),
    defaultMinStaff: z.number().int().min(1).max(200),
    expectedHeadcount: z.number().int().min(0).max(100000).nullable().optional(),
  });

  app.post('/api/branches', async (req) => {
    const p = requireAdmin(req);
    const body = BranchBody.parse(req.body);
    const id = await tx(async (c) => {
      const id = await createBranch(c, body, p.id);
      await audit(c, { actorId: p.id, action: 'branch.created', entityType: 'branch', entityId: id, branchId: id, ip: req.ip, details: { name: body.name } });
      await emit(c, { t: 'settings' });
      return id;
    });
    return { id };
  });

  app.patch('/api/branches/:id', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    const body = BranchBody.partial().extend({ isActive: z.boolean().optional() }).parse(req.body);
    await tx(async (c) => {
      const before = await one(c, 'SELECT * FROM branches WHERE id = $1 FOR UPDATE', [id]);
      if (!before) throw notFound('Branch');
      if (body.name && body.name.toLowerCase() !== before.name.toLowerCase()) {
        const dup = await one(c, 'SELECT 1 FROM branches WHERE lower(name) = lower($1) AND id <> $2', [body.name, id]);
        if (dup) throw conflict(`A branch named "${body.name}" already exists.`);
      }
      await c.query(
        `UPDATE branches SET name = coalesce($2, name), code = CASE WHEN $3 THEN $4 ELSE code END,
                address = CASE WHEN $5 THEN $6 ELSE address END, default_min_staff = coalesce($7, default_min_staff),
                expected_headcount = CASE WHEN $8 THEN $9 ELSE expected_headcount END,
                is_active = coalesce($10, is_active), updated_at = now()
          WHERE id = $1`,
        [id, body.name ?? null, 'code' in body, body.code ?? null, 'address' in body, body.address ?? null, body.defaultMinStaff ?? null,
          'expectedHeadcount' in body, body.expectedHeadcount ?? null, body.isActive ?? null],
      );
      await audit(c, { actorId: p.id, action: 'branch.updated', entityType: 'branch', entityId: id, branchId: id, ip: req.ip, details: body });
      await emit(c, { t: 'settings', b: id });
    });
    return { ok: true };
  });

  // ------------------------------------------------------- staffing requirements
  app.get('/api/branches/:id/requirements', async (req) => {
    const { id } = IdParam.parse(req.params);
    requireBranchManager(req, id);
    const staffing = await many(db(), 'SELECT weekday, shift_slot, min_staff FROM staffing_requirements WHERE branch_id = $1 ORDER BY weekday, shift_slot', [id]);
    const skills = await many(db(), 'SELECT weekday, shift_slot, skill_id, min_count FROM skill_requirements WHERE branch_id = $1 ORDER BY weekday, shift_slot', [id]);
    return {
      staffing: staffing.map((r) => ({ weekday: r.weekday, slot: r.shift_slot, minStaff: r.min_staff })),
      skills: skills.map((r) => ({ weekday: r.weekday, slot: r.shift_slot, skillId: r.skill_id, minCount: r.min_count })),
    };
  });

  app.put('/api/branches/:id/requirements', async (req) => {
    const { id } = IdParam.parse(req.params);
    const p = requireBranchManager(req, id, 'requirements');
    const cell = { weekday: z.number().int().min(1).max(7), slot: z.number().int().min(1).max(4) };
    const body = z
      .object({
        staffing: z.array(z.object({ ...cell, minStaff: z.number().int().min(0).max(200) })).length(28),
        skills: z.array(z.object({ ...cell, skillId: uuid, minCount: z.number().int().min(1).max(200) })).max(28 * 20),
      })
      .parse(req.body);
    const keys = new Set(body.staffing.map((s) => `${s.weekday}:${s.slot}`));
    if (keys.size !== 28) throw badRequest('Provide exactly one minimum per weekday and shift.');
    for (const sk of body.skills) {
      const total = body.skills.filter((x) => x.weekday === sk.weekday && x.slot === sk.slot).reduce((n, x) => n + x.minCount, 0);
      const min = body.staffing.find((x) => x.weekday === sk.weekday && x.slot === sk.slot)!.minStaff;
      if (total > min) throw badRequest('Role minimums for a shift cannot add up to more than its minimum staff.');
    }
    await tx(async (c) => {
      for (const s of body.staffing) {
        await c.query(
          `UPDATE staffing_requirements SET min_staff = $4, updated_by = $5, updated_at = now() WHERE branch_id = $1 AND weekday = $2 AND shift_slot = $3`,
          [id, s.weekday, s.slot, s.minStaff, p.id],
        );
      }
      await c.query('DELETE FROM skill_requirements WHERE branch_id = $1', [id]);
      for (const s of body.skills) {
        await c.query(
          `INSERT INTO skill_requirements (branch_id, weekday, shift_slot, skill_id, min_count, updated_by) VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, s.weekday, s.slot, s.skillId, s.minCount, p.id],
        );
      }
      await audit(c, { actorId: p.id, action: 'requirements.updated', entityType: 'branch', entityId: id, branchId: id, ip: req.ip, details: { skills: body.skills.length } });
      await emit(c, { t: 'schedule', b: id });
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------- skills
  app.get('/api/skills', async (req) => {
    requireUser(req);
    const rows = await many(
      db(),
      `SELECT s.*, (SELECT count(*)::int FROM employee_skills es WHERE es.skill_id = s.id AND es.revoked_at IS NULL) AS holders
         FROM skills s ORDER BY s.is_active DESC, s.name`,
    );
    return rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, description: r.description, colorIndex: r.color_index, isActive: r.is_active, holders: r.holders }));
  });

  const SkillBody = z.object({
    name: z.string().trim().min(1).max(60),
    kind: z.enum(['skill', 'qualification']).default('skill'),
    description: z.string().trim().max(300).nullable().optional(),
    colorIndex: z.number().int().min(0).max(7).default(0),
  });

  app.post('/api/skills', async (req) => {
    const p = requireUser(req);
    if (!p.isAdmin && !p.managerBranchIds('requirements').length) throw forbidden();
    const body = SkillBody.parse(req.body);
    const dup = await one(db(), 'SELECT 1 FROM skills WHERE lower(name) = lower($1)', [body.name]);
    if (dup) throw conflict('A skill with this name already exists.');
    const row = await tx(async (c) => {
      const r = await one(c, 'INSERT INTO skills (name, kind, description, color_index) VALUES ($1, $2, $3, $4) RETURNING id', [body.name, body.kind, body.description ?? null, body.colorIndex]);
      await audit(c, { actorId: p.id, action: 'skill.created', entityType: 'skill', entityId: r.id, ip: req.ip, details: { name: body.name } });
      await emit(c, { t: 'settings' });
      return r;
    });
    return { id: row.id };
  });

  app.patch('/api/skills/:id', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    const body = SkillBody.partial().extend({ isActive: z.boolean().optional() }).parse(req.body);
    await tx(async (c) => {
      const r = await c.query(
        `UPDATE skills SET name = coalesce($2, name), kind = coalesce($3, kind), description = CASE WHEN $4 THEN $5 ELSE description END,
                color_index = coalesce($6, color_index), is_active = coalesce($7, is_active), updated_at = now() WHERE id = $1`,
        [id, body.name ?? null, body.kind ?? null, 'description' in body, body.description ?? null, body.colorIndex ?? null, body.isActive ?? null],
      );
      if (!r.rowCount) throw notFound('Skill');
      await audit(c, { actorId: p.id, action: 'skill.updated', entityType: 'skill', entityId: id, ip: req.ip, details: body });
      await emit(c, { t: 'settings' });
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------ policy
  app.get('/api/policy', async (req) => {
    requireUser(req);
    const row = await currentPolicyRow(db());
    return { ...row, warnings: policyWarnings(row) };
  });

  app.get('/api/policy/versions', async (req) => {
    requireAdmin(req);
    const rows = await many(
      db(),
      `SELECT v.id, v.version_no, v.note, v.created_at, u.first_name || ' ' || u.last_name AS created_by_name
         FROM scheduling_policy_versions v LEFT JOIN users u ON u.id = v.created_by ORDER BY v.version_no DESC LIMIT 100`,
    );
    return rows.map((r) => ({ id: r.id, versionNo: r.version_no, note: r.note, createdAt: r.created_at, createdBy: r.created_by_name }));
  });

  const PolicyBody = z.object({
    maxDailyWorkMinutes: z.number().int().min(60).max(720),
    maxWeeklyWorkMinutes: z.number().int().min(60).max(4800),
    minDailyRestMinutes: z.number().int().min(0).max(1440),
    maxConsecutiveWorkDays: z.number().int().min(1).max(14),
    breaksPaid: z.boolean(),
    staffingCountsBreaks: z.boolean(),
    singleBranchPerDay: z.boolean(),
    breakGranularityMinutes: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30)]),
    fairnessLookbackWeeks: z.number().int().min(0).max(52),
    weights: z.object({
      preferredBranch: z.number().min(0).max(10),
      preferredTime: z.number().min(0).max(10),
      fairHours: z.number().min(0).max(10),
      fairWeekends: z.number().min(0).max(10),
      fairLate: z.number().min(0).max(10),
      targetHours: z.number().min(0).max(10),
      fragmentation: z.number().min(0).max(10),
      continuity: z.number().min(0).max(10),
    }),
    breakRules: z
      .array(
        z.object({
          consecutiveShifts: z.number().int().min(2).max(4),
          breakMinutes: z.number().int().min(0).max(180),
          earliestStartOffsetMinutes: z.number().int().min(0).max(600),
          latestEndOffsetMinutes: z.number().int().min(0).max(600),
        }),
      )
      .max(3),
    note: z.string().trim().max(500).optional(),
  });

  app.put('/api/policy', async (req) => {
    const p = requireAdmin(req);
    const b = PolicyBody.parse(req.body);
    if (new Set(b.breakRules.map((r) => r.consecutiveShifts)).size !== b.breakRules.length) throw badRequest('Only one break rule per number of consecutive shifts.');
    const id = await tx(async (c) => {
      await c.query('LOCK TABLE scheduling_policy_versions IN EXCLUSIVE MODE');
      const next = await one(c, 'SELECT coalesce(max(version_no), 0) + 1 AS n FROM scheduling_policy_versions');
      const w = b.weights;
      const row = await one(
        c,
        `INSERT INTO scheduling_policy_versions (version_no, max_daily_work_minutes, max_weekly_work_minutes, min_daily_rest_minutes,
            max_consecutive_work_days, breaks_paid, staffing_counts_breaks, single_branch_per_day, break_granularity_minutes,
            fairness_lookback_weeks, w_preferred_branch, w_preferred_time, w_fair_hours, w_fair_weekends, w_fair_late,
            w_target_hours, w_fragmentation, w_continuity, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
        [next.n, b.maxDailyWorkMinutes, b.maxWeeklyWorkMinutes, b.minDailyRestMinutes, b.maxConsecutiveWorkDays, b.breaksPaid,
          b.staffingCountsBreaks, b.singleBranchPerDay, b.breakGranularityMinutes, b.fairnessLookbackWeeks, w.preferredBranch,
          w.preferredTime, w.fairHours, w.fairWeekends, w.fairLate, w.targetHours, w.fragmentation, w.continuity, b.note ?? null, p.id],
      );
      for (const r of b.breakRules) {
        await c.query(
          `INSERT INTO break_rules (policy_version_id, consecutive_shifts, break_minutes, earliest_start_offset_minutes, latest_end_offset_minutes) VALUES ($1,$2,$3,$4,$5)`,
          [row.id, r.consecutiveShifts, r.breakMinutes, r.earliestStartOffsetMinutes, r.latestEndOffsetMinutes],
        );
      }
      await audit(c, { actorId: p.id, action: 'policy.updated', entityType: 'policy', entityId: String(row.id), ip: req.ip, details: { versionNo: next.n, ...b } });
      await emit(c, { t: 'settings' });
      return row.id;
    });
    const row = await currentPolicyRow(db());
    return { ...row, warnings: policyWarnings(row), createdVersionId: id };
  });

  // --------------------------------------------------- working-time profiles
  app.get('/api/working-time-profiles', async (req) => {
    const p = requireUser(req);
    if (!p.isManager) throw forbidden();
    const rows = await many(
      db(),
      `SELECT w.*, (SELECT count(*)::int FROM employee_profiles e WHERE e.working_time_profile_id = w.id) AS employees
         FROM working_time_profiles w ORDER BY w.name`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      maxDailyWorkMinutes: r.max_daily_work_minutes,
      maxWeeklyWorkMinutes: r.max_weekly_work_minutes,
      minDailyRestMinutes: r.min_daily_rest_minutes,
      maxConsecutiveWorkDays: r.max_consecutive_work_days,
      latestEndTime: r.latest_end_time,
      employees: r.employees,
    }));
  });

  const ProfileBody = z.object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).nullable().optional(),
    maxDailyWorkMinutes: z.number().int().min(60).max(720).nullable(),
    maxWeeklyWorkMinutes: z.number().int().min(60).max(4800).nullable(),
    minDailyRestMinutes: z.number().int().min(0).max(1440).nullable(),
    maxConsecutiveWorkDays: z.number().int().min(1).max(14).nullable(),
    latestEndTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable(),
  });

  app.post('/api/working-time-profiles', async (req) => {
    const p = requireAdmin(req);
    const b = ProfileBody.parse(req.body);
    const row = await tx(async (c) => {
      const dup = await one(c, 'SELECT 1 FROM working_time_profiles WHERE lower(name) = lower($1)', [b.name]);
      if (dup) throw conflict('A profile with this name already exists.');
      const r = await one(
        c,
        `INSERT INTO working_time_profiles (name, description, max_daily_work_minutes, max_weekly_work_minutes, min_daily_rest_minutes, max_consecutive_work_days, latest_end_time)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [b.name, b.description ?? null, b.maxDailyWorkMinutes, b.maxWeeklyWorkMinutes, b.minDailyRestMinutes, b.maxConsecutiveWorkDays, b.latestEndTime],
      );
      await audit(c, { actorId: p.id, action: 'working_time_profile.created', entityType: 'working_time_profile', entityId: r.id, ip: req.ip, details: b });
      return r;
    });
    return { id: row.id };
  });

  app.put('/api/working-time-profiles/:id', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    const b = ProfileBody.parse(req.body);
    await tx(async (c) => {
      const r = await c.query(
        `UPDATE working_time_profiles SET name=$2, description=$3, max_daily_work_minutes=$4, max_weekly_work_minutes=$5,
                min_daily_rest_minutes=$6, max_consecutive_work_days=$7, latest_end_time=$8, updated_at=now() WHERE id=$1`,
        [id, b.name, b.description ?? null, b.maxDailyWorkMinutes, b.maxWeeklyWorkMinutes, b.minDailyRestMinutes, b.maxConsecutiveWorkDays, b.latestEndTime],
      );
      if (!r.rowCount) throw notFound('Profile');
      await audit(c, { actorId: p.id, action: 'working_time_profile.updated', entityType: 'working_time_profile', entityId: id, ip: req.ip, details: b });
      await emit(c, { t: 'settings' });
    });
    return { ok: true };
  });

  app.delete('/api/working-time-profiles/:id', async (req) => {
    const p = requireAdmin(req);
    const { id } = IdParam.parse(req.params);
    await tx(async (c) => {
      const used = await one(c, 'SELECT 1 FROM employee_profiles WHERE working_time_profile_id = $1 LIMIT 1', [id]);
      if (used) throw conflict('This profile is still assigned to employees.');
      const r = await c.query('DELETE FROM working_time_profiles WHERE id = $1', [id]);
      if (!r.rowCount) throw notFound('Profile');
      await audit(c, { actorId: p.id, action: 'working_time_profile.deleted', entityType: 'working_time_profile', entityId: id, ip: req.ip });
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async (req) => {
    requireAdmin(req);
    const r = await one(db(), 'SELECT * FROM system_settings');
    return {
      allowEmployeeNameEdit: r.allow_employee_name_edit,
      tempPasswordTtlHours: r.temp_password_ttl_hours,
      sessionIdleMinutes: r.session_idle_minutes,
      sessionAbsoluteDays: r.session_absolute_days,
      retentionSecurityEventsDays: r.retention_security_events_days,
      retentionNotificationsDays: r.retention_notifications_days,
    };
  });

  app.put('/api/settings', async (req) => {
    const p = requireAdmin(req);
    const b = z
      .object({
        allowEmployeeNameEdit: z.boolean(),
        tempPasswordTtlHours: z.number().int().min(1).max(720),
        sessionIdleMinutes: z.number().int().min(15).max(10080),
        sessionAbsoluteDays: z.number().int().min(1).max(90),
        retentionSecurityEventsDays: z.number().int().min(30).max(3650),
        retentionNotificationsDays: z.number().int().min(7).max(3650),
      })
      .parse(req.body);
    await tx(async (c) => {
      await c.query(
        `UPDATE system_settings SET allow_employee_name_edit=$1, temp_password_ttl_hours=$2, session_idle_minutes=$3,
                session_absolute_days=$4, retention_security_events_days=$5, retention_notifications_days=$6, updated_by=$7, updated_at=now()`,
        [b.allowEmployeeNameEdit, b.tempPasswordTtlHours, b.sessionIdleMinutes, b.sessionAbsoluteDays, b.retentionSecurityEventsDays, b.retentionNotificationsDays, p.id],
      );
      await audit(c, { actorId: p.id, action: 'settings.updated', entityType: 'system', ip: req.ip, details: b });
      await emit(c, { t: 'settings' });
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------- audit
  app.get('/api/audit', async (req) => {
    requireAdmin(req);
    const q = z
      .object({
        kind: z.enum(['audit', 'security']).default('audit'),
        before: z.coerce.number().int().optional(),
        action: z.string().max(80).optional(),
        branchId: uuid.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(req.query);
    if (q.kind === 'security') {
      const rows = await many(
        db(),
        `SELECT e.id, e.event_type, host(e.ip) AS ip, e.created_at, e.details, u.first_name || ' ' || u.last_name AS user_name, u.employee_number
           FROM security_events e LEFT JOIN users u ON u.id = e.user_id
          WHERE ($1::bigint IS NULL OR e.id < $1) AND ($2::text IS NULL OR e.event_type LIKE $2 || '%')
          ORDER BY e.id DESC LIMIT $3`,
        [q.before ?? null, q.action ?? null, q.limit],
      );
      return rows.map((r) => ({ id: r.id, action: r.event_type, ip: r.ip, createdAt: r.created_at, details: r.details, actor: r.user_name, actorNumber: r.employee_number }));
    }
    const rows = await many(
      db(),
      `SELECT a.id, a.action, a.entity_type, a.entity_id, host(a.ip) AS ip, a.created_at, a.details, b.name AS branch_name,
              u.first_name || ' ' || u.last_name AS actor_name
         FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN branches b ON b.id = a.branch_id
        WHERE ($1::bigint IS NULL OR a.id < $1) AND ($2::text IS NULL OR a.action LIKE $2 || '%') AND ($3::uuid IS NULL OR a.branch_id = $3)
        ORDER BY a.id DESC LIMIT $4`,
      [q.before ?? null, q.action ?? null, q.branchId ?? null, q.limit],
    );
    return rows.map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      ip: r.ip,
      createdAt: r.created_at,
      details: r.details,
      branch: r.branch_name,
      actor: r.actor_name,
    }));
  });
}
