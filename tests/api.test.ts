import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';

let ctx: Ctx;
before(async () => {
  ctx = await setup();
});
after(async () => {
  await ctx.close();
});

test('missing or bad API key is 401 with the error envelope', async () => {
  const r = await ctx.call('GET', '/api/v1/endpoints', undefined, {}, 'hr_nope');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'unauthorized');
  assert.match(r.body.error.request_id, /^req_/);
});

test('scopes are enforced (403)', async () => {
  const k = await ctx.call('POST', '/api/v1/keys', { label: 'reader', scopes: ['events:read'] });
  assert.equal(k.status, 201);
  const r = await ctx.call('POST', '/api/v1/events', { type: 'a.b', data: {} }, { 'idempotency-key': 'x' }, k.body.token);
  assert.equal(r.status, 403);
  const e = await ctx.call('POST', '/api/v1/endpoints', { name: 'x', url: 'https://a.test/' }, {}, k.body.token);
  assert.equal(e.status, 403);
  const replay = await ctx.call('POST', '/api/v1/deliveries/dlv_x/replay', { reason: 'testing' }, { 'idempotency-key': 'r' }, k.body.token);
  assert.equal(replay.status, 403);
});

test('unapproved destinations are refused and the secret is shown once', async () => {
  const bad = await ctx.call('POST', '/api/v1/endpoints', { name: 'x', url: 'https://example.com/hook' });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.error.code, 'destination_not_allowed');
  const ok = await ctx.call('POST', '/api/v1/endpoints', { name: 'ok', url: `${ctx.receiver.url}/hooks/ok` });
  assert.equal(ok.status, 201);
  assert.match(ok.body.signing_secret, /^whsec_/);
  const get = await ctx.call('GET', `/api/v1/endpoints/${ok.body.id}`);
  assert.equal(get.body.signing_secret, undefined);
  const list = await ctx.call('GET', '/api/v1/endpoints');
  assert.ok(list.body.data.every((e: any) => e.signing_secret === undefined));
  // the database holds only ciphertext
  const rows = await ctx.rt.db.query<{ secret_ciphertext: string }>('SELECT secret_ciphertext FROM signing_keys WHERE endpoint_id = $1', [ok.body.id]);
  assert.equal(rows.length, 1);
  assert.ok(!String(rows[0]!.secret_ciphertext).includes(ok.body.signing_secret));
});

test('validation: missing Idempotency-Key, bad JSON, extra fields, wrong media type, oversize', async () => {
  assert.equal((await ctx.call('POST', '/api/v1/events', { type: 'a.b', data: {} })).status, 400);
  assert.equal((await ctx.call('POST', '/api/v1/events', '{"type":', { 'idempotency-key': 'k1' })).status, 400);
  const extra = await ctx.call('POST', '/api/v1/events', { type: 'a.b', data: {}, admin: true }, { 'idempotency-key': 'k2' });
  assert.equal(extra.status, 400);
  assert.ok(extra.body.error.fields);
  const media = await ctx.call('POST', '/api/v1/events', '{"type":"a.b","data":{}}', { 'idempotency-key': 'k3', 'content-type': 'text/plain' });
  assert.equal(media.status, 415);
  const big = await ctx.call('POST', '/api/v1/events', { type: 'a.b', data: 'x'.repeat(300 * 1024) }, { 'idempotency-key': 'k4' });
  assert.equal(big.status, 413);
});

test('idempotency: same body returns original, different body 409, other tenant may reuse the key', async () => {
  await endpointFor(ctx, 'idem', 'idem.test');
  const a = await sendEvent(ctx, 'idem.test', { n: 1 }, 'same-key');
  assert.equal(a.status, 202);
  assert.equal(a.body.fanout, 1);
  const b = await sendEvent(ctx, 'idem.test', { n: 1 }, 'same-key');
  assert.equal(b.status, 200);
  assert.equal(b.body.id, a.body.id);
  assert.equal(b.body.idempotent_replay, true);
  const c = await sendEvent(ctx, 'idem.test', { n: 2 }, 'same-key');
  assert.equal(c.status, 409);
  const other = await ctx.rt.store.bootstrap('Other');
  const d = await ctx.call('POST', '/api/v1/events', { type: 'idem.test', data: { n: 1 } }, { 'idempotency-key': 'same-key' }, other.token);
  assert.equal(d.status, 202);
  assert.notEqual(d.body.id, a.body.id);
  assert.equal(d.body.fanout, 0); // the other tenant has no subscriptions
});

test('concurrent identical requests create one event and one fan-out set', async () => {
  await endpointFor(ctx, 'conc', 'conc.test');
  const rs = await Promise.all(Array.from({ length: 12 }, () => sendEvent(ctx, 'conc.test', { same: true }, 'race-key')));
  const ids = new Set(rs.map((r) => r.body.id));
  assert.equal(ids.size, 1);
  assert.equal(rs.filter((r) => r.status === 202).length, 1);
  const [id] = [...ids];
  const n = await ctx.rt.db.query<{ n: number }>('SELECT count(*)::int AS n FROM deliveries WHERE event_id = $1', [id]);
  assert.equal(n[0]!.n, 1);
});

test('ingest is atomic: event and its deliveries commit together and are queryable', async () => {
  await endpointFor(ctx, 'atom-a', 'atom.test');
  await endpointFor(ctx, 'atom-b', 'atom.test');
  const r = await sendEvent(ctx, 'atom.test', { x: 1 }, 'atom-1');
  assert.equal(r.status, 202);
  const ev = await ctx.call('GET', `/api/v1/events/${r.body.id}`);
  assert.equal(ev.body.deliveries.length, 2);
  assert.ok(ev.body.deliveries.every((d: any) => d.status === 'PENDING' && d.generation === 1));
  // exact bytes are stored (payload preview needs tenant:admin and an explicit include)
  const withPayload = await ctx.call('GET', `/api/v1/events/${r.body.id}?include=payload`);
  assert.equal(withPayload.body.payload, JSON.stringify({ type: 'atom.test', data: { x: 1 } }));
});

test('tenant isolation: foreign objects look missing (404) on every route', async () => {
  const ep = await endpointFor(ctx, 'iso', 'iso.test');
  const r = await sendEvent(ctx, 'iso.test', {}, 'iso-1');
  const dlv = r.body.deliveries[0].id;
  const other = await ctx.rt.store.bootstrap('Intruder');
  const as = (m: string, p: string, b?: unknown, h: Record<string, string> = {}) => ctx.call(m, p, b, h, other.token);
  assert.equal((await as('GET', `/api/v1/events/${r.body.id}`)).status, 404);
  assert.equal((await as('GET', `/api/v1/endpoints/${ep.id}`)).status, 404);
  assert.equal((await as('GET', `/api/v1/deliveries/${dlv}`)).status, 404);
  assert.equal((await as('GET', `/api/v1/deliveries/${dlv}/attempts`)).status, 404);
  assert.equal((await as('POST', `/api/v1/deliveries/${dlv}/replay`, { reason: 'steal' }, { 'idempotency-key': 'z' })).status, 404);
  assert.equal((await as('POST', `/api/v1/endpoints/${ep.id}/disable`, { reason: 'steal' })).status, 404);
  assert.equal((await as('POST', '/api/v1/subscriptions', { endpoint_id: ep.id, event_type: 'iso.test' })).status, 404);
  const list = await as('GET', '/api/v1/deliveries');
  assert.equal(list.body.data.length, 0);
});

test('subscriptions: duplicates rejected, cursor pagination is stable', async () => {
  const ep = await endpointFor(ctx, 'dup', 'dup.test');
  const again = await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: ep.id, event_type: 'dup.test' });
  assert.equal(again.status, 409);
  for (let i = 0; i < 5; i++) await sendEvent(ctx, 'dup.test', { i }, `page-${i}`);
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const p: { status: number; body: any } = await ctx.call('GET', `/api/v1/events?type=dup.test&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...p.body.data.map((e: any) => e.id));
    cursor = p.body.next_cursor;
  } while (cursor);
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5);
});

test('health, readiness, metrics and the dashboard are served', async () => {
  assert.equal((await fetch(`${ctx.api}/health/live`)).status, 200);
  assert.equal((await fetch(`${ctx.api}/health/ready`)).status, 200);
  const m = await (await fetch(`${ctx.api}/metrics`)).text();
  assert.match(m, /hookrelay_deliveries\{status="PENDING"\}/);
  const page = await fetch(`${ctx.api}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.match(await page.text(), /HookRelay/);
});
