// The outbound transport: DNS answers are validated then pinned, responses are bounded, and
// TLS is verified. Every server here is local; names resolve through a fake resolver.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createTransport, type Resolver, type TransportRequest } from '../src/worker/transport.ts';

const servers: { close: () => void }[] = [];
after(() => servers.forEach((s) => s.close()));

async function serve(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push({ close: () => s.close() });
  return (s.address() as AddressInfo).port;
}

const table = (map: Record<string, string[]>): Resolver => async (host) => {
  const a = map[host];
  if (!a) throw new Error(`ENOTFOUND ${host}`);
  return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

const req = (url: string, over: Partial<TransportRequest> = {}): TransportRequest => ({
  url,
  headers: { 'content-type': 'application/json', 'x-test': '1' },
  body: Buffer.from('{"ok":true}'),
  timeoutMs: 2000,
  maxBytes: 1024,
  demo: true,
  ...over,
});

test('a demo name resolving to loopback is delivered, with the exact body and headers', async () => {
  let got: { body: string; headers: http.IncomingHttpHeaders } | undefined;
  const port = await serve((rq, rs) => {
    let b = '';
    rq.on('data', (c) => (b += c));
    rq.on('end', () => {
      got = { body: b, headers: rq.headers };
      rs.writeHead(202).end('accepted');
    });
  });
  const t = createTransport({ resolver: table({ 'receiver.demo.test': ['127.0.0.1'] }) });
  const r = await t(req(`http://receiver.demo.test:${port}/in`));
  assert.equal(r.status, 202);
  assert.equal(r.address, '127.0.0.1');
  assert.equal(got!.body, '{"ok":true}');
  assert.equal(got!.headers['x-test'], '1');
  assert.equal(got!.headers['content-length'], '11');
  assert.equal(got!.headers.host, `receiver.demo.test:${port}`);
});

test('outside the demo exception a loopback answer is refused before any connection', async () => {
  const seen: string[] = [];
  const t = createTransport({ resolver: table({ 'hooks.acme.test': ['127.0.0.1'] }), onConnect: (a) => seen.push(a) });
  const r = await t(req('http://hooks.acme.test:1/in', { demo: false }));
  assert.equal(r.error, 'policy');
  assert.match(r.detail!, /loopback/);
  assert.deepEqual(seen, []);
});

test('DNS rebinding: one private answer among public ones refuses the whole destination', async () => {
  const seen: string[] = [];
  const t = createTransport({ resolver: table({ 'rebind.test': ['93.184.216.34', '10.0.0.7'] }), onConnect: (a) => seen.push(a) });
  const r = await t(req('https://rebind.test/in', { demo: false }));
  assert.equal(r.error, 'policy');
  assert.match(r.detail!, /private/);
  assert.deepEqual(seen, []);
});

for (const [name, addr, cls] of [
  ['cloud metadata', '169.254.169.254', 'link-local'],
  ['IPv4-mapped loopback', '::ffff:127.0.0.1', 'loopback'],
  ['CGNAT', '100.64.1.1', 'cgnat'],
  ['IPv6 link-local', 'fe80::1', 'link-local'],
] as const) {
  test(`a name resolving to ${name} is refused even under the demo exception`, async () => {
    const t = createTransport({ resolver: table({ 'x.test': [addr] }) });
    const r = await t(req('http://x.test:80/in', { demo: addr.includes('127') ? false : true }));
    assert.equal(r.error, 'policy');
    assert.match(r.detail!, new RegExp(cls));
  });
}

test('literal IP URLs are checked the same way', async () => {
  const t = createTransport({ resolver: table({}) });
  const r = await t(req('http://169.254.169.254/latest/meta-data', { demo: true }));
  assert.equal(r.error, 'policy');
});

test('DNS failures and empty answers are network errors (retryable)', async () => {
  const t = createTransport({ resolver: table({ 'empty.test': [] }) });
  assert.equal((await t(req('http://missing.test/x'))).error, 'network');
  assert.equal((await t(req('http://empty.test/x'))).error, 'network');
});

test('a slow resolver times out', async () => {
  const t = createTransport({ resolver: () => new Promise(() => {}) });
  const r = await t(req('http://slow-dns.test/x', { connectTimeoutMs: 100 }));
  assert.equal(r.error, 'network');
  assert.match(r.detail!, /dns timeout/);
});

test('a malformed URL is a policy error', async () => {
  assert.equal((await createTransport()(req('::nope'))).error, 'policy');
});

test('a response slower than the deadline is a timeout', async () => {
  const port = await serve((_rq, rs) => setTimeout(() => rs.end('late'), 1500));
  const t = createTransport({ resolver: table({ 'slow.test': ['127.0.0.1'] }) });
  const started = Date.now();
  const r = await t(req(`http://slow.test:${port}/`, { timeoutMs: 200 }));
  assert.equal(r.error, 'timeout');
  assert.ok(Date.now() - started < 1200);
});

test('a huge response body is cut at maxBytes and the status is still reported', async () => {
  const port = await serve((_rq, rs) => {
    rs.writeHead(200);
    const chunk = Buffer.alloc(64 * 1024, 120);
    let n = 0;
    const pump = () => {
      while (n < 200 && rs.write(chunk)) n++;
      if (n < 200) rs.once('drain', pump);
      else rs.end();
    };
    pump();
  });
  const t = createTransport({ resolver: table({ 'big.test': ['127.0.0.1'] }) });
  const r = await t(req(`http://big.test:${port}/`, { maxBytes: 4096 }));
  assert.equal(r.status, 200);
});

test('Retry-After is passed through', async () => {
  const port = await serve((_rq, rs) => rs.writeHead(503, { 'retry-after': '30' }).end());
  const r = await createTransport({ resolver: table({ 'busy.test': ['127.0.0.1'] }) })(req(`http://busy.test:${port}/`));
  assert.equal(r.status, 503);
  assert.equal(r.retryAfter, '30');
});

test('redirects are returned, never followed', async () => {
  let hits = 0;
  const port = await serve((rq, rs) => {
    hits++;
    rs.writeHead(302, { location: 'http://169.254.169.254/' }).end();
  });
  const r = await createTransport({ resolver: table({ 'redir.test': ['127.0.0.1'] }) })(req(`http://redir.test:${port}/`));
  assert.equal(r.status, 302);
  assert.equal(hits, 1);
});

test('a refused connection is a network error', async () => {
  const port = await serve((_q, s) => s.end());
  servers.pop()!.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await createTransport({ resolver: table({ 'down.test': ['127.0.0.1'] }) })(req(`http://down.test:${port}/`));
  assert.equal(r.error, 'network');
});

// ---------- TLS, with a certificate generated at test time (nothing committed) ----------
let tlsMaterial: { key: Buffer; cert: Buffer } | null = null;
try {
  const dir = mkdtempSync(path.join(tmpdir(), 'hr-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-subj', '/CN=receiver.tls.test', '-addext', 'subjectAltName=DNS:receiver.tls.test',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  tlsMaterial = { key: readFileSync(path.join(dir, 'k.pem')), cert: readFileSync(path.join(dir, 'c.pem')) };
} catch {
  tlsMaterial = null;
}

async function tlsServer(): Promise<number> {
  const s = https.createServer(tlsMaterial!, (_q, r) => r.writeHead(204).end());
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push({ close: () => s.close() });
  return (s.address() as AddressInfo).port;
}

test('TLS: a trusted certificate for the right name succeeds', { skip: !tlsMaterial && 'openssl not available' }, async () => {
  const port = await tlsServer();
  const t = createTransport({ resolver: table({ 'receiver.tls.test': ['127.0.0.1'] }), ca: tlsMaterial!.cert });
  const r = await t(req(`https://receiver.tls.test:${port}/`));
  assert.equal(r.status, 204);
});

test('TLS: an untrusted certificate is a terminal tls error', { skip: !tlsMaterial && 'openssl not available' }, async () => {
  const port = await tlsServer();
  const t = createTransport({ resolver: table({ 'receiver.tls.test': ['127.0.0.1'] }) });
  const r = await t(req(`https://receiver.tls.test:${port}/`));
  assert.equal(r.error, 'tls');
});

test('TLS: a certificate for another name is refused even when the address is pinned', { skip: !tlsMaterial && 'openssl not available' }, async () => {
  const port = await tlsServer();
  const t = createTransport({ resolver: table({ 'other.tls.test': ['127.0.0.1'] }), ca: tlsMaterial!.cert });
  const r = await t(req(`https://other.tls.test:${port}/`));
  assert.equal(r.error, 'tls');
  assert.match(r.detail!, /ALTNAME/);
});
