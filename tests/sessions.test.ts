// Dashboard sign-in over the real HTTP API: cookies, CSRF, re-authentication, roles, expiry, lockout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, type Ctx } from './helpers.ts';

let ctx: Ctx;
const PW = 'test-password-not-real';
before(async () => {
  ctx = await setup();
  await ctx.rt.sessions.createUser(ctx.tenantId, 'admin@test.example', PW, 'admin');
  await ctx.rt.sessions.createUser(ctx.tenantId, 'ops@test.example', PW, 'operator');
  await ctx.rt.sessions.createUser(ctx.tenantId, 'view@test.example', PW, 'viewer');
});
after(async () => {
  await ctx.close();
});

interface Browser {
  cookie: string;
  csrf: string;
  body: any;
  setCookie: string;
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; body: any; setCookie: string | null }>;
}

async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(ctx.api + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null, setCookie: res.headers.get('set-cookie') };
}

async function signIn(email: string, password = PW): Promise<Browser> {
  const r = await raw('POST', '/api/v1/session', { email, password });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const cookie = /hookrelay_session=([^;]+)/.exec(r.setCookie!)![1]!;
  const b: Browser = {
    cookie,
    csrf: r.body.csrf_token,
    body: r.body,
    setCookie: r.setCookie!,
    call: (method, path, body, headers = {}) => raw(method, path, body, { cookie: `hookrelay_session=${cookie}`, ...headers }),
  };
  return b;
}
const csrf = (b: Browser) => ({ 'x-csrf-token': b.csrf });

test('sign-in sets an HttpOnly SameSite=Strict cookie and returns the role and scopes', async () => {
  const b = await signIn('admin@test.example');
  assert.match(b.setCookie, /HttpOnly/);
  assert.match(b.setCookie, /SameSite=Strict/);
  assert.match(b.setCookie, /Path=\//);
  assert.ok(!/Secure/.test(b.setCookie), 'secure flag is off on plain http loopback in tests');
  assert.equal(b.body.role, 'admin');
  assert.ok(b.body.scopes.includes('tenant:admin'));
  assert.equal(b.body.email, 'admin@test.example');
  const me = await b.call('GET', '/api/v1/session');
  assert.equal(me.status, 200);
  assert.equal(me.body.user_id, b.body.user_id);
});

test('email is case-insensitive at sign-in', async () => {
  const b = await signIn('ADMIN@Test.Example');
  assert.equal(b.body.email, 'admin@test.example');
});

test('wrong password and unknown user give the same 401', async () => {
  const a = await raw('POST', '/api/v1/session', { email: 'admin@test.example', password: 'wrong-password-123' });
  const b = await raw('POST', '/api/v1/session', { email: 'nobody@test.example', password: 'wrong-password-123' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.body.error.code, b.body.error.code);
  assert.equal(a.body.error.message, b.body.error.message);
});

test('the database stores only a hash of the session cookie', async () => {
  const b = await signIn('admin@test.example');
  const rows = await ctx.rt.db.query<{ session_hash: string }>('SELECT session_hash FROM sessions');
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.session_hash !== b.cookie && /^[0-9a-f]{64}$/.test(r.session_hash)));
});

test('reads need no CSRF token; writes do', async () => {
  const b = await signIn('ops@test.example');
  assert.equal((await b.call('GET', '/api/v1/endpoints')).status, 200);
  const no = await b.call('POST', '/api/v1/subscriptions', { endpoint_id: 'ep_x', event_type: 'a.b' });
  assert.equal(no.status, 403);
  assert.equal(no.body.error.code, 'csrf_failed');
  const wrong = await b.call('POST', '/api/v1/subscriptions', { endpoint_id: 'ep_x', event_type: 'a.b' }, { 'x-csrf-token': 'nope' });
  assert.equal(wrong.body.error.code, 'csrf_failed');
  const ok = await b.call('POST', '/api/v1/subscriptions', { endpoint_id: 'ep_x', event_type: 'a.b' }, csrf(b));
  assert.equal(ok.status, 404); // passes CSRF, then the endpoint does not exist
});

test("one session's CSRF token does not work for another session", async () => {
  const a = await signIn('ops@test.example');
  const b = await signIn('ops@test.example');
  const r = await a.call('POST', '/api/v1/subscriptions', { endpoint_id: 'ep_x', event_type: 'a.b' }, csrf(b));
  assert.equal(r.body.error.code, 'csrf_failed');
});

test('viewer reads but cannot write, replay or administer', async () => {
  const v = await signIn('view@test.example');
  assert.equal((await v.call('GET', '/api/v1/deliveries')).status, 200);
  assert.equal((await v.call('GET', '/api/v1/overview')).status, 200);
  for (const [m, p, body] of [
    ['POST', '/api/v1/endpoints', { name: 'x', url: 'https://a.test/' }],
    ['POST', '/api/v1/deliveries/dlv_x/replay', { reason: 'testing' }],
    ['POST', '/api/v1/keys', { label: 'k', scopes: ['events:read'] }],
    ['GET', '/api/v1/audit', undefined],
    ['GET', '/api/v1/users', undefined],
    ['PATCH', '/api/v1/settings', { events_per_minute: 5 }],
  ] as const) {
    const r = await v.call(m, p, body, { ...csrf(v), 'idempotency-key': 'v-1' });
    assert.equal(r.status, 403, `${m} ${p}`);
    assert.equal(r.body.error.code, 'forbidden');
  }
});

test('operator manages endpoints but not keys, users or settings', async () => {
  const o = await signIn('ops@test.example');
  assert.equal((await o.call('GET', '/api/v1/endpoints')).status, 200);
  assert.equal((await o.call('GET', '/api/v1/keys')).status, 403);
  assert.equal((await o.call('GET', '/api/v1/users')).status, 403);
  assert.equal((await o.call('PATCH', '/api/v1/settings', { events_per_minute: 9 }, csrf(o))).status, 403);
});

test('sensitive actions need a password confirmation once the sign-in is older than 10 minutes', async () => {
  const a = await signIn('admin@test.example');
  assert.equal((await a.call('POST', '/api/v1/keys', { label: 'fresh', scopes: ['events:read'] }, csrf(a))).status, 201);
  ctx.clock.advance(11 * 60_000);
  // keep the session alive (idle timeout is 30 minutes)
  const r = await a.call('POST', '/api/v1/keys', { label: 'stale', scopes: ['events:read'] }, csrf(a));
  assert.equal(r.status, 403);
  assert.equal(r.body.error.code, 'reauth_required');
  const bad = await a.call('POST', '/api/v1/session/reauth', { password: 'not-the-password' }, csrf(a));
  assert.equal(bad.status, 401);
  const good = await a.call('POST', '/api/v1/session/reauth', { password: PW }, csrf(a));
  assert.equal(good.status, 200);
  assert.equal((await a.call('POST', '/api/v1/keys', { label: 'after', scopes: ['events:read'] }, csrf(a))).status, 201);
});

test('API keys are never asked to re-authenticate', async () => {
  ctx.clock.advance(60 * 60_000);
  const r = await ctx.call('POST', '/api/v1/keys', { label: 'machine', scopes: ['events:read'] });
  assert.equal(r.status, 201);
});

test('idle sessions expire after 30 minutes; activity keeps them alive', async () => {
  const a = await signIn('view@test.example');
  ctx.clock.advance(20 * 60_000);
  assert.equal((await a.call('GET', '/api/v1/session')).status, 200);
  ctx.clock.advance(20 * 60_000);
  assert.equal((await a.call('GET', '/api/v1/session')).status, 200);
  ctx.clock.advance(31 * 60_000);
  assert.equal((await a.call('GET', '/api/v1/session')).status, 401);
});

test('sessions end at the absolute lifetime even when active', async () => {
  const a = await signIn('view@test.example');
  for (let i = 0; i < 17; i++) {
    ctx.clock.advance(29 * 60_000);
    await a.call('GET', '/api/v1/session');
  }
  assert.equal((await a.call('GET', '/api/v1/session')).status, 401);
});

test('sign-out needs the CSRF token, revokes the session and clears the cookie', async () => {
  const a = await signIn('view@test.example');
  assert.equal((await a.call('DELETE', '/api/v1/session')).status, 403);
  const out = await a.call('DELETE', '/api/v1/session', undefined, csrf(a));
  assert.equal(out.status, 204);
  assert.match(out.setCookie!, /Max-Age=0/);
  assert.equal((await a.call('GET', '/api/v1/session')).status, 401);
});

test('five failed sign-ins lock the email for the window, then it opens again', async () => {
  await ctx.rt.sessions.createUser(ctx.tenantId, 'lock@test.example', PW, 'viewer');
  for (let i = 0; i < 5; i++) assert.equal((await raw('POST', '/api/v1/session', { email: 'lock@test.example', password: `wrong-${i}-password` })).status, 401);
  const locked = await raw('POST', '/api/v1/session', { email: 'lock@test.example', password: PW });
  assert.equal(locked.status, 429);
  assert.equal(locked.body.error.code, 'too_many_attempts');
  ctx.clock.advance(16 * 60_000);
  assert.equal((await raw('POST', '/api/v1/session', { email: 'lock@test.example', password: PW })).status, 201);
});

test('admins add users; weak passwords, bad emails and duplicates are refused', async () => {
  const a = await signIn('admin@test.example');
  const ok = await a.call('POST', '/api/v1/users', { email: 'new@test.example', password: 'another-test-password', role: 'viewer' }, csrf(a));
  assert.equal(ok.status, 201);
  assert.equal((await a.call('POST', '/api/v1/users', { email: 'new@test.example', password: 'another-test-password', role: 'viewer' }, csrf(a))).status, 409);
  const weak = await a.call('POST', '/api/v1/users', { email: 'w@test.example', password: 'short', role: 'viewer' }, csrf(a));
  assert.equal(weak.status, 400);
  assert.equal(weak.body.error.code, 'weak_password');
  assert.equal((await a.call('POST', '/api/v1/users', { email: 'no-at-sign', password: 'another-test-password', role: 'viewer' }, csrf(a))).status, 400);
  assert.equal((await a.call('POST', '/api/v1/users', { email: 'r@test.example', password: 'another-test-password', role: 'root' }, csrf(a))).status, 400);
  const list = await a.call('GET', '/api/v1/users');
  assert.ok(list.body.data.some((u: any) => u.email === 'new@test.example' && u.role === 'viewer'));
  assert.ok(list.body.data.every((u: any) => u.password_hash === undefined));
});

test('disabling a user ends their live sessions at once; admins cannot disable themselves', async () => {
  const a = await signIn('admin@test.example');
  await ctx.rt.sessions.createUser(ctx.tenantId, 'leaver@test.example', PW, 'operator');
  const l = await signIn('leaver@test.example');
  const users = await a.call('GET', '/api/v1/users');
  const leaver = users.body.data.find((u: any) => u.email === 'leaver@test.example');
  assert.equal((await a.call('DELETE', `/api/v1/users/${leaver.id}`, undefined, csrf(a))).status, 200);
  assert.equal((await l.call('GET', '/api/v1/session')).status, 401);
  assert.equal((await raw('POST', '/api/v1/session', { email: 'leaver@test.example', password: PW })).status, 401);
  const self = await a.call('DELETE', `/api/v1/users/${a.body.user_id}`, undefined, csrf(a));
  assert.equal(self.status, 409);
  const audit = await ctx.call('GET', '/api/v1/audit?action=user.disable');
  assert.equal(audit.body.data.length, 1);
});

test('a bearer key wins over a cookie and a bad bearer key is not rescued by a good cookie', async () => {
  const v = await signIn('view@test.example');
  const r = await v.call('GET', '/api/v1/endpoints', undefined, { authorization: 'Bearer hr_not-a-real-key' });
  assert.equal(r.status, 401);
});

test('a forged cookie is ignored', async () => {
  const r = await raw('GET', '/api/v1/session', undefined, { cookie: 'hookrelay_session=hrs_forged' });
  assert.equal(r.status, 401);
});

test('sweep deletes expired and revoked sessions', async () => {
  const a = await signIn('view@test.example');
  await a.call('DELETE', '/api/v1/session', undefined, csrf(a));
  ctx.clock.advance(9 * 3_600_000);
  const n = await ctx.rt.sessions.sweep();
  assert.ok(n >= 1);
  const left = await ctx.rt.db.query<{ n: number }>('SELECT count(*)::int AS n FROM sessions WHERE expires_at < $1', [ctx.clock.now()]);
  assert.equal(left[0]!.n, 0);
});
