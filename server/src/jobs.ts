/**
 * Periodic maintenance: cover-request expiry/completion and data retention (GDPR minimisation).
 * Safe to run on several instances at once: each run takes a transaction-level advisory lock.
 */
import type { FastifyBaseLogger } from 'fastify';
import { advisoryLock, many, tx } from './db/pool.js';
import { branchManagers, emit, notify } from './lib/events.js';

export async function runMaintenance(log?: FastifyBaseLogger, now: Date = new Date()): Promise<{ expired: number; completed: number }> {
  return tx(async (c) => {
    await advisoryLock(c, 'jobs', 'maintenance');
    // Open or pending requests whose shift has started without an approved replacement.
    const expired = await many(
      c,
      `UPDATE cover_requests cr SET status = 'cancelled', claimed_by = NULL, decision_note = 'The shift started before a replacement was approved', updated_at = now()
         FROM shift_assignments a
        WHERE a.id = cr.assignment_id AND cr.status IN ('open', 'pending') AND a.starts_at <= $1
        RETURNING cr.id, cr.branch_id, cr.kind`,
      [now],
    );
    for (const e of expired) {
      await c.query(`UPDATE cover_claims SET status = 'superseded', updated_at = now() WHERE cover_request_id = $1 AND status IN ('interested', 'claimed')`, [e.id]);
      if (e.kind === 'sickness') {
        await notify(c, { recipients: await branchManagers(c, e.branch_id), branchId: e.branch_id, type: 'cover_expired', title: 'A sick shift started without a replacement', entityType: 'cover_request', entityId: e.id, link: '/manage/cover' });
      }
      await emit(c, { t: 'cover', b: e.branch_id, all: true });
    }
    const completed = await many(
      c,
      `UPDATE cover_requests cr SET status = 'completed', updated_at = now()
         FROM shift_assignments a
        WHERE a.id = cr.replacement_assignment_id AND cr.status = 'approved' AND a.ends_at <= $1
        RETURNING cr.id`,
      [now],
    );
    // Retention.
    await c.query(`DELETE FROM auth_sessions WHERE (revoked_at IS NOT NULL OR expires_at < now()) AND coalesce(revoked_at, expires_at) < now() - interval '30 days'`);
    await c.query(`DELETE FROM auth_tokens WHERE expires_at < now() - interval '7 days'`);
    await c.query(`DELETE FROM security_events WHERE created_at < now() - make_interval(days => (SELECT retention_security_events_days FROM system_settings))`);
    await c.query(`DELETE FROM notifications WHERE read_at IS NOT NULL AND created_at < now() - make_interval(days => (SELECT retention_notifications_days FROM system_settings))`);
    if (expired.length || completed.length) log?.info({ expired: expired.length, completed: completed.length }, 'cover maintenance');
    return { expired: expired.length, completed: completed.length };
  });
}

export function startJobs(log: FastifyBaseLogger): () => void {
  const run = () => runMaintenance(log).catch((err) => log.error({ err: err.message }, 'maintenance failed'));
  const first = setTimeout(run, 5000);
  const timer = setInterval(run, 5 * 60 * 1000);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
