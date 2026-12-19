// HTTP API (/api/v1), dashboard sessions, health, metrics, OpenAPI and the same-origin dashboard.
//
// Two ways to authenticate:
//  - API keys: `Authorization: Bearer hr_...` (machines, CLI, CI). Scopes come from the key.
//  - Dashboard sessions: HttpOnly SameSite=Strict cookie. Scopes come from the user's role. Every
//    state-changing request must also carry X-CSRF-Token, and sensitive actions need a password
//    check within the last few minutes (POST /api/v1/session/reauth).
// Every route is declared through `route()`, which also feeds the generated OpenAPI document, so
// the contract and the implementation cannot drift apart.

import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Db } from '../db.ts';
import { newId } from '../domain/ids.ts';
import { ROLE_SCOPES, ROLES, type Sessions, type SessionInfo } from '../auth/sessions.ts';
import type { Metrics } from '../obs/metrics.ts';
import type { LogFn } from '../obs/logger.ts';
import { runRetention } from '../retention.ts';
import { AppError, DELIVERY_STATES, SCOPES, type Principal, type Scope, Store } from '../store.ts';
import { VERSION } from '../version.ts';
import { EXPECTED_SCHEMA_VERSION } from '../db.ts';

declare module 'express-serve-static-core' {
  interface Request {
    requestId: string;
    principal?: Principal;
    session?: SessionInfo;
    sessionCookie?: string;
  }
}

export const SESSION_COOKIE = 'hookrelay_session';
const EVENT_TYPE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
const IDEM_KEY = /^[\x21-\x7e]{1,200}$/;

// ---------- request schemas (also published in the OpenAPI document) ----------
export const schemas = {
  Event: z.strictObject({
    type: z.string().regex(EVENT_TYPE, 'letters, digits, dot, dash or underscore; up to 100 characters'),
    data: z.unknown().refine((v) => v !== undefined, 'data is required'),
  }),
  Endpoint: z.strictObject({
    name: z.string().trim().min(1).max(80),
    url: z.string().min(1).max(2048),
    description: z.string().max(500).optional(),
  }),
  EndpointPatch: z.strictObject({
    name: z.string().trim().min(1).max(80).optional(),
    url: z.string().min(1).max(2048).optional(),
    description: z.string().max(500).optional(),
    pending: z.enum(['keep', 'cancel']).optional(),
  }),
  Subscription: z.strictObject({
    endpoint_id: z.string().min(1).max(64),
    event_type: z.string().regex(EVENT_TYPE),
  }),
  Reason: z.strictObject({ reason: z.string().trim().min(3).max(500) }),
  ApiKey: z.strictObject({
    label: z.string().trim().min(1).max(80),
    scopes: z.array(z.enum(SCOPES)).min(1),
    expires_in_days: z.number().int().min(1).max(365).optional(),
  }),
  User: z.strictObject({
    email: z.string().min(3).max(254),
    password: z.string().min(1).max(200),
    role: z.enum(ROLES),
  }),
  Login: z.strictObject({ email: z.string().min(1).max(254), password: z.string().min(1).max(200) }),
  Reauth: z.strictObject({ password: z.string().min(1).max(200) }),
  BulkReplay: z.strictObject({
    endpoint_id: z.string().min(1).max(64),
    statuses: z.array(z.enum(['FAILED', 'FAILED_UNKNOWN'])).optional(),
    since: z.string().optional(),
    reason: z.string().trim().min(3).max(500),
  }),
  Settings: z.strictObject({
    name: z.string().trim().min(1).max(80).optional(),
    events_per_minute: z.number().int().min(1).max(1_000_000).optional(),
    backlog_cap: z.number().int().min(10).max(10_000_000).optional(),
    payload_retention_days: z.number().int().min(1).max(3650).optional(),
    metadata_retention_days: z.number().int().min(1).max(3650).optional(),
  }),
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const fields: Record<string, string> = {};
  for (const i of r.error.issues) fields[i.path.join('.') || '(body)'] = i.message;
  throw new AppError(400, 'invalid_request', 'request failed validation', fields);
}

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const WEB_DIR = path.join(root, 'public');

export interface AppOptions {
  store: Store;
  db: Db;
  sessions: Sessions;
  metrics: Metrics;
  log?: LogFn;
  metricsToken?: string;
  secureCookie?: boolean;
  sessionTtlMs?: number;
  /** Worker heartbeat freshness (ms) used to report live workers in readiness and metrics. */
  heartbeatMs?: number;
  /** Where the built dashboard lives (defaults to ./public). */
  webDir?: string;
}

interface RouteDoc {
  method: 'get' | 'post' | 'patch' | 'delete';
  path: string;
  summary: string;
  tag: string;
  scope?: Scope | 'public' | 'session';
  body?: z.ZodType;
  sensitive?: boolean;
}

const UNSAFE = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.get('cookie');
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function createApp(opts: AppOptions) {
  const { store, sessions, metrics } = opts;
  const app = express();
  const docs: RouteDoc[] = [];
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use((req, res, next) => {
    req.requestId = newId('req', 8);
    const started = performance.now();
    res.setHeader('x-request-id', req.requestId);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    res.on('finish', () => {
      // Route templates only (never raw paths or ids) keep metric cardinality bounded.
      const route = req.route ? `${req.baseUrl}${req.route.path as string}` : req.path.startsWith('/api') ? 'unmatched' : 'static';
      const code = `${Math.floor(res.statusCode / 100)}xx`;
      metrics.httpRequests.inc({ route, code });
      metrics.httpSeconds.observe({ route }, (performance.now() - started) / 1000);
      if (req.path.startsWith('/api')) {
        opts.log?.('request', { request_id: req.requestId, method: req.method, route, status: res.statusCode, ms: Math.round(performance.now() - started) });
      }
    });
    next();
  });

  // ---- health, metrics ----
  app.get('/health/live', (_req, res) => {
    res.json({ status: 'live', version: VERSION });
  });
  app.get('/health/ready', async (_req, res) => {
    try {
      const [{ v } = { v: 0 }] = await opts.db.query<{ v: number }>('SELECT max(version)::int AS v FROM schema_migrations');
      const workers = await liveWorkers();
      const ok = v === EXPECTED_SCHEMA_VERSION;
      res.status(ok ? 200 : 503).json({ status: ok ? 'ready' : 'not_ready', database: 'ok', schema_version: v, expected_schema_version: EXPECTED_SCHEMA_VERSION, live_workers: workers });
    } catch {
      res.status(503).json({ status: 'not_ready', database: 'unreachable' });
    }
  });
  async function liveWorkers(): Promise<number> {
    const since = new Date(store.deps.clock.now().getTime() - 3 * (opts.heartbeatMs ?? 5_000));
    const r = await opts.db.query<{ n: number }>('SELECT count(*)::int AS n FROM worker_heartbeats WHERE stopped_at IS NULL AND last_seen >= $1', [since]);
    return r[0]?.n ?? 0;
  }
  app.get('/metrics', async (req, res, next) => {
    try {
      // Metrics are not anonymous: loopback callers or the metrics token only.
      const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
      const tokenOk = !!opts.metricsToken && safeEqual(req.get('authorization') ?? '', `Bearer ${opts.metricsToken}`);
      if (!loopback && !tokenOk) throw new AppError(403, 'forbidden', 'metrics are restricted');
      const rows = await opts.db.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM deliveries GROUP BY status');
      const counts = new Map(rows.map((r) => [r.status, r.n]));
      const due = await opts.db.query<{ due: Date | null }>(
        `SELECT min(next_due_at) AS due FROM deliveries WHERE status IN ('PENDING', 'RETRY_WAIT') AND next_due_at <= $1`,
        [store.deps.clock.now()],
      );
      const oldest = due[0]?.due ? Math.max(0, (store.deps.clock.now().getTime() - new Date(due[0].due).getTime()) / 1000) : 0;
      const lines = ['# HELP hookrelay_deliveries Deliveries by current state (all tenants).', '# TYPE hookrelay_deliveries gauge'];
      for (const s of DELIVERY_STATES) lines.push(`hookrelay_deliveries{status="${s}"} ${counts.get(s) ?? 0}`);
      lines.push('# HELP hookrelay_oldest_due_seconds Age of the oldest delivery that is due but not yet claimed.', '# TYPE hookrelay_oldest_due_seconds gauge');
      lines.push(`hookrelay_oldest_due_seconds ${oldest.toFixed(3)}`);
      lines.push('# HELP hookrelay_live_workers Workers with a fresh heartbeat.', '# TYPE hookrelay_live_workers gauge');
      lines.push(`hookrelay_live_workers ${await liveWorkers()}`);
      lines.push('# HELP hookrelay_build_info Build information.', '# TYPE hookrelay_build_info gauge', `hookrelay_build_info{version="${VERSION}"} 1`);
      res.type('text/plain; version=0.0.4').send(metrics.render(lines));
    } catch (e) {
      next(e);
    }
  });

  // ---- API ----
  const api = express.Router();
  const json = express.json({ limit: '16kb' });

  // Authentication: bearer key first, then the session cookie. Login and OpenAPI are public.
  api.use(async (req, _res, next) => {
    try {
      const h = req.get('authorization') ?? '';
      if (h.startsWith('Bearer ')) {
        const p = await store.authenticate(h.slice(7).trim());
        if (!p) throw new AppError(401, 'unauthorized', 'missing or invalid API key');
        req.principal = p;
        return next();
      }
      const cookie = readCookie(req, SESSION_COOKIE);
      if (cookie) {
        const s = await sessions.resolve(cookie);
        if (s) {
          req.session = s;
          req.sessionCookie = cookie;
          req.principal = { tenantId: s.tenantId, credentialId: s.userId, kind: 'session', scopes: [...ROLE_SCOPES[s.role]] as Scope[], label: s.email };
          if (UNSAFE.has(req.method) && req.path !== '/session') {
            const sent = req.get('x-csrf-token') ?? '';
            if (!safeEqual(sent, s.csrfToken)) throw new AppError(403, 'csrf_failed', 'missing or wrong X-CSRF-Token header');
          }
        }
      }
      next();
    } catch (e) {
      next(e);
    }
  });

  type Handler = (req: Request, res: Response) => Promise<void>;
  function route(doc: RouteDoc, handler: Handler) {
    docs.push(doc);
    const chain: express.RequestHandler[] = [];
    if (doc.scope !== 'public') {
      chain.push((req, _res, next) => {
        if (!req.principal) return next(new AppError(401, 'unauthorized', 'sign in or send an API key'));
        if (doc.scope && doc.scope !== 'session' && !req.principal.scopes.includes(doc.scope as Scope)) {
          return next(new AppError(403, 'forbidden', `${req.principal.kind === 'key' ? 'this key' : 'your role'} lacks the ${doc.scope} permission`));
        }
        if (doc.sensitive && req.session && !sessions.isRecentlyAuthenticated(req.session)) {
          return next(new AppError(403, 'reauth_required', 'confirm your password to continue', { password: 'required' }));
        }
        next();
      });
    }
    if (doc.body) chain.push(json);
    const expressPath = doc.path.replace(/\{(\w+)\}/g, ':$1');
    api[doc.method](expressPath, ...chain, (req: Request, res: Response, next: NextFunction) => {
      handler(req, res).catch(next);
    });
  }

  const P = (req: Request) => req.principal!;
  const T = (req: Request) => req.principal!.tenantId;
  const id = (req: Request, name = 'id') => String(req.params[name]);
  const qlimit = (req: Request) => (req.query.limit ? Number(req.query.limit) : undefined);
  const qstr = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const actionKey = (req: Request, required: boolean) => {
    const key = req.get('idempotency-key');
    if (key && IDEM_KEY.test(key)) return key;
    if (required) throw new AppError(400, 'invalid_request', 'Idempotency-Key header is required (1-200 printable characters)', { 'Idempotency-Key': 'required' });
    return newId('act');
  };

  // ---------- session (dashboard sign-in) ----------
  const cookieAttrs = (maxAgeSec: number) =>
    `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${opts.secureCookie ? '; Secure' : ''}`;

  route({ method: 'post', path: '/session', summary: 'Sign in to the dashboard', tag: 'session', scope: 'public', body: schemas.Login }, async (req, res) => {
    const b = parse(schemas.Login, req.body);
    const { cookie, session } = await sessions.login(b.email, b.password);
    res.setHeader('set-cookie', `${SESSION_COOKIE}=${cookie}; ${cookieAttrs(Math.floor((opts.sessionTtlMs ?? 8 * 3_600_000) / 1000))}`);
    res.status(201).json(sessionView(session));
  });
  route({ method: 'get', path: '/session', summary: 'Current dashboard session', tag: 'session', scope: 'session' }, async (req, res) => {
    if (!req.session) throw new AppError(401, 'unauthorized', 'not signed in');
    res.json(sessionView(req.session));
  });
  route({ method: 'delete', path: '/session', summary: 'Sign out', tag: 'session', scope: 'session' }, async (req, res) => {
    if (!req.session) throw new AppError(401, 'unauthorized', 'not signed in');
    if (!safeEqual(req.get('x-csrf-token') ?? '', req.session.csrfToken)) throw new AppError(403, 'csrf_failed', 'missing or wrong X-CSRF-Token header');
    await sessions.logout(req.sessionCookie!);
    res.setHeader('set-cookie', `${SESSION_COOKIE}=; ${cookieAttrs(0)}`);
    res.status(204).end();
  });
  route({ method: 'post', path: '/session/reauth', summary: 'Confirm the password before a sensitive action', tag: 'session', scope: 'session', body: schemas.Reauth }, async (req, res) => {
    if (!req.session) throw new AppError(401, 'unauthorized', 'not signed in');
    const b = parse(schemas.Reauth, req.body);
    await sessions.reauthenticate(req.sessionCookie!, b.password);
    res.json({ ok: true });
  });

  route({ method: 'get', path: '/whoami', summary: 'Who is calling', tag: 'session' }, async (req, res) => {
    const p = P(req);
    res.json({ tenant_id: p.tenantId, kind: p.kind, credential_id: p.credentialId, label: p.label ?? null, scopes: p.scopes, role: req.session?.role ?? null });
  });

  // ---------- API keys and users ----------
  route({ method: 'get', path: '/keys', summary: 'List API keys (never the secret)', tag: 'access', scope: 'tenant:admin' }, async (req, res) => {
    res.json({ data: await store.listCredentials(T(req)) });
  });
  route({ method: 'post', path: '/keys', summary: 'Create an API key (shown once)', tag: 'access', scope: 'tenant:admin', body: schemas.ApiKey, sensitive: true }, async (req, res) => {
    const b = parse(schemas.ApiKey, req.body);
    const expiresAt = b.expires_in_days ? new Date(store.deps.clock.now().getTime() + b.expires_in_days * 86_400_000) : null;
    const c = await store.createCredential(T(req), b.label, b.scopes, { expiresAt, actor: P(req) });
    res.status(201).json({ id: c.credentialId, token: c.token, scopes: b.scopes, expires_at: expiresAt?.toISOString() ?? null, note: 'store this token now; it is not shown again' });
  });
  route({ method: 'delete', path: '/keys/{id}', summary: 'Revoke an API key', tag: 'access', scope: 'tenant:admin', sensitive: true }, async (req, res) => {
    if (!(await store.revokeCredential(T(req), id(req), P(req)))) throw new AppError(404, 'not_found', 'key not found or already revoked');
    res.json({ id: id(req), revoked: true });
  });
  route({ method: 'get', path: '/users', summary: 'List dashboard users', tag: 'access', scope: 'tenant:admin' }, async (req, res) => {
    res.json({ data: await sessions.listUsers(T(req)) });
  });
  route({ method: 'post', path: '/users', summary: 'Create a dashboard user', tag: 'access', scope: 'tenant:admin', body: schemas.User, sensitive: true }, async (req, res) => {
    const b = parse(schemas.User, req.body);
    const u = await sessions.createUser(T(req), b.email, b.password, b.role);
    await store.db_audit(P(req), 'user.create', u.id, null, { email: u.email, role: u.role });
    res.status(201).json(u);
  });
  route({ method: 'delete', path: '/users/{id}', summary: 'Disable a user and end their sessions', tag: 'access', scope: 'tenant:admin', sensitive: true }, async (req, res) => {
    if (req.session && req.session.userId === id(req)) throw new AppError(409, 'self_disable', 'you cannot disable your own user');
    await sessions.disableUser(T(req), id(req));
    await store.db_audit(P(req), 'user.disable', id(req), null, {});
    res.json({ id: id(req), disabled: true });
  });

  // ---------- endpoints ----------
  route({ method: 'post', path: '/endpoints', summary: 'Register an endpoint (signing secret shown once)', tag: 'endpoints', scope: 'endpoints:admin', body: schemas.Endpoint }, async (req, res) => {
    res.status(201).json(await store.createEndpoint(P(req), parse(schemas.Endpoint, req.body)));
  });
  route({ method: 'get', path: '/endpoints', summary: 'List endpoints', tag: 'endpoints', scope: 'events:read' }, async (req, res) => {
    res.json(await store.listEndpoints(T(req), { cursor: qstr(req.query.cursor), limit: qlimit(req) }));
  });
  route({ method: 'get', path: '/endpoints/health', summary: 'Per-endpoint delivery health (last 24 h)', tag: 'endpoints', scope: 'events:read' }, async (req, res) => {
    res.json({ data: await store.endpointHealth(T(req)) });
  });
  route({ method: 'get', path: '/endpoints/{id}', summary: 'Get an endpoint (ETag = version)', tag: 'endpoints', scope: 'events:read' }, async (req, res) => {
    const ep = await store.getEndpoint(T(req), id(req));
    if (!ep) throw new AppError(404, 'not_found', 'endpoint not found');
    res.setHeader('etag', `"${ep.version}"`);
    res.json(ep);
  });
  route({ method: 'patch', path: '/endpoints/{id}', summary: 'Change an endpoint (If-Match required)', tag: 'endpoints', scope: 'endpoints:admin', body: schemas.EndpointPatch }, async (req, res) => {
    const m = /^"?(\d+)"?$/.exec(req.get('if-match') ?? '');
    if (!m) throw new AppError(428, 'precondition_required', 'send If-Match with the endpoint version you edited');
    const b = parse(schemas.EndpointPatch, req.body);
    const { pending, ...patch } = b;
    const r = await store.updateEndpoint(P(req), id(req), Number(m[1]), patch, pending ?? 'keep');
    if (r.endpoint) res.setHeader('etag', `"${r.endpoint.version}"`);
    res.json(r);
  });
  route({ method: 'get', path: '/endpoints/{id}/versions', summary: 'Endpoint change history', tag: 'endpoints', scope: 'events:read' }, async (req, res) => {
    res.json({ data: await store.listEndpointVersions(T(req), id(req)) });
  });
  for (const [verb, fn, summary] of [
    ['disable', 'disableEndpoint', 'Disable an endpoint (cancels waiting deliveries)'],
    ['enable', 'enableEndpoint', 'Re-enable an endpoint'],
    ['pause', 'pauseEndpoint', 'Pause sending (keeps the queue)'],
    ['resume', 'resumeEndpoint', 'Resume a paused endpoint'],
  ] as const) {
    route({ method: 'post', path: `/endpoints/{id}/${verb}`, summary, tag: 'endpoints', scope: 'endpoints:admin', body: schemas.Reason }, async (req, res) => {
      const b = parse(schemas.Reason, req.body);
      res.json(await store[fn](P(req), id(req), b.reason));
    });
  }

  // signing keys
  route({ method: 'get', path: '/endpoints/{id}/keys', summary: 'Signing keys of an endpoint (never the secret)', tag: 'signing keys', scope: 'endpoints:admin' }, async (req, res) => {
    res.json({ data: await store.listKeys(T(req), id(req)) });
  });
  route({ method: 'post', path: '/endpoints/{id}/keys', summary: 'Stage a new signing key (secret shown once)', tag: 'signing keys', scope: 'endpoints:admin', sensitive: true }, async (req, res) => {
    res.status(201).json(await store.stageKey(P(req), id(req)));
  });
  route({ method: 'post', path: '/endpoints/{id}/keys/{keyId}/activate', summary: 'Activate a staged key (the old key is retired)', tag: 'signing keys', scope: 'endpoints:admin', sensitive: true }, async (req, res) => {
    res.json(await store.activateKey(P(req), id(req), id(req, 'keyId')));
  });
  route({ method: 'post', path: '/endpoints/{id}/keys/{keyId}/revoke', summary: 'Revoke a key (revoking the active key pauses the endpoint)', tag: 'signing keys', scope: 'endpoints:admin', body: schemas.Reason, sensitive: true }, async (req, res) => {
    const b = parse(schemas.Reason, req.body);
    res.json(await store.revokeKey(P(req), id(req), id(req, 'keyId'), b.reason));
  });

  // ---------- subscriptions ----------
  route({ method: 'post', path: '/subscriptions', summary: 'Subscribe an endpoint to an event type', tag: 'subscriptions', scope: 'endpoints:admin', body: schemas.Subscription }, async (req, res) => {
    res.status(201).json(await store.createSubscription(P(req), parse(schemas.Subscription, req.body)));
  });
  route({ method: 'get', path: '/subscriptions', summary: 'List subscriptions', tag: 'subscriptions', scope: 'events:read' }, async (req, res) => {
    res.json({ data: await store.listSubscriptions(T(req), { endpointId: qstr(req.query.endpoint_id) }) });
  });
  route({ method: 'delete', path: '/subscriptions/{id}', summary: 'Remove a subscription', tag: 'subscriptions', scope: 'endpoints:admin' }, async (req, res) => {
    res.json(await store.deleteSubscription(P(req), id(req)));
  });
  route({ method: 'get', path: '/event-types', summary: 'Event types seen or subscribed', tag: 'subscriptions', scope: 'events:read' }, async (req, res) => {
    res.json({ data: await store.eventTypes(T(req)) });
  });

  // ---------- events: raw bytes are kept exactly as received (they are what gets signed) ----------
  docs.push({ method: 'post', path: '/events', summary: 'Submit an event (Idempotency-Key required)', tag: 'events', scope: 'events:write', body: schemas.Event });
  api.post(
    '/events',
    (req, _res, next) => {
      if (!req.principal) return next(new AppError(401, 'unauthorized', 'sign in or send an API key'));
      if (!req.principal.scopes.includes('events:write')) return next(new AppError(403, 'forbidden', 'this key lacks the events:write permission'));
      next();
    },
    express.raw({ type: () => true, limit: store.deps.limits.maxBodyBytes }),
    (req, res, next) => {
      (async () => {
        if (!req.is('application/json')) throw new AppError(415, 'unsupported_media_type', 'send application/json');
        const key = actionKey(req, true);
        const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new AppError(400, 'invalid_json', 'body is not valid JSON');
        }
        const b = parse(schemas.Event, parsed);
        const out = await store.ingestEvent(P(req), key, raw, b.type);
        // 202 only after the transaction committed.
        res.status(out.created ? 202 : 200).json({ ...out.event, idempotent_replay: !out.created });
      })().catch(next);
    },
  );
  route({ method: 'get', path: '/events', summary: 'List events', tag: 'events', scope: 'events:read' }, async (req, res) => {
    res.json(
      await store.listEvents(T(req), { cursor: qstr(req.query.cursor), limit: qlimit(req), type: qstr(req.query.type), since: qstr(req.query.since), until: qstr(req.query.until) }),
    );
  });
  route({ method: 'get', path: '/events/{id}', summary: 'Get an event (?include=payload needs tenant:admin)', tag: 'events', scope: 'events:read' }, async (req, res) => {
    const wantPayload = req.query.include === 'payload';
    if (wantPayload && !P(req).scopes.includes('tenant:admin')) throw new AppError(403, 'forbidden', 'payload preview needs tenant:admin');
    const ev = await store.getEvent(T(req), id(req), { includePayload: wantPayload });
    if (!ev) throw new AppError(404, 'not_found', 'event not found');
    res.json(ev);
  });

  // ---------- deliveries ----------
  route({ method: 'get', path: '/deliveries', summary: 'List deliveries (filter by status, endpoint, event, since, uncertain)', tag: 'deliveries', scope: 'events:read' }, async (req, res) => {
    res.json(
      await store.listDeliveries(T(req), {
        status: qstr(req.query.status),
        endpointId: qstr(req.query.endpoint_id),
        eventId: qstr(req.query.event_id),
        since: qstr(req.query.since),
        uncertain: req.query.uncertain === 'true' ? true : undefined,
        cursor: qstr(req.query.cursor),
        limit: qlimit(req),
      }),
    );
  });
  route({ method: 'post', path: '/deliveries/replay', summary: 'Bulk replay failed deliveries of one endpoint', tag: 'deliveries', scope: 'deliveries:replay', body: schemas.BulkReplay, sensitive: true }, async (req, res) => {
    const b = parse(schemas.BulkReplay, req.body);
    const r = await store.bulkReplay(P(req), { endpointId: b.endpoint_id, statuses: b.statuses, since: b.since, reason: b.reason, actionKey: actionKey(req, true) });
    res.status(202).json(r);
  });
  route({ method: 'get', path: '/deliveries/{id}', summary: 'Get a delivery', tag: 'deliveries', scope: 'events:read' }, async (req, res) => {
    const d = await store.getDelivery(T(req), id(req));
    if (!d) throw new AppError(404, 'not_found', 'delivery not found');
    res.json(d);
  });
  route({ method: 'get', path: '/deliveries/{id}/attempts', summary: 'Attempt timeline of a delivery', tag: 'deliveries', scope: 'events:read' }, async (req, res) => {
    const a = await store.listAttempts(T(req), id(req), { cursor: qstr(req.query.cursor), limit: qlimit(req) });
    if (!a) throw new AppError(404, 'not_found', 'delivery not found');
    res.json(a);
  });
  route({ method: 'post', path: '/deliveries/{id}/replay', summary: 'Replay one failed delivery (Idempotency-Key required)', tag: 'deliveries', scope: 'deliveries:replay', body: schemas.Reason }, async (req, res) => {
    const b = parse(schemas.Reason, req.body);
    const r = await store.replayDelivery(P(req), id(req), b.reason, actionKey(req, true));
    res.status(r.repeated ? 200 : 202).json(r);
  });

  // ---------- operator views ----------
  route({ method: 'get', path: '/overview', summary: 'Tenant overview (counts, oldest due, uncertain)', tag: 'operations', scope: 'events:read' }, async (req, res) => {
    res.json(await store.overview(T(req)));
  });
  route({ method: 'get', path: '/timeseries', summary: 'Per-minute events and attempt outcomes', tag: 'operations', scope: 'events:read' }, async (req, res) => {
    res.json(await store.timeseries(T(req), req.query.minutes ? Number(req.query.minutes) : 60));
  });
  route({ method: 'get', path: '/workers', summary: 'Worker heartbeats', tag: 'operations', scope: 'events:read' }, async (_req, res) => {
    res.json({ data: await store.workers() });
  });
  route({ method: 'get', path: '/audit', summary: 'Audit log (cursor, action, target filters)', tag: 'operations', scope: 'tenant:admin' }, async (req, res) => {
    res.json(await store.listAudit(T(req), { limit: qlimit(req), cursor: qstr(req.query.cursor), action: qstr(req.query.action), target: qstr(req.query.target) }));
  });
  route({ method: 'get', path: '/settings', summary: 'Tenant quotas and retention', tag: 'operations', scope: 'events:read' }, async (req, res) => {
    res.json(await store.getSettings(T(req)));
  });
  route({ method: 'patch', path: '/settings', summary: 'Change quotas and retention', tag: 'operations', scope: 'tenant:admin', body: schemas.Settings, sensitive: true }, async (req, res) => {
    res.json(await store.updateSettings(P(req), parse(schemas.Settings, req.body)));
  });
  route({ method: 'post', path: '/retention/run', summary: 'Run retention now for this tenant', tag: 'operations', scope: 'tenant:admin', sensitive: true }, async (req, res) => {
    res.json(await runRetention(opts.db, store.deps.clock, { tenantId: T(req), metrics }));
  });

  route({ method: 'get', path: '/openapi.json', summary: 'This document', tag: 'meta', scope: 'public' }, async (_req, res) => {
    res.json(openapi(docs));
  });

  app.use('/api/v1', api);
  app.use('/api', (_req, _res, next) => next(new AppError(404, 'not_found', 'no such route')));

  // ---- dashboard (static, same origin, strict CSP) ----
  const webDir = opts.webDir ?? WEB_DIR;
  const csp =
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
  app.use(
    express.static(webDir, {
      index: 'index.html',
      setHeaders: (res) => {
        res.setHeader('content-security-policy', csp);
        res.setHeader('cache-control', 'no-cache');
      },
    }),
  );
  // Client-side routes fall back to index.html.
  app.get(/^\/(?!api|health|metrics).*/, (req, res, next) => {
    const index = path.join(webDir, 'index.html');
    if (req.method !== 'GET') return next();
    res.setHeader('content-security-policy', csp);
    if (!fs.existsSync(index)) {
      // Source checkout without a dashboard build: say how to build it instead of a bare 404.
      res
        .status(503)
        .type('html')
        .send('<!doctype html><title>HookRelay</title><p>The dashboard is not built yet. Run <code>npm run build:web</code> and reload. The API is at <code>/api/v1</code>.</p>');
      return;
    }
    res.sendFile(index);
  });

  // ---- consistent JSON error envelope ----
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let e: AppError;
    if (err instanceof AppError) e = err;
    else if ((err as { type?: string }).type === 'entity.too.large') e = new AppError(413, 'payload_too_large', 'request body is too large');
    else if ((err as { type?: string }).type === 'entity.parse.failed') e = new AppError(400, 'invalid_json', 'body is not valid JSON');
    else {
      opts.log?.('unhandled error', { request_id: req.requestId, error: (err as Error).message });
      e = new AppError(500, 'internal', 'internal error');
    }
    res.status(e.status).json({ error: { code: e.code, message: e.message, request_id: req.requestId, ...(e.fields ? { fields: e.fields } : {}) } });
  });

  return Object.assign(app, { routeDocs: docs });
}

function sessionView(s: SessionInfo) {
  return {
    user_id: s.userId,
    email: s.email,
    role: s.role,
    tenant_id: s.tenantId,
    csrf_token: s.csrfToken,
    scopes: ROLE_SCOPES[s.role],
    expires_at: s.expiresAt.toISOString(),
  };
}

/** OpenAPI 3.1 document generated from the registered routes and their zod schemas. */
export function openapi(docs: RouteDoc[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const d of docs) {
    const params = [...d.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const op: Record<string, unknown> = {
      summary: d.summary,
      tags: [d.tag],
      operationId: `${d.method}${d.path.replace(/[{}]/g, '').replace(/[^a-zA-Z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      ...(params.length ? { parameters: params } : {}),
      ...(d.body ? { requestBody: { required: true, content: { 'application/json': { schema: z.toJSONSchema(d.body, { io: 'input', unrepresentable: 'any' }) } } } } : {}),
      responses: { default: { description: 'JSON body; errors use {"error": {"code", "message", "request_id", "fields?"}}' } },
      ...(d.scope === 'public' ? { security: [] } : {}),
      'x-hookrelay-permission': d.scope ?? 'any',
      ...(d.sensitive ? { 'x-hookrelay-reauth': true } : {}),
    };
    (paths[`/api/v1${d.path}`] ??= {})[d.method] = op;
  }
  return {
    openapi: '3.1.0',
    info: { title: 'HookRelay API', version: VERSION, description: 'Reliable, signed webhook delivery. Generated from the route table.' },
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'API key (hr_...)' },
        session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE, description: 'Dashboard session; unsafe methods also need X-CSRF-Token' },
      },
    },
    security: [{ apiKey: [] }, { session: [] }],
    paths,
  };
}
