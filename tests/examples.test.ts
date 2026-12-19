// The example receivers in examples/ must agree with the server's signer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { setup, endpointFor, sendEvent } from './helpers.ts';
import { Worker } from '../src/worker/worker.ts';
// @ts-expect-error plain .mjs example without type declarations
import { verify } from '../examples/receiver-node/server.mjs';

const root = path.resolve(import.meta.dirname, '..');
const hasPython = spawnSync('python3', ['--version']).status === 0;

test('the Node example passes every test vector', () => {
  const r = spawnSync(process.execPath, ['examples/receiver-node/server.mjs', '--self-test'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((r.stdout.match(/^ok/gm) ?? []).length, 4);
});

test('the Python example passes every test vector', { skip: !hasPython && 'python3 not installed' }, () => {
  const r = spawnSync('python3', ['-I', 'examples/receiver-python/receiver.py', '--self-test'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((r.stdout.match(/^ok/gm) ?? []).length, 4);
});

test('the Node example accepts a real delivery and rejects a tampered one', async () => {
  const ctx = await setup();
  try {
    const ep = await endpointFor(ctx, 'ex', 'ex.test');
    await sendEvent(ctx, 'ex.test', { amount: '10.00' }, 'ex-1');
    const seen: { headers: Record<string, string>; body: Buffer }[] = [];
    const w = new Worker({
      db: ctx.rt.db,
      clock: ctx.clock,
      random: () => 0.5,
      masterKey: ctx.masterKey,
      destinations: ctx.config.destinations,
      retry: ctx.config.retry,
      config: ctx.config.worker,
      transport: async (r) => {
        seen.push({ headers: r.headers, body: Buffer.from(r.body) });
        return { status: 200 };
      },
    });
    await w.tick();
    const { headers, body } = seen[0]!;
    const now = Number(headers['hookrelay-timestamp']);
    assert.equal(verify({ secrets: [ep.signing_secret], headers, body, now }).ok, true);
    assert.equal(verify({ secrets: [ep.signing_secret], headers, body: Buffer.from(body.toString().replace('10.00', '99.00')), now }).ok, false);
    assert.equal(verify({ secrets: [ep.signing_secret], headers, body, now: now + 301 }).reason, 'timestamp outside tolerance');
    assert.equal(verify({ secrets: ['whsec_' + Buffer.alloc(32, 5).toString('base64')], headers, body, now }).ok, false);
  } finally {
    await ctx.close();
  }
});
