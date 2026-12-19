// Backup, verify and restore (C013): consistent snapshot, checksums, key check, refusal cases.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setup, endpointFor, sendEvent, type Ctx } from './helpers.ts';
import { createBackup, verifyBackup, restoreBackup, keyCheck, BACKUP_TABLES } from '../src/backup.ts';
import { openPglite, migrate } from '../src/db.ts';
import { decryptSecret } from '../src/secrets.ts';

let ctx: Ctx;
let tmp: string;
beforeEach(async () => {
  ctx = await setup();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-backup-'));
  await endpointFor(ctx, 'bk', 'bk.test');
  for (let i = 0; i < 3; i++) await sendEvent(ctx, 'bk.test', { i }, `bk-${i}`);
  await ctx.rt.worker.tick();
  await ctx.rt.worker.tick();
});
afterEach(async () => {
  await ctx.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dir = () => path.join(tmp, 'b');

test('a backup writes one file per table plus a manifest with counts and hashes', async () => {
  const m = await createBackup(ctx.rt.db, ctx.masterKey, dir());
  assert.equal(m.format, 'hookrelay-backup/1');
  assert.equal(m.schema_version, 2);
  assert.equal(m.key_check, keyCheck(ctx.masterKey));
  for (const t of BACKUP_TABLES) assert.ok(fs.existsSync(path.join(dir(), `${t}.jsonl`)), t);
  assert.equal(m.tables.events!.rows, 3);
  assert.equal(m.tables.deliveries!.rows, 3);
  assert.equal(m.tables.signing_keys!.rows, 1);
  assert.equal(fs.statSync(path.join(dir(), 'manifest.json')).mode & 0o777, 0o600);
});

test('sessions, login failures and heartbeats are not backed up', async () => {
  const m = await createBackup(ctx.rt.db, ctx.masterKey, dir());
  for (const t of ['sessions', 'login_failures', 'worker_heartbeats']) assert.equal(m.tables[t], undefined);
});

test('secrets in the backup stay encrypted', async () => {
  await createBackup(ctx.rt.db, ctx.masterKey, dir());
  const text = fs.readFileSync(path.join(dir(), 'signing_keys.jsonl'), 'utf8');
  assert.doesNotMatch(text, /whsec_/);
  const row = JSON.parse(text.split('\n')[0]!);
  assert.match(decryptSecret(ctx.masterKey, row.secret_ciphertext), /^whsec_/);
});

test('backing up into a non-empty directory is refused', async () => {
  fs.mkdirSync(dir());
  fs.writeFileSync(path.join(dir(), 'x'), 'x');
  await assert.rejects(createBackup(ctx.rt.db, ctx.masterKey, dir()), /not empty/);
});

test('verify passes with the right key and reports problems otherwise', async () => {
  await createBackup(ctx.rt.db, ctx.masterKey, dir());
  assert.deepEqual(verifyBackup(dir(), ctx.masterKey).problems, []);
  assert.equal(verifyBackup(dir()).ok, true); // without a key only integrity is checked
  const wrong = verifyBackup(dir(), randomBytes(32));
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems.join(), /master key does not match/);
});

test('verify catches a tampered file, a dropped row and a missing table', async () => {
  await createBackup(ctx.rt.db, ctx.masterKey, dir());
  const ev = path.join(dir(), 'events.jsonl');
  const original = fs.readFileSync(ev, 'utf8');
  const tampered = original.replace('"event_type":"bk.test"', '"event_type":"bk.evil"');
  assert.notEqual(tampered, original);
  fs.writeFileSync(ev, tampered);
  fs.writeFileSync(path.join(dir(), 'audit.jsonl'), fs.readFileSync(path.join(dir(), 'audit.jsonl'), 'utf8').split('\n').slice(1).join('\n'));
  fs.rmSync(path.join(dir(), 'attempts.jsonl'));
  const r = verifyBackup(dir());
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.startsWith('events: checksum')));
  assert.ok(r.problems.some((p) => p.startsWith('audit:')));
  assert.ok(r.problems.includes('attempts: missing'));
});

test('verify without a manifest fails cleanly', () => {
  fs.mkdirSync(dir());
  assert.deepEqual(verifyBackup(dir()).problems, ['manifest.json is missing or unreadable']);
});

test('restore into a fresh database brings everything back, and the API still works', async () => {
  await createBackup(ctx.rt.db, ctx.masterKey, dir());
  const fresh = await openPglite();
  await migrate(fresh);
  const counts = await restoreBackup(fresh, ctx.masterKey, dir());
  assert.equal(counts.events, 3);
  assert.equal(counts.deliveries, 3);
  const [{ n } = { n: -1 }] = await fresh.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'SUCCEEDED'`);
  assert.equal(n, 3);
  const [k] = await fresh.query<{ secret_ciphertext: string }>('SELECT secret_ciphertext FROM signing_keys');
  assert.match(decryptSecret(ctx.masterKey, k!.secret_ciphertext), /^whsec_/);
  const [ev] = await fresh.query<{ payload: unknown }>('SELECT payload FROM events LIMIT 1');
  assert.ok(ev!.payload);
  await fresh.close();
});

test('restore is refused with the wrong key or into a non-empty database', async () => {
  await createBackup(ctx.rt.db, ctx.masterKey, dir());
  const fresh = await openPglite();
  await migrate(fresh);
  await assert.rejects(restoreBackup(fresh, randomBytes(32), dir()), /master key does not match/);
  const [{ n } = { n: -1 }] = await fresh.query<{ n: number }>('SELECT count(*)::int AS n FROM tenants');
  assert.equal(n, 0); // nothing written
  await assert.rejects(restoreBackup(ctx.rt.db, ctx.masterKey, dir()), /not empty/);
  await fresh.close();
});
