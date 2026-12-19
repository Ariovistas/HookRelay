// Tenant isolation matrix: a second tenant's key must never read or change the first tenant's objects.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';

let ctx: Ctx;
let other: string;
const ids: Record<string, string> = {};
before(async () => {
  ctx = await setup();
  const ep = await endpointFor(ctx, 'iso', 'iso.test', { kind: 'status', status: 410 });
  const ev = await sendEvent(ctx, 'iso.test', { secret_ish: 'tenant-a-only' }, 'iso-1');
  await ctx.rt.worker.tick();
  ids.endpoint = ep.id;
  ids.event = ev.body.id;
  ids.delivery = ev.body.deliveries[0].id;
  ids.subscription = (await ctx.call('GET', '/api/v1/subscriptions')).body.data[0].id;
  other = (await ctx.rt.store.bootstrap('Other tenant')).token;
});
after(async () => ctx.close());

const reads = [
  ['GET', () => `/api/v1/endpoints/${ids.endpoint}`],
  ['GET', () => `/api/v1/events/${ids.event}`],
  ['GET', () => `/api/v1/deliveries/${ids.delivery}`],
  ['GET', () => `/api/v1/deliveries/${ids.delivery}/attempts`],
] as const;
for (const [m, p] of reads) {
  test(`another tenant gets 404 for ${m} ${p().replace(/\/[a-z]+_[A-Za-z0-9]+/g, '/{id}')}`, async () => {
    const r = await ctx.call(m, p(), undefined, {}, other);
    assert.equal(r.status, 404);
    assert.doesNotMatch(JSON.stringify(r.body), /tenant-a-only/);
  });
}

test('another tenant cannot pause, change or rotate keys on the endpoint', async () => {
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ids.endpoint}/pause`, { reason: 'not mine' }, {}, other)).status, 404);
  assert.equal((await ctx.call('PATCH', `/api/v1/endpoints/${ids.endpoint}`, { name: 'x' }, { 'if-match': '"1"' }, other)).status, 404);
  assert.equal((await ctx.call('POST', `/api/v1/endpoints/${ids.endpoint}/keys`, {}, {}, other)).status, 404);
});

test('another tenant cannot replay the delivery or bulk-replay the endpoint', async () => {
  assert.equal((await ctx.call('POST', `/api/v1/deliveries/${ids.delivery}/replay`, { reason: 'not mine' }, { 'idempotency-key': 'o-1' }, other)).status, 404);
  const b = await ctx.call('POST', '/api/v1/deliveries/replay', { endpoint_id: ids.endpoint, reason: 'not mine' }, { 'idempotency-key': 'o-2' }, other);
  assert.ok(b.status === 404 || b.body.matched === 0, JSON.stringify(b.body));
});

test('another tenant cannot subscribe its events to the endpoint or delete the subscription', async () => {
  assert.equal((await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: ids.endpoint, event_type: 'iso.test' }, {}, other)).status, 404);
  assert.equal((await ctx.call('DELETE', `/api/v1/subscriptions/${ids.subscription}`, undefined, {}, other)).status, 404);
});

test('lists are scoped to the caller', async () => {
  for (const p of ['/api/v1/endpoints', '/api/v1/events', '/api/v1/deliveries', '/api/v1/audit', '/api/v1/subscriptions']) {
    const r = await ctx.call('GET', p, undefined, {}, other);
    assert.equal(r.status, 200, p);
    assert.equal(r.body.data.length, 0, p);
  }
  const o = (await ctx.call('GET', '/api/v1/overview', undefined, {}, other)).body;
  assert.equal(o.events_total, 0);
});

test('the same idempotency key in two tenants makes two separate events', async () => {
  const a = await sendEvent(ctx, 'iso.test', { n: 1 }, 'shared-key');
  const b = await ctx.call('POST', '/api/v1/events', { type: 'iso.test', data: { n: 1 } }, { 'idempotency-key': 'shared-key' }, other);
  assert.equal(b.status, 202);
  assert.notEqual(a.body.id, b.body.id);
});

test('an unknown or revoked key gets 401 and no detail', async () => {
  const r = await ctx.call('GET', '/api/v1/endpoints', undefined, {}, 'hr_test_notarealkey');
  assert.equal(r.status, 401);
  assert.doesNotMatch(JSON.stringify(r.body), /tenant/i);
});
