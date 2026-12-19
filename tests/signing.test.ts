// The v1 wire contract: fixed test vectors (also shipped in examples/test-vectors.json) and
// every way a receiver must refuse a request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildHeaders, HEADER, newSigningSecret, sign, verify } from '../src/domain/signing.ts';

interface Vector { name: string; key_base64: string; delivery_id: string; timestamp: number; body: string; signature: string }
const vectors: Vector[] = JSON.parse(readFileSync(new URL('../examples/test-vectors.json', import.meta.url), 'utf8')).vectors;

for (const v of vectors) {
  test(`test vector: ${v.name}`, () => {
    const secret = 'whsec_' + v.key_base64;
    assert.equal(sign(secret, v.delivery_id, v.timestamp, Buffer.from(v.body, 'utf8')), v.signature);
    const r = verify({
      headers: buildHeaders({ deliveryId: v.delivery_id, eventId: 'evt_vector', timestamp: v.timestamp, keyId: 'key_vector', signature: v.signature }),
      body: Buffer.from(v.body, 'utf8'),
      keys: { key_vector: secret },
      nowSeconds: v.timestamp,
    });
    assert.equal(r.ok, true);
  });
}

const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64'); // fixed test-only key
const body = Buffer.from('{"type":"order.created","data":{"id":42}}');
const ts = 1_800_000_000;
const good = () => buildHeaders({ deliveryId: 'dlv_1', eventId: 'evt_1', timestamp: ts, keyId: 'key_a', signature: sign(secret, 'dlv_1', ts, body) });
const check = (headers: Record<string, string>, over: Partial<Parameters<typeof verify>[0]> = {}) =>
  verify({ headers, body, keys: { key_a: secret }, nowSeconds: ts, ...over });

test('a correct signature verifies and returns the ids', () => {
  assert.deepEqual(check(good()), { ok: true, deliveryId: 'dlv_1', eventId: 'evt_1', keyId: 'key_a', timestamp: ts });
});

for (const h of Object.values(HEADER)) {
  test(`missing ${h} is refused`, () => {
    const g = good();
    delete g[h];
    const r = check(g);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'missing signature headers');
  });
}

const refusals: [string, (h: Record<string, string>) => void, Partial<Parameters<typeof verify>[0]>, RegExp][] = [
  ['a changed body', () => {}, { body: Buffer.from('{"type":"order.created","data":{"id":43}}') }, /mismatch/],
  ['one extra byte of whitespace', () => {}, { body: Buffer.concat([body, Buffer.from(' ')]) }, /mismatch/],
  ['a different delivery id', (h) => (h[HEADER.deliveryId] = 'dlv_2'), {}, /mismatch/],
  ['a shifted timestamp', (h) => (h[HEADER.timestamp] = String(ts + 1)), {}, /mismatch/],
  ['an old timestamp', () => {}, { nowSeconds: ts + 301 }, /outside the allowed window/],
  ['a future timestamp', () => {}, { nowSeconds: ts - 301 }, /outside the allowed window/],
  ['a non-numeric timestamp', (h) => (h[HEADER.timestamp] = '17e8'), {}, /malformed timestamp/],
  ['an unknown key id', (h) => (h[HEADER.keyId] = 'key_b'), {}, /unknown key id/],
  ['a prototype key id', (h) => (h[HEADER.keyId] = '__proto__'), {}, /unknown key id/],
  ['a v0 signature', (h) => (h[HEADER.signature] = 'v0=' + h[HEADER.signature]!.slice(3)), {}, /unsupported/],
  ['a truncated signature', (h) => (h[HEADER.signature] = h[HEADER.signature]!.slice(0, 20)), {}, /mismatch/],
  ['a signature made with another secret', (h) => (h[HEADER.signature] = sign(newSigningSecret(), 'dlv_1', ts, body)), {}, /mismatch/],
];
for (const [name, mutate, over, why] of refusals) {
  test(`verify refuses ${name}`, () => {
    const g = good();
    mutate(g);
    const r = check(g, over);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, why);
  });
}

test('a custom skew window is honoured', () => {
  assert.equal(check(good(), { nowSeconds: ts + 30, skewSeconds: 10 }).ok, false);
  assert.equal(check(good(), { nowSeconds: ts + 30, skewSeconds: 60 }).ok, true);
});

test('array-valued headers use the first value', () => {
  const g: Record<string, string | string[]> = good();
  g[HEADER.signature] = [g[HEADER.signature] as string, 'v1=AAAA'];
  assert.equal(verify({ headers: g, body, keys: { key_a: secret }, nowSeconds: ts }).ok, true);
});

test('during rotation the receiver accepts both keys by key id', () => {
  const next = newSigningSecret();
  const keys = { key_a: secret, key_b: next };
  const h = buildHeaders({ deliveryId: 'dlv_9', eventId: 'evt_9', timestamp: ts, keyId: 'key_b', signature: sign(next, 'dlv_9', ts, body) });
  assert.equal(verify({ headers: h, body, keys, nowSeconds: ts }).ok, true);
  assert.equal(verify({ headers: good(), body, keys, nowSeconds: ts }).ok, true);
});

test('secrets are whsec_ + 32 random bytes and never repeat', () => {
  const s = new Set(Array.from({ length: 50 }, newSigningSecret));
  assert.equal(s.size, 50);
  for (const x of s) assert.equal(Buffer.from(x.slice(6), 'base64').length, 32);
});

test('sign refuses malformed or short secrets', () => {
  assert.throws(() => sign('nope', 'd', 1, body), /whsec_/);
  assert.throws(() => sign('whsec_' + Buffer.alloc(8).toString('base64'), 'd', 1, body), /too short/);
});

test('outgoing headers carry the content type and the 1.0 user agent', () => {
  const h = good();
  assert.equal(h['content-type'], 'application/json');
  assert.equal(h['user-agent'], 'HookRelay/1.0');
});
