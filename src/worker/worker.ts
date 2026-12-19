// Delivery worker: recover expired leases, claim due work fairly, sign and send through the
// pinned transport, classify, finalize with lease fencing. Network I/O always happens OUTSIDE a
// database transaction; every state change happens INSIDE one.

import os from 'node:os';
import type { Db } from '../db.ts';
import type { Clock, Random } from '../domain/clock.ts';
import { newId } from '../domain/ids.ts';
import { checkDestination, type DestinationPolicy } from '../domain/policy.ts';
import { classify, decideRetry, parseRetryAfter, type RetryPolicy } from '../domain/retry.ts';
import { buildHeaders, sign } from '../domain/signing.ts';
import type { WorkerConfig } from '../config.ts';
import type { Metrics } from '../obs/metrics.ts';
import type { LogFn } from '../obs/logger.ts';
import { decryptSecret } from '../secrets.ts';
import { VERSION } from '../version.ts';
import { createTransport, type Transport } from './transport.ts';

export interface Claim {
  tenantId: string;
  deliveryId: string;
  eventId: string;
  endpointId: string;
  targetUrl: string;
  generation: number;
  attemptNo: number;
  leaseToken: string;
  deadline: Date;
  payload: Uint8Array | null;
}

export interface TickSummary {
  recovered: number;
  expired: number;
  claimed: number;
  results: Record<string, number>; // final state per finished attempt, plus "stale" and "released"
}

export interface WorkerDeps {
  db: Db;
  clock: Clock;
  random: Random;
  masterKey: Buffer;
  destinations: DestinationPolicy;
  retry: RetryPolicy;
  config: WorkerConfig;
  log?: LogFn;
  metrics?: Metrics;
  /** Swappable transport (tests); defaults to the DNS-pinned HTTP(S) transport. */
  transport?: Transport;
  workerId?: string;
}

type FinalState = 'SUCCEEDED' | 'FAILED' | 'FAILED_UNKNOWN' | 'RETRY_WAIT' | 'CANCELLED';

/** Advisory lock key that serializes claim decisions so the global and per-destination caps are exact. */
export const CLAIM_LOCK = 80_080_001;

export class Worker {
  readonly workerId: string;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private ticking: Promise<unknown> | undefined;
  private lastBeat = 0;
  private inFlight = 0;
  private finalized = 0;
  private readonly transport: Transport;
  totals: Record<string, number> = {};

  constructor(private d: WorkerDeps) {
    this.workerId = d.workerId ?? newId('wrk', 6);
    this.transport = d.transport ?? createTransport();
  }

  private log(msg: string, fields?: Record<string, unknown>) {
    this.d.log?.(msg, { worker: this.workerId, ...fields });
  }

  /** One full pass: heartbeat, recover, expire, claim, deliver everything claimed. Deterministic with a fake clock. */
  async tick(): Promise<TickSummary> {
    await this.heartbeat();
    const recovered = await this.recoverExpired();
    const expired = await this.expireOverdue();
    const claims = await this.claim();
    const results: Record<string, number> = {};
    await runBounded(claims, this.d.config.concurrency, async (c) => {
      this.inFlight++;
      try {
        const r = await this.deliver(c);
        results[r] = (results[r] ?? 0) + 1;
        this.totals[r] = (this.totals[r] ?? 0) + 1;
      } finally {
        this.inFlight--;
      }
    });
    return { recovered, expired, claimed: claims.length, results };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      try {
        this.ticking = this.tick();
        const s = (await this.ticking) as TickSummary;
        // If we were busy, go again immediately; otherwise wait for the poll interval.
        this.timer = setTimeout(loop, s.claimed > 0 || s.recovered > 0 ? 0 : this.d.config.pollMs);
      } catch (e) {
        this.log('tick failed', { error: (e as Error).message });
        this.timer = setTimeout(loop, this.d.config.pollMs);
      }
    };
    void loop();
  }

  async stop(): Promise<void> {
    const wasRunning = this.running;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.ticking?.catch(() => {});
    if (wasRunning) {
      await this.d.db
        .query('UPDATE worker_heartbeats SET stopped_at = $2, in_flight = 0 WHERE worker_id = $1', [this.workerId, this.d.clock.now()])
        .catch(() => {});
    }
  }

  /** Upsert this worker's heartbeat row at most every heartbeatMs. Readiness and /workers read it. */
  async heartbeat(force = false): Promise<void> {
    const now = this.d.clock.now();
    if (!force && this.lastBeat && now.getTime() - this.lastBeat < this.d.config.heartbeatMs) return;
    this.lastBeat = now.getTime();
    await this.d.db.query(
      `INSERT INTO worker_heartbeats (worker_id, hostname, version, started_at, last_seen, in_flight, finalized)
       VALUES ($1, $2, $3, $4, $4, $5, $6)
       ON CONFLICT (worker_id) DO UPDATE SET last_seen = $4, in_flight = $5, finalized = $6, stopped_at = NULL`,
      [this.workerId, os.hostname().slice(0, 64), VERSION, now, this.inFlight, this.finalized],
    );
  }

  /** LEASED rows whose lease ran out: the outcome of that attempt is UNKNOWN. Requeue within budget. */
  async recoverExpired(): Promise<number> {
    const now = this.d.clock.now();
    const n = await this.d.db.tx(async (q) => {
      const rows = await q.query<{ delivery_id: string; generation: number; attempt_count: number; deadline_at: Date }>(
        `SELECT delivery_id, generation, attempt_count, deadline_at FROM deliveries
         WHERE status = 'LEASED' AND lease_until < $1 ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED`,
        [now],
      );
      for (const r of rows) {
        await q.query(
          `UPDATE attempts SET outcome = 'UNKNOWN', uncertain = true, ended_at = $4,
             reason = 'lease expired before the outcome was recorded'
           WHERE delivery_id = $1 AND generation = $2 AND attempt_no = $3 AND outcome = 'STARTED'`,
          [r.delivery_id, r.generation, r.attempt_count, now],
        );
        const decision = decideRetry({
          attemptsMade: r.attempt_count,
          now,
          deadline: new Date(r.deadline_at),
          policy: this.d.retry,
          random: this.d.random,
        });
        if (decision.kind === 'retry') {
          await q.query(
            `UPDATE deliveries SET status = 'RETRY_WAIT', lease_token = NULL, lease_until = NULL, next_due_at = $2,
               last_reason = 'previous attempt outcome unknown (lease expired)', updated_at = $3 WHERE delivery_id = $1`,
            [r.delivery_id, decision.dueAt, now],
          );
          this.d.metrics?.transitions.inc({ to: 'RETRY_WAIT' });
        } else {
          await q.query(
            `UPDATE deliveries SET status = 'FAILED_UNKNOWN', lease_token = NULL, lease_until = NULL, next_due_at = NULL,
               last_reason = $2, updated_at = $3 WHERE delivery_id = $1`,
            [r.delivery_id, `last outcome unknown; ${decision.reason}`, now],
          );
          this.d.metrics?.transitions.inc({ to: 'FAILED_UNKNOWN' });
        }
        this.d.metrics?.recovered.inc();
        this.log('recovered expired lease', { delivery: r.delivery_id, next: decision.kind });
      }
      return rows.length;
    });
    return n;
  }

  /** RETRY_WAIT rows whose retry window closed while they waited: terminal FAILED, never sent late. */
  async expireOverdue(): Promise<number> {
    const now = this.d.clock.now();
    const rows = await this.d.db.query<{ delivery_id: string }>(
      `UPDATE deliveries SET status = 'FAILED', next_due_at = NULL, updated_at = $1,
         last_reason = coalesce(last_reason || '; ', '') || 'retry window ended before the next attempt'
       WHERE status = 'RETRY_WAIT' AND deadline_at < $1
       RETURNING delivery_id`,
      [now],
    );
    if (rows.length) this.d.metrics?.transitions.inc({ to: 'FAILED' }, rows.length);
    return rows.length;
  }

  /**
   * Claim due rows fairly and within the global / per-destination caps.
   *  - Fairness: candidates are ranked per tenant (row_number over tenant) and interleaved, and no
   *    tenant takes more than perTenantBatchShare of a batch while others are waiting.
   *  - Caps: a transaction-scoped advisory lock serializes claim decisions across workers, so the
   *    LEASED counts read here are exact; row locks (SKIP LOCKED) still guard each delivery.
   *  - Paused endpoints keep their queue but are not claimed.
   */
  async claim(): Promise<Claim[]> {
    const now = this.d.clock.now();
    const cfg = this.d.config;
    return this.d.db.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock($1)', [CLAIM_LOCK]);
      const [{ n: leasedTotal } = { n: 0 }] = await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'LEASED'`);
      const room = Math.min(cfg.batchSize, cfg.globalConcurrency - leasedTotal);
      if (room <= 0) return [];
      const tenants = await q.query<{ n: number }>(
        `SELECT count(DISTINCT tenant_id)::int AS n FROM deliveries WHERE status IN ('PENDING', 'RETRY_WAIT') AND next_due_at <= $1`,
        [now],
      );
      const waitingTenants = tenants[0]?.n ?? 0;
      if (waitingTenants === 0) return [];
      const perTenant = waitingTenants > 1 ? Math.max(1, Math.ceil(room * cfg.perTenantBatchShare)) : room;

      const rows = await q.query<{
        tenant_id: string;
        delivery_id: string;
        event_id: string;
        endpoint_id: string;
        target_url: string;
        generation: number;
        attempt_count: number;
        deadline_at: Date;
        payload: Uint8Array | null;
      }>(
        `WITH ranked AS (
           SELECT d.delivery_id,
                  row_number() OVER (PARTITION BY d.tenant_id ORDER BY d.next_due_at, d.delivery_id) AS rn
           FROM deliveries d
           JOIN endpoints ep ON ep.tenant_id = d.tenant_id AND ep.endpoint_id = d.endpoint_id
           WHERE d.status IN ('PENDING', 'RETRY_WAIT') AND d.next_due_at <= $1 AND ep.status <> 'PAUSED'
         )
         SELECT d.tenant_id, d.delivery_id, d.event_id, d.endpoint_id, d.target_url, d.generation, d.attempt_count,
                d.deadline_at, e.payload
         FROM ranked r
         JOIN deliveries d ON d.delivery_id = r.delivery_id
         JOIN events e ON e.tenant_id = d.tenant_id AND e.event_id = d.event_id
         WHERE r.rn <= $3
         ORDER BY r.rn, d.next_due_at, d.delivery_id
         LIMIT $2
         FOR UPDATE OF d SKIP LOCKED`,
        [now, room * 4, perTenant],
      );
      if (rows.length === 0) return [];
      // Per-destination cap, counted across every worker through the LEASED rows.
      const leased = await q.query<{ endpoint_id: string; n: number }>(
        `SELECT endpoint_id, count(*)::int AS n FROM deliveries WHERE status = 'LEASED' GROUP BY endpoint_id`,
      );
      const busy = new Map(leased.map((r) => [r.endpoint_id, r.n]));
      const out: Claim[] = [];
      for (const r of rows) {
        if (out.length >= room) break;
        const n = busy.get(r.endpoint_id) ?? 0;
        if (n >= cfg.perDestination) continue;
        busy.set(r.endpoint_id, n + 1);
        const token = newId('lease');
        const attemptNo = r.attempt_count + 1;
        await q.query(
          `UPDATE deliveries SET status = 'LEASED', lease_token = $2, lease_until = $3, next_due_at = NULL,
             attempt_count = $4, updated_at = $5 WHERE delivery_id = $1`,
          [r.delivery_id, token, new Date(now.getTime() + cfg.leaseMs), attemptNo, now],
        );
        await q.query(
          `INSERT INTO attempts (delivery_id, generation, attempt_no, started_at, outcome, worker_id)
           VALUES ($1, $2, $3, $4, 'STARTED', $5)`,
          [r.delivery_id, r.generation, attemptNo, now, this.workerId],
        );
        this.d.metrics?.transitions.inc({ to: 'LEASED' });
        out.push({
          tenantId: r.tenant_id,
          deliveryId: r.delivery_id,
          eventId: r.event_id,
          endpointId: r.endpoint_id,
          targetUrl: r.target_url,
          generation: r.generation,
          attemptNo,
          leaseToken: token,
          deadline: new Date(r.deadline_at),
          payload: r.payload,
        });
      }
      return out;
    });
  }

  /** Revalidate, sign, send, classify, finalize. Returns the resulting delivery state (or "stale"/"released"). */
  async deliver(c: Claim): Promise<string> {
    const ep = await this.d.db.query<{ status: string }>(
      'SELECT status FROM endpoints WHERE tenant_id = $1 AND endpoint_id = $2',
      [c.tenantId, c.endpointId],
    );
    const status = ep[0]?.status;
    if (status === 'PAUSED') return this.release(c, 'endpoint paused before send; nothing was sent');
    if (status !== 'ACTIVE') {
      return this.finalize(c, { state: 'CANCELLED', outcome: 'CANCELLED', reason: 'endpoint disabled before send' });
    }
    if (!c.payload) {
      return this.finalize(c, { state: 'FAILED', outcome: 'PERMANENT', reason: 'payload no longer retained' });
    }
    const policy = checkDestination(c.targetUrl, this.d.destinations);
    if (!policy.ok) {
      return this.finalize(c, { state: 'FAILED', outcome: 'PERMANENT', reason: `destination policy: ${policy.reason}` });
    }
    const keys = await this.d.db.query<{ key_id: string; secret_ciphertext: string }>(
      `SELECT key_id, secret_ciphertext FROM signing_keys WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'ACTIVE'`,
      [c.tenantId, c.endpointId],
    );
    const key = keys[0];
    if (!key) return this.finalize(c, { state: 'FAILED', outcome: 'PERMANENT', reason: 'no active signing key for the endpoint' });

    const timestamp = Math.floor(this.d.clock.now().getTime() / 1000);
    const secret = decryptSecret(this.d.masterKey, key.secret_ciphertext);
    const headers = buildHeaders({
      deliveryId: c.deliveryId,
      eventId: c.eventId,
      timestamp,
      keyId: key.key_id,
      signature: sign(secret, c.deliveryId, timestamp, c.payload),
    });

    const started = performance.now();
    const observed = await this.transport({
      url: c.targetUrl,
      headers,
      body: c.payload,
      timeoutMs: this.d.config.timeoutMs,
      connectTimeoutMs: this.d.config.connectTimeoutMs,
      maxBytes: this.d.config.maxResponseBytes,
      demo: policy.demo,
    });
    const durationMs = Math.round(performance.now() - started);
    const cls = classify(observed);
    const base = { statusCode: observed.status ?? null, durationMs, uncertain: cls.uncertain, keyId: key.key_id };
    this.d.metrics?.attemptSeconds.observe({ outcome: cls.cls }, durationMs / 1000);

    if (cls.cls === 'SUCCESS') return this.finalize(c, { ...base, state: 'SUCCEEDED', outcome: 'SUCCESS', reason: cls.reason });
    if (cls.cls === 'PERMANENT') return this.finalize(c, { ...base, state: 'FAILED', outcome: 'PERMANENT', reason: cls.reason });

    const now = this.d.clock.now();
    const hintMs =
      observed.status === 429 || observed.status === 503 ? parseRetryAfter(observed.retryAfter, now) : undefined;
    const decision = decideRetry({ attemptsMade: c.attemptNo, now, deadline: c.deadline, hintMs, policy: this.d.retry, random: this.d.random });
    if (decision.kind === 'retry') {
      return this.finalize(c, { ...base, state: 'RETRY_WAIT', outcome: 'TRANSIENT', reason: cls.reason, dueAt: decision.dueAt });
    }
    return this.finalize(c, {
      ...base,
      state: cls.uncertain ? 'FAILED_UNKNOWN' : 'FAILED',
      outcome: 'TRANSIENT',
      reason: `${cls.reason}; ${decision.reason}`,
    });
  }

  /**
   * Give a lease back without an attempt (endpoint paused between claim and send). Nothing was sent,
   * so the STARTED attempt row is removed and the attempt budget is restored.
   */
  async release(c: Claim, reason: string): Promise<string> {
    const now = this.d.clock.now();
    const ok = await this.d.db.tx(async (q) => {
      const upd = await q.query(
        `UPDATE deliveries SET status = 'RETRY_WAIT', lease_token = NULL, lease_until = NULL, next_due_at = $4,
           attempt_count = attempt_count - 1, last_reason = $5, updated_at = $4
         WHERE delivery_id = $1 AND lease_token = $2 AND generation = $3 AND status = 'LEASED' RETURNING delivery_id`,
        [c.deliveryId, c.leaseToken, c.generation, now, reason],
      );
      if (upd.length === 0) return false;
      await q.query(`DELETE FROM attempts WHERE delivery_id = $1 AND generation = $2 AND attempt_no = $3 AND outcome = 'STARTED'`, [
        c.deliveryId,
        c.generation,
        c.attemptNo,
      ]);
      return true;
    });
    if (!ok) {
      this.d.metrics?.staleFinalize.inc();
      return 'stale';
    }
    this.d.metrics?.transitions.inc({ to: 'RETRY_WAIT' });
    return 'released';
  }

  /**
   * Write the attempt result and the delivery state together, but only if this worker still owns
   * the lease (same token, same generation, still LEASED). A stale worker cannot overwrite the new owner.
   */
  async finalize(
    c: Claim,
    r: {
      state: FinalState;
      outcome: 'SUCCESS' | 'TRANSIENT' | 'PERMANENT' | 'CANCELLED';
      reason: string;
      statusCode?: number | null;
      durationMs?: number;
      uncertain?: boolean;
      dueAt?: Date;
      keyId?: string;
    },
  ): Promise<string> {
    const now = this.d.clock.now();
    const ok = await this.d.db.tx(async (q) => {
      const upd = await q.query(
        `UPDATE deliveries SET status = $4, lease_token = NULL, lease_until = NULL, next_due_at = $5,
           last_reason = $6, updated_at = $7
         WHERE delivery_id = $1 AND lease_token = $2 AND generation = $3 AND status = 'LEASED'
         RETURNING delivery_id`,
        [c.deliveryId, c.leaseToken, c.generation, r.state, r.state === 'RETRY_WAIT' ? r.dueAt : null, r.state === 'SUCCEEDED' ? null : r.reason, now],
      );
      if (upd.length === 0) return false;
      await q.query(
        `UPDATE attempts SET outcome = $4, status_code = $5, duration_ms = $6, uncertain = $7, reason = $8, ended_at = $9, key_id = $10
         WHERE delivery_id = $1 AND generation = $2 AND attempt_no = $3`,
        [c.deliveryId, c.generation, c.attemptNo, r.outcome, r.statusCode ?? null, r.durationMs ?? null, r.uncertain ?? false, r.reason, now, r.keyId ?? null],
      );
      return true;
    });
    if (!ok) {
      this.d.metrics?.staleFinalize.inc();
      this.log('stale finalize ignored (lease lost)', { delivery: c.deliveryId, attempt: c.attemptNo });
      return 'stale';
    }
    this.finalized++;
    this.d.metrics?.attempts.inc({ outcome: r.outcome });
    this.d.metrics?.transitions.inc({ to: r.state });
    return r.state;
  }
}

async function runBounded<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}
