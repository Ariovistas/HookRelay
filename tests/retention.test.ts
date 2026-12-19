// Retention (C013): payloads first, then metadata, never anything still in flight, audit kept.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';
import { runRetention } from '../src/retention.ts';

const DAY = 86_400_000;
let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => ctx.close());

const eventRow = async (id: string) =>
  (await ctx.rt.db.query<{ payload: unknown; payload_purged_at: Date | null }>('SELECT payload, payload_purged_at FROM events WHERE event_id = $1', [id]))[0];

test('nothing young is touched', async () => {
  await endpointFor(ctx, 'r0', 'r.test');
  const ev = await sendEvent(ctx, 'r.test', {}, 'r0');
  await ctx.rt.worker.tick();
  const r = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(r.payloadsPurged, 0);
  assert.equal(r.eventsDeleted, 0);
  assert.ok((await eventRow(ev.body.id))!.payload);
});

test('payloads past payload retention are purged and leave a tombstone', async () => {
  await endpointFor(ctx, 'r1', 'r.test');
  const ev = await sendEvent(ctx, 'r.test', { big: 'x'.repeat(100) }, 'r1');
  await ctx.rt.worker.tick();
  ctx.clock.advance(31 * DAY);
  const r = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(r.payloadsPurged, 1);
  const row = await eventRow(ev.body.id);
  assert.equal(row!.payload, null);
  assert.ok(row!.payload_purged_at);
  const d = await ctx.call('GET', `/api/v1/deliveries/${ev.body.deliveries[0].id}`);
  assert.equal(d.status, 200); // history is still there
});

test('events with deliveries still in flight keep their payload', async () => {
  await endpointFor(ctx, 'r2', 'r.test', { kind: 'status', status: 503 });
  const ev = await sendEvent(ctx, 'r.test', {}, 'r2');
  await ctx.rt.worker.tick(); // now RETRY_WAIT
  ctx.clock.advance(31 * DAY);
  const r = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(r.payloadsPurged, 0);
  assert.ok((await eventRow(ev.body.id))!.payload);
});

test('metadata past metadata retention is deleted with its deliveries and attempts; audit stays', async () => {
  await endpointFor(ctx, 'r3', 'r.test');
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'r.test', { i }, `r3-${i}`);
  await ctx.rt.worker.tick();
  await ctx.rt.worker.tick();
  const auditBefore = (await ctx.rt.db.query<{ n: number }>('SELECT count(*)::int AS n FROM audit'))[0]!.n;
  ctx.clock.advance(91 * DAY);
  const r = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(r.eventsDeleted, 3);
  assert.equal(r.deliveriesDeleted, 3);
  assert.equal(r.attemptsDeleted, 3);
  const n = async (t: string) => (await ctx.rt.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`))[0]!.n;
  assert.equal(await n('events'), 0);
  assert.equal(await n('attempts'), 0);
  assert.ok((await n('audit')) > auditBefore, 'retention writes its own audit entry and keeps the rest');
});

test('work is done in bounded batches', async () => {
  await endpointFor(ctx, 'r4', 'r.test');
  for (let i = 0; i < 5; i++) await sendEvent(ctx, 'r.test', { i }, `r4-${i}`);
  for (let i = 0; i < 3; i++) await ctx.rt.worker.tick();
  ctx.clock.advance(31 * DAY);
  assert.equal((await runRetention(ctx.rt.db, ctx.clock, { batchSize: 2 })).payloadsPurged, 2);
  assert.equal((await runRetention(ctx.rt.db, ctx.clock, { batchSize: 2 })).payloadsPurged, 2);
  assert.equal((await runRetention(ctx.rt.db, ctx.clock, { batchSize: 2 })).payloadsPurged, 1);
  assert.equal((await runRetention(ctx.rt.db, ctx.clock, { batchSize: 2 })).payloadsPurged, 0);
});

test('per-tenant settings decide the cut-off, and one tenant run leaves others alone', async () => {
  await endpointFor(ctx, 'r5', 'r.test');
  await sendEvent(ctx, 'r.test', {}, 'r5');
  await ctx.rt.worker.tick();
  const s = await ctx.call('PATCH', '/api/v1/settings', { payload_retention_days: 2, metadata_retention_days: 3 });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  const other = await ctx.rt.store.bootstrap('Other');
  ctx.clock.advance(2.5 * DAY);
  const r = await runRetention(ctx.rt.db, ctx.clock, { tenantId: other.tenantId });
  assert.equal(r.tenants, 1);
  assert.equal(r.payloadsPurged, 0);
  const mine = await runRetention(ctx.rt.db, ctx.clock, { tenantId: ctx.tenantId });
  assert.equal(mine.payloadsPurged, 1);
});

test('metadata retention shorter than payload retention is refused', async () => {
  const r = await ctx.call('PATCH', '/api/v1/settings', { payload_retention_days: 30, metadata_retention_days: 10 });
  assert.equal(r.status, 400);
});

test('the run-now endpoint reports what it did and is audited', async () => {
  await endpointFor(ctx, 'r6', 'r.test');
  await sendEvent(ctx, 'r.test', {}, 'r6');
  await ctx.rt.worker.tick();
  ctx.clock.advance(31 * DAY);
  const r = await ctx.call('POST', '/api/v1/retention/run', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.payloadsPurged ?? r.body.payloads_purged, 1);
  const a = await ctx.call('GET', '/api/v1/audit?action=retention.run');
  assert.ok(a.body.data.length >= 1);
});

test('expired sessions are swept', async () => {
  await ctx.rt.sessions.createUser(ctx.tenantId, 'sweep@example.test', 'sweep-test-password-1', 'viewer');
  await ctx.rt.sessions.login('sweep@example.test', 'sweep-test-password-1');
  ctx.clock.advance(9 * 3_600_000);
  const r = await runRetention(ctx.rt.db, ctx.clock);
  assert.equal(r.sessionsSwept, 1);
});
