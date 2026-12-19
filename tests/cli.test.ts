// The command-line entry point: each command is run as a real child process.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-cli-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A fixed TEST master key (32 bytes of 0x07), never used anywhere real.
const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: tmp, ...env },
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('version prints the package version', () => {
  const r = run(['version']);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version);
});

test('help lists every command', () => {
  const r = run(['help']);
  for (const c of ['serve', 'api | worker', 'bootstrap', 'demo', 'receiver', 'retention', 'backup', 'migrate', 'check-config']) assert.match(r.out, new RegExp(c.replace('|', '\\|')));
});

test('check-config reports the destination allow-list', () => {
  const r = run(['check-config'], { HOOKRELAY_ALLOWED_DESTINATIONS: 'hooks.example.test,api.example.test' });
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(j.destinations.sort(), ['api.example.test', 'hooks.example.test']);
});

test('production mode refuses to start without the settings it needs', () => {
  const r = run(['check-config'], { NODE_ENV: 'production' });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /HOOKRELAY_MASTER_KEY|DATABASE_URL|ALLOWED_DESTINATIONS/);
});

test('migrate, bootstrap, backup, verify and restore work end to end on a data directory', () => {
  const data = path.join(tmp, 'data');
  const env = { HOOKRELAY_DATA_DIR: data, HOOKRELAY_MASTER_KEY: TEST_MASTER_KEY };
  assert.equal(run(['migrate'], env).code, 0);
  const b = run(['bootstrap', '--name', 'CLI tenant', '--admin-email', 'admin@example.test'], env);
  assert.equal(b.code, 0, b.err);
  const boot = JSON.parse(b.out);
  assert.match(boot.api_key, /^hr_/);
  assert.match(boot.tenant_id, /^ten_/);
  assert.ok(boot.admin_password.length >= 16);

  const out = path.join(tmp, 'backup');
  const bk = run(['backup', '--out', out], env);
  assert.equal(bk.code, 0, bk.err);
  assert.equal(JSON.parse(bk.out).tables.tenants.rows, 1);

  const v = run(['verify-backup', '--dir', out], env);
  assert.equal(v.code, 0, v.out);
  assert.equal(JSON.parse(v.out).key_checked, true);
  const wrong = run(['verify-backup', '--dir', out], { HOOKRELAY_MASTER_KEY: Buffer.alloc(32, 9).toString('base64') });
  assert.equal(wrong.code, 1);

  const restoreInto = { HOOKRELAY_DATA_DIR: path.join(tmp, 'data2'), HOOKRELAY_MASTER_KEY: TEST_MASTER_KEY };
  const rs = run(['restore', '--dir', out], restoreInto);
  assert.equal(rs.code, 0, rs.err);
  assert.equal(JSON.parse(rs.out).restored.tenants, 1);
  const again = run(['restore', '--dir', out], restoreInto);
  assert.notEqual(again.code, 0);
  assert.match(again.err, /not empty/);
});

test('api and worker alone ask for a shared PostgreSQL', () => {
  const r = run(['worker']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /DATABASE_URL/);
});

test('receiver refuses a malformed route spec', () => {
  const r = run(['receiver', '--route', 'orders=missing-secret']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /bad --route/);
});
