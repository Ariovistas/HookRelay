// A minimal HookRelay receiver in plain Node.js (no dependencies).
//
//   HOOKRELAY_SECRET=whsec_... node examples/receiver-node/server.mjs          # listen on 127.0.0.1:4200
//   node examples/receiver-node/server.mjs --self-test                         # check against test-vectors.json
//
// It does the four things every receiver must do:
//   1. read the RAW body bytes (never re-serialise JSON before checking the signature)
//   2. check the timestamp is within 5 minutes
//   3. compare the HMAC in constant time (any of the v1= values, so key rotation just works)
//   4. de-duplicate on HookRelay-Delivery-Id, because delivery is at-least-once
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const SKEW_SECONDS = 300;

export function verify({ secrets, headers, body, now = Math.floor(Date.now() / 1000) }) {
  const id = headers['hookrelay-delivery-id'];
  const ts = Number(headers['hookrelay-timestamp']);
  const sigHeader = headers['hookrelay-signature'];
  if (!id || !Number.isInteger(ts) || !sigHeader) return { ok: false, reason: 'missing headers' };
  if (Math.abs(now - ts) > SKEW_SECONDS) return { ok: false, reason: 'timestamp outside tolerance' };
  const given = String(sigHeader)
    .split(/[ ,]+/)
    .filter((s) => s.startsWith('v1='))
    .map((s) => Buffer.from(s.slice(3), 'base64'));
  for (const secret of secrets) {
    if (!secret.startsWith('whsec_')) continue;
    const mac = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'));
    mac.update(`${id}.${ts}.`, 'utf8');
    mac.update(body);
    const want = mac.digest();
    if (given.some((g) => g.length === want.length && timingSafeEqual(g, want))) return { ok: true, deliveryId: id };
  }
  return { ok: false, reason: 'signature mismatch' };
}

function selfTest() {
  const file = new URL('../test-vectors.json', import.meta.url);
  const { vectors } = JSON.parse(readFileSync(file, 'utf8'));
  let failed = 0;
  for (const v of vectors) {
    const r = verify({
      secrets: ['whsec_' + v.key_base64],
      headers: { 'hookrelay-delivery-id': v.delivery_id, 'hookrelay-timestamp': String(v.timestamp), 'hookrelay-signature': v.signature },
      body: Buffer.from(v.body, 'utf8'),
      now: v.timestamp,
    });
    console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${v.name}`);
    if (!r.ok) failed++;
  }
  process.exit(failed ? 1 : 0);
}

function serve() {
  const secrets = (process.env.HOOKRELAY_SECRET ?? '').split(',').filter(Boolean);
  if (!secrets.length) throw new Error('set HOOKRELAY_SECRET (comma-separate two secrets during a key rotation)');
  const seen = new Set(); // use a database table with a unique key in real code
  const port = Number(process.env.PORT ?? 4200);
  createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const r = verify({ secrets, headers: req.headers, body });
      if (!r.ok) {
        res.writeHead(401).end(r.reason);
        return;
      }
      if (seen.has(r.deliveryId)) {
        res.writeHead(200).end('duplicate ignored');
        return;
      }
      seen.add(r.deliveryId);
      const event = JSON.parse(body.toString('utf8'));
      console.log('accepted', r.deliveryId, event.type);
      res.writeHead(200).end('ok');
    });
  }).listen(port, '127.0.0.1', () => console.log(`receiver on http://127.0.0.1:${port}/`));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes('--self-test')) selfTest();
  else serve();
}
