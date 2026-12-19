// Tenant-scoped repository and management operations. Every query that touches a tenant's
// objects filters by tenant_id; a foreign object looks exactly like a missing one (404).

import type { Db, Queryable } from './db.ts';
import type { Clock } from './domain/clock.ts';
import { newId } from './domain/ids.ts';
import { checkDestination, type DestinationPolicy } from './domain/policy.ts';
import { newSigningSecret } from './domain/signing.ts';
import { RETRY_POLICY_VERSION, type RetryPolicy } from './domain/retry.ts';
import type { Limits } from './config.ts';
import { AppError } from './errors.ts';
import { encryptSecret, decryptSecret, hashToken, newApiToken, sha256Hex } from './secrets.ts';

export { AppError };

export const SCOPES = ['events:write', 'events:read', 'endpoints:admin', 'deliveries:replay', 'tenant:admin'] as const;
export type Scope = (typeof SCOPES)[number];

export const ACTIVE_STATES = ['PENDING', 'LEASED', 'RETRY_WAIT'] as const;
export const TERMINAL_STATES = ['SUCCEEDED', 'FAILED', 'FAILED_UNKNOWN', 'CANCELLED'] as const;
export const DELIVERY_STATES = [...ACTIVE_STATES, ...TERMINAL_STATES] as const;
export type DeliveryStatus = (typeof DELIVERY_STATES)[number];
export const REPLAYABLE = ['FAILED', 'FAILED_UNKNOWN'] as const;

export interface Principal {
  tenantId: string;
  /** API key id, or user id for a dashboard session. Written to audit records as the actor. */
  credentialId: string;
  kind: 'key' | 'session';
  scopes: Scope[];
  label?: string;
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : d == null ? null : new Date(String(d)).toISOString());

function encodeCursor(createdAt: unknown, id: string): string {
  return Buffer.from(`${iso(createdAt)}|${id}`).toString('base64url');
}
function decodeCursor(c: string | undefined): { at: string; id: string } | undefined {
  if (!c) return undefined;
  const [at, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (!at || !id || Number.isNaN(Date.parse(at))) throw new AppError(400, 'bad_cursor', 'cursor is malformed');
  return { at, id };
}
function parseTime(v: string | undefined, name: string): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new AppError(400, 'invalid_request', `${name} must be an ISO-8601 time`, { [name]: 'invalid time' });
  return new Date(t).toISOString();
}

export interface StoreDeps {
  db: Db;
  clock: Clock;
  masterKey: Buffer;
  destinations: DestinationPolicy;
  retry: RetryPolicy;
  limits: Limits;
}

export type EventOutcome = { kind: 'accepted' } | { kind: 'repeat' } | { kind: 'rejected'; reason: string };

export class Store {
  /** Optional hook so the API can count accepted / rejected events without the store knowing about metrics. */
  onEvent?: (o: EventOutcome) => void;

  constructor(public deps: StoreDeps) {}
  private get db() {
    return this.deps.db;
  }
  private now() {
    return this.deps.clock.now();
  }

  // ---------- bootstrap and credentials ----------

  async createTenant(name: string): Promise<{ tenantId: string; name: string }> {
    const tenantId = newId('ten');
    await this.db.query('INSERT INTO tenants (tenant_id, name, created_at) VALUES ($1, $2, $3)', [tenantId, name, this.now()]);
    return { tenantId, name };
  }

  async createCredential(
    tenantId: string,
    label: string,
    scopes: readonly Scope[],
    opts: { expiresAt?: Date | null; actor?: Principal } = {},
  ): Promise<{ credentialId: string; token: string }> {
    for (const s of scopes) if (!SCOPES.includes(s)) throw new AppError(400, 'bad_scope', `unknown scope ${s}`);
    const token = newApiToken();
    const credentialId = newId('cred');
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO credentials (credential_id, tenant_id, token_hash, token_prefix, label, scopes, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [credentialId, tenantId, hashToken(token), token.slice(0, 8), label, scopes, this.now(), opts.expiresAt ?? null],
      );
      if (opts.actor) await this.audit(q, opts.actor, 'key.create', credentialId, null, null, { label, scopes });
    });
    return { credentialId, token };
  }

  /** Create a tenant with an all-scopes admin key. The raw key is returned once. */
  async bootstrap(name: string, label = 'bootstrap admin'): Promise<{ tenantId: string; credentialId: string; token: string }> {
    const t = await this.createTenant(name);
    const c = await this.createCredential(t.tenantId, label, SCOPES);
    return { tenantId: t.tenantId, ...c };
  }

  async authenticate(token: string | undefined): Promise<Principal | null> {
    if (!token || !token.startsWith('hr_')) return null;
    const rows = await this.db.query<{ credential_id: string; tenant_id: string; scopes: Scope[]; label: string; expires_at: Date | null; last_used_at: Date | null }>(
      'SELECT credential_id, tenant_id, scopes, label, expires_at, last_used_at FROM credentials WHERE token_hash = $1 AND revoked_at IS NULL',
      [hashToken(token)],
    );
    const r = rows[0];
    if (!r) return null;
    const now = this.now();
    if (r.expires_at && new Date(r.expires_at) <= now) return null;
    // last_used_at is informational; write it at most once a minute to keep the hot path cheap.
    if (!r.last_used_at || now.getTime() - new Date(r.last_used_at).getTime() > 60_000) {
      await this.db.query('UPDATE credentials SET last_used_at = $2 WHERE credential_id = $1', [r.credential_id, now]);
    }
    return { tenantId: r.tenant_id, credentialId: r.credential_id, kind: 'key', scopes: r.scopes, label: r.label };
  }

  async listCredentials(tenantId: string) {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT credential_id, token_prefix, label, scopes, created_at, expires_at, last_used_at, revoked_at
       FROM credentials WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [tenantId],
    );
    return rows.map((r) => ({
      id: r.credential_id as string,
      prefix: `${r.token_prefix as string}…`,
      label: r.label as string,
      scopes: r.scopes as string[],
      created_at: iso(r.created_at),
      expires_at: iso(r.expires_at),
      last_used_at: iso(r.last_used_at),
      revoked: r.revoked_at !== null,
    }));
  }

  async revokeCredential(tenantId: string, credentialId: string, actor?: Principal): Promise<boolean> {
    return this.db.tx(async (q) => {
      const r = await q.query(
        'UPDATE credentials SET revoked_at = $3 WHERE tenant_id = $1 AND credential_id = $2 AND revoked_at IS NULL RETURNING credential_id',
        [tenantId, credentialId, this.now()],
      );
      if (r.length === 1 && actor) await this.audit(q, actor, 'key.revoke', credentialId, null, null, {});
      return r.length === 1;
    });
  }

  // ---------- endpoints ----------

  private checkUrl(url: string) {
    const check = checkDestination(url, this.deps.destinations);
    if (!check.ok) throw new AppError(422, 'destination_not_allowed', check.reason, { url: check.reason });
    return check;
  }

  async createEndpoint(p: Principal, input: { name: string; url: string; description?: string }) {
    this.checkUrl(input.url);
    const endpointId = newId('ep');
    const keyId = newId('key', 6);
    const secret = newSigningSecret();
    const now = this.now();
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO endpoints (tenant_id, endpoint_id, name, url, status, version, description, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', 1, $5, $6, $6)`,
        [p.tenantId, endpointId, input.name, input.url, input.description ?? '', now],
      );
      await q.query(
        `INSERT INTO endpoint_versions (tenant_id, endpoint_id, version, name, url, status, change, created_at)
         VALUES ($1, $2, 1, $3, $4, 'ACTIVE', 'created', $5)`,
        [p.tenantId, endpointId, input.name, input.url, now],
      );
      await q.query(
        `INSERT INTO signing_keys (tenant_id, endpoint_id, key_id, secret_ciphertext, status, created_at, activated_at)
         VALUES ($1, $2, $3, $4, 'ACTIVE', $5, $5)`,
        [p.tenantId, endpointId, keyId, encryptSecret(this.deps.masterKey, secret), now],
      );
      await this.audit(q, p, 'endpoint.create', endpointId, null, null, { url: input.url });
    });
    const ep = await this.getEndpoint(p.tenantId, endpointId);
    // The signing secret is shown exactly once, here.
    return { ...ep!, signing_secret: secret };
  }

  async getEndpoint(tenantId: string, endpointId: string) {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT e.endpoint_id, e.name, e.url, e.status, e.version, e.description, e.created_at, e.updated_at,
              (SELECT key_id FROM signing_keys k WHERE k.tenant_id = e.tenant_id AND k.endpoint_id = e.endpoint_id AND k.status = 'ACTIVE') AS key_id
       FROM endpoints e WHERE e.tenant_id = $1 AND e.endpoint_id = $2`,
      [tenantId, endpointId],
    );
    return rows[0] ? endpointView(rows[0]) : null;
  }

  private async requireEndpoint(tenantId: string, endpointId: string) {
    const ep = await this.getEndpoint(tenantId, endpointId);
    if (!ep) throw new AppError(404, 'not_found', 'endpoint not found');
    return ep;
  }

  async listEndpoints(tenantId: string, opts: { cursor?: string; limit?: number } = {}) {
    const c = decodeCursor(opts.cursor);
    const limit = clampLimit(opts.limit);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT e.endpoint_id, e.name, e.url, e.status, e.version, e.description, e.created_at, e.updated_at,
              (SELECT key_id FROM signing_keys k WHERE k.tenant_id = e.tenant_id AND k.endpoint_id = e.endpoint_id AND k.status = 'ACTIVE') AS key_id
       FROM endpoints e
       WHERE e.tenant_id = $1 AND ($2::timestamptz IS NULL OR (e.created_at, e.endpoint_id) < ($2::timestamptz, $3::text))
       ORDER BY e.created_at DESC, e.endpoint_id DESC LIMIT $4`,
      [tenantId, c?.at ?? null, c?.id ?? '', limit + 1],
    );
    return page(rows, limit, endpointView, (r) => encodeCursor(r.created_at, r.endpoint_id as string));
  }

  /** Per-endpoint delivery counts and recent success rate, for the dashboard. */
  async endpointHealth(tenantId: string) {
    const since = new Date(this.now().getTime() - 24 * 3_600_000);
    const rows = await this.db.query<{ endpoint_id: string; status: string; n: number }>(
      'SELECT endpoint_id, status, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY endpoint_id, status',
      [tenantId],
    );
    const recent = await this.db.query<{ endpoint_id: string; ok: number; total: number; p95: number | null }>(
      `SELECT d.endpoint_id,
              count(*) FILTER (WHERE a.outcome = 'SUCCESS')::int AS ok,
              count(*)::int AS total,
              percentile_disc(0.95) WITHIN GROUP (ORDER BY a.duration_ms) AS p95
       FROM attempts a JOIN deliveries d ON d.delivery_id = a.delivery_id
       WHERE d.tenant_id = $1 AND a.ended_at > $2 AND a.outcome <> 'STARTED'
       GROUP BY d.endpoint_id`,
      [tenantId, since],
    );
    const out: Record<string, { by_status: Record<string, number>; attempts_24h: number; success_rate_24h: number | null; p95_ms_24h: number | null }> = {};
    for (const r of rows) {
      out[r.endpoint_id] ??= { by_status: {}, attempts_24h: 0, success_rate_24h: null, p95_ms_24h: null };
      out[r.endpoint_id]!.by_status[r.status] = r.n;
    }
    for (const r of recent) {
      out[r.endpoint_id] ??= { by_status: {}, attempts_24h: 0, success_rate_24h: null, p95_ms_24h: null };
      Object.assign(out[r.endpoint_id]!, { attempts_24h: r.total, success_rate_24h: r.total ? r.ok / r.total : null, p95_ms_24h: r.p95 });
    }
    return out;
  }

  /**
   * Versioned edit with an optimistic revision check. Queued deliveries were created for the old
   * version and keep their snapshot target; `pending: "cancel"` cancels them instead (audited).
   * Nothing is ever silently retargeted.
   */
  async updateEndpoint(
    p: Principal,
    endpointId: string,
    expectedVersion: number,
    patch: { name?: string; url?: string; description?: string },
    pending: 'keep' | 'cancel' = 'keep',
  ) {
    if (patch.url !== undefined) this.checkUrl(patch.url);
    const now = this.now();
    const out = await this.db.tx(async (q) => {
      const cur = await q.query<{ version: number; name: string; url: string; status: string; description: string }>(
        'SELECT version, name, url, status, description FROM endpoints WHERE tenant_id = $1 AND endpoint_id = $2 FOR UPDATE',
        [p.tenantId, endpointId],
      );
      const e = cur[0];
      if (!e) throw new AppError(404, 'not_found', 'endpoint not found');
      if (e.version !== expectedVersion) {
        throw new AppError(412, 'version_mismatch', `endpoint is at version ${e.version}, not ${expectedVersion}; reload and retry`);
      }
      const next = { name: patch.name ?? e.name, url: patch.url ?? e.url, description: patch.description ?? e.description };
      const version = e.version + 1;
      await q.query(
        `UPDATE endpoints SET name = $3, url = $4, description = $5, version = $6, updated_at = $7 WHERE tenant_id = $1 AND endpoint_id = $2`,
        [p.tenantId, endpointId, next.name, next.url, next.description, version, now],
      );
      await q.query(
        `INSERT INTO endpoint_versions (tenant_id, endpoint_id, version, name, url, status, change, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'edited', $7)`,
        [p.tenantId, endpointId, version, next.name, next.url, e.status, now],
      );
      let cancelled = 0;
      if (pending === 'cancel') {
        const c = await q.query(
          `UPDATE deliveries SET status = 'CANCELLED', next_due_at = NULL, last_reason = 'endpoint edited; queued work cancelled', updated_at = $3
           WHERE tenant_id = $1 AND endpoint_id = $2 AND status IN ('PENDING', 'RETRY_WAIT') RETURNING delivery_id`,
          [p.tenantId, endpointId, now],
        );
        cancelled = c.length;
      }
      const kept = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM deliveries WHERE tenant_id = $1 AND endpoint_id = $2 AND status IN ('PENDING', 'RETRY_WAIT', 'LEASED')`,
        [p.tenantId, endpointId],
      );
      await this.audit(q, p, 'endpoint.update', endpointId, null, null, {
        from_version: e.version,
        version,
        url_changed: next.url !== e.url,
        pending,
        cancelled_deliveries: cancelled,
      });
      return { cancelled, queued_on_previous_version: kept[0]?.n ?? 0 };
    });
    return { endpoint: await this.getEndpoint(p.tenantId, endpointId), ...out };
  }

  async listEndpointVersions(tenantId: string, endpointId: string) {
    await this.requireEndpoint(tenantId, endpointId);
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT version, name, url, status, change, created_at FROM endpoint_versions WHERE tenant_id = $1 AND endpoint_id = $2 ORDER BY version DESC',
      [tenantId, endpointId],
    );
    return rows.map((r) => ({ ...r, created_at: iso(r.created_at) }));
  }

  private async setEndpointStatus(
    p: Principal,
    endpointId: string,
    to: 'ACTIVE' | 'PAUSED' | 'DISABLED',
    from: string[],
    reason: string,
    action: string,
    cancelWaiting: boolean,
  ) {
    const now = this.now();
    const out = await this.db.tx(async (q) => {
      const r = await q.query<{ name: string; url: string; version: number }>(
        `UPDATE endpoints SET status = $3, version = version + 1, updated_at = $4
         WHERE tenant_id = $1 AND endpoint_id = $2 AND status = ANY($5::text[]) RETURNING name, url, version`,
        [p.tenantId, endpointId, to, now, from],
      );
      if (r.length === 0) {
        const exists = await q.query<{ status: string }>('SELECT status FROM endpoints WHERE tenant_id = $1 AND endpoint_id = $2', [p.tenantId, endpointId]);
        if (exists.length === 0) throw new AppError(404, 'not_found', 'endpoint not found');
        if (exists[0]!.status === to) return { cancelled: 0, changed: false };
        throw new AppError(409, 'invalid_state', `endpoint is ${exists[0]!.status}`);
      }
      await q.query(
        `INSERT INTO endpoint_versions (tenant_id, endpoint_id, version, name, url, status, change, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [p.tenantId, endpointId, r[0]!.version, r[0]!.name, r[0]!.url, to, action.split('.')[1], now],
      );
      let cancelled = 0;
      if (cancelWaiting) {
        const c = await q.query(
          `UPDATE deliveries SET status = 'CANCELLED', next_due_at = NULL, last_reason = 'endpoint disabled', updated_at = $3
           WHERE tenant_id = $1 AND endpoint_id = $2 AND status IN ('PENDING', 'RETRY_WAIT') RETURNING delivery_id`,
          [p.tenantId, endpointId, now],
        );
        cancelled = c.length;
      }
      await this.audit(q, p, action, endpointId, reason, null, { cancelled_deliveries: cancelled });
      return { cancelled, changed: true };
    });
    return { endpoint: await this.getEndpoint(p.tenantId, endpointId), ...out };
  }

  /** Disable: waiting deliveries are cancelled (audited). In-flight requests cannot be recalled. */
  disableEndpoint(p: Principal, endpointId: string, reason: string) {
    return this.setEndpointStatus(p, endpointId, 'DISABLED', ['ACTIVE', 'PAUSED'], reason, 'endpoint.disable', true);
  }

  /** Pause: nothing is sent, but waiting deliveries stay queued and resume afterwards (emergency pause). */
  pauseEndpoint(p: Principal, endpointId: string, reason: string) {
    return this.setEndpointStatus(p, endpointId, 'PAUSED', ['ACTIVE'], reason, 'endpoint.pause', false);
  }

  async resumeEndpoint(p: Principal, endpointId: string, reason: string) {
    const ep = await this.requireEndpoint(p.tenantId, endpointId);
    this.checkUrl(ep.url);
    return this.setEndpointStatus(p, endpointId, 'ACTIVE', ['PAUSED'], reason, 'endpoint.resume', false);
  }

  async enableEndpoint(p: Principal, endpointId: string, reason: string) {
    const ep = await this.requireEndpoint(p.tenantId, endpointId);
    this.checkUrl(ep.url);
    const r = await this.setEndpointStatus(p, endpointId, 'ACTIVE', ['DISABLED', 'PAUSED'], reason, 'endpoint.enable', false);
    return r.endpoint;
  }

  // ---------- signing keys: STAGED -> ACTIVE -> RETIRED, or REVOKED ----------

  async listKeys(tenantId: string, endpointId: string) {
    await this.requireEndpoint(tenantId, endpointId);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT key_id, status, created_at, activated_at, retired_at, revoked_at FROM signing_keys
       WHERE tenant_id = $1 AND endpoint_id = $2 ORDER BY created_at DESC`,
      [tenantId, endpointId],
    );
    return rows.map((r) => ({
      key_id: r.key_id,
      status: r.status,
      created_at: iso(r.created_at),
      activated_at: iso(r.activated_at),
      retired_at: iso(r.retired_at),
      revoked_at: iso(r.revoked_at),
    }));
  }

  /**
   * Stage a new signing key. The secret is shown once. HookRelay keeps signing with the current
   * key until the operator activates the new one (after adding it to the receiver's key set), so
   * the receiver is never sent a key ID it does not know yet.
   */
  async stageKey(p: Principal, endpointId: string) {
    await this.requireEndpoint(p.tenantId, endpointId);
    const keyId = newId('key', 6);
    const secret = newSigningSecret();
    await this.db.tx(async (q) => {
      const staged = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM signing_keys WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'STAGED'`,
        [p.tenantId, endpointId],
      );
      if ((staged[0]?.n ?? 0) > 0) throw new AppError(409, 'key_already_staged', 'a staged key exists; activate or revoke it first');
      await q.query(
        `INSERT INTO signing_keys (tenant_id, endpoint_id, key_id, secret_ciphertext, status, created_at) VALUES ($1, $2, $3, $4, 'STAGED', $5)`,
        [p.tenantId, endpointId, keyId, encryptSecret(this.deps.masterKey, secret), this.now()],
      );
      await this.audit(q, p, 'key.stage', endpointId, null, null, { key_id: keyId });
    });
    return { key_id: keyId, status: 'STAGED', signing_secret: secret, note: 'add this key to your receiver, then activate it' };
  }

  async activateKey(p: Principal, endpointId: string, keyId: string) {
    const now = this.now();
    await this.db.tx(async (q) => {
      const k = await q.query<{ status: string }>(
        'SELECT status FROM signing_keys WHERE tenant_id = $1 AND endpoint_id = $2 AND key_id = $3 FOR UPDATE',
        [p.tenantId, endpointId, keyId],
      );
      if (!k[0]) throw new AppError(404, 'not_found', 'key not found');
      if (k[0].status !== 'STAGED') throw new AppError(409, 'invalid_state', `only a STAGED key can be activated (this one is ${k[0].status})`);
      const prev = await q.query<{ key_id: string }>(
        `UPDATE signing_keys SET status = 'RETIRED', retired_at = $3 WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'ACTIVE' RETURNING key_id`,
        [p.tenantId, endpointId, now],
      );
      await q.query(`UPDATE signing_keys SET status = 'ACTIVE', activated_at = $4 WHERE tenant_id = $1 AND endpoint_id = $2 AND key_id = $3`, [
        p.tenantId,
        endpointId,
        keyId,
        now,
      ]);
      await this.audit(q, p, 'key.activate', endpointId, null, null, { key_id: keyId, retired: prev[0]?.key_id ?? null });
    });
    return this.listKeys(p.tenantId, endpointId);
  }

  /** Revoke a key immediately. Revoking the ACTIVE key pauses the endpoint until another key is activated. */
  async revokeKey(p: Principal, endpointId: string, keyId: string, reason: string) {
    const now = this.now();
    const out = await this.db.tx(async (q) => {
      const k = await q.query<{ status: string }>(
        `UPDATE signing_keys SET status = 'REVOKED', revoked_at = $4 WHERE tenant_id = $1 AND endpoint_id = $2 AND key_id = $3 AND status <> 'REVOKED'
         RETURNING (SELECT status FROM signing_keys WHERE key_id = $3) AS status`,
        [p.tenantId, endpointId, keyId, now],
      );
      if (!k[0]) throw new AppError(404, 'not_found', 'key not found or already revoked');
      const wasActive = k[0].status === 'ACTIVE';
      if (wasActive) {
        await q.query(`UPDATE endpoints SET status = 'PAUSED', version = version + 1, updated_at = $3 WHERE tenant_id = $1 AND endpoint_id = $2 AND status = 'ACTIVE'`, [
          p.tenantId,
          endpointId,
          now,
        ]);
      }
      await this.audit(q, p, 'key.revoke', endpointId, reason, null, { key_id: keyId, endpoint_paused: wasActive });
      return { endpoint_paused: wasActive };
    });
    return { keys: await this.listKeys(p.tenantId, endpointId), ...out };
  }

  /** Worker-only: resolve the ACTIVE signing key for an endpoint. Never exposed through the API. */
  async signingKey(tenantId: string, endpointId: string): Promise<{ keyId: string; secret: string; status: string } | null> {
    const rows = await this.db.query<{ key_id: string; secret_ciphertext: string; status: string }>(
      `SELECT k.key_id, k.secret_ciphertext, e.status FROM signing_keys k
       JOIN endpoints e ON e.tenant_id = k.tenant_id AND e.endpoint_id = k.endpoint_id
       WHERE k.tenant_id = $1 AND k.endpoint_id = $2 AND k.status = 'ACTIVE'`,
      [tenantId, endpointId],
    );
    const r = rows[0];
    return r ? { keyId: r.key_id, secret: decryptSecret(this.deps.masterKey, r.secret_ciphertext), status: r.status } : null;
  }

  // ---------- subscriptions ----------

  async createSubscription(p: Principal, input: { endpoint_id: string; event_type: string }) {
    const ep = await this.requireEndpoint(p.tenantId, input.endpoint_id);
    if (ep.status === 'DISABLED') throw new AppError(409, 'endpoint_inactive', 'endpoint is disabled');
    const id = newId('sub');
    return this.db.tx(async (q) => {
      const n = await q.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM subscriptions WHERE tenant_id = $1 AND event_type = $2 AND active',
        [p.tenantId, input.event_type],
      );
      if ((n[0]?.n ?? 0) >= this.deps.limits.maxSubscriptionsPerType) {
        throw new AppError(409, 'too_many_subscriptions', `at most ${this.deps.limits.maxSubscriptionsPerType} subscriptions per event type`);
      }
      const r = await q.query<Record<string, unknown>>(
        `INSERT INTO subscriptions (tenant_id, subscription_id, endpoint_id, event_type, active, created_at)
         VALUES ($1, $2, $3, $4, true, $5)
         ON CONFLICT (tenant_id, endpoint_id, event_type) WHERE active DO NOTHING
         RETURNING subscription_id, endpoint_id, event_type, active, created_at`,
        [p.tenantId, id, input.endpoint_id, input.event_type, this.now()],
      );
      if (r.length === 0) throw new AppError(409, 'duplicate_subscription', 'this endpoint is already subscribed to that event type');
      await this.audit(q, p, 'subscription.create', id, null, null, { endpoint_id: input.endpoint_id, event_type: input.event_type });
      return subView(r[0]!);
    });
  }

  async listSubscriptions(tenantId: string, opts: { endpointId?: string } = {}) {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT subscription_id, endpoint_id, event_type, active, created_at FROM subscriptions
       WHERE tenant_id = $1 AND active AND ($2::text IS NULL OR endpoint_id = $2) ORDER BY event_type, created_at`,
      [tenantId, opts.endpointId ?? null],
    );
    return rows.map(subView);
  }

  async deleteSubscription(p: Principal, subscriptionId: string) {
    return this.db.tx(async (q) => {
      const r = await q.query(
        'UPDATE subscriptions SET active = false WHERE tenant_id = $1 AND subscription_id = $2 AND active RETURNING subscription_id',
        [p.tenantId, subscriptionId],
      );
      if (r.length === 0) throw new AppError(404, 'not_found', 'subscription not found');
      await this.audit(q, p, 'subscription.delete', subscriptionId, null, null, {});
      return { id: subscriptionId, active: false };
    });
  }

  async eventTypes(tenantId: string): Promise<string[]> {
    const rows = await this.db.query<{ t: string }>(
      `SELECT DISTINCT t FROM (SELECT event_type AS t FROM subscriptions WHERE tenant_id = $1 AND active
         UNION SELECT event_type FROM events WHERE tenant_id = $1) x ORDER BY t LIMIT 200`,
      [tenantId],
    );
    return rows.map((r) => r.t);
  }

  // ---------- ingest ----------

  /**
   * Durable, atomic ingest: quota reservation, the event row, the snapshot of matching
   * subscriptions and every delivery row are written in ONE transaction. The caller acknowledges
   * only after commit. Same tenant + Idempotency-Key + identical bytes returns the original event;
   * different bytes is 409. The tenant row is locked for the quota check, so concurrent producers
   * cannot both squeeze under the limit.
   */
  async ingestEvent(p: Principal, idempotencyKey: string, body: Uint8Array, eventType: string) {
    const now = this.now();
    const bodyHash = sha256Hex(body);
    const deadline = new Date(now.getTime() + this.deps.retry.windowMs);
    let result: { eventId: string; created: boolean };
    try {
      result = await this.db.tx(async (q) => {
        const prev = await q.query<{ event_id: string; body_hash: string; event_type: string }>(
          'SELECT event_id, body_hash, event_type FROM events WHERE tenant_id = $1 AND idempotency_key = $2',
          [p.tenantId, idempotencyKey],
        );
        if (prev[0]) return this.repeatOrConflict(prev[0], bodyHash, eventType);

        // Quota: a per-tenant counter row, locked for the rest of this transaction.
        const t = await q.query<{ events_per_minute: number; backlog_cap: number; quota_window_start: Date | null; quota_window_count: number }>(
          'SELECT events_per_minute, backlog_cap, quota_window_start, quota_window_count FROM tenants WHERE tenant_id = $1 FOR UPDATE',
          [p.tenantId],
        );
        const tenant = t[0]!;
        const windowStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
        const sameWindow = tenant.quota_window_start && new Date(tenant.quota_window_start).getTime() === windowStart.getTime();
        const used = sameWindow ? tenant.quota_window_count : 0;
        if (used >= tenant.events_per_minute) {
          throw new AppError(429, 'rate_limited', `this tenant may submit ${tenant.events_per_minute} events per minute`);
        }
        const subs = await q.query<{ endpoint_id: string; url: string; version: number }>(
          `SELECT s.endpoint_id, e.url, e.version FROM subscriptions s
           JOIN endpoints e ON e.tenant_id = s.tenant_id AND e.endpoint_id = s.endpoint_id
           WHERE s.tenant_id = $1 AND s.event_type = $2 AND s.active AND e.status IN ('ACTIVE', 'PAUSED')
           ORDER BY s.endpoint_id`,
          [p.tenantId, eventType],
        );
        if (subs.length > 0) {
          const backlog = await q.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM deliveries WHERE tenant_id = $1 AND status IN ('PENDING', 'LEASED', 'RETRY_WAIT')`,
            [p.tenantId],
          );
          if ((backlog[0]?.n ?? 0) + subs.length > tenant.backlog_cap) {
            throw new AppError(429, 'backlog_full', 'too many deliveries are waiting for this tenant; try again later');
          }
        }
        const eventId = newId('evt');
        const inserted = await q.query<{ event_id: string }>(
          `INSERT INTO events (tenant_id, event_id, idempotency_key, event_type, payload, payload_bytes, body_hash, fanout, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING event_id`,
          [p.tenantId, eventId, idempotencyKey, eventType, Buffer.from(body), body.byteLength, bodyHash, subs.length, now],
        );
        if (inserted.length === 0) {
          // A concurrent request with the same key committed first (possible under READ COMMITTED).
          const again = await q.query<{ event_id: string; body_hash: string; event_type: string }>(
            'SELECT event_id, body_hash, event_type FROM events WHERE tenant_id = $1 AND idempotency_key = $2',
            [p.tenantId, idempotencyKey],
          );
          return this.repeatOrConflict(again[0]!, bodyHash, eventType);
        }
        await q.query('UPDATE tenants SET quota_window_start = $2, quota_window_count = $3 WHERE tenant_id = $1', [p.tenantId, windowStart, used + 1]);
        for (const s of subs) {
          await q.query(
            `INSERT INTO deliveries (tenant_id, delivery_id, event_id, endpoint_id, endpoint_version, target_url, status,
               generation, attempt_count, max_attempts, deadline_at, next_due_at, retry_policy, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', 1, 0, $7, $8, $9, $10, $9, $9)`,
            [p.tenantId, newId('dlv'), eventId, s.endpoint_id, s.version, s.url, this.deps.retry.maxAttempts, deadline, now, RETRY_POLICY_VERSION],
          );
        }
        return { eventId, created: true };
      });
    } catch (e) {
      if (e instanceof AppError) this.onEvent?.({ kind: 'rejected', reason: e.code });
      throw e;
    }
    this.onEvent?.(result.created ? { kind: 'accepted' } : { kind: 'repeat' });
    const event = await this.getEvent(p.tenantId, result.eventId);
    return { event: event!, created: result.created };
  }

  private repeatOrConflict(prev: { event_id: string; body_hash: string; event_type: string }, bodyHash: string, eventType: string) {
    if (prev.body_hash !== bodyHash || prev.event_type !== eventType) {
      throw new AppError(409, 'idempotency_conflict', 'this Idempotency-Key was already used with a different body');
    }
    return { eventId: prev.event_id, created: false };
  }

  async getEvent(tenantId: string, eventId: string, opts: { includePayload?: boolean } = {}) {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT event_id, idempotency_key, event_type, body_hash, fanout, payload_bytes, payload_purged_at, created_at, payload
       FROM events WHERE tenant_id = $1 AND event_id = $2`,
      [tenantId, eventId],
    );
    const r = rows[0];
    if (!r) return null;
    const deliveries = await this.db.query<Record<string, unknown>>(
      `SELECT ${DELIVERY_COLS} FROM deliveries WHERE tenant_id = $1 AND event_id = $2 ORDER BY endpoint_id`,
      [tenantId, eventId],
    );
    return {
      ...eventView(r),
      ...(opts.includePayload ? { payload: r.payload ? Buffer.from(r.payload as Uint8Array).toString('utf8') : null } : {}),
      deliveries: deliveries.map(deliveryView),
    };
  }

  async listEvents(tenantId: string, opts: { cursor?: string; limit?: number; type?: string; since?: string; until?: string } = {}) {
    const c = decodeCursor(opts.cursor);
    const limit = clampLimit(opts.limit);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT event_id, idempotency_key, event_type, body_hash, fanout, payload_bytes, payload_purged_at, created_at FROM events
       WHERE tenant_id = $1 AND ($2::text IS NULL OR event_type = $2)
         AND ($3::timestamptz IS NULL OR (created_at, event_id) < ($3::timestamptz, $4::text))
         AND ($6::timestamptz IS NULL OR created_at >= $6) AND ($7::timestamptz IS NULL OR created_at < $7)
       ORDER BY created_at DESC, event_id DESC LIMIT $5`,
      [tenantId, opts.type ?? null, c?.at ?? null, c?.id ?? '', limit + 1, parseTime(opts.since, 'since'), parseTime(opts.until, 'until')],
    );
    return page(rows, limit, eventView, (r) => encodeCursor(r.created_at, r.event_id as string));
  }

  // ---------- deliveries ----------

  async listDeliveries(
    tenantId: string,
    opts: { status?: string; endpointId?: string; eventId?: string; cursor?: string; limit?: number; since?: string; uncertain?: boolean } = {},
  ) {
    const statuses = opts.status ? opts.status.split(',') : null;
    if (statuses?.some((s) => !(DELIVERY_STATES as readonly string[]).includes(s))) {
      throw new AppError(400, 'bad_status', `status must be one of ${DELIVERY_STATES.join(', ')}`);
    }
    const c = decodeCursor(opts.cursor);
    const limit = clampLimit(opts.limit);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT ${DELIVERY_COLS} FROM deliveries d
       WHERE tenant_id = $1 AND ($2::text[] IS NULL OR status = ANY($2::text[])) AND ($3::text IS NULL OR endpoint_id = $3)
         AND ($4::text IS NULL OR event_id = $4)
         AND ($5::timestamptz IS NULL OR (created_at, delivery_id) < ($5::timestamptz, $6::text))
         AND ($8::timestamptz IS NULL OR created_at >= $8)
         AND (NOT $9::boolean OR EXISTS (SELECT 1 FROM attempts a WHERE a.delivery_id = d.delivery_id AND a.uncertain))
       ORDER BY created_at DESC, delivery_id DESC LIMIT $7`,
      [tenantId, statuses, opts.endpointId ?? null, opts.eventId ?? null, c?.at ?? null, c?.id ?? '', limit + 1, parseTime(opts.since, 'since'), !!opts.uncertain],
    );
    return page(rows, limit, deliveryView, (r) => encodeCursor(r.created_at, r.delivery_id as string));
  }

  async getDelivery(tenantId: string, deliveryId: string) {
    const rows = await this.db.query<Record<string, unknown>>(`SELECT ${DELIVERY_COLS} FROM deliveries WHERE tenant_id = $1 AND delivery_id = $2`, [
      tenantId,
      deliveryId,
    ]);
    return rows[0] ? deliveryView(rows[0]) : null;
  }

  /** Chronological attempt history (paginated by generation + attempt number). */
  async listAttempts(tenantId: string, deliveryId: string, opts: { cursor?: string; limit?: number } = {}) {
    const d = await this.getDelivery(tenantId, deliveryId);
    if (!d) return null;
    const limit = clampLimit(opts.limit);
    let after = [0, 0];
    if (opts.cursor) {
      const m = /^(\d+)\.(\d+)$/.exec(Buffer.from(opts.cursor, 'base64url').toString('utf8'));
      if (!m) throw new AppError(400, 'bad_cursor', 'cursor is malformed');
      after = [Number(m[1]), Number(m[2])];
    }
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT generation, attempt_no, started_at, ended_at, outcome, status_code, duration_ms, uncertain, reason, key_id, worker_id
       FROM attempts WHERE delivery_id = $1 AND (generation, attempt_no) > ($2::int, $3::int)
       ORDER BY generation, attempt_no LIMIT $4`,
      [deliveryId, after[0], after[1], limit + 1],
    );
    const more = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    return {
      delivery: d,
      attempts: items.map((r) => ({
        generation: r.generation,
        attempt: r.attempt_no,
        started_at: iso(r.started_at),
        ended_at: iso(r.ended_at),
        outcome: r.outcome,
        status_code: r.status_code,
        duration_ms: r.duration_ms,
        uncertain: r.uncertain,
        reason: r.reason,
        key_id: r.key_id,
        worker_id: r.worker_id,
      })),
      next_cursor: more && last ? Buffer.from(`${last.generation}.${last.attempt_no}`).toString('base64url') : null,
    };
  }

  /**
   * Audited replay of a terminal FAILED / FAILED_UNKNOWN delivery: same delivery ID (the receiver
   * dedups on it), new generation, fresh bounded budget. Repeating the same action key returns
   * the original receipt instead of replaying twice. At most `maxManualReplays` per delivery.
   */
  async replayDelivery(p: Principal, deliveryId: string, reason: string, actionKey: string) {
    return this.db.tx((q) => this.replayIn(q, p, deliveryId, reason, actionKey));
  }

  private async replayIn(q: Queryable, p: Principal, deliveryId: string, reason: string, actionKey: string) {
    const now = this.now();
    const prior = await q.query<{ audit_id: string; target_id: string; detail: { generation: number } }>(
      `SELECT audit_id, target_id, detail FROM audit WHERE tenant_id = $1 AND action = 'delivery.replay' AND action_key = $2`,
      [p.tenantId, actionKey],
    );
    if (prior[0]) {
      if (prior[0].target_id !== deliveryId) {
        throw new AppError(409, 'idempotency_conflict', 'this Idempotency-Key was already used for another delivery');
      }
      return { delivery_id: deliveryId, generation: prior[0].detail.generation, audit_id: prior[0].audit_id, repeated: true };
    }
    const rows = await q.query<{ status: string; generation: number; endpoint_id: string; event_id: string; manual_replays: number }>(
      'SELECT status, generation, endpoint_id, event_id, manual_replays FROM deliveries WHERE tenant_id = $1 AND delivery_id = $2 FOR UPDATE',
      [p.tenantId, deliveryId],
    );
    const d = rows[0];
    if (!d) throw new AppError(404, 'not_found', 'delivery not found');
    if (!(REPLAYABLE as readonly string[]).includes(d.status)) {
      throw new AppError(409, 'not_replayable', `only FAILED or FAILED_UNKNOWN deliveries can be replayed (this one is ${d.status})`);
    }
    if (d.manual_replays >= this.deps.limits.maxManualReplays) {
      throw new AppError(409, 'replay_limit', `this delivery was already replayed ${d.manual_replays} times (limit ${this.deps.limits.maxManualReplays}); send a new event instead`);
    }
    const ev = await q.query<{ purged: boolean }>('SELECT payload IS NULL AS purged FROM events WHERE tenant_id = $1 AND event_id = $2', [p.tenantId, d.event_id]);
    if (ev[0]?.purged) throw new AppError(409, 'payload_expired', 'the event payload was removed by retention; it cannot be replayed');
    const ep = await q.query<{ status: string; url: string; version: number }>(
      'SELECT status, url, version FROM endpoints WHERE tenant_id = $1 AND endpoint_id = $2',
      [p.tenantId, d.endpoint_id],
    );
    if (ep[0]?.status !== 'ACTIVE') throw new AppError(409, 'endpoint_inactive', `the endpoint is ${ep[0]?.status ?? 'missing'}; activate it before replaying`);
    const check = checkDestination(ep[0].url, this.deps.destinations);
    if (!check.ok) throw new AppError(409, 'destination_not_allowed', check.reason);
    const generation = d.generation + 1;
    await q.query(
      `UPDATE deliveries SET status = 'PENDING', generation = $3, attempt_count = 0, max_attempts = $4,
         deadline_at = $5, next_due_at = $6, last_reason = NULL, target_url = $7, endpoint_version = $8,
         manual_replays = manual_replays + 1, retry_policy = $9, updated_at = $6
       WHERE tenant_id = $1 AND delivery_id = $2`,
      [p.tenantId, deliveryId, generation, this.deps.retry.maxAttempts, new Date(now.getTime() + this.deps.retry.windowMs), now, ep[0].url, ep[0].version, RETRY_POLICY_VERSION],
    );
    const auditId = await this.audit(q, p, 'delivery.replay', deliveryId, reason, actionKey, {
      generation,
      previous_generation: d.generation,
      previous_status: d.status,
      endpoint_version: ep[0].version,
    });
    return {
      delivery_id: deliveryId,
      generation,
      audit_id: auditId,
      repeated: false,
      replays_left: this.deps.limits.maxManualReplays - d.manual_replays - 1,
    };
  }

  /**
   * Replay every replayable delivery of one endpoint (for example after a receiver outage), in one
   * transaction. Each delivery gets its own audit record keyed `<actionKey>:<delivery_id>`, so
   * repeating the request replays nothing twice. Deliveries at their replay limit are skipped.
   */
  async bulkReplay(p: Principal, input: { endpointId: string; statuses?: string[]; since?: string; reason: string; actionKey: string }) {
    await this.requireEndpoint(p.tenantId, input.endpointId);
    const statuses = input.statuses?.length ? input.statuses : [...REPLAYABLE];
    if (statuses.some((s) => !(REPLAYABLE as readonly string[]).includes(s))) throw new AppError(400, 'bad_status', 'only FAILED and FAILED_UNKNOWN can be replayed');
    return this.db.tx(async (q) => {
      const ids = await q.query<{ delivery_id: string }>(
        `SELECT delivery_id FROM deliveries WHERE tenant_id = $1 AND endpoint_id = $2 AND status = ANY($3::text[])
           AND ($4::timestamptz IS NULL OR created_at >= $4) ORDER BY created_at LIMIT $5`,
        [p.tenantId, input.endpointId, statuses, parseTime(input.since, 'since'), this.deps.limits.bulkReplayMax + 1],
      );
      if (ids.length > this.deps.limits.bulkReplayMax) {
        throw new AppError(409, 'too_many', `more than ${this.deps.limits.bulkReplayMax} deliveries match; narrow the selection with "since"`);
      }
      let replayed = 0;
      let repeated = 0;
      const skipped: { delivery_id: string; reason: string }[] = [];
      for (const { delivery_id } of ids) {
        try {
          const r = await this.replayIn(q, p, delivery_id, input.reason, `${input.actionKey}:${delivery_id}`);
          if (r.repeated) repeated++;
          else replayed++;
        } catch (e) {
          if (e instanceof AppError && e.status === 409) skipped.push({ delivery_id, reason: e.code });
          else throw e;
        }
      }
      const auditId = await this.audit(q, p, 'delivery.bulk_replay', input.endpointId, input.reason, null, { replayed, repeated, skipped: skipped.length });
      return { matched: ids.length, replayed, repeated, skipped, audit_id: auditId };
    });
  }

  // ---------- operator views ----------

  async overview(tenantId: string) {
    const counts = await this.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM deliveries WHERE tenant_id = $1 GROUP BY status', [
      tenantId,
    ]);
    const oldest = await this.db.query<{ due: Date | null }>(
      `SELECT min(next_due_at) AS due FROM deliveries WHERE tenant_id = $1 AND status IN ('PENDING', 'RETRY_WAIT') AND next_due_at <= $2`,
      [tenantId, this.now()],
    );
    const events = await this.db.query<{ n: number }>('SELECT count(*)::int AS n FROM events WHERE tenant_id = $1', [tenantId]);
    const uncertain = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM attempts a JOIN deliveries d ON d.delivery_id = a.delivery_id WHERE d.tenant_id = $1 AND a.uncertain`,
      [tenantId],
    );
    const endpoints = await this.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM endpoints WHERE tenant_id = $1 GROUP BY status', [
      tenantId,
    ]);
    const byStatus: Record<string, number> = Object.fromEntries(DELIVERY_STATES.map((s) => [s, 0]));
    for (const c of counts) byStatus[c.status] = c.n;
    const oldestAt = oldest[0]?.due ? new Date(oldest[0].due) : null;
    const terminal = byStatus.SUCCEEDED! + byStatus.FAILED! + byStatus.FAILED_UNKNOWN!;
    return {
      as_of: this.now().toISOString(),
      events_total: events[0]?.n ?? 0,
      deliveries_by_status: byStatus,
      queue_depth: byStatus.PENDING! + byStatus.RETRY_WAIT! + byStatus.LEASED!,
      oldest_due_age_seconds: oldestAt ? Math.max(0, Math.round((this.now().getTime() - oldestAt.getTime()) / 1000)) : null,
      failure_rate: terminal ? (byStatus.FAILED! + byStatus.FAILED_UNKNOWN!) / terminal : null,
      uncertain_attempts: uncertain[0]?.n ?? 0,
      endpoints_by_status: Object.fromEntries(endpoints.map((e) => [e.status, e.n])),
    };
  }

  /** Per-minute counts for the last `minutes` minutes (events accepted, attempts by outcome). */
  async timeseries(tenantId: string, minutes = 60) {
    const m = Math.min(24 * 60, Math.max(5, Math.floor(minutes)));
    const now = this.now();
    const end = Math.floor(now.getTime() / 60_000) * 60_000;
    const start = new Date(end - (m - 1) * 60_000);
    const ev = await this.db.query<{ minute: Date; n: number }>(
      `SELECT date_trunc('minute', created_at) AS minute, count(*)::int AS n FROM events
       WHERE tenant_id = $1 AND created_at >= $2 GROUP BY 1`,
      [tenantId, start],
    );
    const at = await this.db.query<{ minute: Date; outcome: string; n: number }>(
      `SELECT date_trunc('minute', a.ended_at) AS minute, a.outcome, count(*)::int AS n
       FROM attempts a JOIN deliveries d ON d.delivery_id = a.delivery_id
       WHERE d.tenant_id = $1 AND a.ended_at >= $2 GROUP BY 1, 2`,
      [tenantId, start],
    );
    const buckets = Array.from({ length: m }, (_, i) => ({
      minute: new Date(start.getTime() + i * 60_000).toISOString(),
      events: 0,
      success: 0,
      transient: 0,
      permanent: 0,
      unknown: 0,
    }));
    const idx = (d: Date) => Math.round((new Date(d).getTime() - start.getTime()) / 60_000);
    for (const r of ev) {
      const b = buckets[idx(r.minute)];
      if (b) b.events += r.n;
    }
    for (const r of at) {
      const b = buckets[idx(r.minute)];
      if (!b) continue;
      if (r.outcome === 'SUCCESS') b.success += r.n;
      else if (r.outcome === 'TRANSIENT') b.transient += r.n;
      else if (r.outcome === 'PERMANENT' || r.outcome === 'CANCELLED') b.permanent += r.n;
      else if (r.outcome === 'UNKNOWN') b.unknown += r.n;
    }
    return { minutes: m, buckets };
  }

  async listAudit(tenantId: string, opts: { limit?: number; cursor?: string; action?: string; target?: string } = {}) {
    const c = decodeCursor(opts.cursor);
    const limit = clampLimit(opts.limit);
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT audit_id, actor, action, target_id, reason, detail, created_at FROM audit
       WHERE tenant_id = $1 AND ($2::text IS NULL OR action = $2) AND ($3::text IS NULL OR target_id = $3)
         AND ($4::timestamptz IS NULL OR (created_at, audit_id) < ($4::timestamptz, $5::text))
       ORDER BY created_at DESC, audit_id DESC LIMIT $6`,
      [tenantId, opts.action ?? null, opts.target ?? null, c?.at ?? null, c?.id ?? '', limit + 1],
    );
    return page(rows, limit, (r) => ({ ...r, created_at: iso(r.created_at) }), (r) => encodeCursor(r.created_at, r.audit_id as string));
  }

  async workers() {
    const rows = await this.db.query<Record<string, unknown>>(
      'SELECT worker_id, hostname, version, started_at, last_seen, in_flight, finalized, stopped_at FROM worker_heartbeats ORDER BY last_seen DESC LIMIT 50',
    );
    const now = this.now().getTime();
    return rows.map((r) => ({
      worker_id: r.worker_id,
      hostname: r.hostname,
      version: r.version,
      started_at: iso(r.started_at),
      last_seen: iso(r.last_seen),
      last_seen_age_seconds: Math.round((now - new Date(r.last_seen as string).getTime()) / 1000),
      in_flight: r.in_flight,
      finalized: Number(r.finalized),
      stopped: r.stopped_at !== null,
    }));
  }

  // ---------- tenant settings ----------

  async getSettings(tenantId: string) {
    const r = await this.db.query<Record<string, unknown>>(
      'SELECT tenant_id, name, events_per_minute, backlog_cap, payload_retention_days, metadata_retention_days, created_at FROM tenants WHERE tenant_id = $1',
      [tenantId],
    );
    const t = r[0]!;
    return {
      tenant_id: t.tenant_id,
      name: t.name,
      events_per_minute: t.events_per_minute,
      backlog_cap: t.backlog_cap,
      payload_retention_days: t.payload_retention_days,
      metadata_retention_days: t.metadata_retention_days,
      created_at: iso(t.created_at),
      limits: {
        max_body_bytes: this.deps.limits.maxBodyBytes,
        max_subscriptions_per_type: this.deps.limits.maxSubscriptionsPerType,
        max_manual_replays: this.deps.limits.maxManualReplays,
        max_attempts: this.deps.retry.maxAttempts,
        retry_window_hours: this.deps.retry.windowMs / 3_600_000,
      },
    };
  }

  async updateSettings(
    p: Principal,
    s: { name?: string; events_per_minute?: number; backlog_cap?: number; payload_retention_days?: number; metadata_retention_days?: number },
  ) {
    const cur = await this.getSettings(p.tenantId);
    const next = { ...cur, ...s } as typeof cur;
    if ((next.metadata_retention_days as number) < (next.payload_retention_days as number)) {
      throw new AppError(400, 'invalid_request', 'metadata retention must be at least as long as payload retention', {
        metadata_retention_days: 'must be >= payload_retention_days',
      });
    }
    await this.db.tx(async (q) => {
      await q.query(
        `UPDATE tenants SET name = $2, events_per_minute = $3, backlog_cap = $4, payload_retention_days = $5, metadata_retention_days = $6 WHERE tenant_id = $1`,
        [p.tenantId, next.name, next.events_per_minute, next.backlog_cap, next.payload_retention_days, next.metadata_retention_days],
      );
      await this.audit(q, p, 'tenant.settings', p.tenantId, null, null, s);
    });
    return this.getSettings(p.tenantId);
  }

  /** Audit an action that happened outside a store transaction (for example a user change). */
  async db_audit(p: Principal, action: string, target: string, reason: string | null, detail: object) {
    return this.audit(this.db, p, action, target, reason, null, detail);
  }

  async audit(q: Queryable, p: Principal, action: string, target: string, reason: string | null, actionKey: string | null, detail: object) {
    const id = newId('aud');
    await q.query(
      `INSERT INTO audit (audit_id, tenant_id, actor, action, target_id, reason, action_key, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, p.tenantId, p.label ? `${p.credentialId} (${p.label})` : p.credentialId, action, target, reason, actionKey, JSON.stringify(detail), this.now()],
    );
    return id;
  }
}

const DELIVERY_COLS = `delivery_id, event_id, endpoint_id, endpoint_version, target_url, status, generation, attempt_count,
  max_attempts, deadline_at, next_due_at, lease_until, last_reason, manual_replays, retry_policy, created_at, updated_at`;

function deliveryView(r: Record<string, unknown>) {
  return {
    id: r.delivery_id as string,
    event_id: r.event_id as string,
    endpoint_id: r.endpoint_id as string,
    endpoint_version: r.endpoint_version as number,
    target_url: r.target_url as string,
    status: r.status as DeliveryStatus,
    generation: r.generation as number,
    attempt_count: r.attempt_count as number,
    max_attempts: r.max_attempts as number,
    manual_replays: r.manual_replays as number,
    retry_policy: r.retry_policy as string,
    next_attempt_at: iso(r.next_due_at),
    lease_until: iso(r.lease_until),
    deadline_at: iso(r.deadline_at),
    last_reason: (r.last_reason as string | null) ?? null,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

function eventView(r: Record<string, unknown>) {
  return {
    id: r.event_id as string,
    type: r.event_type as string,
    idempotency_key: r.idempotency_key as string,
    body_sha256: r.body_hash as string,
    size_bytes: r.payload_bytes as number,
    payload_purged: r.payload_purged_at != null,
    fanout: r.fanout as number,
    created_at: iso(r.created_at),
  };
}

function endpointView(r: Record<string, unknown>) {
  return {
    id: r.endpoint_id as string,
    name: r.name as string,
    url: r.url as string,
    description: (r.description as string) ?? '',
    status: r.status as string,
    version: r.version as number,
    key_id: (r.key_id as string | null) ?? null,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

function subView(r: Record<string, unknown>) {
  return {
    id: r.subscription_id as string,
    endpoint_id: r.endpoint_id as string,
    event_type: r.event_type as string,
    active: r.active as boolean,
    created_at: iso(r.created_at),
  };
}

export function clampLimit(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return 50;
  return Math.min(100, Math.max(1, Math.floor(n)));
}

function page<R, V>(rows: R[], limit: number, view: (r: R) => V, cursor: (r: R) => string) {
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  return { data: items.map(view), next_cursor: more ? cursor(items[items.length - 1]!) : null };
}
