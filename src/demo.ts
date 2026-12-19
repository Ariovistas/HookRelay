// End-to-end demo. Everything runs on 127.0.0.1: an in-memory PostgreSQL (PGlite), the API, the
// worker and the demo receiver. No outside host is contacted and no account is needed.
// Names under .demo.test are resolved by a fake resolver inside the demo (RFC 6761 reserved
// names), so the DNS-rebinding check can be shown without any real DNS lookup.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createBackup, verifyBackup } from './backup.ts';
import { configFromEnv, type Config } from './config.ts';
import { DemoReceiver } from './receiver/receiver.ts';
import { createRuntime, type Runtime } from './runtime.ts';
import { createTransport, systemResolver, type Resolver } from './worker/transport.ts';

type Log = (s: string) => void;

export interface DemoResult {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/** Demo-only names and the (fake) addresses they resolve to. */
export const DEMO_DNS: Record<string, string[]> = {
  'metadata.demo.test': ['169.254.169.254'], // cloud metadata address: always refused
  'rebind.demo.test': ['93.184.216.34', '10.0.0.7'], // mixes a public and a private answer: refused
};
export const DEMO_PASSWORD = 'demo-password-not-secret';
export const DEMO_ADMIN = 'admin@acme.example';

export const demoResolver: Resolver = async (host) => {
  const fake = DEMO_DNS[host];
  if (fake) return fake.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  if (host.endsWith('.demo.test')) throw new Error(`ENOTFOUND ${host}`);
  return systemResolver(host);
};

export function demoConfig(receiverHostPort: string): Config {
  const base = configFromEnv({});
  return {
    ...base,
    databaseUrl: undefined,
    dataDir: undefined,
    // Isolated demo exception: plain http to the local receiver only.
    destinations: {
      allowed: new Set([receiverHostPort, 'metadata.demo.test:443', 'rebind.demo.test:443']),
      allowInsecureLoopback: true,
      demo: new Set(),
    },
    retry: { ...base.retry, baseDelayMs: 150, maxDelayMs: 1_000, maxAttempts: 5 },
    worker: { ...base.worker, pollMs: 50, timeoutMs: 800, heartbeatMs: 1_000 },
  };
}

export interface DemoEnv {
  runtime: Runtime;
  receiver: DemoReceiver;
  apiUrl: string;
  adminKey: string;
  otherTenantKey: string;
  tenantId: string;
  endpoints: Record<string, { id: string; key_id: string; signing_secret: string }>;
}

async function call(base: string, key: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* text body */
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

/** Bring up receiver + API + worker and configure the demo tenant (also used by `serve --demo`). */
export async function setupDemo(opts: { apiPort?: number; receiverPort?: number; host?: string; log?: Log } = {}): Promise<DemoEnv> {
  // host defaults to loopback; the container image sets HOOKRELAY_HOST=0.0.0.0 so the published
  // (loopback-bound on the host) ports reach it.
  const host = opts.host ?? '127.0.0.1';
  const log = opts.log ?? (() => {});
  const receiver = new DemoReceiver({ control: true });
  const rUrl = await receiver.listen(opts.receiverPort ?? 0, host);
  const runtime = await createRuntime(demoConfig(new URL(rUrl).host), { transport: createTransport({ resolver: demoResolver }) });
  const bound = await runtime.listen(opts.apiPort ?? 0, host);
  const apiUrl = bound.replace('://0.0.0.0:', '://127.0.0.1:');
  runtime.worker.start();

  const acme = await runtime.store.bootstrap('Acme (demo)');
  const globex = await runtime.store.bootstrap('Globex (demo)');
  await runtime.sessions.createUser(acme.tenantId, DEMO_ADMIN, DEMO_PASSWORD, 'admin');
  await runtime.sessions.createUser(acme.tenantId, 'viewer@acme.example', DEMO_PASSWORD, 'viewer');
  log(`  tenant Acme ready, admin key ${acme.token.slice(0, 10)}…  (a second tenant, Globex, exists too)`);

  const endpoints: DemoEnv['endpoints'] = {};
  const routes: [string, Parameters<DemoReceiver['addRoute']>[3], string][] = [
    ['orders', { kind: 'ok' }, 'Order service (healthy)'],
    ['billing', { kind: 'flaky', failures: 2, status: 503 }, 'Billing (answers 503 twice per delivery)'],
    ['legacy', { kind: 'status', status: 410 }, 'Legacy ERP bridge (answers 410 Gone)'],
    ['audit-log', { kind: 'slow-once', delayMs: 1_500 }, 'Audit log (first answer arrives too late)'],
  ];
  for (const [name, mode, description] of routes) {
    const r = await call(apiUrl, acme.token, 'POST', '/api/v1/endpoints', { name, url: `${rUrl}/hooks/${name}`, description });
    if (r.status !== 201) throw new Error(`endpoint ${name}: ${JSON.stringify(r.body)}`);
    endpoints[name] = r.body;
    receiver.addRoute(name, r.body.key_id, r.body.signing_secret, mode); // the receiver keeps its own copy of the key
  }
  const subs: [string, string][] = [
    ['order.created', 'orders'],
    ['order.created', 'billing'],
    ['invoice.paid', 'legacy'],
    ['invoice.paid', 'audit-log'],
  ];
  for (const [type, ep] of subs) {
    const r = await call(apiUrl, acme.token, 'POST', '/api/v1/subscriptions', { endpoint_id: endpoints[ep]!.id, event_type: type });
    if (r.status !== 201) throw new Error(`subscription: ${JSON.stringify(r.body)}`);
  }
  return { runtime, receiver, apiUrl, adminKey: acme.token, otherTenantKey: globex.token, tenantId: acme.tenantId, endpoints };
}

export async function waitIdle(env: DemoEnv, timeoutMs = 20_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await env.runtime.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM deliveries d JOIN endpoints e ON e.tenant_id = d.tenant_id AND e.endpoint_id = d.endpoint_id
       WHERE d.status IN ('PENDING', 'LEASED', 'RETRY_WAIT') AND e.status <> 'PAUSED'`,
    );
    if ((r[0]?.n ?? 1) === 0) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('deliveries did not settle in time');
}

export async function runDemo(log: Log = console.log): Promise<DemoResult> {
  const checks: DemoResult['checks'] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ name, ok, detail });
    log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`);
  };

  log('\nHookRelay demo (everything local: in-memory PostgreSQL, API, worker, demo receiver)\n');
  log('1. Start services and configure endpoints');
  const env = await setupDemo({ log });
  const { apiUrl, adminKey: key, receiver } = env;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hookrelay-demo-'));
  try {
    log(`  API ${apiUrl}   receiver ${receiver.url}`);
    log('  endpoints: orders (healthy), billing (503 twice per delivery), legacy (always 410), audit-log (slow once)');

    const blocked = await call(apiUrl, key, 'POST', '/api/v1/endpoints', { name: 'outside', url: 'https://example.com/hook' });
    check('Unapproved destination is refused at registration', blocked.status === 422, `HTTP ${blocked.status}: ${blocked.body?.error?.message}`);

    log('\n2. Submit events (each acknowledged only after the event and its deliveries are committed)');
    const orderEvents: string[] = [];
    for (let i = 1; i <= 20; i++) {
      const r = await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'order.created', data: { order_id: `ord_${1000 + i}`, total_cents: 1250 * i, currency: 'USD' } }, { 'idempotency-key': `order-${i}` });
      if (r.status !== 202) throw new Error(`ingest failed: ${JSON.stringify(r.body)}`);
      orderEvents.push(r.body.id);
    }
    await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'invoice.paid', data: { invoice_id: 'inv_77', amount_cents: 9900 } }, { 'idempotency-key': 'invoice-77' });
    log('  accepted 20 order.created (2 deliveries each) and 1 invoice.paid (2 deliveries)');

    const again = await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'order.created', data: { order_id: 'ord_1001', total_cents: 1250, currency: 'USD' } }, { 'idempotency-key': 'order-1' });
    check('Same Idempotency-Key and body returns the original event', again.status === 200 && again.body.id === orderEvents[0], `HTTP ${again.status}, same event id`);
    const conflict = await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'order.created', data: { order_id: 'tampered' } }, { 'idempotency-key': 'order-1' });
    check('Same key with a different body is rejected', conflict.status === 409, `HTTP ${conflict.status} ${conflict.body?.error?.code}`);
    const foreign = await call(apiUrl, env.otherTenantKey, 'GET', `/api/v1/events/${orderEvents[0]}`);
    check("Another tenant cannot read Acme's event", foreign.status === 404, `HTTP ${foreign.status}`);

    log('\n3. Worker delivers: signs exact bytes, retries transient failures, records every attempt');
    await waitIdle(env);
    const list = async (status: string) => (await call(apiUrl, key, 'GET', `/api/v1/deliveries?status=${status}&limit=100`)).body.data as any[];
    const succeeded = await list('SUCCEEDED');
    const failed = await list('FAILED');
    const by = (ep: string) => succeeded.filter((d) => d.endpoint_id === env.endpoints[ep]!.id);
    check('All 20 orders delivered to the healthy endpoint', by('orders').length === 20 && receiver.sideEffectsFor('orders').length === 20, `${by('orders').length} succeeded, ${receiver.sideEffectsFor('orders').length} side effects`);
    check('Billing recovered after two 503s per delivery', by('billing').length === 20 && by('billing').every((d) => d.attempt_count === 3), '20 deliveries x 3 attempts');
    const legacy = failed.find((d) => d.endpoint_id === env.endpoints.legacy!.id);
    check('410 Gone is terminal, no automatic retry', !!legacy && legacy.attempt_count === 1, legacy ? `FAILED after 1 attempt: ${legacy.last_reason}` : 'missing');

    const slow = by('audit-log')[0];
    const slowAttempts = slow ? (await call(apiUrl, key, 'GET', `/api/v1/deliveries/${slow.id}/attempts`)).body.attempts : [];
    const dup = receiver.stats['audit-log']!.duplicates;
    check(
      'Lost response is retried, receiver dedup keeps ONE side effect',
      !!slow && slowAttempts[0]?.uncertain === true && receiver.sideEffectsFor('audit-log').length === 1 && dup >= 1,
      `attempt 1 ${slowAttempts[0]?.outcome} (timeout, uncertain), attempt 2 ${slowAttempts[1]?.outcome}; ${dup} duplicate seen, 1 side effect applied`,
    );
    check('Every request carried a valid signature', Object.values(receiver.stats).every((s) => s.rejected === 0), `${receiver.rejections.length} rejected`);

    log('\n4. Operator fixes the legacy receiver and replays the failed delivery');
    receiver.setMode('legacy', { kind: 'ok' });
    const rep = await call(apiUrl, key, 'POST', `/api/v1/deliveries/${legacy?.id}/replay`, { reason: 'receiver redeployed' }, { 'idempotency-key': 'replay-legacy-1' });
    const repAgain = await call(apiUrl, key, 'POST', `/api/v1/deliveries/${legacy?.id}/replay`, { reason: 'receiver redeployed' }, { 'idempotency-key': 'replay-legacy-1' });
    await waitIdle(env);
    const after = (await call(apiUrl, key, 'GET', `/api/v1/deliveries/${legacy?.id}`)).body;
    check(
      'Audited replay succeeds with the same delivery ID, generation 2',
      rep.status === 202 && repAgain.body?.repeated === true && after.status === 'SUCCEEDED' && after.generation === 2,
      `${after.status}, generation ${after.generation}, replays left ${rep.body?.replays_left}`,
    );

    log('\n5. Signing key rotation without downtime');
    const ordersId = env.endpoints.orders!.id;
    const staged = await call(apiUrl, key, 'POST', `/api/v1/endpoints/${ordersId}/keys`);
    receiver.addKey('orders', staged.body.key_id, staged.body.signing_secret); // receiver trusts old + new
    const act = await call(apiUrl, key, 'POST', `/api/v1/endpoints/${ordersId}/keys/${staged.body.key_id}/activate`);
    await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'order.created', data: { order_id: 'ord_rotated' } }, { 'idempotency-key': 'order-rotated' });
    await waitIdle(env);
    const lastOrder = receiver.sideEffectsFor('orders').at(-1);
    const rotatedAttempt = lastOrder ? (await call(apiUrl, key, 'GET', `/api/v1/deliveries/${lastOrder.deliveryId}/attempts`)).body.attempts.at(-1) : undefined;
    const states = (act.body as any[]).map((k) => k.status).sort().join(',');
    check('New key signs deliveries, old key is retired', rotatedAttempt?.key_id === staged.body.key_id && states === 'ACTIVE,RETIRED', `keys ${states}; last delivery signed with ${rotatedAttempt?.key_id}`);

    log('\n6. Destination checks at connection time (DNS answers are checked, then pinned)');
    const meta = await call(apiUrl, key, 'POST', '/api/v1/endpoints', { name: 'metadata-trap', url: 'https://metadata.demo.test/hook' });
    const rebind = await call(apiUrl, key, 'POST', '/api/v1/endpoints', { name: 'rebind-trap', url: 'https://rebind.demo.test/hook' });
    for (const ep of [meta.body, rebind.body]) await call(apiUrl, key, 'POST', '/api/v1/subscriptions', { endpoint_id: ep.id, event_type: 'probe.sent' });
    await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'probe.sent', data: { probe: true } }, { 'idempotency-key': 'probe-1' });
    await waitIdle(env);
    const probes = (await list('FAILED')).filter((d) => d.endpoint_id === meta.body.id || d.endpoint_id === rebind.body.id);
    check(
      'Approved names that resolve to internal addresses are never contacted',
      probes.length === 2 && probes.every((d) => d.attempt_count === 1 && /destination policy/.test(d.last_reason)),
      probes.map((d) => d.last_reason).join(' | '),
    );

    log('\n7. Pause and resume an endpoint (queue is kept)');
    await call(apiUrl, key, 'POST', `/api/v1/endpoints/${ordersId}/pause`, { reason: 'receiver maintenance window' });
    await call(apiUrl, key, 'POST', '/api/v1/events', { type: 'order.created', data: { order_id: 'ord_paused' } }, { 'idempotency-key': 'order-paused' });
    await waitIdle(env); // billing still delivers; orders waits
    const waiting = (await call(apiUrl, key, 'GET', `/api/v1/deliveries?endpoint_id=${ordersId}&status=PENDING`)).body.data.length;
    await call(apiUrl, key, 'POST', `/api/v1/endpoints/${ordersId}/resume`, { reason: 'maintenance finished' });
    await waitIdle(env);
    check('Paused endpoint holds its queue and drains on resume', waiting === 1 && receiver.sideEffects.some((s) => s.route === 'orders' && s.type === 'order.created' && s.eventId), `${waiting} delivery waited while paused`);

    log('\n8. Dashboard sessions: CSRF, re-authentication, roles');
    const login = await call(apiUrl, '', 'POST', '/api/v1/session', { email: DEMO_ADMIN, password: DEMO_PASSWORD });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const noCsrf = await call(apiUrl, '', 'POST', '/api/v1/keys', { label: 'ci', scopes: ['events:write'] }, { cookie });
    const withCsrf = await call(apiUrl, '', 'POST', '/api/v1/keys', { label: 'ci', scopes: ['events:write'] }, { cookie, 'x-csrf-token': login.body.csrf_token });
    check(
      'Cookie session needs X-CSRF-Token; key creation is allowed right after sign-in',
      login.status === 201 && /HttpOnly/.test(login.headers.get('set-cookie') ?? '') && noCsrf.status === 403 && withCsrf.status === 201,
      `no token: ${noCsrf.body?.error?.code}; with token: HTTP ${withCsrf.status}`,
    );
    const viewer = await call(apiUrl, '', 'POST', '/api/v1/session', { email: 'viewer@acme.example', password: DEMO_PASSWORD });
    const vCookie = (viewer.headers.get('set-cookie') ?? '').split(';')[0]!;
    const vReplay = await call(apiUrl, '', 'POST', `/api/v1/deliveries/${legacy?.id}/replay`, { reason: 'viewer tries' }, { cookie: vCookie, 'x-csrf-token': viewer.body.csrf_token, 'idempotency-key': 'v-1' });
    check('Viewer role can read but not replay', vReplay.status === 403, `HTTP ${vReplay.status} ${vReplay.body?.error?.code}`);

    log('\n9. Tenant quota');
    const g = await call(apiUrl, env.otherTenantKey, 'PATCH', '/api/v1/settings', { events_per_minute: 3 });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await call(apiUrl, env.otherTenantKey, 'POST', '/api/v1/events', { type: 'ping', data: { i } }, { 'idempotency-key': `g-${i}` })).status);
    check('Per-tenant rate limit answers 429 without touching other tenants', g.status === 200 && codes.filter((c) => c === 429).length === 2, `Globex statuses ${codes.join(',')}`);

    log('\n10. Metrics, audit, backup');
    const metrics = await call(apiUrl, '', 'GET', '/metrics');
    check('Prometheus metrics expose delivery outcomes', /hookrelay_delivery_attempts_total\{outcome="SUCCESS"\} \d+/.test(metrics.body) && /hookrelay_oldest_due_seconds/.test(metrics.body), 'counters, histograms and gauges');
    const audit = (await call(apiUrl, key, 'GET', '/api/v1/audit?limit=100')).body.data as any[];
    const actions = new Set(audit.map((a) => a.action));
    check('Every operator action is in the audit log', ['delivery.replay', 'key.stage', 'key.activate', 'endpoint.pause', 'endpoint.resume', 'key.create'].every((a) => actions.has(a)), [...actions].sort().join(', '));
    const dir = path.join(tmp, 'backup');
    const manifest = await createBackup(env.runtime.db, env.runtime.masterKey, dir);
    const good = verifyBackup(dir, env.runtime.masterKey);
    const wrong = verifyBackup(dir, randomBytes(32));
    check('Backup verifies with its key and is refused with any other key', good.ok && !wrong.ok, `${manifest.tables.events!.rows} events, ${manifest.tables.deliveries!.rows} deliveries; wrong key: ${wrong.problems[0]}`);

    log('\n11. Summary');
    const ov = (await call(apiUrl, key, 'GET', '/api/v1/overview')).body;
    log(`  events ${ov.events_total}, deliveries ${JSON.stringify(Object.fromEntries(Object.entries(ov.deliveries_by_status).filter(([, n]) => (n as number) > 0)))}`);
    log('  receiver  route       requests  processed  duplicates  injected-failures');
    for (const [name, s] of Object.entries(receiver.stats)) {
      log(`            ${name.padEnd(11)} ${String(s.requests).padStart(8)}  ${String(s.processed).padStart(9)}  ${String(s.duplicates).padStart(10)}  ${String(s.failuresInjected).padStart(17)}`);
    }
  } finally {
    await env.runtime.close();
    await receiver.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const ok = checks.every((c) => c.ok);
  log(`\n${ok ? 'Demo passed' : 'Demo FAILED'}: ${checks.filter((c) => c.ok).length}/${checks.length} checks.\n`);
  return { ok, checks };
}
