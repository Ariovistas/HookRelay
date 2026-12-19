// hookrelay <command>
//   serve [--demo]                 API + dashboard + worker in one process (PGlite by default)
//   api | worker                   run them separately (needs DATABASE_URL: a shared PostgreSQL)
//   bootstrap --name <tenant> [--admin-email <e>]   create a tenant, print its admin key once;
//                                  with --admin-email also a dashboard admin (password from
//                                  HOOKRELAY_BOOTSTRAP_PASSWORD or generated and printed once)
//   demo                           scripted end-to-end demo, exits 0 when every check passes
//   receiver --port <p> --route name=keyId:whsec_...   standalone demo receiver
//   retention                      run one retention pass now
//   backup --out <dir> | verify-backup --dir <dir> | restore --dir <dir>
//   migrate                        apply database migrations
//   check-config                   validate the environment and print warnings

import { generatePassword } from './auth/passwords.ts';
import { createBackup, restoreBackup, verifyBackup } from './backup.ts';
import { configFromEnv, ConfigError, validateConfig } from './config.ts';
import { openDb } from './db.ts';
import { runDemo, setupDemo, DEMO_ADMIN, DEMO_PASSWORD } from './demo.ts';
import { systemClock } from './domain/clock.ts';
import { createLogger } from './obs/logger.ts';
import { DemoReceiver } from './receiver/receiver.ts';
import { runRetention } from './retention.ts';
import { createRuntime } from './runtime.ts';
import { loadMasterKey } from './secrets.ts';
import { VERSION } from './version.ts';

function arg(name: string, args: string[]): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}
const all = (name: string, args: string[]) => args.flatMap((a, i) => (a === `--${name}` && args[i + 1] ? [args[i + 1]!] : []));

// Long-running commands log JSON lines to stdout. One-shot commands print their result as JSON on
// stdout, so their log lines (config warnings) go to stderr and the output stays machine-readable.
const ONE_SHOT = ['bootstrap', 'migrate', 'check-config', 'retention', 'backup', 'verify-backup', 'restore', 'version', 'help'];
const log = ONE_SHOT.includes(process.argv[2] ?? 'help') ? createLogger({ write: (l) => process.stderr.write(l + '\n') }) : createLogger();

function onSignal(fn: () => Promise<void>) {
  const stop = () => void fn().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const HELP = `hookrelay ${VERSION}
  serve [--demo]            API + dashboard + worker in one process
  api | worker              split processes (needs DATABASE_URL)
  bootstrap --name <n> [--admin-email <e>]
  demo                      scripted end-to-end demo
  receiver --port <p> --route name=keyId:whsec_...
  retention                 run one retention pass
  backup --out <dir> | verify-backup --dir <dir> | restore --dir <dir>
  migrate | check-config`;

async function main(argv: string[]) {
  const [cmd = 'help', ...args] = argv;
  const config = configFromEnv();
  const needsConfig = ['serve', 'api', 'worker', 'bootstrap', 'retention', 'backup', 'restore', 'check-config'];
  if (needsConfig.includes(cmd) && !args.includes('--demo')) {
    for (const w of validateConfig(config)) log('config warning', { warning: w });
  }
  const skipMigrate = process.env.HOOKRELAY_SKIP_MIGRATE === '1';

  switch (cmd) {
    case 'demo': {
      const r = await runDemo();
      process.exit(r.ok ? 0 : 1);
      return;
    }
    case 'serve': {
      if (args.includes('--demo')) {
        const env = await setupDemo({ apiPort: config.port, host: config.host, receiverPort: Number(arg('receiver-port', args) ?? 4100) });
        // A few clearly-labelled demo events so the dashboard has something to show.
        const seed = [
          ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ type: 'order.created', data: { demo: true, order_id: `ord_demo_${i}`, total_cents: 1000 * i } })),
          { type: 'invoice.paid', data: { demo: true, invoice_id: 'inv_demo_1', amount_cents: 9900 } },
          { type: 'invoice.paid', data: { demo: true, invoice_id: 'inv_demo_2', amount_cents: 4900 } },
        ];
        for (const [i, ev] of seed.entries()) {
          await fetch(`${env.apiUrl}/api/v1/events`, {
            method: 'POST',
            headers: { authorization: `Bearer ${env.adminKey}`, 'content-type': 'application/json', 'idempotency-key': `demo-seed-${i}` },
            body: JSON.stringify(ev),
          });
        }
        console.log(`\nHookRelay demo is running (in-memory database, data is lost on exit)
  Dashboard  ${env.apiUrl}/   sign in as ${DEMO_ADMIN} / ${DEMO_PASSWORD}  (demo-only account)
  API key    ${env.adminKey}
  Receiver   ${env.receiver.url}  (routes: orders, billing, legacy, audit-log)

Try it:
  curl -s -X POST ${env.apiUrl}/api/v1/events \\
    -H "Authorization: Bearer ${env.adminKey}" -H "Content-Type: application/json" \\
    -H "Idempotency-Key: try-1" -d '{"type":"order.created","data":{"order_id":"ord_1"}}'
  # the "legacy" receiver answers 410, so its invoice.paid deliveries fail. Make it healthy,
  # then open Deliveries, pick a failed one and press Replay in the dashboard:
  curl -s -X POST ${env.receiver.url}/_control/legacy -d '{"kind":"ok"}'

Press Ctrl+C to stop.`);
        onSignal(async () => {
          await env.runtime.close();
          await env.receiver.close();
        });
        return;
      }
      const rt = await createRuntime(config, { log, migrate: !skipMigrate });
      const url = await rt.listen();
      rt.worker.start();
      rt.startRetention();
      log('hookrelay serving', { url, version: VERSION, db: rt.db.kind, master_key: rt.masterKeySource, destinations: [...config.destinations.allowed] });
      onSignal(() => rt.close());
      return;
    }
    case 'api':
    case 'worker': {
      if (!config.databaseUrl) throw new Error(`"${cmd}" alone needs DATABASE_URL (a shared PostgreSQL). Use "serve" for the single-process mode.`);
      const rt = await createRuntime(config, { log, migrate: !skipMigrate });
      if (cmd === 'api') {
        log('hookrelay api', { url: await rt.listen(), version: VERSION });
      } else {
        rt.worker.start();
        rt.startRetention();
        log('hookrelay worker started', { worker: rt.worker.workerId, version: VERSION });
      }
      onSignal(() => rt.close());
      return;
    }
    case 'bootstrap': {
      const name = arg('name', args);
      if (!name) throw new Error('usage: hookrelay bootstrap --name <tenant name> [--admin-email <email>]');
      if (!config.databaseUrl && !config.dataDir) throw new Error('set DATABASE_URL or HOOKRELAY_DATA_DIR so the tenant is saved somewhere');
      const rt = await createRuntime(config);
      const b = await rt.store.bootstrap(name);
      const out: Record<string, unknown> = { tenant_id: b.tenantId, credential_id: b.credentialId, api_key: b.token };
      const email = arg('admin-email', args);
      if (email) {
        const password = process.env.HOOKRELAY_BOOTSTRAP_PASSWORD || generatePassword();
        await rt.sessions.createUser(b.tenantId, email, password, 'admin');
        out.admin_email = email;
        if (!process.env.HOOKRELAY_BOOTSTRAP_PASSWORD) out.admin_password = password;
      }
      out.note = 'shown once; store it now';
      console.log(JSON.stringify(out, null, 2));
      await rt.close();
      return;
    }
    case 'migrate': {
      const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
      console.log('migrations applied');
      await db.close();
      return;
    }
    case 'check-config': {
      console.log(JSON.stringify({ ok: true, production: config.production, destinations: [...config.destinations.allowed], demo_destinations: [...config.destinations.demo] }, null, 2));
      return;
    }
    case 'retention': {
      const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
      console.log(JSON.stringify(await runRetention(db, systemClock, { batchSize: config.retention.batchSize })));
      await db.close();
      return;
    }
    case 'backup': {
      const out = arg('out', args);
      if (!out) throw new Error('usage: hookrelay backup --out <empty directory>');
      const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
      const mk = loadMasterKey(process.env, config.databaseUrl ? undefined : config.dataDir);
      const m = await createBackup(db, mk.key, out);
      console.log(JSON.stringify({ dir: out, tables: m.tables }, null, 2));
      await db.close();
      return;
    }
    case 'verify-backup': {
      const dir = arg('dir', args);
      if (!dir) throw new Error('usage: hookrelay verify-backup --dir <backup directory>');
      const withKey = process.env.HOOKRELAY_MASTER_KEY || process.env.HOOKRELAY_MASTER_KEY_FILE ? loadMasterKey(process.env).key : undefined;
      const r = verifyBackup(dir, withKey);
      console.log(JSON.stringify({ ok: r.ok, problems: r.problems, key_checked: !!withKey }, null, 2));
      process.exit(r.ok ? 0 : 1);
      return;
    }
    case 'restore': {
      const dir = arg('dir', args);
      if (!dir) throw new Error('usage: hookrelay restore --dir <backup directory>  (into an empty database)');
      const db = await openDb({ databaseUrl: config.databaseUrl, dataDir: config.dataDir });
      const mk = loadMasterKey(process.env, config.databaseUrl ? undefined : config.dataDir);
      console.log(JSON.stringify({ restored: await restoreBackup(db, mk.key, dir) }, null, 2));
      await db.close();
      return;
    }
    case 'receiver': {
      const r = new DemoReceiver({ control: true });
      for (const spec of all('route', args)) {
        const m = /^([a-z0-9_-]+)=([^:]+):(whsec_.+)$/i.exec(spec);
        if (!m) throw new Error(`bad --route ${spec} (expected name=keyId:whsec_...)`);
        r.addRoute(m[1]!, m[2]!, m[3]!);
      }
      const url = await r.listen(Number(arg('port', args) ?? 4100), arg('host', args) ?? '127.0.0.1');
      console.log(`demo receiver on ${url}/hooks/<route>`);
      onSignal(() => r.close());
      return;
    }
    case 'version':
      console.log(VERSION);
      return;
    default:
      console.log(HELP);
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`error: ${e instanceof ConfigError ? 'configuration: ' : ''}${(e as Error).message}`);
  process.exit(1);
});
