// Runs only when HOOKRELAY_TEST_DATABASE_URL points at a disposable PostgreSQL database.
// Proves the external-PostgreSQL path: two workers with separate connection pools share the
// queue through FOR UPDATE SKIP LOCKED without double-claiming.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { configFromEnv } from '../src/config.ts';
import { openPostgres, migrate } from '../src/db.ts';
import { systemClock } from '../src/domain/clock.ts';
import { DemoReceiver } from '../src/receiver/receiver.ts';
import { Store } from '../src/store.ts';
import { Worker } from '../src/worker/worker.ts';

const url = process.env.HOOKRELAY_TEST_DATABASE_URL;

test('two workers on real PostgreSQL drain one queue without double claims', { skip: !url && 'set HOOKRELAY_TEST_DATABASE_URL to run' }, async () => {
  const db = await openPostgres(url!);
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  const receiver = new DemoReceiver();
  const rUrl = await receiver.listen();
  const base = configFromEnv({});
  const destinations = { allowed: new Set([new URL(rUrl).host]), allowInsecureLoopback: true, demo: new Set<string>() };
  const masterKey = randomBytes(32);
  const store = new Store({ db, clock: systemClock, masterKey, destinations, retry: base.retry, limits: base.limits });
  const boot = await store.bootstrap('pg');
  const p = { tenantId: boot.tenantId, credentialId: boot.credentialId, kind: 'key' as const, scopes: [] as never[] };
  for (const name of ['a', 'b', 'c']) {
    const ep = await store.createEndpoint(p, { name, url: `${rUrl}/hooks/${name}` });
    receiver.addRoute(name, ep.key_id!, ep.signing_secret);
    await store.createSubscription(p, { endpoint_id: ep.id, event_type: 'pg.test' });
  }
  for (let i = 0; i < 40; i++) await store.ingestEvent(p, `k${i}`, Buffer.from(JSON.stringify({ type: 'pg.test', data: { i } })), 'pg.test');

  const db2 = await openPostgres(url!);
  const mk = (d: typeof db) => new Worker({ db: d, clock: systemClock, random: Math.random, masterKey, destinations, retry: base.retry, config: { ...base.worker, perDestination: 4 } });
  const w1 = mk(db);
  const w2 = mk(db2);
  for (let round = 0; round < 100; round++) {
    await Promise.all([w1.tick(), w2.tick()]);
    const n = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status <> 'SUCCEEDED'`);
    if (n[0]!.n === 0) break;
  }
  const attempts = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM attempts');
  assert.equal(attempts[0]!.n, 120); // exactly one attempt per delivery: no double claim
  assert.equal(receiver.sideEffects.length, 120);
  assert.equal(Object.values(receiver.stats).reduce((s, x) => s + x.duplicates, 0), 0);
  assert.ok((w1.totals.SUCCEEDED ?? 0) > 0 && (w2.totals.SUCCEEDED ?? 0) > 0, 'both workers did work');
  await receiver.close();
  await db.close();
  await db2.close();
});

async function freshPg() {
  const db = await openPostgres(url!);
  await db.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(db);
  return db;
}

test('the global concurrency cap is exact across separate connection pools', { skip: !url && 'set HOOKRELAY_TEST_DATABASE_URL to run' }, async () => {
  const db = await freshPg();
  const base = configFromEnv({});
  const destinations = { allowed: new Set(['127.0.0.1:9']), allowInsecureLoopback: true, demo: new Set<string>() };
  const masterKey = randomBytes(32);
  const store = new Store({ db, clock: systemClock, masterKey, destinations, retry: base.retry, limits: base.limits });
  const boot = await store.bootstrap('pg-cap');
  const p = { tenantId: boot.tenantId, credentialId: boot.credentialId, kind: 'key' as const, scopes: [] as never[] };
  for (const name of ['a', 'b', 'c', 'd', 'e']) {
    const ep = await store.createEndpoint(p, { name, url: `http://127.0.0.1:9/hooks/${name}` });
    await store.createSubscription(p, { endpoint_id: ep.id, event_type: 'cap.test' });
  }
  for (let i = 0; i < 10; i++) await store.ingestEvent(p, `c${i}`, Buffer.from(JSON.stringify({ type: 'cap.test', data: { i } })), 'cap.test');
  const pools = [db, await openPostgres(url!), await openPostgres(url!), await openPostgres(url!)];
  const workers = pools.map(
    (d) => new Worker({ db: d, clock: systemClock, random: Math.random, masterKey, destinations, retry: base.retry, config: { ...base.worker, globalConcurrency: 9, perDestination: 10, batchSize: 32 } }),
  );
  const claims = (await Promise.all(workers.map((w) => w.claim()))).flat();
  assert.equal(claims.length, 9);
  const [{ n }] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status = 'LEASED'`)) as [{ n: number }];
  assert.equal(n, 9);
  for (const d of pools.slice(1)) await d.close();
  await db.close();
});

test('a backup taken from PostgreSQL restores into the embedded database', { skip: !url && 'set HOOKRELAY_TEST_DATABASE_URL to run' }, async () => {
  const { createBackup, restoreBackup } = await import('../src/backup.ts');
  const { openPglite } = await import('../src/db.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const db = await freshPg();
  const base = configFromEnv({});
  const destinations = { allowed: new Set(['127.0.0.1:9']), allowInsecureLoopback: true, demo: new Set<string>() };
  const masterKey = randomBytes(32);
  const store = new Store({ db, clock: systemClock, masterKey, destinations, retry: base.retry, limits: base.limits });
  const boot = await store.bootstrap('pg-backup');
  const p = { tenantId: boot.tenantId, credentialId: boot.credentialId, kind: 'key' as const, scopes: [] as never[] };
  const ep = await store.createEndpoint(p, { name: 'x', url: 'http://127.0.0.1:9/hooks/x' });
  await store.createSubscription(p, { endpoint_id: ep.id, event_type: 'bk.test' });
  for (let i = 0; i < 5; i++) await store.ingestEvent(p, `b${i}`, Buffer.from(JSON.stringify({ type: 'bk.test', data: { i } })), 'bk.test');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hr-pgbk-')), 'b');
  await createBackup(db, masterKey, dir);
  const lite = await openPglite();
  await migrate(lite);
  const counts = await restoreBackup(lite, masterKey, dir);
  assert.equal(counts.events, 5);
  const rows = await lite.query<{ body: string }>(`SELECT convert_from(payload, 'UTF8') AS body FROM events ORDER BY created_at LIMIT 1`);
  assert.match(rows[0]!.body, /"bk.test"/);
  await lite.close();
  await db.close();
});
