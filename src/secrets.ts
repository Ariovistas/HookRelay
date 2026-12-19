// API tokens are stored only as SHA-256 hashes. Endpoint signing secrets are stored
// encrypted with AES-256-GCM under a master key that lives outside the database.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function newApiToken(): string {
  return 'hr_' + randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function encryptSecret(masterKey: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', masterKey, iv);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decryptSecret(masterKey: Buffer, sealed: string): string {
  if (!sealed.startsWith('v1:')) throw new Error('unknown secret envelope');
  const raw = Buffer.from(sealed.slice(3), 'base64');
  const d = createDecipheriv('aes-256-gcm', masterKey, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

/**
 * Master key source, in order: HOOKRELAY_MASTER_KEY (base64, 32 bytes); HOOKRELAY_MASTER_KEY_FILE
 * (a file holding the same, e.g. a Docker or Kubernetes secret mount); a master.key file
 * created with mode 0600 inside the data directory; otherwise a throwaway in-memory key
 * (fine for the in-memory demo, where the data disappears too).
 */
export function loadMasterKey(env: NodeJS.ProcessEnv, dataDir?: string): { key: Buffer; source: string } {
  if (env.HOOKRELAY_MASTER_KEY) {
    const key = Buffer.from(env.HOOKRELAY_MASTER_KEY, 'base64');
    if (key.length !== 32) throw new Error('HOOKRELAY_MASTER_KEY must be 32 bytes, base64-encoded');
    return { key, source: 'HOOKRELAY_MASTER_KEY' };
  }
  if (env.HOOKRELAY_MASTER_KEY_FILE) {
    const key = Buffer.from(readFileSync(env.HOOKRELAY_MASTER_KEY_FILE, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error('HOOKRELAY_MASTER_KEY_FILE must hold 32 bytes, base64-encoded');
    return { key, source: env.HOOKRELAY_MASTER_KEY_FILE };
  }
  if (dataDir) {
    const file = path.join(dataDir, 'master.key');
    if (existsSync(file)) {
      const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
      if (key.length !== 32) throw new Error(`${file} is not a valid 32-byte key`);
      return { key, source: file };
    }
    mkdirSync(dataDir, { recursive: true });
    const key = randomBytes(32);
    writeFileSync(file, key.toString('base64') + '\n', { mode: 0o600 });
    return { key, source: `${file} (created)` };
  }
  return { key: randomBytes(32), source: 'ephemeral (in-memory database)' };
}
