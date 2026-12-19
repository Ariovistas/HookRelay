// Wires config -> database -> store -> API + worker. Used by the CLI, the demo and the tests.

import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './api/app.ts';
import { Sessions } from './auth/sessions.ts';
import type { Config } from './config.ts';
import { openDb, type Db } from './db.ts';
import { systemClock, type Clock, type Random } from './domain/clock.ts';
import { Metrics } from './obs/metrics.ts';
import { silentLogger, type LogFn } from './obs/logger.ts';
import { runRetention } from './retention.ts';
import { loadMasterKey } from './secrets.ts';
import { Store } from './store.ts';
import { createTransport, type Transport } from './worker/transport.ts';
import { Worker } from './worker/worker.ts';

export interface Runtime {
  db: Db;
  store: Store;
  sessions: Sessions;
  worker: Worker;
  metrics: Metrics;
  app: ReturnType<typeof createApp>;
  masterKey: Buffer;
  masterKeySource: string;
  listen(port?: number, host?: string): Promise<string>;
  /** Start the periodic retention job (serve and worker modes). */
  startRetention(): void;
  close(): Promise<void>;
}

export interface RuntimeOptions {
  clock?: Clock;
  random?: Random;
  db?: Db;
  masterKey?: Buffer;
  log?: LogFn;
  transport?: Transport;
  migrate?: boolean;
  webDir?: string;
}

export async function createRuntime(config: Config, opts: RuntimeOptions = {}): Promise<Runtime> {
  const clock = opts.clock ?? systemClock;
  const random = opts.random ?? Math.random;
  const log = opts.log ?? silentLogger;
  const db = opts.db ?? (await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir, migrate: opts.migrate }));
  const mk = opts.masterKey ? { key: opts.masterKey, source: 'provided' } : loadMasterKey(process.env, config.databaseUrl ? undefined : config.dataDir);
  const metrics = new Metrics();
  const store = new Store({ db, clock, masterKey: mk.key, destinations: config.destinations, retry: config.retry, limits: config.limits });
  store.onEvent = (o) => {
    if (o.kind === 'accepted') metrics.eventsAccepted.inc();
    else if (o.kind === 'rejected') metrics.eventsRejected.inc({ reason: o.reason });
  };
  const sessions = new Sessions(db, clock, config.session);
  const ca = config.extraCaFile ? fs.readFileSync(config.extraCaFile) : undefined;
  const worker = new Worker({
    db,
    clock,
    random,
    masterKey: mk.key,
    destinations: config.destinations,
    retry: config.retry,
    config: config.worker,
    log,
    metrics,
    transport: opts.transport ?? createTransport({ ca }),
  });
  const app = createApp({
    store,
    db,
    sessions,
    metrics,
    log,
    metricsToken: config.metricsToken,
    secureCookie: config.session.secureCookie,
    sessionTtlMs: config.session.ttlMs,
    heartbeatMs: config.worker.heartbeatMs,
    webDir: opts.webDir,
  });
  let server: Server | undefined;
  let retentionTimer: NodeJS.Timeout | undefined;
  return {
    db,
    store,
    sessions,
    worker,
    metrics,
    app,
    masterKey: mk.key,
    masterKeySource: mk.source,
    async listen(port = config.port, host = config.host) {
      server = app.listen(port, host);
      await new Promise<void>((resolve, reject) => {
        server!.once('listening', resolve);
        server!.once('error', reject);
      });
      const a = server.address() as AddressInfo;
      return `http://${host.includes(':') ? `[${host}]` : host}:${a.port}`;
    },
    startRetention() {
      if (config.retention.intervalMs <= 0 || retentionTimer) return;
      const run = () =>
        runRetention(db, clock, { batchSize: config.retention.batchSize, metrics })
          .then((r) => {
            if (r.payloadsPurged || r.eventsDeleted) log('retention pass', { ...r });
          })
          .catch((e: Error) => log('retention failed', { error: e.message }));
      retentionTimer = setInterval(run, config.retention.intervalMs);
      retentionTimer.unref();
    },
    async close() {
      if (retentionTimer) clearInterval(retentionTimer);
      await worker.stop();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((r) => server!.close(() => r()));
      }
      if (!opts.db) await db.close();
    },
  };
}
