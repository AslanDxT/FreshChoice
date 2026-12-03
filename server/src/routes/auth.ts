import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createSession, clearSessionCookie, requireUser, loadMemberships, Principal } from '../auth/principal.js';
import { db, many, one, tx } from '../db/pool.js';
import { audit, securityEvent } from '../lib/audit.js';
import { burnPasswordCheck, hashPassword, passwordProblem, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import type { Services } from '../services/context.js';

const LOGIN_FAILED = 'The employee number, email or password is incorrect, or the account is temporarily locked after repeated attempts.';
const LOCK_AFTER = 5;

export function mePayload(p: Principal, s: Services, allowNameEdit: boolean) {
  return {
    user: {
      ...p.user,
      roles: [...p.roles],
      isAdmin: p.isAdmin,
      isManager: p.isManager,
    },
    memberships: p.memberships,
    csrfToken: p.csrfToken,
    features: { emailEnabled: s.mailer.enabled, allowNameEdit },
  };
}

async function buildPrincipalAfterLogin(userId: string, sessionId: string, csrf: string) {
  const u = await one(
    db(),
    `SELECT id, employee_number, first_name, last_name, email, email_verified_at, must_change_password FROM users WHERE id = $1`,
    [userId],
  );
  const roles = await many(db(), 'SELECT role_code FROM user_roles WHERE user_id = $1', [userId]);
  return new Principal(
    sessionId,
    csrf,
    {
      id: u.id,
      employeeNumber: u.employee_number,
      firstName: u.first_name,
      lastName: u.last_name,
      email: u.email,
      emailVerified: Boolean(u.email_verified_at),
      mustChangePassword: u.must_change_password,
    },
    new Set(roles.map((r) => r.role_code)),
    await loadMemberships(db(), userId),
  );
}

const ua = (req: FastifyRequest) => (req.headers['user-agent'] ?? '').slice(0, 400);

export async function authRoutes(app: FastifyInstance, s: Services) {
  const { config } = s;

  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '5 minutes' } } }, async (req, reply) => {
    const body = z.object({ identifier: z.string().trim().min(1).max(254), password: z.string().min(1).max(256) }).parse(req.body);
    const user = await one(
      db(),
      `SELECT id, password_hash, status, locked_until, failed_login_count, must_change_password, temp_password_expires_at
         FROM users WHERE lower(employee_number) = lower($1) OR lower(email) = lower($1)
         ORDER BY (lower(employee_number) = lower($1)) DESC LIMIT 1`,
      [body.identifier],
    );
    if (!user) {
      await burnPasswordCheck(body.password);
      await securityEvent(db(), { userId: null, type: 'login_failed_unknown', ip: req.ip, userAgent: ua(req) });
      throw new AppError(401, 'INVALID_CREDENTIALS', LOGIN_FAILED);
    }
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await burnPasswordCheck(body.password);
      await securityEvent(db(), { userId: user.id, type: 'login_blocked_locked', ip: req.ip, userAgent: ua(req) });
      throw new AppError(401, 'INVALID_CREDENTIALS', LOGIN_FAILED);
    }
    const ok = await verifyPassword(user.password_hash, body.password);
    if (!ok || user.status !== 'active') {
      if (!ok) {
        const count = user.failed_login_count + 1;
        // Progressive lock: 15 min after 5 failures, doubling for each further failure (max 24 h).
        const lockMinutes = count >= LOCK_AFTER ? Math.min(15 * 2 ** (count - LOCK_AFTER), 1440) : 0;
        await db().query(
          `UPDATE users SET failed_login_count = $2, locked_until = CASE WHEN $3 > 0 THEN now() + make_interval(mins => $3) ELSE locked_until END WHERE id = $1`,
          [user.id, count, lockMinutes],
        );
        await securityEvent(db(), { userId: user.id, type: lockMinutes ? 'account_locked' : 'login_failed', ip: req.ip, userAgent: ua(req), details: { failures: count } });
      } else {
        await securityEvent(db(), { userId: user.id, type: 'login_failed_inactive', ip: req.ip, userAgent: ua(req) });
      }
      throw new AppError(401, 'INVALID_CREDENTIALS', LOGIN_FAILED);
    }
    if (user.must_change_password && user.temp_password_expires_at && new Date(user.temp_password_expires_at) < new Date()) {
      await securityEvent(db(), { userId: user.id, type: 'login_temp_password_expired', ip: req.ip, userAgent: ua(req) });
      throw new AppError(401, 'TEMP_PASSWORD_EXPIRED', 'This temporary password has expired. Ask your manager for a new one.');
    }
    const session = await tx(async (c) => {
      await c.query('UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [user.id]);
      await securityEvent(c, { userId: user.id, type: 'login_success', ip: req.ip, userAgent: ua(req) });
      return createSession(c, reply, config, user.id, req);
    });
    const p = await buildPrincipalAfterLogin(user.id, session.id, session.csrfToken);
    const st = await one(db(), 'SELECT allow_employee_name_edit FROM system_settings');
    return mePayload(p, s, st.allow_employee_name_edit);
  });

  app.get('/api/auth/me', async (req) => {
    const p = requireUser(req);
    const st = await one(db(), 'SELECT allow_employee_name_edit FROM system_settings');
    return mePayload(p, s, st.allow_employee_name_edit);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (req.principal) {
      await db().query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1`, [req.principal.sessionId]);
      await securityEvent(db(), { userId: req.principal.id, type: 'logout', ip: req.ip });
    }
    clearSessionCookie(reply, config);
    return { ok: true };
  });

  app.post('/api/auth/change-password', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const p = requireUser(req);
    const body = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(1).max(256) }).parse(req.body);
    const row = await one(db(), 'SELECT password_hash, employee_number, email FROM users WHERE id = $1', [p.id]);
    if (!(await verifyPassword(row.password_hash, body.currentPassword))) {
      await securityEvent(db(), { userId: p.id, type: 'password_change_failed', ip: req.ip });
      throw new AppError(400, 'WRONG_PASSWORD', 'Your current password is not correct.');
    }
    const problem = passwordProblem(body.newPassword, { employeeNumber: row.employee_number, email: row.email });
    if (problem) throw badRequest(problem);
    if (await verifyPassword(row.password_hash, body.newPassword)) throw badRequest('Choose a password that is different from your current one.');
    const hash = await hashPassword(body.newPassword);
    const session = await tx(async (c) => {
      await c.query(
        `UPDATE users SET password_hash = $2, must_change_password = false, temp_password_expires_at = NULL,
                password_changed_at = now(), updated_at = now() WHERE id = $1`,
        [p.id, hash],
      );
      await c.query(`UPDATE temporary_credentials SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`, [p.id]);
      // Sign out every session, then start a fresh one for this device.
      await c.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'password_changed' WHERE user_id = $1 AND revoked_at IS NULL`, [p.id]);
      await securityEvent(c, { userId: p.id, type: 'password_changed', ip: req.ip, userAgent: ua(req) });
      return createSession(c, reply, config, p.id, req);
    });
    const np = await buildPrincipalAfterLogin(p.id, session.id, session.csrfToken);
    const st = await one(db(), 'SELECT allow_employee_name_edit FROM system_settings');
    return mePayload(np, s, st.allow_employee_name_edit);
  });

  // Always answers the same way, whether or not the account exists.
  app.post('/api/auth/forgot-password', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (req) => {
    const body = z.object({ identifier: z.string().trim().min(1).max(254) }).parse(req.body);
    const generic = {
      ok: true,
      message: s.mailer.enabled
        ? 'If an account with a verified email address matches, a reset link has been sent. It is valid for 30 minutes.'
        : 'Password reset by email is not available. Ask your manager to issue a new temporary password.',
    };
    if (!s.mailer.enabled) return generic;
    const user = await one(
      db(),
      `SELECT id, email FROM users
        WHERE (lower(employee_number) = lower($1) OR lower(email) = lower($1))
          AND status = 'active' AND email IS NOT NULL AND email_verified_at IS NOT NULL
        LIMIT 1`,
      [body.identifier],
    );
    if (!user) {
      await securityEvent(db(), { userId: null, type: 'password_reset_unknown', ip: req.ip });
      return generic;
    }
    const token = randomToken(32);
    await tx(async (c) => {
      await c.query(`UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND purpose = 'password_reset' AND used_at IS NULL`, [user.id]);
      await c.query(
        `INSERT INTO auth_tokens (user_id, purpose, token_hash, email, expires_at, requested_ip)
         VALUES ($1, 'password_reset', $2, $3, now() + interval '30 minutes', $4)`,
        [user.id, sha256(token), user.email, req.ip],
      );
      await securityEvent(c, { userId: user.id, type: 'password_reset_requested', ip: req.ip });
    });
    // The token travels in the URL fragment, which browsers never send to servers or in Referer headers.
    const link = `${config.PUBLIC_ORIGIN}/reset-password#token=${token}`;
    await s.mailer
      .send(
        user.email,
        'Reset your Fresh Choice password',
        `A password reset was requested for your Fresh Choice account.\n\nOpen this link within 30 minutes to choose a new password:\n${link}\n\nIf you did not request this, you can ignore this email; your password stays the same.`,
      )
      .catch((err) => req.log.error({ err: err.message }, 'reset email failed'));
    return generic;
  });

  app.post('/api/auth/reset-password', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req) => {
    const body = z.object({ token: z.string().min(20).max(200), newPassword: z.string().min(1).max(256) }).parse(req.body);
    const invalid = new AppError(400, 'INVALID_TOKEN', 'This reset link is invalid or has expired. Request a new one.');
    return tx(async (c) => {
      const t = await one(
        c,
        `SELECT t.id, t.user_id, u.employee_number, u.email FROM auth_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.token_hash = $1 AND t.purpose = 'password_reset' AND t.used_at IS NULL AND t.expires_at > now()
            AND u.status = 'active'
          FOR UPDATE OF t`,
        [sha256(body.token)],
      );
      if (!t) throw invalid;
      const problem = passwordProblem(body.newPassword, { employeeNumber: t.employee_number, email: t.email });
      if (problem) throw badRequest(problem);
      await c.query('UPDATE auth_tokens SET used_at = now() WHERE id = $1', [t.id]);
      await c.query(
        `UPDATE users SET password_hash = $2, must_change_password = false, temp_password_expires_at = NULL,
                password_changed_at = now(), failed_login_count = 0, locked_until = NULL WHERE id = $1`,
        [t.user_id, await hashPassword(body.newPassword)],
      );
      await c.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'password_reset' WHERE user_id = $1 AND revoked_at IS NULL`, [t.user_id]);
      await securityEvent(c, { userId: t.user_id, type: 'password_reset_completed', ip: req.ip });
      return { ok: true };
    });
  });

  app.post('/api/auth/verify-email', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req) => {
    const body = z.object({ token: z.string().min(20).max(200) }).parse(req.body);
    return tx(async (c) => {
      const t = await one(
        c,
        `SELECT t.id, t.user_id, t.email FROM auth_tokens t JOIN users u ON u.id = t.user_id
          WHERE t.token_hash = $1 AND t.purpose = 'email_verification' AND t.used_at IS NULL AND t.expires_at > now()
            AND lower(u.email) = lower(t.email)
          FOR UPDATE OF t`,
        [sha256(body.token)],
      );
      if (!t) throw new AppError(400, 'INVALID_TOKEN', 'This verification link is invalid or has expired.');
      await c.query('UPDATE auth_tokens SET used_at = now() WHERE id = $1', [t.id]);
      await c.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [t.user_id]);
      await securityEvent(c, { userId: t.user_id, type: 'email_verified', ip: req.ip });
      return { ok: true };
    });
  });

  app.get('/api/auth/sessions', async (req) => {
    const p = requireUser(req);
    const rows = await many(
      db(),
      `SELECT id, created_at, last_seen_at, user_agent, host(ip) AS ip FROM auth_sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen_at DESC`,
      [p.id],
    );
    return rows.map((r) => ({ id: r.id, createdAt: r.created_at, lastSeenAt: r.last_seen_at, userAgent: r.user_agent, ip: r.ip, current: r.id === p.sessionId }));
  });

  app.post('/api/auth/sessions/:id/revoke', async (req) => {
    const p = requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const r = await db().query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, [id, p.id]);
    if (!r.rowCount) throw notFound('Session');
    await securityEvent(db(), { userId: p.id, type: 'session_revoked', ip: req.ip });
    return { ok: true };
  });

  app.post('/api/auth/sessions/revoke-others', async (req) => {
    const p = requireUser(req);
    const r = await db().query(
      `UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'user_revoked_others' WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
      [p.id, p.sessionId],
    );
    await securityEvent(db(), { userId: p.id, type: 'sessions_revoked_others', ip: req.ip, details: { count: r.rowCount } });
    await audit(db(), { actorId: p.id, action: 'auth.sessions.revoke_others', entityType: 'user', entityId: p.id, ip: req.ip });
    return { ok: true, revoked: r.rowCount };
  });
}
