// Retention (capability C013): payloads and delivery metadata are kept for a bounded time per tenant.
//
//  1. Payload purge: events older than payload_retention_days whose deliveries are all terminal lose
//     their body; a tombstone (payload_purged_at, size, SHA-256) stays so history still makes sense.
//     A purged event can no longer be replayed (the API answers 409 payload_expired).
//  2. Metadata purge: events older than metadata_retention_days, again only when nothing is still
//     in flight, are deleted together with their deliveries and attempts. Audit records are kept.
//  3. Expired dashboard sessions and old login-failure rows are swept.
// Each tenant's work is one bounded batch per pass, so a large backlog never holds long locks.

import type { Db } from './db.ts';
import type { Clock } from './domain/clock.ts';
import { newId } from './domain/ids.ts';
import type { Metrics } from './obs/metrics.ts';

export interface RetentionResult {
  tenants: number;
  payloadsPurged: number;
  eventsDeleted: number;
  deliveriesDeleted: number;
  attemptsDeleted: number;
  sessionsSwept: number;
}

const DAY = 86_400_000;

export async function runRetention(
  db: Db,
  clock: Clock,
  opts: { batchSize?: number; metrics?: Metrics; tenantId?: string } = {},
): Promise<RetentionResult> {
  const now = clock.now();
  const batch = opts.batchSize ?? 500;
  const out: RetentionResult = { tenants: 0, payloadsPurged: 0, eventsDeleted: 0, deliveriesDeleted: 0, attemptsDeleted: 0, sessionsSwept: 0 };
  const tenants = await db.query<{ tenant_id: string; payload_retention_days: number; metadata_retention_days: number }>(
    `SELECT tenant_id, payload_retention_days, metadata_retention_days FROM tenants WHERE ($1::text IS NULL OR tenant_id = $1)`,
    [opts.tenantId ?? null],
  );
  for (const t of tenants) {
    out.tenants++;
    const payloadCutoff = new Date(now.getTime() - t.payload_retention_days * DAY);
    const metaCutoff = new Date(now.getTime() - t.metadata_retention_days * DAY);
    const r = await db.tx(async (q) => {
      const purged = await q.query<{ event_id: string }>(
        `UPDATE events SET payload = NULL, payload_purged_at = $3
         WHERE tenant_id = $1 AND event_id IN (
           SELECT e.event_id FROM events e
           WHERE e.tenant_id = $1 AND e.created_at < $2 AND e.payload IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.tenant_id = e.tenant_id AND d.event_id = e.event_id
                             AND d.status IN ('PENDING', 'LEASED', 'RETRY_WAIT'))
           ORDER BY e.created_at LIMIT $4)
         RETURNING event_id`,
        [t.tenant_id, payloadCutoff, now, batch],
      );
      const old = await q.query<{ event_id: string }>(
        `SELECT e.event_id FROM events e
         WHERE e.tenant_id = $1 AND e.created_at < $2
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.tenant_id = e.tenant_id AND d.event_id = e.event_id
                           AND d.status IN ('PENDING', 'LEASED', 'RETRY_WAIT'))
         ORDER BY e.created_at LIMIT $3`,
        [t.tenant_id, metaCutoff, batch],
      );
      let attempts = 0;
      let deliveries = 0;
      let events = 0;
      if (old.length) {
        const ids = old.map((o) => o.event_id);
        attempts = (
          await q.query(
            `DELETE FROM attempts WHERE delivery_id IN (SELECT delivery_id FROM deliveries WHERE tenant_id = $1 AND event_id = ANY($2::text[]))
             RETURNING attempt_no`,
            [t.tenant_id, ids],
          )
        ).length;
        deliveries = (await q.query('DELETE FROM deliveries WHERE tenant_id = $1 AND event_id = ANY($2::text[]) RETURNING delivery_id', [t.tenant_id, ids])).length;
        events = (await q.query('DELETE FROM events WHERE tenant_id = $1 AND event_id = ANY($2::text[]) RETURNING event_id', [t.tenant_id, ids])).length;
      }
      if (purged.length || events) {
        await q.query(
          `INSERT INTO audit (audit_id, tenant_id, actor, action, target_id, reason, action_key, detail, created_at)
           VALUES ($1, $2, 'system (retention)', 'retention.run', $2, $3, NULL, $4, $5)`,
          [
            newId('aud'),
            t.tenant_id,
            `payload ${t.payload_retention_days}d, metadata ${t.metadata_retention_days}d`,
            JSON.stringify({ payloads_purged: purged.length, events_deleted: events, deliveries_deleted: deliveries, attempts_deleted: attempts }),
            now,
          ],
        );
      }
      return { purged: purged.length, events, deliveries, attempts };
    });
    out.payloadsPurged += r.purged;
    out.eventsDeleted += r.events;
    out.deliveriesDeleted += r.deliveries;
    out.attemptsDeleted += r.attempts;
  }
  out.sessionsSwept = (
    await db.query('DELETE FROM sessions WHERE expires_at < $1 OR revoked_at IS NOT NULL RETURNING session_hash', [now])
  ).length;
  await db.query('DELETE FROM login_failures WHERE failed_at < $1', [new Date(now.getTime() - DAY)]);
  await db.query('DELETE FROM worker_heartbeats WHERE last_seen < $1', [new Date(now.getTime() - 7 * DAY)]);
  if (opts.metrics) {
    opts.metrics.retention.inc({ kind: 'payload_purged' }, out.payloadsPurged);
    opts.metrics.retention.inc({ kind: 'event_deleted' }, out.eventsDeleted);
    opts.metrics.retention.inc({ kind: 'delivery_deleted' }, out.deliveriesDeleted);
    opts.metrics.retention.inc({ kind: 'attempt_deleted' }, out.attemptsDeleted);
  }
  return out;
}
