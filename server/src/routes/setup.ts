/**
 * First-run setup. Available only while no user exists AND the operator has set SETUP_TOKEN in
 * the server environment. The token proves the person at the browser controls the server, so
 * nobody can race the owner to the setup page after deployment. There are no default accounts.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createSession } from '../auth/principal.js';
import { advisoryLock, db, one, tx } from '../db/pool.js';
import { audit, securityEvent } from '../lib/audit.js';
import { passwordProblem, safeEqual } from '../lib/crypto.js';
import { AppError, badRequest, conflict } from '../lib/errors.js';
import { createBranch } from '../services/branches.js';
import type { Services } from '../services/context.js';
import { createUserRecord } from '../services/users.js';

export const SetupSchema = z.object({
  setupToken: z.string().min(1).max(500),
  admin: z.object({
    employeeNumber: z.string().trim().regex(/^[A-Za-z0-9._-]{1,32}$/, 'Use letters, numbers, dot, dash or underscore.'),
    firstName: z.string().trim().min(1).max(80),
    lastName: z.string().trim().min(1).max(80),
    email: z.string().trim().email().max(254).optional().or(z.literal('').transform(() => undefined)),
    password: z.string().min(1).max(256),
  }),
  branches: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        defaultMinStaff: z.number().int().min(1).max(200),
        expectedHeadcount: z.number().int().min(0).max(100000).nullable().optional(),
      }),
    )
    .min(1)
    .max(20),
  skills: z.array(z.string().trim().min(1).max(60)).max(30).default([]),
});

export async function userCount(): Promise<number> {
  const r = await one<{ n: number }>(db(), 'SELECT count(*)::int AS n FROM users');
  return r!.n;
}

export async function setupRoutes(app: FastifyInstance, s: Services) {
  app.get('/api/setup/status', async () => {
    const n = await userCount();
    return { needsSetup: n === 0, webSetupEnabled: n === 0 && Boolean(s.config.SETUP_TOKEN) };
  });

  app.post('/api/setup', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    if (!s.config.SETUP_TOKEN) throw new AppError(403, 'SETUP_DISABLED', 'Web setup is disabled. Use the command-line setup instead.');
    const body = SetupSchema.parse(req.body);
    if (!safeEqual(body.setupToken, s.config.SETUP_TOKEN)) {
      await securityEvent(db(), { userId: null, type: 'setup_bad_token', ip: req.ip });
      throw new AppError(403, 'SETUP_TOKEN_INVALID', 'The setup token is not correct.');
    }
    const problem = passwordProblem(body.admin.password, { employeeNumber: body.admin.employeeNumber, email: body.admin.email });
    if (problem) throw badRequest(problem);
    const names = body.branches.map((b) => b.name.toLowerCase());
    if (new Set(names).size !== names.length) throw badRequest('Branch names must be unique.');

    const result = await tx(async (c) => {
      await advisoryLock(c, 'setup', 'first-run');
      const n = await one<{ n: number }>(c, 'SELECT count(*)::int AS n FROM users');
      if (n!.n > 0) throw conflict('Setup has already been completed.', 'SETUP_DONE');
      const admin = await createUserRecord(c, {
        employeeNumber: body.admin.employeeNumber,
        firstName: body.admin.firstName,
        lastName: body.admin.lastName,
        email: body.admin.email ?? null,
        roles: ['system_admin'],
        createdBy: null,
        password: body.admin.password,
      });
      for (const b of body.branches) await createBranch(c, b, admin.id);
      for (const [i, name] of [...new Set(body.skills.map((x) => x.trim()))].entries()) {
        await c.query('INSERT INTO skills (name, color_index) VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, i % 8]);
      }
      await audit(c, { actorId: admin.id, action: 'setup.completed', entityType: 'system', ip: req.ip, details: { branches: body.branches.length, skills: body.skills.length } });
      await securityEvent(c, { userId: admin.id, type: 'setup_completed', ip: req.ip });
      const session = await createSession(c, reply, s.config, admin.id, req);
      return { adminId: admin.id, session };
    });
    return { ok: true, adminId: result.adminId };
  });
}
