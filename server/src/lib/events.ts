/**
 * Change events and notifications.
 *
 * Events are sent with pg_notify inside the same transaction as the change. PostgreSQL only
 * delivers them if the transaction commits, so a client is never told about a change that was
 * rolled back. Events carry identifiers only; clients refetch through the authorised API.
 */
import type { Db } from '../db/pool.js';
import { many } from '../db/pool.js';

export const EVENT_CHANNEL = 'fc_events';

export type EventType =
  | 'schedule'
  | 'availability'
  | 'cover'
  | 'sickness'
  | 'notification'
  | 'announcement'
  | 'employees'
  | 'settings';

export interface AppEvent {
  t: EventType;
  /** Branch the change belongs to: delivered to managers of that branch and admins. */
  b?: string;
  /** Specific users to inform. */
  u?: string[];
  /** Deliver to every member (employees and managers) of branch b. */
  all?: boolean;
}

export async function emit(client: Db, e: AppEvent): Promise<void> {
  // Keep payloads well under PostgreSQL's 8000-byte NOTIFY limit.
  const payload = { ...e, u: e.u?.slice(0, 150) };
  await client.query('SELECT pg_notify($1, $2)', [EVENT_CHANNEL, JSON.stringify(payload)]);
}

export interface NewNotification {
  recipients: string[];
  branchId?: string | null;
  type: string;
  title: string;
  body?: string | null;
  entityType?: string;
  entityId?: string | null;
  link?: string;
}

export async function notify(client: Db, n: NewNotification): Promise<void> {
  const recipients = [...new Set(n.recipients)].filter(Boolean);
  if (!recipients.length) return;
  await client.query(
    `INSERT INTO notifications (recipient_id, branch_id, type, title, body, entity_type, entity_id, link)
     SELECT r, $2, $3, $4, $5, $6, $7, $8 FROM unnest($1::uuid[]) AS r`,
    [recipients, n.branchId ?? null, n.type, n.title.slice(0, 200), n.body?.slice(0, 1000) ?? null, n.entityType ?? null, n.entityId ?? null, n.link ?? null],
  );
  await emit(client, { t: 'notification', u: recipients });
}

/** Active managers of a branch; falls back to system administrators if the branch has none. */
export async function branchManagers(client: Db, branchId: string): Promise<string[]> {
  const rows = await many<{ user_id: string }>(
    client,
    `SELECT m.user_id FROM branch_memberships m JOIN users u ON u.id = m.user_id
     WHERE m.branch_id = $1 AND m.membership_role = 'manager' AND m.is_active AND u.status = 'active'`,
    [branchId],
  );
  if (rows.length) return rows.map((r) => r.user_id);
  const admins = await many<{ user_id: string }>(
    client,
    `SELECT ur.user_id FROM user_roles ur JOIN users u ON u.id = ur.user_id
     WHERE ur.role_code = 'system_admin' AND u.status = 'active'`,
  );
  return admins.map((r) => r.user_id);
}
