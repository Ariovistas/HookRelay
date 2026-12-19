// Destination policy: URL rules at registration and address classes at connection time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAddress, checkDestination, classifyAddress, parseAllowlist, type DestinationPolicy } from '../src/domain/policy.ts';

const policy = (over: Partial<DestinationPolicy> = {}): DestinationPolicy => ({
  allowed: new Set(['hooks.acme.example:443', 'billing.acme.example:8443', '127.0.0.1:9000', 'receiver:8080']),
  allowInsecureLoopback: false,
  demo: new Set(),
  ...over,
});

const classes: [string, string][] = [
  ['8.8.8.8', 'public'],
  ['93.184.216.34', 'public'],
  ['1.1.1.1', 'public'],
  ['0.0.0.0', 'unspecified'],
  ['0.1.2.3', 'unspecified'],
  ['10.0.0.7', 'private'],
  ['10.255.255.255', 'private'],
  ['172.16.0.1', 'private'],
  ['172.31.255.254', 'private'],
  ['172.32.0.1', 'public'],
  ['192.168.1.10', 'private'],
  ['100.64.0.1', 'cgnat'],
  ['100.127.255.255', 'cgnat'],
  ['100.128.0.1', 'public'],
  ['127.0.0.1', 'loopback'],
  ['127.255.0.9', 'loopback'],
  ['169.254.169.254', 'link-local'],
  ['169.254.0.1', 'link-local'],
  ['192.0.0.8', 'reserved'],
  ['192.0.2.55', 'documentation'],
  ['198.51.100.1', 'documentation'],
  ['203.0.113.9', 'documentation'],
  ['198.18.0.1', 'reserved'],
  ['224.0.0.251', 'multicast'],
  ['239.255.255.250', 'multicast'],
  ['240.0.0.1', 'reserved'],
  ['255.255.255.255', 'reserved'],
  ['::', 'unspecified'],
  ['::1', 'loopback'],
  ['[::1]', 'loopback'],
  ['0:0:0:0:0:0:0:1', 'loopback'],
  ['::ffff:127.0.0.1', 'loopback'],
  ['::ffff:7f00:1', 'loopback'],
  ['0:0:0:0:0:ffff:a9fe:a9fe', 'link-local'],
  ['::ffff:10.1.2.3', 'private'],
  ['::ffff:8.8.8.8', 'public'],
  ['fe80::1', 'link-local'],
  ['fe80::1%eth0', 'link-local'],
  ['fc00::1', 'unique-local'],
  ['fd12:3456::1', 'unique-local'],
  ['ff02::1', 'multicast'],
  ['2001:db8::1', 'documentation'],
  ['64:ff9b::a00:1', 'reserved'],
  ['2002:c0a8:101::1', 'reserved'],
  ['100::1', 'reserved'],
  ['2606:4700:4700::1111', 'public'],
  ['2a00:1450:4001::200e', 'public'],
  ['not-an-ip', 'invalid'],
  ['999.1.1.1', 'invalid'],
  ['', 'invalid'],
];

for (const [addr, cls] of classes) {
  test(`classifyAddress(${JSON.stringify(addr)}) is ${cls}`, () => {
    assert.equal(classifyAddress(addr), cls);
  });
}

test('checkAddress allows only public addresses outside the demo exception', () => {
  for (const [addr, cls] of classes) {
    assert.equal(checkAddress(addr, false).ok, cls === 'public', addr);
  }
});

test('the demo exception allows loopback, private and unique-local but never link-local or multicast', () => {
  assert.equal(checkAddress('127.0.0.1', true).ok, true);
  assert.equal(checkAddress('10.0.0.7', true).ok, true);
  assert.equal(checkAddress('fd00::5', true).ok, true);
  for (const a of ['169.254.169.254', '224.0.0.1', '0.0.0.0', '100.64.0.1', 'fe80::1', '255.255.255.255']) {
    const d = checkAddress(a, true);
    assert.equal(d.ok, false, a);
    if (!d.ok) assert.match(d.reason, /not an allowed delivery target/);
  }
});

const urls: [string, boolean, RegExp | null, Partial<DestinationPolicy>?][] = [
  ['https://hooks.acme.example/in', true, null],
  ['https://HOOKS.ACME.EXAMPLE/in?x=1', true, null],
  ['https://hooks.acme.example:443/in', true, null],
  ['https://billing.acme.example:8443/hook', true, null],
  ['https://billing.acme.example/hook', false, /not on the approved/],
  ['https://other.acme.example/in', false, /not on the approved/],
  ['http://hooks.acme.example/in', false, /plain http/],
  ['ftp://hooks.acme.example/in', false, /scheme ftp:/],
  ['https://user:pw@hooks.acme.example/in', false, /credentials/],
  ['https://hooks.acme.example/in#frag', false, /fragments/],
  ['not a url', false, /valid absolute URL/],
  ['/relative/path', false, /valid absolute URL/],
  ['http://127.0.0.1:9000/x', false, /plain http/],
  ['http://127.0.0.1:9000/x', true, null, { allowInsecureLoopback: true }],
  ['http://127.0.0.1:9001/x', false, /not on the approved/, { allowInsecureLoopback: true }],
  ['http://receiver:8080/x', true, null, { demo: new Set(['receiver:8080']) }],
  ['http://receiver:8080/x', false, /plain http/],
];

for (const [url, ok, why, over] of urls) {
  test(`checkDestination(${url})${over ? ' with demo exception' : ''} is ${ok ? 'allowed' : 'refused'}`, () => {
    const r = checkDestination(url, policy(over));
    assert.equal(r.ok, ok);
    if (!r.ok && why) assert.match(r.reason, why);
  });
}

test('checkDestination reports host, port and demo flag', () => {
  const r = checkDestination('http://127.0.0.1:9000/a', policy({ allowInsecureLoopback: true }));
  assert.deepEqual(r, { ok: true, hostPort: '127.0.0.1:9000', host: '127.0.0.1', port: 9000, demo: true });
  const s = checkDestination('https://hooks.acme.example/a', policy());
  assert.deepEqual(s, { ok: true, hostPort: 'hooks.acme.example:443', host: 'hooks.acme.example', port: 443, demo: false });
});

test('parseAllowlist trims, lower-cases and drops empties', () => {
  assert.deepEqual([...parseAllowlist(' A.example:443, ,b.example:8443 ,')], ['a.example:443', 'b.example:8443']);
  assert.equal(parseAllowlist(undefined).size, 0);
  assert.equal(parseAllowlist('').size, 0);
});
