/**
 * Sessions, the request principal, CSRF/origin protection and authorisation guards.
 *
 * Authorisation is always decided here on the server, from the database, for every request.
 * Branch scope comes from active branch memberships; the frontend only hides what the API
 * would refuse anyway.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { db, many, one, type Db } from '../db/pool.js';
import { randomToken, safeEqual, sha256 } from '../lib/crypto.js';
import { AppError, forbidden, notFound, unauthorized } from '../lib/errors.js';

export type Role = 'system_admin' | 'branch_manager' | 'employee';

export interface Membership {
  branchId: string;
  branchName: string;
  role: 'employee' | 'manager';
  canEditRequirements: boolean;
  canManageEmployees: boolean;
}

export interface SessionUser {
  id: string;
  employeeNumber: string;
  firstName: string;
  lastName: string;
  email: string | null;
  emailVerified: boolean;
  mustChangePassword: boolean;
}

export class Principal {
  constructor(
    public readonly sessionId: string,
    public readonly csrfToken: string,
    public readonly user: SessionUser,
    public readonly roles: Set<Role>,
    public readonly memberships: Membership[],
  ) {}

  get id() {
    return this.user.id;
  }

  get isAdmin() {
    return this.roles.has('system_admin');
  }

  get isManager() {
    return this.isAdmin || this.memberships.some((m) => m.role === 'manager');
  }

  managerBranchIds(perm?: 'requirements' | 'employees'): string[] {
    return this.memberships
      .filter((m) => m.role === 'manager')
      .filter((m) => !perm || (perm === 'requirements' ? m.canEditRequirements : m.canManageEmployees))
      .map((m) => m.branchId);
  }

  employeeBranchIds(): string[] {
    return this.memberships.filter((m) => m.role === 'employee').map((m) => m.branchId);
  }

  canManageBranch(branchId: string, perm?: 'requirements' | 'employees'): boolean {
    return this.isAdmin || this.managerBranchIds(perm).includes(branchId);
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export function cookieName(config: AppConfig) {
  // __Host- prefix: secure, path=/, no Domain attribute, so subdomains cannot set or read it.
  return config.cookieSecure ? '__Host-fc_session' : 'fc_session';
}

export async function createSession(
  client: Db,
  reply: FastifyReply,
  config: AppConfig,
  userId: string,
  req: FastifyRequest,
): Promise<{ id: string; csrfToken: string }> {
  const token = randomToken(32);
  const csrf = randomToken(24);
  const settings = await one<{ session_absolute_days: number }>(client, 'SELECT session_absolute_days FROM system_settings');
  const days = settings?.session_absolute_days ?? 30;
  const row = await one<{ id: string }>(
    client,
    `INSERT INTO auth_sessions (user_id, token_hash, csrf_token, expires_at, ip, user_agent)
     VALUES ($1, $2, $3, now() + make_interval(days => $4), $5, $6) RETURNING id`,
    [userId, sha256(token), csrf, days, req.ip, (req.headers['user-agent'] ?? '').slice(0, 400)],
  );
  reply.setCookie(cookieName(config), token, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: days * 86400,
  });
  return { id: row!.id, csrfToken: csrf };
}

export function clearSessionCookie(reply: FastifyReply, config: AppConfig) {
  reply.clearCookie(cookieName(config), { path: '/', secure: config.cookieSecure, httpOnly: true, sameSite: 'lax' });
}

export async function loadMemberships(client: Db, userId: string): Promise<Membership[]> {
  const rows = await many(
    client,
    `SELECT m.branch_id, b.name, m.membership_role, m.can_edit_requirements, m.can_manage_employees
       FROM branch_memberships m JOIN branches b ON b.id = m.branch_id
      WHERE m.user_id = $1 AND m.is_active AND b.is_active
      ORDER BY b.name`,
    [userId],
  );
  return rows.map((r) => ({
    branchId: r.branch_id,
    branchName: r.name,
    role: r.membership_role,
    canEditRequirements: r.can_edit_requirements,
    canManageEmployees: r.can_manage_employees,
  }));
}

async function loadPrincipal(token: string): Promise<Principal | null> {
  const row = await one(
    db(),
    `SELECT s.id AS session_id, s.csrf_token, s.last_seen_at, u.id, u.employee_number, u.first_name, u.last_name,
            u.email, u.email_verified_at, u.must_change_password
       FROM auth_sessions s
       JOIN users u ON u.id = s.user_id
       CROSS JOIN system_settings st
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
        AND s.last_seen_at > now() - make_interval(mins => st.session_idle_minutes)
        AND u.status = 'active'`,
    [sha256(token)],
  );
  if (!row) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60000) {
    await db().query('UPDATE auth_sessions SET last_seen_at = now() WHERE id = $1', [row.session_id]);
  }
  const roles = await many<{ role_code: Role }>(db(), 'SELECT role_code FROM user_roles WHERE user_id = $1', [row.id]);
  return new Principal(
    row.session_id,
    row.csrf_token,
    {
      id: row.id,
      employeeNumber: row.employee_number,
      firstName: row.first_name,
      lastName: row.last_name,
      email: row.email,
      emailVerified: Boolean(row.email_verified_at),
      mustChangePassword: row.must_change_password,
    },
    new Set(roles.map((r) => r.role_code)),
    await loadMemberships(db(), row.id),
  );
}

// Routes reachable while a password change is pending.
const PASSWORD_CHANGE_ALLOWED = new Set(['/api/auth/me', '/api/auth/logout', '/api/auth/change-password']);
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function registerAuthHooks(app: FastifyInstance, config: AppConfig) {
  app.decorateRequest('principal', null);

  app.addHook('onRequest', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    const token = req.cookies[cookieName(config)];
    req.principal = token ? await loadPrincipal(token) : null;
  });

  app.addHook('preHandler', async (req) => {
    if (!req.url.startsWith('/api/')) return;
    if (UNSAFE.has(req.method)) {
      // 1. Origin check against the configured public origin (blocks cross-site form posts).
      let origin = req.headers.origin;
      if (!origin && req.headers.referer) {
        try {
          origin = new URL(req.headers.referer).origin;
        } catch {
          origin = 'invalid';
        }
      }
      if (origin && origin !== config.PUBLIC_ORIGIN) throw new AppError(403, 'BAD_ORIGIN', 'Request origin not allowed.');
      // 2. Synchroniser token for authenticated requests.
      if (req.principal) {
        const header = req.headers['x-csrf-token'];
        if (typeof header !== 'string' || !safeEqual(header, req.principal.csrfToken)) {
          throw new AppError(403, 'CSRF', 'Your session token is missing or out of date. Reload the page and try again.');
        }
      }
    }
    const route = req.routeOptions.url ?? '';
    if (req.principal?.user.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.has(route)) {
      throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Choose a new password before continuing.');
    }
  });
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

export function requireUser(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

export function requireAdmin(req: FastifyRequest): Principal {
  const p = requireUser(req);
  if (!p.isAdmin) throw forbidden();
  return p;
}

export function requireManager(req: FastifyRequest): Principal {
  const p = requireUser(req);
  if (!p.isManager) throw forbidden();
  return p;
}

export function requireBranchManager(req: FastifyRequest, branchId: string, perm?: 'requirements' | 'employees'): Principal {
  const p = requireUser(req);
  if (!p.canManageBranch(branchId, perm)) throw forbidden('You do not manage this branch.');
  return p;
}

/** Branch filter for list queries: null = all branches (admin). */
export function managedScope(p: Principal): string[] | null {
  return p.isAdmin ? null : p.managerBranchIds();
}

/**
 * Whether the principal may view/manage an employee: themselves, an admin, or a manager of a
 * branch where the employee is an active member. Unknown and out-of-scope ids look the same.
 */
export async function assertCanManageEmployee(client: Db, p: Principal, employeeId: string, perm?: 'employees'): Promise<void> {
  if (p.isAdmin) {
    const exists = await one(client, 'SELECT 1 FROM users WHERE id = $1', [employeeId]);
    if (!exists) throw notFound('Employee');
    return;
  }
  const branches = p.managerBranchIds(perm);
  if (!branches.length) throw notFound('Employee');
  const ok = await one(
    client,
    `SELECT 1 FROM branch_memberships WHERE user_id = $1 AND branch_id = ANY($2::uuid[]) AND is_active`,
    [employeeId, branches],
  );
  if (!ok) throw notFound('Employee');
}
