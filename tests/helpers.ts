import { configFromEnv, type Config } from '../src/config.ts';
import { openPglite, migrate } from '../src/db.ts';
import { FakeClock } from '../src/domain/clock.ts';
import { DemoReceiver } from '../src/receiver/receiver.ts';
import { createRuntime, type Runtime } from '../src/runtime.ts';
import { Worker } from '../src/worker/worker.ts';
import { randomBytes } from 'node:crypto';

export interface Ctx {
  rt: Runtime;
  clock: FakeClock;
  receiver: DemoReceiver;
  api: string;
  key: string;
  tenantId: string;
  config: Config;
  masterKey: Buffer;
  call: (method: string, path: string, body?: unknown, headers?: Record<string, string>, key?: string) => Promise<{ status: number; body: any }>;
  newWorker: () => Worker;
  close: () => Promise<void>;
}

export async function setup(over: Partial<Config['worker']> = {}, retryOver: Partial<Config['retry']> = {}): Promise<Ctx> {
  const clock = new FakeClock(Date.now()); // starts at real time; advanced by hand
  const receiver = new DemoReceiver({ clock });
  const rUrl = await receiver.listen();
  const base = configFromEnv({});
  const config: Config = {
    ...base,
    destinations: { allowed: new Set([new URL(rUrl).host]), allowInsecureLoopback: true, demo: new Set() },
    retry: { ...base.retry, baseDelayMs: 1_000, maxDelayMs: 60_000, maxAttempts: 4, ...retryOver },
    worker: { ...base.worker, timeoutMs: 2_000, ...over },
  };
  const db = await openPglite();
  await migrate(db);
  const masterKey = randomBytes(32);
  const rt = await createRuntime(config, { clock, random: () => 0.5, db, masterKey });
  const api = await rt.listen(0, '127.0.0.1');
  const boot = await rt.store.bootstrap('Test tenant');
  const call: Ctx['call'] = async (method, path, body, headers = {}, key = boot.token) => {
    const res = await fetch(api + path, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const t = await res.text();
    let parsed: any = t;
    try {
      parsed = t ? JSON.parse(t) : null;
    } catch {
      /* text */
    }
    return { status: res.status, body: parsed };
  };
  return {
    rt,
    clock,
    receiver,
    api,
    key: boot.token,
    tenantId: boot.tenantId,
    config,
    masterKey,
    call,
    newWorker: () =>
      new Worker({ db, clock, random: () => 0.5, masterKey, destinations: config.destinations, retry: config.retry, config: config.worker }),
    async close() {
      await rt.close();
      await receiver.close();
      await db.close();
    },
  };
}

/** Create an endpoint on the test receiver plus one subscription. */
export async function endpointFor(ctx: Ctx, route: string, eventType: string, mode?: Parameters<DemoReceiver['addRoute']>[3]) {
  const r = await ctx.call('POST', '/api/v1/endpoints', { name: route, url: `${ctx.receiver.url}/hooks/${route}` });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  ctx.receiver.addRoute(route, r.body.key_id, r.body.signing_secret, mode);
  const s = await ctx.call('POST', '/api/v1/subscriptions', { endpoint_id: r.body.id, event_type: eventType });
  if (s.status !== 201) throw new Error(JSON.stringify(s.body));
  return r.body as { id: string; key_id: string; signing_secret: string };
}

export async function sendEvent(ctx: Ctx, type: string, data: unknown, key: string) {
  return ctx.call('POST', '/api/v1/events', { type, data }, { 'idempotency-key': key });
}
