// The local fake receiver used by tests, the demo and the benchmark. It must behave like a careful
// real receiver (verify first, dedup, then act) so the other tests mean something.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DemoReceiver } from '../src/receiver/receiver.ts';
import { FakeClock } from '../src/domain/clock.ts';
import { sign, buildHeaders } from '../src/domain/signing.ts';

const SECRET = 'whsec_' + Buffer.alloc(32, 3).toString('base64'); // fixed TEST key
let clock: FakeClock;
let r: DemoReceiver;
beforeEach(async () => {
  clock = new FakeClock(Date.parse('2026-06-01T00:00:00Z'));
  r = new DemoReceiver({ clock, control: true });
  await r.listen();
});
afterEach(async () => r.close());

async function post(route: string, deliveryId: string, body = '{"type":"t.test"}', opts: { secret?: string; ts?: number; keyId?: string } = {}) {
  const ts = opts.ts ?? Math.floor(clock.now().getTime() / 1000);
  const bytes = Buffer.from(body);
  const headers = buildHeaders({ deliveryId, eventId: 'evt_t', timestamp: ts, keyId: opts.keyId ?? 'key_a', signature: sign(opts.secret ?? SECRET, deliveryId, ts, bytes) });
  return fetch(`${r.url}/hooks/${route}`, { method: 'POST', headers, body: bytes, redirect: 'manual' });
}

test('a correctly signed request is processed once; a repeat is acknowledged as a duplicate', async () => {
  r.addRoute('a', 'key_a', SECRET);
  assert.equal((await post('a', 'dlv_1')).status, 200);
  const again = await post('a', 'dlv_1');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).duplicate, true);
  assert.equal(r.sideEffectsFor('a').length, 1);
  assert.equal(r.stats.a!.duplicates, 1);
});

test('a wrong key, a stale timestamp or a changed body is rejected with 401 and no side effect', async () => {
  r.addRoute('a', 'key_a', SECRET);
  assert.equal((await post('a', 'dlv_2', undefined, { secret: 'whsec_' + Buffer.alloc(32, 4).toString('base64') })).status, 401);
  assert.equal((await post('a', 'dlv_3', undefined, { ts: Math.floor(clock.now().getTime() / 1000) - 301 })).status, 401);
  const ts = Math.floor(clock.now().getTime() / 1000);
  const headers = buildHeaders({ deliveryId: 'dlv_4', eventId: 'evt_t', timestamp: ts, keyId: 'key_a', signature: sign(SECRET, 'dlv_4', ts, Buffer.from('{"a":1}')) });
  assert.equal((await fetch(`${r.url}/hooks/a`, { method: 'POST', headers, body: '{"a":2}' })).status, 401);
  assert.equal(r.sideEffects.length, 0);
  assert.equal(r.stats.a!.rejected, 3);
});

test('flaky mode fails the first N attempts of each delivery, with Retry-After if set', async () => {
  r.addRoute('f', 'key_a', SECRET, { kind: 'flaky', failures: 2, status: 429, retryAfter: '7' });
  const first = await post('f', 'dlv_5');
  assert.equal(first.status, 429);
  assert.equal(first.headers.get('retry-after'), '7');
  assert.equal((await post('f', 'dlv_5')).status, 429);
  assert.equal((await post('f', 'dlv_5')).status, 200);
  assert.equal((await post('f', 'dlv_6')).status, 429); // counted per delivery
});

test('status and redirect modes answer without acting', async () => {
  r.addRoute('g', 'key_a', SECRET, { kind: 'status', status: 410 });
  r.addRoute('h', 'key_a', SECRET, { kind: 'redirect', location: 'http://127.0.0.1:1/elsewhere' });
  assert.equal((await post('g', 'dlv_7')).status, 410);
  const red = await post('h', 'dlv_8');
  assert.equal(red.status, 302);
  assert.equal(r.sideEffects.length, 0);
});

test('the control surface switches modes and reports state', async () => {
  r.addRoute('c', 'key_a', SECRET, { kind: 'status', status: 410 });
  const ctl = await fetch(`${r.url}/_control/c`, { method: 'POST', body: '{"kind":"ok"}' });
  assert.equal(ctl.status, 200);
  assert.equal((await post('c', 'dlv_9')).status, 200);
  const state = await (await fetch(`${r.url}/_state`)).json();
  assert.equal(state.side_effects, 1);
  assert.equal((await fetch(`${r.url}/_control/nope`, { method: 'POST', body: '{"kind":"ok"}' })).status, 400);
});

test('during key rotation both keys are accepted until the old one is removed', async () => {
  r.addRoute('k', 'key_a', SECRET);
  const NEW = 'whsec_' + Buffer.alloc(32, 8).toString('base64');
  r.addKey('k', 'key_b', NEW);
  assert.equal((await post('k', 'dlv_10')).status, 200);
  assert.equal((await post('k', 'dlv_11', undefined, { secret: NEW, keyId: 'key_b' })).status, 200);
  r.removeKey('k', 'key_a');
  assert.equal((await post('k', 'dlv_12')).status, 401);
});

test('unknown routes and other methods get 404', async () => {
  assert.equal((await fetch(`${r.url}/hooks/missing`, { method: 'POST', body: '{}' })).status, 404);
  r.addRoute('m', 'key_a', SECRET);
  assert.equal((await fetch(`${r.url}/hooks/m`)).status, 404);
});
