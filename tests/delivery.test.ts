import { runRetention } from '../src/retention.ts';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';

let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup({ timeoutMs: 400, leaseMs: 5_000 });
});
afterEach(async () => {
  await ctx.close();
});

const delivery = async (id: string) => (await ctx.call('GET', `/api/v1/deliveries/${id}`)).body;
const attempts = async (id: string) => (await ctx.call('GET', `/api/v1/deliveries/${id}/attempts`)).body.attempts as any[];
/** Run worker passes, jumping the fake clock forward between them, until nothing is waiting. */
async function drain(stepMs = 60_000, max = 80) {
  for (let i = 0; i < max; i++) {
    await ctx.rt.worker.tick();
    const n = await ctx.rt.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status IN ('PENDING','LEASED','RETRY_WAIT')`);
    if (n[0]!.n === 0) return;
    ctx.clock.advance(stepMs);
  }
  throw new Error('did not drain');
}

test('A01-lite: 100 events reach the receiver signed, none missing', async () => {
  await endpointFor(ctx, 'bulk', 'bulk.test');
  const ids: string[] = [];
  for (let i = 0; i < 100; i++) ids.push((await sendEvent(ctx, 'bulk.test', { i }, `bulk-${i}`)).body.id);
  await drain(0); // 2 in flight per destination, so this takes 50 worker passes
  const fx = ctx.receiver.sideEffectsFor('bulk');
  assert.equal(fx.length, 100);
  assert.deepEqual(new Set(fx.map((f) => f.eventId)), new Set(ids));
  assert.equal(ctx.receiver.stats.bulk!.rejected, 0);
  const ok = await ctx.call('GET', '/api/v1/deliveries?status=SUCCEEDED&limit=100');
  assert.equal(ok.body.data.length, 100);
});

test('transient 503s are retried with backoff, then succeed; history is recorded', async () => {
  await endpointFor(ctx, 'flaky', 'f.test', { kind: 'flaky', failures: 2, status: 503 });
  const ev = await sendEvent(ctx, 'f.test', {}, 'f-1');
  const id = ev.body.deliveries[0].id;
  await ctx.rt.worker.tick();
  let d = await delivery(id);
  assert.equal(d.status, 'RETRY_WAIT');
  // random() = 0.5, base 1s, first retry after 0.5 * 1000 ms; not due yet
  ctx.clock.advance(400);
  assert.equal((await ctx.rt.worker.tick()).claimed, 0);
  ctx.clock.advance(200);
  await ctx.rt.worker.tick();
  ctx.clock.advance(1_100);
  await ctx.rt.worker.tick();
  d = await delivery(id);
  assert.equal(d.status, 'SUCCEEDED');
  const a = await attempts(id);
  assert.deepEqual(a.map((x) => [x.outcome, x.status_code]), [['TRANSIENT', 503], ['TRANSIENT', 503], ['SUCCESS', 200]]);
});

test('Retry-After is honoured when it is longer than the backoff', async () => {
  await endpointFor(ctx, 'ra', 'ra.test', { kind: 'flaky', failures: 1, status: 429, retryAfter: '30' });
  const id = (await sendEvent(ctx, 'ra.test', {}, 'ra-1')).body.deliveries[0].id;
  const t0 = ctx.clock.now().getTime();
  await ctx.rt.worker.tick();
  const d = await delivery(id);
  assert.equal(d.status, 'RETRY_WAIT');
  assert.equal(Date.parse(d.next_attempt_at) - t0, 30_000);
  ctx.clock.advance(29_000);
  assert.equal((await ctx.rt.worker.tick()).claimed, 0);
  ctx.clock.advance(1_000);
  await ctx.rt.worker.tick();
  assert.equal((await delivery(id)).status, 'SUCCEEDED');
});

test('permanent 410 fails at once; audited replay keeps the delivery ID and starts generation 2', async () => {
  await endpointFor(ctx, 'gone', 'g.test', { kind: 'status', status: 410 });
  const id = (await sendEvent(ctx, 'g.test', {}, 'g-1')).body.deliveries[0].id;
  await ctx.rt.worker.tick();
  let d = await delivery(id);
  assert.equal(d.status, 'FAILED');
  assert.equal(d.attempt_count, 1);

  const early = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: 'no' });
  assert.equal(early.status, 400); // Idempotency-Key required
  ctx.receiver.setMode('gone', { kind: 'ok' });
  const r1 = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: 'receiver fixed' }, { 'idempotency-key': 'rp-1' });
  assert.equal(r1.status, 202);
  assert.equal(r1.body.generation, 2);
  const r2 = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: 'receiver fixed' }, { 'idempotency-key': 'rp-1' });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.repeated, true);
  assert.equal(r2.body.audit_id, r1.body.audit_id);
  await ctx.rt.worker.tick();
  d = await delivery(id);
  assert.equal(d.status, 'SUCCEEDED');
  assert.equal(d.generation, 2);
  assert.equal(ctx.receiver.sideEffectsFor('gone')[0]!.deliveryId, id); // same dedup id on the wire
  const notAgain = await ctx.call('POST', `/api/v1/deliveries/${id}/replay`, { reason: 'again' }, { 'idempotency-key': 'rp-2' });
  assert.equal(notAgain.status, 409); // only terminal failures can be replayed
  const audit = await ctx.call('GET', '/api/v1/audit');
  const entry = audit.body.data.find((a: any) => a.action === 'delivery.replay');
  assert.equal(entry.reason, 'receiver fixed');
  assert.equal(entry.detail.previous_generation, 1);
});

test('retries are bounded: exhaustion ends in FAILED with the reason', async () => {
  await endpointFor(ctx, 'down', 'd.test', { kind: 'flaky', failures: 99, status: 500 });
  const id = (await sendEvent(ctx, 'd.test', {}, 'd-1')).body.deliveries[0].id;
  await drain();
  const d = await delivery(id);
  assert.equal(d.status, 'FAILED');
  assert.equal(d.attempt_count, ctx.config.retry.maxAttempts);
  assert.match(d.last_reason, /retry budget exhausted/);
});

test('redirects are not followed and count as terminal', async () => {
  await endpointFor(ctx, 'moved', 'm.test', { kind: 'redirect', location: 'http://127.0.0.1:1/elsewhere' });
  const id = (await sendEvent(ctx, 'm.test', {}, 'm-1')).body.deliveries[0].id;
  await ctx.rt.worker.tick();
  const d = await delivery(id);
  assert.equal(d.status, 'FAILED');
  assert.match(d.last_reason, /redirects are not followed/);
});

test('lost response (timeout after commit) is retried; receiver dedup keeps one side effect', async () => {
  await endpointFor(ctx, 'slow', 's.test', { kind: 'slow-once', delayMs: 900 });
  const id = (await sendEvent(ctx, 's.test', {}, 's-1')).body.deliveries[0].id;
  await ctx.rt.worker.tick(); // times out at 400 ms
  let d = await delivery(id);
  assert.equal(d.status, 'RETRY_WAIT');
  ctx.clock.advance(60_000);
  await ctx.rt.worker.tick();
  d = await delivery(id);
  assert.equal(d.status, 'SUCCEEDED');
  const a = await attempts(id);
  assert.equal(a[0].uncertain, true);
  assert.match(a[0].reason, /timeout/);
  assert.equal(ctx.receiver.sideEffectsFor('slow').length, 1);
  assert.equal(ctx.receiver.stats.slow!.duplicates, 1);
});

test('crash recovery: an expired lease is marked UNKNOWN and requeued; the stale worker cannot overwrite', async () => {
  await endpointFor(ctx, 'crash', 'c.test');
  const id = (await sendEvent(ctx, 'c.test', {}, 'c-1')).body.deliveries[0].id;
  const crashed = ctx.newWorker();
  const [claim] = await crashed.claim(); // worker A claims, then "dies" before sending
  assert.ok(claim);
  assert.equal((await delivery(id)).status, 'LEASED');

  ctx.clock.advance(ctx.config.worker.leaseMs + 1);
  const s = await ctx.rt.worker.tick(); // worker B: recovers the lease
  assert.equal(s.recovered, 1);
  assert.equal((await delivery(id)).status, 'RETRY_WAIT');
  ctx.clock.advance(60_000);
  await ctx.rt.worker.tick();
  assert.equal((await delivery(id)).status, 'SUCCEEDED');

  // Worker A wakes up and sends anyway: the receiver dedups, and A's finalize is fenced off.
  const late = await crashed.deliver(claim);
  assert.equal(late, 'stale');
  const a = await attempts(id);
  assert.deepEqual(a.map((x) => x.outcome), ['UNKNOWN', 'SUCCESS']);
  assert.equal(ctx.receiver.sideEffectsFor('crash').length, 1);
  assert.equal((await delivery(id)).status, 'SUCCEEDED');
});

test('disabling an endpoint cancels waiting deliveries; leased work is checked before send', async () => {
  const ep = await endpointFor(ctx, 'pause', 'p.test', { kind: 'flaky', failures: 1, status: 503 });
  const a = (await sendEvent(ctx, 'p.test', { n: 1 }, 'p-1')).body.deliveries[0].id;
  await ctx.rt.worker.tick(); // a -> RETRY_WAIT
  const b = (await sendEvent(ctx, 'p.test', { n: 2 }, 'p-2')).body.deliveries[0].id;
  const [claimB] = await ctx.newWorker().claim(); // b is LEASED (a is not due yet)
  assert.equal(claimB!.deliveryId, b);
  const dis = await ctx.call('POST', `/api/v1/endpoints/${ep.id}/disable`, { reason: 'maintenance' });
  assert.equal(dis.status, 200);
  assert.equal(dis.body.cancelled, 1);
  assert.equal((await delivery(a)).status, 'CANCELLED');
  const w = ctx.newWorker();
  assert.equal(await w.deliver(claimB!), 'CANCELLED');
  assert.equal(ctx.receiver.stats.pause!.requests, 1); // b was never sent
  const ingestNow = await sendEvent(ctx, 'p.test', {}, 'p-3');
  assert.equal(ingestNow.body.fanout, 0); // disabled endpoints get no new deliveries
});

test('removing a host from the allowlist stops queued work at send time', async () => {
  await endpointFor(ctx, 'policy', 'pol.test');
  const id = (await sendEvent(ctx, 'pol.test', {}, 'pol-1')).body.deliveries[0].id;
  ctx.config.destinations.allowed.clear();
  await ctx.rt.worker.tick();
  const d = await delivery(id);
  assert.equal(d.status, 'FAILED');
  assert.match(d.last_reason, /destination policy/);
  assert.equal(ctx.receiver.stats.policy!.requests, 0);
});

test('per-destination concurrency: at most 2 leased deliveries per endpoint', async () => {
  await endpointFor(ctx, 'cap', 'cap.test');
  for (let i = 0; i < 5; i++) await sendEvent(ctx, 'cap.test', { i }, `cap-${i}`);
  const claims = await ctx.newWorker().claim();
  assert.equal(claims.length, 2);
  const more = await ctx.newWorker().claim();
  assert.equal(more.length, 0);
});

test('a forged or replayed-late request is rejected by the receiver', async () => {
  const ep = await endpointFor(ctx, 'strict', 'st.test');
  const body = JSON.stringify({ type: 'st.test', data: {} });
  const now = Math.floor(ctx.clock.now().getTime() / 1000);
  const { sign } = await import('../src/domain/signing.ts');
  const send = (ts: number, sig: string) =>
    fetch(`${ctx.receiver.url}/hooks/strict`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'hookrelay-delivery-id': 'dlv_x', 'hookrelay-event-id': 'evt_x', 'hookrelay-timestamp': String(ts), 'hookrelay-key-id': ep.key_id, 'hookrelay-signature': sig },
      body,
    });
  assert.equal((await send(now, 'v1=AAAA')).status, 401);
  assert.equal((await send(now - 3600, sign(ep.signing_secret, 'dlv_x', now - 3600, Buffer.from(body)))).status, 401);
  assert.equal((await send(now, sign(ep.signing_secret, 'dlv_x', now, Buffer.from(body)))).status, 200);
});

test('retention purges old payloads, then old metadata, but never touches active deliveries', async () => {
  await endpointFor(ctx, 'old', 'old.test');
  await endpointFor(ctx, 'stuck', 'stuck.test', { kind: 'flaky', failures: 99, status: 503 });
  await sendEvent(ctx, 'old.test', {}, 'old-1');
  await sendEvent(ctx, 'stuck.test', {}, 'stuck-1');
  await ctx.rt.worker.tick();
  ctx.clock.advance(31 * 86_400_000);
  const first = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(first.payloadsPurged, 1);
  assert.equal(first.eventsDeleted, 0);
  const ev = await ctx.rt.db.query<{ payload: unknown; payload_purged_at: unknown; event_type: string }>('SELECT payload, payload_purged_at, event_type FROM events ORDER BY event_type');
  assert.equal(ev.find((e) => e.event_type === 'old.test')!.payload, null);
  assert.notEqual(ev.find((e) => e.event_type === 'old.test')!.payload_purged_at, null);
  assert.notEqual(ev.find((e) => e.event_type === 'stuck.test')!.payload, null);
  ctx.clock.advance(60 * 86_400_000);
  const second = await runRetention(ctx.rt.db, ctx.clock);
  assert.deepEqual([second.eventsDeleted, second.deliveriesDeleted, second.attemptsDeleted], [1, 1, 1]);
  const left = await ctx.rt.db.query<{ status: string }>('SELECT status FROM deliveries');
  assert.deepEqual(left.map((x) => x.status), ['RETRY_WAIT']);
  const audit = await ctx.rt.db.query<{ action: string }>(`SELECT action FROM audit WHERE action = 'retention.run'`);
  assert.equal(audit.length, 2);
});
