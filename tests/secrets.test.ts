// Tokens, sealed secrets, master key loading, operator passwords.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret, hashToken, loadMasterKey, newApiToken, sha256Hex } from '../src/secrets.ts';
import { generatePassword, hashPassword, MIN_PASSWORD_LENGTH, passwordProblem, verifyPassword } from '../src/auth/passwords.ts';
import { newId } from '../src/domain/ids.ts';

test('API tokens are hr_ + 43 url-safe characters and unique', () => {
  const s = new Set(Array.from({ length: 100 }, newApiToken));
  assert.equal(s.size, 100);
  for (const t of s) assert.match(t, /^hr_[A-Za-z0-9_-]{43}$/);
});

test('token hashes are stable hex SHA-256 and differ per token', () => {
  assert.equal(hashToken('hr_test'), hashToken('hr_test'));
  assert.notEqual(hashToken('hr_test'), hashToken('hr_tesT'));
  assert.match(hashToken('x'), /^[0-9a-f]{64}$/);
  assert.equal(sha256Hex(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('sealed secrets round-trip and use a fresh nonce each time', () => {
  const k = randomBytes(32);
  const a = encryptSecret(k, 'whsec_example');
  const b = encryptSecret(k, 'whsec_example');
  assert.notEqual(a, b);
  assert.ok(a.startsWith('v1:'));
  assert.ok(!a.includes('whsec_example'));
  assert.equal(decryptSecret(k, a), 'whsec_example');
});

test('a wrong master key or a tampered envelope fails loudly', () => {
  const k = randomBytes(32);
  const sealed = encryptSecret(k, 'value');
  assert.throws(() => decryptSecret(randomBytes(32), sealed));
  const raw = Buffer.from(sealed.slice(3), 'base64');
  raw[raw.length - 1]! ^= 1;
  assert.throws(() => decryptSecret(k, 'v1:' + raw.toString('base64')));
  assert.throws(() => decryptSecret(k, 'v2:abc'), /unknown secret envelope/);
});

test('master key from the environment must be 32 bytes', () => {
  const key = randomBytes(32).toString('base64');
  assert.equal(loadMasterKey({ HOOKRELAY_MASTER_KEY: key }).source, 'HOOKRELAY_MASTER_KEY');
  assert.throws(() => loadMasterKey({ HOOKRELAY_MASTER_KEY: randomBytes(16).toString('base64') }), /32 bytes/);
});

test('master key file (secret mount) is read and validated', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hr-key-'));
  const f = path.join(dir, 'key');
  const key = randomBytes(32);
  writeFileSync(f, key.toString('base64') + '\n');
  const r = loadMasterKey({ HOOKRELAY_MASTER_KEY_FILE: f });
  assert.ok(r.key.equals(key));
  writeFileSync(f, 'short');
  assert.throws(() => loadMasterKey({ HOOKRELAY_MASTER_KEY_FILE: f }), /32 bytes/);
});

test('a data directory gets a 0600 master.key that is reused', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hr-data-'));
  const first = loadMasterKey({}, dir);
  assert.match(first.source, /created/);
  if (process.platform !== 'win32') assert.equal(statSync(path.join(dir, 'master.key')).mode & 0o777, 0o600);
  const second = loadMasterKey({}, dir);
  assert.ok(first.key.equals(second.key));
  assert.equal(readFileSync(path.join(dir, 'master.key'), 'utf8').trim(), first.key.toString('base64'));
});

test('without any source the key is ephemeral', () => {
  const r = loadMasterKey({});
  assert.equal(r.key.length, 32);
  assert.match(r.source, /ephemeral/);
});

test('ids carry their prefix and enough randomness', () => {
  const ids = new Set(Array.from({ length: 1000 }, () => newId('dlv')));
  assert.equal(ids.size, 1000);
  for (const id of ids) assert.match(id, /^dlv_[A-Za-z0-9_-]+$/);
});

test('password rules', () => {
  assert.match(passwordProblem('short')!, new RegExp(`${MIN_PASSWORD_LENGTH}`));
  assert.match(passwordProblem('a'.repeat(20))!, /repeat/);
  assert.match(passwordProblem('x'.repeat(300))!, /at most/);
  assert.equal(passwordProblem('correct horse battery'), null);
});

test('scrypt hashes verify, carry their parameters and salt, and reject wrong passwords', async () => {
  const h = await hashPassword('demo-password-not-secret');
  assert.match(h, /^scrypt\$16384\$8\$1\$/);
  assert.notEqual(h, await hashPassword('demo-password-not-secret'));
  assert.equal(await verifyPassword('demo-password-not-secret', h), true);
  assert.equal(await verifyPassword('demo-password-not-secreT', h), false);
  assert.equal(await verifyPassword('x', 'md5$abc'), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('generated bootstrap passwords pass the rules', () => {
  for (let i = 0; i < 20; i++) assert.equal(passwordProblem(generatePassword()), null);
});
