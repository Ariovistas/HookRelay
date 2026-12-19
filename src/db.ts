// Storage adapter. It is real PostgreSQL either way:
//  - default: PGlite (PostgreSQL compiled to WASM, embedded in-process, no install needed)
//  - DATABASE_URL: an external PostgreSQL server through node-postgres (needed to run the
//    API and the worker as separate processes, or more than one worker)

import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  /** Run fn in one transaction (BEGIN ... COMMIT, ROLLBACK on throw). */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export async function openPglite(dataDir?: string): Promise<Db> {
  const db = await PGlite.create(dataDir ? { dataDir } : {});
  return {
    kind: 'pglite',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await db.query<T>(sql, params)).rows;
    },
    tx(fn) {
      return db.transaction((t) =>
        fn({
          async query<T>(sql: string, params: unknown[] = []) {
            return (await t.query<T>(sql, params)).rows;
          },
        }),
      );
    },
    async exec(sql) {
      await db.exec(sql);
    },
    close: () => db.close(),
  };
}

export async function openPostgres(url: string): Promise<Db> {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  await pool.query('select 1');
  return {
    kind: 'postgres',
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({
          async query<T>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as T[];
          },
        });
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async exec(sql) {
      await pool.query(sql);
    },
    close: () => pool.end(),
  };
}

const migrationsDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'migrations');

/** Schema version this build expects (highest migration file). Readiness fails on a mismatch. */
export const EXPECTED_SCHEMA_VERSION = 2;

/** Apply forward-only SQL migrations that have not run yet. */
export async function migrate(db: Db): Promise<number[]> {
  await db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const done = new Set((await db.query<{ version: number }>('SELECT version FROM schema_migrations')).map((r) => r.version));
  const applied: number[] = [];
  const files = readdirSync(migrationsDir).filter((f) => /^\d+_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    const version = Number(f.split('_')[0]);
    if (done.has(version)) continue;
    await db.exec(`BEGIN; ${readFileSync(path.join(migrationsDir, f), 'utf8')}; COMMIT;`);
    applied.push(version);
  }
  return applied;
}

export async function openDb(opts: { databaseUrl?: string; dataDir?: string; migrate?: boolean } = {}): Promise<Db> {
  const db = opts.databaseUrl ? await openPostgres(opts.databaseUrl) : await openPglite(opts.dataDir);
  // In multi-process deployments a one-shot `hookrelay migrate` runs first and the API/worker skip it.
  if (opts.migrate !== false) await migrate(db);
  return db;
}
