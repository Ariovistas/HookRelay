// Logical backup and restore (capability C013). Works the same for embedded PGlite and PostgreSQL.
//
// A backup is a directory with one JSON-lines file per table plus manifest.json, which records the
// schema version, row counts, a SHA-256 of every file and a key check value. Secrets stay encrypted
// exactly as they are in the database: a backup is useless without the master key, and restoring
// with the wrong master key is refused before any row is written.
// Ephemeral tables (sessions, login failures, worker heartbeats) are not included.

import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import { decryptSecret } from './secrets.ts';
import { VERSION } from './version.ts';

export const BACKUP_TABLES = [
  'tenants',
  'credentials',
  'users',
  'endpoints',
  'endpoint_versions',
  'signing_keys',
  'subscriptions',
  'events',
  'deliveries',
  'attempts',
  'audit',
] as const;

export interface Manifest {
  format: 'hookrelay-backup/1';
  app_version: string;
  schema_version: number;
  created_at: string;
  key_check: string;
  tables: Record<string, { rows: number; sha256: string }>;
}

/** Identifies the master key without revealing it (HMAC of a fixed label). */
export function keyCheck(masterKey: Buffer): string {
  return createHmac('sha256', masterKey).update('hookrelay-backup-key-check').digest('hex').slice(0, 16);
}

function encode(v: unknown): unknown {
  if (v instanceof Uint8Array) return { $b64: Buffer.from(v).toString('base64') };
  if (v instanceof Date) return v.toISOString();
  return v;
}
function decode(v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.$b64 === 'string' && Object.keys(o).length === 1) return Buffer.from(o.$b64, 'base64');
    return JSON.stringify(o); // jsonb column
  }
  return v;
}

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

export async function createBackup(db: Db, masterKey: Buffer, dir: string, now = new Date()): Promise<Manifest> {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`backup directory ${dir} is not empty`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const [{ v } = { v: 0 }] = await db.query<{ v: number }>('SELECT max(version)::int AS v FROM schema_migrations');
  const manifest: Manifest = {
    format: 'hookrelay-backup/1',
    app_version: VERSION,
    schema_version: v,
    created_at: now.toISOString(),
    key_check: keyCheck(masterKey),
    tables: {},
  };
  // One consistent snapshot: everything is read inside a single transaction.
  await db.tx(async (q) => {
    if (db.kind === 'postgres') await q.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    for (const t of BACKUP_TABLES) {
      const rows = await q.query<Record<string, unknown>>(`SELECT * FROM ${t}`);
      const text = rows.map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, val]) => [k, encode(val)])))).join('\n');
      const body = text ? text + '\n' : '';
      fs.writeFileSync(path.join(dir, `${t}.jsonl`), body, { mode: 0o600 });
      manifest.tables[t] = { rows: rows.length, sha256: sha(body) };
    }
  });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}

export interface VerifyReport {
  ok: boolean;
  problems: string[];
  manifest?: Manifest;
}

/** Check file hashes, row counts and (optionally) that a master key matches and decrypts a secret. */
export function verifyBackup(dir: string, masterKey?: Buffer): VerifyReport {
  const problems: string[] = [];
  let manifest: Manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  } catch {
    return { ok: false, problems: ['manifest.json is missing or unreadable'] };
  }
  if (manifest.format !== 'hookrelay-backup/1') problems.push(`unknown format ${String(manifest.format)}`);
  for (const t of BACKUP_TABLES) {
    const m = manifest.tables[t];
    const f = path.join(dir, `${t}.jsonl`);
    if (!m || !fs.existsSync(f)) {
      problems.push(`${t}: missing`);
      continue;
    }
    const body = fs.readFileSync(f);
    if (sha(body) !== m.sha256) problems.push(`${t}: checksum mismatch`);
    const lines = body.toString('utf8').split('\n').filter(Boolean).length;
    if (lines !== m.rows) problems.push(`${t}: expected ${m.rows} rows, found ${lines}`);
  }
  if (masterKey) {
    if (keyCheck(masterKey) !== manifest.key_check) problems.push('master key does not match this backup');
    else {
      const first = fs.readFileSync(path.join(dir, 'signing_keys.jsonl'), 'utf8').split('\n').find(Boolean);
      if (first) {
        try {
          decryptSecret(masterKey, (JSON.parse(first) as { secret_ciphertext: string }).secret_ciphertext);
        } catch {
          problems.push('master key failed to decrypt a signing key');
        }
      }
    }
  }
  return { ok: problems.length === 0, problems, manifest };
}

/** Restore into an EMPTY, migrated database. Refuses on any verification problem or a non-empty target. */
export async function restoreBackup(db: Db, masterKey: Buffer, dir: string): Promise<Record<string, number>> {
  const report = verifyBackup(dir, masterKey);
  if (!report.ok) throw new Error(`backup failed verification: ${report.problems.join('; ')}`);
  const [{ v } = { v: 0 }] = await db.query<{ v: number }>('SELECT max(version)::int AS v FROM schema_migrations');
  if (v !== report.manifest!.schema_version) throw new Error(`schema version ${v} does not match backup schema ${report.manifest!.schema_version}`);
  const [{ n } = { n: 0 }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM tenants');
  if (n > 0) throw new Error('target database is not empty; restore only into a fresh database');
  const counts: Record<string, number> = {};
  await db.tx(async (q) => {
    for (const t of BACKUP_TABLES) {
      const lines = fs.readFileSync(path.join(dir, `${t}.jsonl`), 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        const row = JSON.parse(line) as Record<string, unknown>;
        const cols = Object.keys(row);
        await q.query(
          `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          cols.map((c) => decode(row[c])),
        );
      }
      counts[t] = lines.length;
    }
  });
  return counts;
}
