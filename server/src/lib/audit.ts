import type { Db } from '../db/pool.js';

export interface AuditEntry {
  actorId: string | null;
  action: string;
  entityType?: string;
  entityId?: string | null;
  branchId?: string | null;
  ip?: string | null;
  details?: Record<string, unknown>;
}

/** Never put passwords, tokens or medical information in details. */
export async function audit(client: Db, e: AuditEntry): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, branch_id, ip, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.actorId, e.action, e.entityType ?? null, e.entityId ?? null, e.branchId ?? null, e.ip ?? null, e.details ? JSON.stringify(e.details) : null],
  );
}

export async function securityEvent(
  client: Db,
  e: { userId: string | null; type: string; ip?: string | null; userAgent?: string | null; details?: Record<string, unknown> },
): Promise<void> {
  await client.query(
    `INSERT INTO security_events (user_id, event_type, ip, user_agent, details) VALUES ($1, $2, $3, $4, $5)`,
    [e.userId, e.type, e.ip ?? null, e.userAgent?.slice(0, 400) ?? null, e.details ? JSON.stringify(e.details) : null],
  );
}
