/** Notifications, announcements, manager dashboard and employee home. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireBranchManager, requireUser } from '../auth/principal.js';
import { db, many, one, tx } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { emit, notify } from '../lib/events.js';
import { addDays, localTimeOf, todayLocal, weekStartOf } from '../lib/time.js';
import type { Services } from '../services/context.js';

const uuid = z.string().uuid();
const IdParam = z.object({ id: uuid });

export async function commsRoutes(app: FastifyInstance, _s: Services) {
  // ------------------------------------------------------------ notifications
  app.get('/api/notifications', async (req) => {
    const p = requireUser(req);
    const q = z.object({ filter: z.enum(['all', 'unread', 'unresolved']).default('all'), before: z.string().datetime().optional() }).parse(req.query);
    const rows = await many(
      db(),
      `SELECT n.*, b.name AS branch_name FROM notifications n LEFT JOIN branches b ON b.id = n.branch_id
        WHERE n.recipient_id = $1
          AND ($2 <> 'unread' OR n.read_at IS NULL)
          AND ($2 <> 'unresolved' OR n.resolved_at IS NULL)
          AND ($3::timestamptz IS NULL OR n.created_at < $3)
        ORDER BY n.created_at DESC LIMIT 50`,
      [p.id, q.filter, q.before ?? null],
    );
    return rows.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      link: n.link,
      branchName: n.branch_name,
      createdAt: n.created_at,
      readAt: n.read_at,
      resolvedAt: n.resolved_at,
    }));
  });

  app.get('/api/notifications/unread-count', async (req) => {
    const p = requireUser(req);
    const r = await one(db(), 'SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND read_at IS NULL', [p.id]);
    return { count: r.n };
  });

  app.post('/api/notifications/:id/read', async (req) => {
    const p = requireUser(req);
    const { id } = IdParam.parse(req.params);
    const r = await db().query('UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 AND recipient_id = $2', [id, p.id]);
    if (!r.rowCount) throw notFound('Notification');
    return { ok: true };
  });

  app.post('/api/notifications/:id/resolve', async (req) => {
    const p = requireUser(req);
    const { id } = IdParam.parse(req.params);
    const r = await db().query('UPDATE notifications SET read_at = coalesce(read_at, now()), resolved_at = coalesce(resolved_at, now()) WHERE id = $1 AND recipient_id = $2', [id, p.id]);
    if (!r.rowCount) throw notFound('Notification');
    return { ok: true };
  });

  app.post('/api/notifications/read-all', async (req) => {
    const p = requireUser(req);
    await db().query('UPDATE notifications SET read_at = now() WHERE recipient_id = $1 AND read_at IS NULL', [p.id]);
    await emit(db(), { t: 'notification', u: [p.id] });
    return { ok: true };
  });

  // ------------------------------------------------------------ announcements
  app.get('/api/announcements', async (req) => {
    const p = requireUser(req);
    const q = z.object({ manage: z.coerce.boolean().default(false) }).parse(req.query);
    const memberBranches = [...new Set(p.memberships.map((m) => m.branchId))];
    const managed = p.isAdmin ? null : p.managerBranchIds();
    const rows = await many(
      db(),
      `SELECT a.id, a.title, a.body, a.published_at, a.expires_at, a.archived_at, a.author_id, u.first_name || ' ' || u.last_name AS author,
              (SELECT coalesce(json_agg(json_build_object('branchId', b.id, 'name', b.name) ORDER BY b.name), '[]')
                 FROM announcement_targets t JOIN branches b ON b.id = t.branch_id WHERE t.announcement_id = a.id) AS targets
         FROM announcements a JOIN users u ON u.id = a.author_id
        WHERE CASE WHEN $1 THEN
                ($2::uuid[] IS NULL OR EXISTS (SELECT 1 FROM announcement_targets t WHERE t.announcement_id = a.id AND t.branch_id = ANY($2::uuid[])))
              ELSE
                a.archived_at IS NULL AND a.published_at <= now() AND (a.expires_at IS NULL OR a.expires_at > now())
                AND EXISTS (SELECT 1 FROM announcement_targets t WHERE t.announcement_id = a.id AND t.branch_id = ANY($3::uuid[]))
              END
        ORDER BY a.published_at DESC LIMIT 100`,
      [q.manage && p.isManager, managed, memberBranches],
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      body: r.body,
      publishedAt: r.published_at,
      expiresAt: r.expires_at,
      archivedAt: r.archived_at,
      author: r.author,
      targets: r.targets,
      canEdit: p.isAdmin || r.author_id === p.id,
    }));
  });

  app.post('/api/announcements', async (req) => {
    const p = requireUser(req);
    const b = z
      .object({
        title: z.string().trim().min(1).max(150),
        body: z.string().trim().min(1).max(5000),
        branchIds: z.array(uuid).min(1).max(20),
        expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      })
      .parse(req.body);
    for (const br of b.branchIds) if (!p.canManageBranch(br)) throw forbidden('You can only post announcements to branches you manage.');
    if (b.expiresAt && new Date(b.expiresAt) <= new Date()) throw badRequest('The expiry date must be in the future.');
    const id = await tx(async (c) => {
      const a = await one(c, 'INSERT INTO announcements (title, body, author_id, expires_at) VALUES ($1, $2, $3, $4) RETURNING id', [b.title, b.body, p.id, b.expiresAt ?? null]);
      for (const br of new Set(b.branchIds)) await c.query('INSERT INTO announcement_targets (announcement_id, branch_id) VALUES ($1, $2)', [a.id, br]);
      const recipients = await many(
        c,
        `SELECT DISTINCT m.user_id FROM branch_memberships m JOIN users u ON u.id = m.user_id
          WHERE m.branch_id = ANY($1::uuid[]) AND m.is_active AND u.status = 'active' AND m.user_id <> $2`,
        [b.branchIds, p.id],
      );
      await notify(c, { recipients: recipients.map((r) => r.user_id), type: 'announcement', title: `New announcement: ${b.title}`, entityType: 'announcement', entityId: a.id, link: '/my' });
      for (const br of b.branchIds) await emit(c, { t: 'announcement', b: br, all: true });
      await audit(c, { actorId: p.id, action: 'announcement.published', entityType: 'announcement', entityId: a.id, ip: req.ip, details: { branches: b.branchIds } });
      return a.id;
    });
    return { id };
  });

  app.post('/api/announcements/:id/archive', async (req) => {
    const p = requireUser(req);
    const { id } = IdParam.parse(req.params);
    await tx(async (c) => {
      const a = await one(c, 'SELECT author_id FROM announcements WHERE id = $1 FOR UPDATE', [id]);
      if (!a) throw notFound('Announcement');
      const targets = await many(c, 'SELECT branch_id FROM announcement_targets WHERE announcement_id = $1', [id]);
      const allowed = p.isAdmin || a.author_id === p.id || targets.every((t) => p.canManageBranch(t.branch_id));
      if (!allowed) throw notFound('Announcement');
      await c.query('UPDATE announcements SET archived_at = now(), updated_at = now() WHERE id = $1', [id]);
      for (const t of targets) await emit(c, { t: 'announcement', b: t.branch_id, all: true });
      await audit(c, { actorId: p.id, action: 'announcement.archived', entityType: 'announcement', entityId: id, ip: req.ip });
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- dashboard
  app.get('/api/dashboard', async (req) => {
    const { branchId } = z.object({ branchId: uuid }).parse(req.query);
    requireBranchManager(req, branchId);
    const today = todayLocal();
    const horizon = addDays(today, 13);
    const nowMs = Date.now();

    const todayShifts = await many(
      db(),
      `SELECT a.id, a.user_id, a.shift_slot, a.status, a.starts_at, a.ends_at, u.first_name || ' ' || u.last_name AS name, sk.name AS role,
              s.status AS schedule_status, (x.assignment_id IS NOT NULL) AS published
         FROM shift_assignments a JOIN users u ON u.id = a.user_id JOIN schedules s ON s.id = a.schedule_id
         LEFT JOIN skills sk ON sk.id = a.role_skill_id
         LEFT JOIN schedule_version_assignments x ON x.version_id = s.published_version_id AND x.assignment_id = a.id
        WHERE a.branch_id = $1 AND a.work_date = $2 AND a.status IN ('active', 'sick')
        ORDER BY a.shift_slot, u.last_name`,
      [branchId, today],
    );
    const templates = await many(db(), 'SELECT slot, start_time, end_time FROM shift_templates ORDER BY slot');
    const reqs = await many(db(), 'SELECT weekday, shift_slot, min_staff FROM staffing_requirements WHERE branch_id = $1', [branchId]);
    const skillReqs = await many(db(), 'SELECT weekday, shift_slot, skill_id, min_count, sk.name FROM skill_requirements r JOIN skills sk ON sk.id = r.skill_id WHERE r.branch_id = $1', [branchId]);
    const counts = await many(
      db(),
      `SELECT work_date, shift_slot, role_skill_id, count(*)::int AS n FROM shift_assignments
        WHERE branch_id = $1 AND status = 'active' AND work_date BETWEEN $2 AND $3 GROUP BY 1, 2, 3`,
      [branchId, today, horizon],
    );
    const shortages: any[] = [];
    const skillGaps: any[] = [];
    for (let d = today; d <= horizon; d = addDays(d, 1)) {
      const wd = ((new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
      for (const t of templates) {
        const assigned = counts.filter((c) => c.work_date === d && c.shift_slot === t.slot).reduce((n, c) => n + c.n, 0);
        const min = reqs.find((r) => r.weekday === wd && r.shift_slot === t.slot)?.min_staff ?? 0;
        if (assigned < min) shortages.push({ date: d, slot: t.slot, assigned, minStaff: min });
        for (const sr of skillReqs.filter((r) => r.weekday === wd && r.shift_slot === t.slot)) {
          const have = counts.find((c) => c.work_date === d && c.shift_slot === t.slot && c.role_skill_id === sr.skill_id)?.n ?? 0;
          if (have < sr.min_count) skillGaps.push({ date: d, slot: t.slot, skill: sr.name, have, need: sr.min_count });
        }
      }
    }
    const nextWeek = addDays(weekStartOf(today), 7);
    const pendingAvailability = await one(
      db(),
      `SELECT count(*)::int AS n FROM branch_memberships m JOIN users u ON u.id = m.user_id
        WHERE m.branch_id = $1 AND m.membership_role = 'employee' AND m.is_active AND u.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM availability_entries e WHERE e.user_id = m.user_id AND e.work_date BETWEEN $2 AND $3)`,
      [branchId, nextWeek, addDays(nextWeek, 6)],
    );
    const sickness = await many(
      db(),
      `SELECT r.id, r.work_date, r.status, u.first_name || ' ' || u.last_name AS name FROM sickness_reports r JOIN users u ON u.id = r.user_id
        WHERE r.branch_id = $1 AND (r.status = 'reported' OR r.work_date >= $2) ORDER BY r.work_date DESC LIMIT 10`,
      [branchId, today],
    );
    const cover = await many(
      db(),
      `SELECT cr.id, cr.status, cr.kind, cr.work_date, cr.shift_slot, u.first_name || ' ' || u.last_name AS requester
         FROM cover_requests cr JOIN users u ON u.id = cr.requester_id
        WHERE cr.branch_id = $1 AND cr.status IN ('open', 'pending') ORDER BY cr.work_date, cr.shift_slot`,
      [branchId],
    );
    const deadlines = await many(
      db(),
      `SELECT id, week_start, availability_deadline, status FROM schedules WHERE branch_id = $1 AND availability_deadline >= $2 ORDER BY availability_deadline LIMIT 6`,
      [branchId, today],
    );
    const unpublished = await many(
      db(),
      `SELECT week_start, status FROM schedules WHERE branch_id = $1 AND week_start >= $2 AND (status = 'draft' OR revision <> published_revision) ORDER BY week_start LIMIT 6`,
      [branchId, weekStartOf(today)],
    );
    const recent = await many(
      db(),
      `SELECT v.id, v.version_no, v.reason, v.change_summary, v.created_at, s.week_start, u.first_name || ' ' || u.last_name AS by
         FROM schedule_versions v JOIN schedules s ON s.id = v.schedule_id LEFT JOIN users u ON u.id = v.created_by
        WHERE s.branch_id = $1 AND v.created_at > now() - interval '14 days' ORDER BY v.created_at DESC LIMIT 8`,
      [branchId],
    );
    const current = templates.find((t) => {
      const s = todayShifts.find((x) => x.shift_slot === t.slot);
      return s && new Date(s.starts_at).getTime() <= nowMs && new Date(s.ends_at).getTime() > nowMs;
    });
    return {
      today,
      now: localTimeOf(nowMs),
      currentSlot: current?.slot ?? null,
      templates: templates.map((t) => ({ slot: t.slot, start: t.start_time, end: t.end_time })),
      todayShifts: todayShifts.map((s) => ({ id: s.id, userId: s.user_id, name: s.name, slot: s.shift_slot, status: s.status, role: s.role, published: s.published })),
      shortages,
      skillGaps,
      pendingAvailabilityNextWeek: pendingAvailability.n,
      nextWeekStart: nextWeek,
      sickness: sickness.map((s) => ({ id: s.id, date: s.work_date, status: s.status, name: s.name })),
      cover: cover.map((c) => ({ id: c.id, status: c.status, kind: c.kind, date: c.work_date, slot: c.shift_slot, requester: c.requester })),
      deadlines: deadlines.map((d) => ({ scheduleId: d.id, weekStart: d.week_start, deadline: d.availability_deadline, status: d.status })),
      unpublished: unpublished.map((u) => ({ weekStart: u.week_start, status: u.status })),
      recentlyPublished: recent.map((r) => ({ id: r.id, versionNo: r.version_no, reason: r.reason, summary: r.change_summary, createdAt: r.created_at, weekStart: r.week_start, by: r.by })),
    };
  });

  // ------------------------------------------------------------ employee home
  app.get('/api/me/home', async (req) => {
    const p = requireUser(req);
    const today = todayLocal();
    const shifts = await many(
      db(),
      `SELECT x.assignment_id, x.work_date, x.shift_slot, x.starts_at, x.ends_at, sk.name AS role, b.name AS branch_name, st.start_time, st.end_time
         FROM schedules s JOIN schedule_version_assignments x ON x.version_id = s.published_version_id
         JOIN branches b ON b.id = s.branch_id JOIN shift_templates st ON st.slot = x.shift_slot LEFT JOIN skills sk ON sk.id = x.role_skill_id
        WHERE x.user_id = $1 AND x.status = 'active' AND x.ends_at > now() AND x.work_date <= $2
        ORDER BY x.starts_at LIMIT 12`,
      [p.id, addDays(today, 21)],
    );
    const branches = p.employeeBranchIds();
    const nextWeek = addDays(weekStartOf(today), 7);
    const submittedNextWeek = await one(db(), 'SELECT count(*)::int AS n FROM availability_entries WHERE user_id = $1 AND work_date BETWEEN $2 AND $3', [p.id, nextWeek, addDays(nextWeek, 6)]);
    const deadlines = await many(
      db(),
      `SELECT s.week_start, s.availability_deadline, b.name AS branch_name FROM schedules s JOIN branches b ON b.id = s.branch_id
        WHERE s.branch_id = ANY($1::uuid[]) AND s.availability_deadline >= $2 ORDER BY s.availability_deadline LIMIT 4`,
      [branches, today],
    );
    const coverCount = await one(
      db(),
      `SELECT count(*)::int AS n FROM cover_requests WHERE branch_id = ANY($1::uuid[]) AND status IN ('open', 'pending') AND requester_id <> $2 AND work_date >= $3`,
      [branches, p.id, today],
    );
    const unread = await one(db(), 'SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND read_at IS NULL', [p.id]);
    return {
      today,
      upcoming: shifts.map((s) => ({ assignmentId: s.assignment_id, date: s.work_date, slot: s.shift_slot, start: s.start_time, end: s.end_time, role: s.role, branchName: s.branch_name })),
      availability: { nextWeekStart: nextWeek, nextWeekEntries: submittedNextWeek.n },
      deadlines: deadlines.map((d) => ({ weekStart: d.week_start, deadline: d.availability_deadline, branchName: d.branch_name })),
      openCoverInBranches: coverCount.n,
      unreadNotifications: unread.n,
    };
  });
}
