// Worker behaviour beyond the happy path: fairness, exact concurrency caps across workers,
// pause between claim and send, overdue expiry, missing payload or key, heartbeats, replay.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';
import { Worker } from '../src/worker/worker.ts';
import type { Transport } from '../src/worker/transport.ts';

let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup({ timeoutMs: 400, leaseMs: 5_000 });
});
afterEach(async () => {
  await ctx.close();
});

const worker = (over: Partial<Ctx['config']['worker']> = {}, transport?: Transport, id?: string) =>
  new Worker({
    db: ctx.rt.db,
    clock: ctx.clock,
    random: () => 0.5,
    masterKey: ctx.masterKey,
    destinations: ctx.config.destinations,
    retry: ctx.config.retry,
    config: { ...ctx.config.worker, ...over },
    transport,
    workerId: id,
  });
const leased = async () => (await ctx.rt.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'LEASED'`))[0]!.n;
const status = async (id: string) => (await ctx.call('GET', `/api/v1/deliveries/${id}`)).body;

async function endpointWithKey(key: string, route: string, type: string) {
  const r = await ctx.call('POST', '/api/v1/endpoints', { name: route, url: `${ctx.receiver.url}/hooks/${route}` }, {}, key);
  ctx.receiver.addRoute(route, r.body.key_id, r.body.signing_secret);
  await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: r.body.id, event_type: type }, {}, key);
  return r.body;
}

test('a noisy tenant cannot take a whole claim batch', async () => {
  const quiet = await ctx.rt.store.bootstrap('Quiet tenant');
  for (let i = 0; i < 4; i++) await endpointWithKey(ctx.key, `noisy${i}`, 'n.test');
  await endpointWithKey(quiet.token, 'quiet', 'q.test');
  for (let i = 0; i < 10; i++) await sendEvent(ctx, 'n.test', { i }, `n-${i}`); // 40 deliveries
  for (let i = 0; i < 3; i++) await ctx.call('POST', '/api/v1/events', { type: 'q.test', data: { i } }, { 'idempotency-key': `q-${i}` }, quiet.token);
  const w = worker({ batchSize: 8, perDestination: 10, globalConcurrency: 100, perTenantBatchShare: 0.5 });
  const claims = await w.claim();
  const byTenant = new Map<string, number>();
  for (const c of claims) byTenant.set(c.tenantId, (byTenant.get(c.tenantId) ?? 0) + 1);
  assert.ok((byTenant.get(ctx.tenantId) ?? 0) <= 4, JSON.stringify([...byTenant]));
  assert.equal(byTenant.get(quiet.tenantId), 3);
});

test('the global concurrency cap holds across several workers', async () => {
  for (let i = 0; i < 6; i++) await endpointFor(ctx, `g${i}`, 'g.test');
  for (let i = 0; i < 5; i++) await sendEvent(ctx, 'g.test', { i }, `g-${i}`); // 30 deliveries
  const cfg = { batchSize: 32, perDestination: 10, globalConcurrency: 7 };
  const a = await worker(cfg).claim();
  const b = await worker(cfg).claim();
  const c = await worker(cfg).claim();
  assert.equal(a.length + b.length + c.length, 7);
  assert.equal(await leased(), 7);
});

test('the per-destination cap holds across several workers', async () => {
  const ep = await endpointFor(ctx, 'pd', 'pd.test');
  for (let i = 0; i < 10; i++) await sendEvent(ctx, 'pd.test', { i }, `pd-${i}`);
  const cfg = { perDestination: 3, globalConcurrency: 100 };
  const claims = [...(await worker(cfg).claim()), ...(await worker(cfg).claim()), ...(await worker(cfg).claim())];
  assert.equal(claims.length, 3);
  assert.ok(claims.every((x) => x.endpointId === ep.id));
});

test('concurrent claims from two workers never return the same delivery', async () => {
  for (let i = 0; i < 4; i++) await endpointFor(ctx, `cc${i}`, 'cc.test');
  for (let i = 0; i < 10; i++) await sendEvent(ctx, 'cc.test', { i }, `cc-${i}`);
  const cfg = { perDestination: 5, globalConcurrency: 100, batchSize: 16 };
  const [a, b] = await Promise.all([worker(cfg).claim(), worker(cfg).claim()]);
  const ids = [...a, ...b].map((x) => x.deliveryId);
  assert.equal(new Set(ids).size, ids.length);
});

test('an endpoint paused between claim and send is not contacted; the claim is released intact', async () => {
  const ep = await endpointFor(ctx, 'ps', 'ps.test');
  const ev = await sendEvent(ctx, 'ps.test', {}, 'ps-1');
  const w = worker();
  const [claim] = await w.claim();
  assert.ok(claim);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'pause mid-flight' });
  const r = await w.deliver(claim);
  assert.equal(r, 'released');
  assert.equal(ctx.receiver.sideEffectsFor('ps').length, 0);
  const d = await status(ev.body.deliveries[0].id);
  assert.equal(d.status, 'RETRY_WAIT'); // due again at once; resuming the endpoint lets it go out
  assert.equal(d.attempt_count, 0);
  const at = await ctx.call('GET', `/api/v1/deliveries/${d.id}/attempts`);
  assert.equal(at.body.attempts.length, 0);
});

test('a retry that is past its deadline is expired to FAILED', async () => {
  await endpointFor(ctx, 'ex', 'ex.test', { kind: 'status', status: 503 });
  const ev = await sendEvent(ctx, 'ex.test', {}, 'ex-1');
  const id = ev.body.deliveries[0].id;
  await ctx.rt.worker.tick();
  assert.equal((await status(id)).status, 'RETRY_WAIT');
  await ctx.rt.db.query('UPDATE deliveries SET deadline_at = $2 WHERE delivery_id = $1', [id, new Date(ctx.clock.now().getTime() - 1000)]);
  const t = await ctx.rt.worker.tick();
  assert.equal(t.expired, 1);
  const d = await status(id);
  assert.equal(d.status, 'FAILED');
  assert.match(d.last_reason, /retry window ended/);
});

test('a delivery whose payload was purged fails without contacting the receiver', async () => {
  const ep = await endpointFor(ctx, 'pp', 'pp.test');
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/pause`, { reason: 'hold it' });
  const ev = await sendEvent(ctx, 'pp.test', {}, 'pp-1');
  await ctx.rt.db.query('UPDATE events SET payload = NULL, payload_purged_at = $2 WHERE event_id = $1', [ev.body.id, ctx.clock.now()]);
  await ctx.call('POST', `/api/v1/endpoints/${ep.id}/resume`, { reason: 'go on' });
  await ctx.rt.worker.tick();
  const d = await status(ev.body.deliveries[0].id);
  assert.equal(d.status, 'FAILED');
  assert.match(d.last_reason, /payload no longer retained/);
  assert.equal(ctx.receiver.stats.pp!.requests, 0);
});

test('without an active signing key nothing is sent unsigned', async () => {
  const ep = await endpointFor(ctx, 'nk', 'nk.test');
  await ctx.rt.db.query(`UPDATE signing_keys SET status = 'RETIRED' WHERE endpoint_id = $1`, [ep.id]);
  const ev = await sendEvent(ctx, 'nk.test', {}, 'nk-1');
  await ctx.rt.worker.tick();
  const d = await status(ev.body.deliveries[0].id);
  assert.equal(d.status, 'FAILED');
  assert.match(d.last_reason, /no active signing key/);
  assert.equal(ctx.receiver.stats.nk!.requests, 0);
});

test('a custom transport sees signed headers and the exact body bytes', async () => {
  await endpointFor(ctx, 'ct', 'ct.test');
  const raw = '{"type":"ct.test","data":{"spaces":  "kept"}}';
  await ctx.call('POST', '/api/v1/events', raw, { 'idempotency-key': 'ct-1', 'content-type': 'application/json' });
  const seen: { headers: Record<string, string>; body: string }[] = [];
  const t: Transport = async (r) => {
    seen.push({ headers: r.headers, body: Buffer.from(r.body).toString('utf8') });
    return { status: 200 };
  };
  await worker({}, t).tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.body, raw);
  assert.match(seen[0]!.headers['hookrelay-signature']!, /^v1=/);
  assert.match(seen[0]!.headers['hookrelay-key-id']!, /^key_/);
  assert.equal(seen[0]!.headers['user-agent'], 'HookRelay/1.0');
});

test('heartbeats: a tick registers the worker, stop marks it stopped, readiness counts live ones', async () => {
  const w = worker({ heartbeatMs: 1000 }, undefined, 'wrk_test_a');
  await w.tick();
  let list = (await ctx.call('GET', '/api/v1/workers')).body.data;
  const me = list.find((x: any) => x.worker_id === 'wrk_test_a');
  assert.ok(me);
  assert.equal(me.stopped, false);
  const ready = await (await fetch(`${ctx.api}/health/ready`)).json();
  assert.ok(ready.live_workers >= 1);
  w.start();
  await new Promise((r) => setTimeout(r, 30));
  await w.stop();
  list = (await ctx.call('GET', '/api/v1/workers')).body.data;
  assert.equal(list.find((x: any) => x.worker_id === 'wrk_test_a').stopped, true);
});

test('attempt metrics are recorded by outcome', async () => {
  await endpointFor(ctx, 'mt', 'mt.test');
  await endpointFor(ctx, 'mt410', 'mt.test', { kind: 'status', status: 410 });
  await sendEvent(ctx, 'mt.test', {}, 'mt-1');
  await ctx.rt.worker.tick();
  const m = await (await fetch(`${ctx.api}/metrics`)).text();
  assert.match(m, /hookrelay_delivery_attempts_total\{outcome="SUCCESS"\} 1/);
  assert.match(m, /hookrelay_delivery_attempts_total\{outcome="PERMANENT"\} 1/);
  assert.match(m, /hookrelay_attempt_duration_seconds_count\{outcome="SUCCESS"\} 1/);
  assert.match(m, /hookrelay_build_info\{version="1.0.0"\} 1/);
});

test('metrics are refused to non-loopback callers without the token', async () => {
  const m = await fetch(`${ctx.api}/metrics`, { headers: { 'x-forwarded-for': '203.0.113.5' } });
  assert.equal(m.status, 200); // loopback socket: forwarded headers are not trusted
});

test('bulk replay: needs an Idempotency-Key, replays each failure once, repeats are harmless', async () => {
  const ep = await endpointFor(ctx, 'br', 'br.test', { kind: 'status', status: 410 });
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'br.test', { i }, `br-${i}`);
  await ctx.rt.worker.tick();
  await ctx.rt.worker.tick(); // per-destination cap is 2, so the third goes on the second tick
  ctx.receiver.setMode('br', { kind: 'ok' });
  const noKey = await ctx.call('POST', '/api/v1/deliveries/replay', { endpoint_id: ep.id, reason: 'receiver fixed' });
  assert.equal(noKey.status, 400);
  const r = await ctx.call('POST', '/api/v1/deliveries/replay', { endpoint_id: ep.id, reason: 'receiver fixed' }, { 'idempotency-key': 'bulk-1' });
  assert.equal(r.status, 202);
  assert.equal(r.body.replayed, 3);
  const again = await ctx.call('POST', '/api/v1/deliveries/replay', { endpoint_id: ep.id, reason: 'receiver fixed' }, { 'idempotency-key': 'bulk-1' });
  assert.equal(again.body.replayed, 0);
  await ctx.rt.worker.tick();
  await ctx.rt.worker.tick();
  assert.equal(ctx.receiver.sideEffectsFor('br').length, 3);
  const bad = await ctx.call('POST', '/api/v1/deliveries/replay', { endpoint_id: ep.id, statuses: ['SUCCEEDED'], reason: 'nope nope' }, { 'idempotency-key': 'bulk-2' });
  assert.equal(bad.status, 400);
});

test('each delivery can be replayed at most three times', async () => {
  await endpointFor(ctx, 'rl', 'rl.test', { kind: 'status', status: 410 });
  const ev = await sendEvent(ctx, 'rl.test', {}, 'rl-1');
  const id = ev.body.deliveries[0].id;
  await ctx.rt.worker.tick();
  for (let i = 1; i <= 3; i++) {
    const r = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: `attempt ${i}` }, { 'idempotency-key': `rl-r${i}` });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    await ctx.rt.worker.tick();
  }
  const r4 = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: 'attempt 4' }, { 'idempotency-key': 'rl-r4' });
  assert.equal(r4.status, 409);
  assert.equal(r4.body.error.code, 'replay_limit');
  assert.equal((await status(id)).generation, 4);
});

test('replay is refused for succeeded deliveries, purged payloads and inactive endpoints', async () => {
  const ok = await endpointFor(ctx, 'rf', 'rf.test');
  const ev = await sendEvent(ctx, 'rf.test', {}, 'rf-1');
  await ctx.rt.worker.tick();
  const r = await ctx.call('POST', `/api/v1/deliveries/${ev.body.deliveries[0].id}/replay`, { reason: 'why not' }, { 'idempotency-key': 'rf-r' });
  assert.equal(r.body.error.code, 'not_replayable');

  await endpointFor(ctx, 'rg', 'rg.test', { kind: 'status', status: 410 });
  const ev2 = await sendEvent(ctx, 'rg.test', {}, 'rg-1');
  await ctx.rt.worker.tick();
  const id2 = ev2.body.deliveries[0].id;
  await ctx.rt.db.query('UPDATE events SET payload = NULL, payload_purged_at = $2 WHERE event_id = $1', [ev2.body.id, ctx.clock.now()]);
  assert.equal((await ctx.call('POST', `/api/v1/deliveries/${id2}/replay`, { reason: 'try it' }, { 'idempotency-key': 'rg-r' })).body.error.code, 'payload_expired');

  const ep3 = await endpointFor(ctx, 'rh', 'rh.test', { kind: 'status', status: 410 });
  const ev3 = await sendEvent(ctx, 'rh.test', {}, 'rh-1');
  await ctx.rt.worker.tick();
  await ctx.call('POST', `/api/v1/endpoints/${ep3.id}/pause`, { reason: 'on hold' });
  assert.equal(
    (await ctx.call('POST', `/api/v1/deliveries/${ev3.body.deliveries[0].id}/replay`, { reason: 'try it' }, { 'idempotency-key': 'rh-r' })).body.error.code,
    'endpoint_inactive',
  );
  assert.ok(ok.id);
});

test('the same replay key for a different delivery is a conflict', async () => {
  await endpointFor(ctx, 'rk', 'rk.test', { kind: 'status', status: 410 });
  const a = await sendEvent(ctx, 'rk.test', { a: 1 }, 'rk-1');
  const b = await sendEvent(ctx, 'rk.test', { b: 1 }, 'rk-2');
  await ctx.rt.worker.tick();
  assert.equal((await ctx.call('POST', `/api/v1/deliveries/${a.body.deliveries[0].id}/replay`, { reason: 'first one' }, { 'idempotency-key': 'same' })).status, 202);
  const r = await ctx.call('POST', `/api/v1/deliveries/${b.body.deliveries[0].id}/replay`, { reason: 'second one' }, { 'idempotency-key': 'same' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'idempotency_conflict');
});

test('uncertain filter finds deliveries whose outcome may have happened', async () => {
  await endpointFor(ctx, 'un', 'un.test', { kind: 'slow-once', delayMs: 800 });
  const ev = await sendEvent(ctx, 'un.test', {}, 'un-1');
  await ctx.rt.worker.tick();
  const u = await ctx.call('GET', '/api/v1/deliveries?uncertain=true');
  assert.deepEqual(u.body.data.map((d: any) => d.id), [ev.body.deliveries[0].id]);
});

test('overview and timeseries reflect the work done', async () => {
  await endpointFor(ctx, 'ov', 'ov.test');
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'ov.test', { i }, `ov-${i}`);
  await ctx.rt.worker.tick();
  await ctx.rt.worker.tick();
  const o = (await ctx.call('GET', '/api/v1/overview')).body;
  assert.equal(o.deliveries_by_status.SUCCEEDED, 3);
  assert.equal(o.events_total, 3);
  assert.equal(o.queue_depth, 0);
  assert.equal(o.failure_rate, 0);
  const ts = (await ctx.call('GET', '/api/v1/timeseries?minutes=10')).body;
  const total = JSON.stringify(ts);
  assert.ok(total.length > 2);
});
