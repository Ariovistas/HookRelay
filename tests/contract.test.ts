// The OpenAPI document is generated from the same route table that serves requests, so the two
// cannot drift. These tests pin the contract and the permission model per route.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, type Ctx } from './helpers.ts';

let ctx: Ctx;
let spec: any;
before(async () => {
  ctx = await setup();
  spec = (await ctx.call('GET', '/api/v1/openapi.json')).body;
});
after(async () => ctx.close());

const ops = () =>
  Object.entries(spec.paths as Record<string, Record<string, any>>).flatMap(([p, m]) => Object.entries(m).map(([method, op]) => ({ p, method, op })));

test('the spec is OpenAPI 3.1 with the app version', () => {
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.info.version, '1.0.0');
  assert.ok(spec.components.securitySchemes.apiKey);
  assert.ok(spec.components.securitySchemes.session);
});

test('every core route of the plan is documented', () => {
  const want = [
    'post /api/v1/events',
    'get /api/v1/events',
    'get /api/v1/events/{id}',
    'post /api/v1/endpoints',
    'get /api/v1/endpoints',
    'patch /api/v1/endpoints/{id}',
    'post /api/v1/endpoints/{id}/pause',
    'post /api/v1/endpoints/{id}/resume',
    'post /api/v1/endpoints/{id}/keys',
    'post /api/v1/subscriptions',
    'get /api/v1/deliveries',
    'get /api/v1/deliveries/{id}',
    'get /api/v1/deliveries/{id}/attempts',
    'post /api/v1/deliveries/{id}/replay',
    'post /api/v1/deliveries/replay',
    'get /api/v1/audit',
    'post /api/v1/session',
    'post /api/v1/session/reauth',
    'get /api/v1/openapi.json',
    'get /api/v1/overview',
  ];
  const have = new Set(ops().map((o) => `${o.method} ${o.p}`));
  for (const w of want) assert.ok(have.has(w), `missing ${w}`);
});

test('operation ids are unique and every operation names its permission', () => {
  const ids = ops().map((o) => o.op.operationId);
  assert.equal(new Set(ids).size, ids.length);
  for (const o of ops()) assert.ok(o.op['x-hookrelay-permission'], `${o.method} ${o.p}`);
});

test('write routes carry a JSON request schema', () => {
  const ev = spec.paths['/api/v1/events'].post;
  const schema = ev.requestBody.content['application/json'].schema;
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties.type);
  assert.ok(schema.required.includes('type'));
});

test('path parameters are declared', () => {
  const op = spec.paths['/api/v1/deliveries/{id}'].get;
  assert.deepEqual(op.parameters.map((p: any) => p.name), ['id']);
});

test('sensitive routes are flagged for re-authentication', () => {
  const flagged = ops().filter((o) => o.op['x-hookrelay-reauth']);
  assert.ok(flagged.length >= 3, String(flagged.length));
  assert.ok(flagged.some((o) => o.p.includes('/keys')));
});

test('public routes need no credentials; everything else does', async () => {
  for (const o of ops()) {
    if (o.p.includes('{')) continue;
    if (o.method !== 'get') continue;
    const res = await fetch(ctx.api + o.p);
    if (o.op['x-hookrelay-permission'] === 'public') assert.notEqual(res.status, 401, o.p);
    else assert.equal(res.status, 401, `${o.p} answered ${res.status} without credentials`);
  }
});

test('the documented permission is what the server enforces for a viewer', async () => {
  await ctx.rt.sessions.createUser(ctx.tenantId, 'viewer@example.test', 'viewer-test-password-1', 'viewer');
  const login = await fetch(`${ctx.api}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'viewer@example.test', password: 'viewer-test-password-1' }),
  });
  assert.equal(login.status, 201, await login.clone().text());
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const csrf = (await login.json()).csrf_token;
  const r = await fetch(`${ctx.api}/api/v1/endpoints`, {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'nope', url: 'http://127.0.0.1:1/x' }),
  });
  assert.equal(r.status, 403);
  assert.equal(spec.paths['/api/v1/endpoints'].post['x-hookrelay-permission'], 'endpoints:admin');
  const list = await fetch(`${ctx.api}/api/v1/endpoints`, { headers: { cookie } });
  assert.equal(list.status, 200);
});

test('errors share one shape with a request id', async () => {
  const r = await ctx.call('GET', '/api/v1/deliveries/dlv_missing');
  assert.equal(r.status, 404);
  assert.equal(typeof r.body.error.code, 'string');
  assert.equal(typeof r.body.error.message, 'string');
  assert.equal(typeof r.body.error.request_id, 'string');
  const bad = await ctx.call('POST', '/api/v1/events', { data: {} }, { 'idempotency-key': 'x' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, 'invalid_request');
  assert.ok(bad.body.error.fields.type, JSON.stringify(bad.body.error.fields));
});

test('security headers are set on API responses, and the dashboard gets a strict CSP', async () => {
  for (const p of ['/', '/api/v1/openapi.json', '/api/v1/nope']) {
    const res = await fetch(ctx.api + p);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', p);
    assert.match(res.headers.get('x-request-id') ?? '', /^req_/, p);
    assert.equal(res.headers.get('x-powered-by'), null, p);
  }
  const html = await fetch(ctx.api + '/'); // dashboard or the "not built" page, both with the CSP
  const csp = html.headers.get('content-security-policy') ?? '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /unsafe-eval/);
});
