import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, classify, decideRetry, DEFAULT_POLICY, parseRetryAfter } from '../src/domain/retry.ts';
import { buildHeaders, newSigningSecret, sign, verify } from '../src/domain/signing.ts';
import { checkDestination } from '../src/domain/policy.ts';
import { decryptSecret, encryptSecret } from '../src/secrets.ts';
import { randomBytes } from 'node:crypto';

test('classify follows the plan table', () => {
  assert.equal(classify({ status: 204 }).cls, 'SUCCESS');
  for (const s of [408, 429, 500, 502, 503, 504]) assert.equal(classify({ status: s }).cls, 'TRANSIENT', String(s));
  for (const s of [301, 302, 400, 401, 404, 410, 422, 501, 505]) assert.equal(classify({ status: s }).cls, 'PERMANENT', String(s));
  const t = classify({ error: 'timeout' });
  assert.equal(t.cls, 'TRANSIENT');
  assert.equal(t.uncertain, true);
});

test('Retry-After parses delay-seconds and HTTP-date, ignores junk', () => {
  const now = new Date('2026-03-01T12:00:00Z');
  assert.equal(parseRetryAfter('120', now), 120_000);
  assert.equal(parseRetryAfter('Sun, 01 Mar 2026 12:00:30 GMT', now), 30_000);
  assert.equal(parseRetryAfter('soon', now), undefined);
  assert.equal(parseRetryAfter('-5', now), undefined);
  assert.equal(parseRetryAfter(null, now), undefined);
});

test('backoff is full jitter, capped, and honours a valid hint', () => {
  const p = { ...DEFAULT_POLICY, baseDelayMs: 1000, maxDelayMs: 5000 };
  assert.equal(backoffMs(1, p, () => 0.999), 999);
  assert.equal(backoffMs(3, p, () => 0.5), 2000);
  assert.equal(backoffMs(10, p, () => 0.999), 4995); // capped at maxDelayMs
  const now = new Date();
  const d = decideRetry({ attemptsMade: 1, now, deadline: new Date(now.getTime() + 60_000), hintMs: 30_000, policy: p, random: () => 0 });
  assert.equal(d.kind, 'retry');
  assert.equal(d.kind === 'retry' && d.delayMs, 30_000);
});

test('retry decision: budget exhausted, hint past deadline and hint over cap are terminal', () => {
  const now = new Date();
  const deadline = new Date(now.getTime() + 10_000);
  const p = { ...DEFAULT_POLICY, maxAttempts: 3 };
  assert.equal(decideRetry({ attemptsMade: 3, now, deadline, policy: p, random: () => 0 }).kind, 'terminal');
  assert.equal(decideRetry({ attemptsMade: 1, now, deadline, hintMs: 20_000, policy: p, random: () => 0 }).kind, 'terminal');
  assert.equal(decideRetry({ attemptsMade: 1, now, deadline: new Date(now.getTime() + 1e9), hintMs: p.maxHintMs + 1, policy: p, random: () => 0 }).kind, 'terminal');
});

test('signature verifies over exact bytes; any change or stale timestamp fails', () => {
  const secret = newSigningSecret();
  const body = Buffer.from('{"type":"order.created","data":{"id":1}}');
  const ts = 1_800_000_000;
  const headers = buildHeaders({ deliveryId: 'dlv_1', eventId: 'evt_1', timestamp: ts, keyId: 'key_a', signature: sign(secret, 'dlv_1', ts, body) });
  const keys = { key_a: secret };
  assert.equal(verify({ headers, body, keys, nowSeconds: ts }).ok, true);
  assert.equal(verify({ headers, body: Buffer.from('{"type":"order.created","data":{"id":2}}'), keys, nowSeconds: ts }).ok, false);
  assert.equal(verify({ headers, body: Buffer.from(' ' + body.toString()), keys, nowSeconds: ts }).ok, false); // whitespace matters
  const stale = verify({ headers, body, keys, nowSeconds: ts + 301 });
  assert.deepEqual(stale, { ok: false, reason: 'timestamp outside the allowed window' });
  assert.equal(verify({ headers, body, keys: { key_b: secret }, nowSeconds: ts }).ok, false); // unknown key id
  assert.equal(verify({ headers: { ...headers, 'hookrelay-delivery-id': 'dlv_2' }, body, keys, nowSeconds: ts }).ok, false);
  assert.equal(verify({ headers, body, keys: { key_a: newSigningSecret() }, nowSeconds: ts }).ok, false); // wrong secret
});

test('destination policy: exact host:port, https only, demo loopback exception', () => {
  const policy = { allowed: new Set(['hooks.example.test:443', '127.0.0.1:4100']), allowInsecureLoopback: false, demo: new Set<string>() };
  assert.equal(checkDestination('https://hooks.example.test/x', policy).ok, true);
  assert.equal(checkDestination('https://hooks.example.test:8443/x', policy).ok, false);
  assert.equal(checkDestination('https://evil.example.test/x', policy).ok, false);
  assert.equal(checkDestination('http://hooks.example.test/x', policy).ok, false);
  assert.equal(checkDestination('https://user:pw@hooks.example.test/x', policy).ok, false);
  assert.equal(checkDestination('ftp://hooks.example.test/x', policy).ok, false);
  assert.equal(checkDestination('http://127.0.0.1:4100/hooks/a', policy).ok, false); // exception is off
  assert.equal(checkDestination('http://127.0.0.1:4100/hooks/a', { ...policy, allowInsecureLoopback: true }).ok, true);
  assert.equal(checkDestination('http://10.0.0.5:4100/hooks/a', { ...policy, allowInsecureLoopback: true }).ok, false);
});

test('signing secrets are sealed with AES-256-GCM and tampering is detected', () => {
  const k = randomBytes(32);
  const sealed = encryptSecret(k, 'whsec_abc');
  assert.notEqual(sealed.includes('whsec_abc'), true);
  assert.equal(decryptSecret(k, sealed), 'whsec_abc');
  const raw = Buffer.from(sealed.slice(3), 'base64');
  raw[raw.length - 1]! ^= 1;
  assert.throws(() => decryptSecret(k, 'v1:' + raw.toString('base64')));
  assert.throws(() => decryptSecret(randomBytes(32), sealed));
});
