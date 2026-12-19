// Pure retry policy: classification, Retry-After, full-jitter backoff and bounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, classify, decideRetry, DEFAULT_POLICY, parseRetryAfter, type Observed, type RetryPolicy } from '../src/domain/retry.ts';

const cases: [Observed, string, boolean][] = [
  [{ status: 200 }, 'SUCCESS', false],
  [{ status: 201 }, 'SUCCESS', false],
  [{ status: 204 }, 'SUCCESS', false],
  [{ status: 299 }, 'SUCCESS', false],
  [{ status: 408 }, 'TRANSIENT', false],
  [{ status: 429 }, 'TRANSIENT', false],
  [{ status: 500 }, 'TRANSIENT', false],
  [{ status: 502 }, 'TRANSIENT', false],
  [{ status: 503 }, 'TRANSIENT', false],
  [{ status: 504 }, 'TRANSIENT', false],
  [{ status: 301 }, 'PERMANENT', false],
  [{ status: 302 }, 'PERMANENT', false],
  [{ status: 307 }, 'PERMANENT', false],
  [{ status: 400 }, 'PERMANENT', false],
  [{ status: 401 }, 'PERMANENT', false],
  [{ status: 403 }, 'PERMANENT', false],
  [{ status: 404 }, 'PERMANENT', false],
  [{ status: 410 }, 'PERMANENT', false],
  [{ status: 413 }, 'PERMANENT', false],
  [{ status: 422 }, 'PERMANENT', false],
  [{ status: 501 }, 'PERMANENT', false],
  [{ status: 505 }, 'PERMANENT', false],
  [{ status: 100 }, 'PERMANENT', false],
  [{ error: 'timeout' }, 'TRANSIENT', true],
  [{ error: 'network', detail: 'ECONNRESET' }, 'TRANSIENT', true],
  [{ error: 'policy', detail: 'private address' }, 'PERMANENT', false],
  [{ error: 'tls', detail: 'CERT_HAS_EXPIRED' }, 'PERMANENT', false],
  [{}, 'TRANSIENT', true],
];

for (const [o, cls, uncertain] of cases) {
  test(`classify(${JSON.stringify(o)}) is ${cls}${uncertain ? ' (uncertain)' : ''}`, () => {
    const r = classify(o);
    assert.equal(r.cls, cls);
    assert.equal(r.uncertain, uncertain);
    assert.ok(r.reason.length > 0);
  });
}

test('redirect reason says redirects are not followed', () => {
  assert.match(classify({ status: 302 }).reason, /redirects are not followed/);
});

test('network detail and TLS code appear in the reason', () => {
  assert.match(classify({ error: 'network', detail: 'ECONNREFUSED' }).reason, /ECONNREFUSED/);
  assert.match(classify({ error: 'tls', detail: 'ERR_TLS_CERT_ALTNAME_INVALID' }).reason, /ALTNAME/);
});

const now = new Date('2026-12-18T12:00:00Z');
const ra: [string | null | undefined, number | undefined][] = [
  [undefined, undefined],
  [null, undefined],
  ['0', 0],
  ['5', 5000],
  [' 120 ', 120_000],
  ['-3', undefined],
  ['1.5', undefined],
  ['soon', undefined],
  ['2026-12-18', undefined],
  ['Fri, 18 Dec 2026 12:00:30 GMT', 30_000],
  ['Fri, 18 Dec 2026 11:00:00 GMT', 0],
];
for (const [v, ms] of ra) {
  test(`parseRetryAfter(${JSON.stringify(v)}) is ${ms}`, () => {
    assert.equal(parseRetryAfter(v, now), ms);
  });
}

const p: RetryPolicy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 10_000, maxHintMs: 60_000, windowMs: 3_600_000 };

test('backoff grows exponentially under full jitter and is capped', () => {
  const top = () => 0.999999;
  assert.equal(backoffMs(1, p, top), 999);
  assert.equal(backoffMs(2, p, top), 1999);
  assert.equal(backoffMs(3, p, top), 3999);
  assert.equal(backoffMs(4, p, top), 7999);
  assert.equal(backoffMs(5, p, top), 9999);
  assert.equal(backoffMs(30, p, top), 9999);
  assert.equal(backoffMs(4, p, () => 0), 0);
  assert.equal(backoffMs(0, p, () => 0.5), 500);
});

test('backoff stays inside [0, cap) over many random draws', () => {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let n = 1; n <= 12; n++) {
    for (let i = 0; i < 200; i++) {
      const d = backoffMs(n, p, rnd);
      assert.ok(d >= 0 && d < Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** (n - 1)));
    }
  }
});

test('decideRetry stops when the attempt budget is used', () => {
  const r = decideRetry({ attemptsMade: 5, now, deadline: new Date(now.getTime() + 3_600_000), policy: p, random: () => 0.5 });
  assert.equal(r.kind, 'terminal');
  if (r.kind === 'terminal') assert.match(r.reason, /exhausted after 5/);
});

test('decideRetry honours Retry-After when it is longer than the backoff', () => {
  const r = decideRetry({ attemptsMade: 1, now, deadline: new Date(now.getTime() + 3_600_000), hintMs: 30_000, policy: p, random: () => 0.5 });
  assert.equal(r.kind, 'retry');
  if (r.kind === 'retry') {
    assert.equal(r.delayMs, 30_000);
    assert.equal(r.dueAt.getTime(), now.getTime() + 30_000);
  }
});

test('decideRetry ignores a shorter Retry-After', () => {
  const r = decideRetry({ attemptsMade: 4, now, deadline: new Date(now.getTime() + 3_600_000), hintMs: 10, policy: p, random: () => 0.5 });
  assert.equal(r.kind === 'retry' && r.delayMs, 4000);
});

test('decideRetry refuses a Retry-After over the hint cap', () => {
  const r = decideRetry({ attemptsMade: 1, now, deadline: new Date(now.getTime() + 3_600_000), hintMs: 61_000, policy: p, random: () => 0.5 });
  assert.equal(r.kind, 'terminal');
  if (r.kind === 'terminal') assert.match(r.reason, /hint cap/);
});

test('decideRetry stops when the next attempt would pass the deadline', () => {
  const r = decideRetry({ attemptsMade: 3, now, deadline: new Date(now.getTime() + 100), policy: p, random: () => 0.5 });
  assert.equal(r.kind, 'terminal');
  if (r.kind === 'terminal') assert.match(r.reason, /beyond the delivery deadline/);
  const h = decideRetry({ attemptsMade: 1, now, deadline: new Date(now.getTime() + 1000), hintMs: 5000, policy: p, random: () => 0.5 });
  assert.equal(h.kind === 'terminal' && /Retry-After falls beyond/.test(h.reason), true);
});

test('default policy matches the plan: 8 attempts, 24 h window, 15 min cap', () => {
  assert.equal(DEFAULT_POLICY.maxAttempts, 8);
  assert.equal(DEFAULT_POLICY.windowMs, 86_400_000);
  assert.equal(DEFAULT_POLICY.maxDelayMs, 900_000);
});
