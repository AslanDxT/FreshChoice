import type { Db } from '../db/pool.js';
import { one } from '../db/pool.js';
import { generateTemporaryPassword, hashPassword } from '../lib/crypto.js';
import { conflict } from '../lib/errors.js';
import type { Role } from '../auth/principal.js';

export interface NewUser {
  employeeNumber: string;
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  roles: Role[];
  homeBranchId?: string | null;
  createdBy: string | null;
  /** Set for the bootstrap administrator, who chooses a password directly. */
  password?: string;
}

/**
 * Creates the user, profile and roles. Without `password`, a temporary password is generated,
 * stored only as an Argon2id hash, and returned once so it can be handed to the employee.
 */
export async function createUserRecord(client: Db, u: NewUser): Promise<{ id: string; temporaryPassword: string | null; expiresAt: string | null }> {
  const dup = await one(client, 'SELECT 1 FROM users WHERE lower(employee_number) = lower($1)', [u.employeeNumber]);
  if (dup) throw conflict('This employee number is already in use.', 'EMPLOYEE_NUMBER_TAKEN');
  if (u.email) {
    const dupEmail = await one(client, 'SELECT 1 FROM users WHERE lower(email) = lower($1)', [u.email]);
    if (dupEmail) throw conflict('This email address is already in use.', 'EMAIL_TAKEN');
  }
  const settings = await one<{ temp_password_ttl_hours: number }>(client, 'SELECT temp_password_ttl_hours FROM system_settings');
  const temporaryPassword = u.password ? null : generateTemporaryPassword();
  const passwordHash = await hashPassword(u.password ?? temporaryPassword!);
  const row = await one<{ id: string; temp_password_expires_at: string | null }>(
    client,
    `INSERT INTO users (employee_number, email, first_name, last_name, password_hash, must_change_password,
                        temp_password_expires_at, password_changed_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 THEN now() + make_interval(hours => $7) END,
             CASE WHEN $6 THEN NULL ELSE now() END, $8)
     RETURNING id, temp_password_expires_at`,
    [u.employeeNumber, u.email ?? null, u.firstName, u.lastName, passwordHash, !u.password, settings?.temp_password_ttl_hours ?? 72, u.createdBy],
  );
  const id = row!.id;
  await client.query('INSERT INTO employee_profiles (user_id, phone, home_branch_id) VALUES ($1, $2, $3)', [id, u.phone ?? null, u.homeBranchId ?? null]);
  for (const role of new Set(u.roles)) {
    await client.query('INSERT INTO user_roles (user_id, role_code, granted_by) VALUES ($1, $2, $3)', [id, role, u.createdBy]);
  }
  if (temporaryPassword) {
    await client.query('INSERT INTO temporary_credentials (user_id, issued_by, expires_at) VALUES ($1, $2, $3)', [id, u.createdBy, row!.temp_password_expires_at]);
  }
  await client.query(
    'INSERT INTO account_status_history (user_id, old_status, new_status, changed_by, reason) VALUES ($1, NULL, $2, $3, $4)',
    [id, 'active', u.createdBy, 'Account created'],
  );
  return { id, temporaryPassword, expiresAt: row!.temp_password_expires_at };
}

/** Issues a new temporary password, invalidates the previous one and signs the user out everywhere. */
export async function issueTemporaryPassword(client: Db, userId: string, issuedBy: string): Promise<{ temporaryPassword: string; expiresAt: string }> {
  const settings = await one<{ temp_password_ttl_hours: number }>(client, 'SELECT temp_password_ttl_hours FROM system_settings');
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const row = await one<{ temp_password_expires_at: string }>(
    client,
    `UPDATE users SET password_hash = $2, must_change_password = true,
            temp_password_expires_at = now() + make_interval(hours => $3),
            failed_login_count = 0, locked_until = NULL, updated_at = now()
      WHERE id = $1 RETURNING temp_password_expires_at`,
    [userId, passwordHash, settings?.temp_password_ttl_hours ?? 72],
  );
  await client.query(
    `UPDATE temporary_credentials SET invalidated_at = now() WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [userId],
  );
  await client.query('INSERT INTO temporary_credentials (user_id, issued_by, expires_at) VALUES ($1, $2, $3)', [userId, issuedBy, row!.temp_password_expires_at]);
  await client.query(`UPDATE auth_sessions SET revoked_at = now(), revoked_reason = 'password_reset_by_manager' WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
  return { temporaryPassword, expiresAt: row!.temp_password_expires_at };
}
