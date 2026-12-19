// Logger redaction and the bounded-cardinality metrics registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact, redactString } from '../src/obs/logger.ts';
import { Counter, Histogram, Metrics } from '../src/obs/metrics.ts';

const fakeToken = 'hr_' + 'x'.repeat(40);
const fakeSecret = 'whsec_' + 'A'.repeat(40);
const fakeSession = 'hrs_' + 'y'.repeat(40);

test('secret-shaped values are masked inside any string', () => {
  const s = redactString(`calling with ${fakeToken} and ${fakeSecret} and cookie ${fakeSession}`);
  assert.ok(!s.includes('x'.repeat(16)) && !s.includes('A'.repeat(16)) && !s.includes('y'.repeat(16)));
  assert.match(s, /hr_x\[REDACTED\]/);
  assert.match(redactString('Authorization: Bearer abcdefghijklmnop'), /Bearer\[REDACTED\]/);
  assert.equal(redactString('nothing to hide here'), 'nothing to hide here');
});

for (const key of ['secret', 'signing_secret', 'token', 'apiToken', 'password', 'authorization', 'cookie', 'api_key', 'apiKey', 'master_key', 'signature', 'payload', 'body']) {
  test(`a field named ${key} is replaced`, () => {
    assert.deepEqual(redact({ [key]: 'value', keep: 'ok' }), { [key]: '[REDACTED]', keep: 'ok' });
  });
}

test('redaction walks nested objects, arrays and errors', () => {
  const r = redact({ a: [{ token: 't' }, `x ${fakeToken}`], e: new Error(`boom ${fakeSecret}`), n: 3, b: true, z: null }) as any;
  assert.equal(r.a[0].token, '[REDACTED]');
  assert.ok(!r.a[1].includes('x'.repeat(20)));
  assert.equal(r.e.name, 'Error');
  assert.ok(!r.e.message.includes('A'.repeat(20)));
  assert.equal(r.n, 3);
  assert.equal(r.b, true);
  assert.equal(r.z, null);
});

test('very deep structures are cut off rather than walked forever', () => {
  let o: any = { v: 1 };
  for (let i = 0; i < 20; i++) o = { o };
  assert.match(JSON.stringify(redact(o)), /\[depth\]/);
});

test('the logger writes one JSON line per call with redaction applied', () => {
  const lines: string[] = [];
  const log = createLogger({ write: (l) => lines.push(l), base: { svc: 'test' } });
  log(`sent with ${fakeToken}`, { delivery_id: 'dlv_1', secret: 'nope', nested: { authorization: 'Bearer zzzzzzzzzz' } });
  assert.equal(lines.length, 1);
  const e = JSON.parse(lines[0]!);
  assert.equal(e.svc, 'test');
  assert.equal(e.delivery_id, 'dlv_1');
  assert.equal(e.secret, '[REDACTED]');
  assert.equal(e.nested.authorization, '[REDACTED]');
  assert.ok(!lines[0]!.includes('x'.repeat(20)));
  assert.ok(!Number.isNaN(Date.parse(e.t)));
});

test('counters add by label set and render in Prometheus text format', () => {
  const c = new Counter('t_total', 'help text', ['outcome']);
  c.inc({ outcome: 'SUCCESS' });
  c.inc({ outcome: 'SUCCESS' }, 2);
  c.inc({ outcome: 'TRANSIENT' });
  assert.equal(c.get({ outcome: 'SUCCESS' }), 3);
  assert.equal(c.get({ outcome: 'PERMANENT' }), 0);
  assert.equal(c.series(), 2);
  const text = c.render().join('\n');
  assert.match(text, /# TYPE t_total counter/);
  assert.match(text, /t_total\{outcome="SUCCESS"\} 3/);
});

test('unknown labels are refused so cardinality cannot grow by accident', () => {
  const c = new Counter('t_total', 'h', ['outcome']);
  assert.throws(() => c.inc({ endpoint_url: 'https://x' }), /unexpected label endpoint_url/);
  const h = new Histogram('t_seconds', 'h', ['outcome'], [1]);
  assert.throws(() => h.observe({ tenant: 'a' }, 1), /unexpected label tenant/);
});

test('label values with quotes or newlines cannot break the exposition format', () => {
  const c = new Counter('t_total', 'h', ['route']);
  c.inc({ route: 'a"b\nc\\d' });
  assert.match(c.render().join('\n'), /t_total\{route="a_b_c_d"\} 1/);
});

test('histograms count into cumulative buckets with sum and count', () => {
  const h = new Histogram('t_seconds', 'h', ['outcome'], [0.1, 1, 5]);
  for (const v of [0.05, 0.5, 0.5, 3, 10]) h.observe({ outcome: 'SUCCESS' }, v);
  const t = h.render().join('\n');
  assert.match(t, /t_seconds_bucket\{outcome="SUCCESS",le="0.1"\} 1/);
  assert.match(t, /t_seconds_bucket\{outcome="SUCCESS",le="1"\} 3/);
  assert.match(t, /t_seconds_bucket\{outcome="SUCCESS",le="5"\} 4/);
  assert.match(t, /t_seconds_bucket\{outcome="SUCCESS",le="\+Inf"\} 5/);
  assert.match(t, /t_seconds_sum\{outcome="SUCCESS"\} 14.05/);
  assert.equal(h.count({ outcome: 'SUCCESS' }), 5);
});

test('the registry renders every metric with HELP and TYPE lines plus extras', () => {
  const m = new Metrics();
  m.attempts.inc({ outcome: 'SUCCESS' });
  const out = m.render(['# extra line']);
  assert.ok(out.startsWith('# extra line\n'));
  for (const metric of m.all()) {
    assert.match(out, new RegExp(`# HELP ${metric.name} `));
    assert.match(out, new RegExp(`# TYPE ${metric.name} (counter|histogram)`));
  }
  assert.ok(out.endsWith('\n'));
});

test('ten thousand attempts across every outcome stay at a handful of series', () => {
  const m = new Metrics();
  const outcomes = ['SUCCESS', 'TRANSIENT', 'PERMANENT', 'UNKNOWN'];
  for (let i = 0; i < 10_000; i++) {
    const o = outcomes[i % 4]!;
    m.attempts.inc({ outcome: o });
    m.attemptSeconds.observe({ outcome: o }, (i % 100) / 100);
  }
  assert.equal(m.attempts.series(), 4);
  assert.equal(m.attemptSeconds.series(), 4);
});
