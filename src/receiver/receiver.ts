// Demo receiver (examples only, never part of a production deployment).
// Shows what a receiver should do: verify the raw-body signature and timestamp BEFORE parsing,
// deduplicate on the stable delivery ID, commit the dedup marker together with the side effect,
// then return 2xx. Failure modes can be switched per route to exercise HookRelay's retry paths.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { verify } from '../domain/signing.ts';
import type { Clock } from '../domain/clock.ts';
import { systemClock } from '../domain/clock.ts';

export type Mode =
  | { kind: 'ok' }
  | { kind: 'flaky'; failures: number; status?: number; retryAfter?: string } // first N attempts of each delivery fail
  | { kind: 'status'; status: number } // always answer with this status (e.g. 410)
  | { kind: 'slow-once'; delayMs: number } // commit the side effect, then answer too late (once per delivery)
  | { kind: 'redirect'; location: string };

export interface SideEffect {
  route: string;
  deliveryId: string;
  eventId: string;
  type: string;
  at: string;
}

interface Route {
  keys: Record<string, string>;
  mode: Mode;
  seenAttempts: Map<string, number>;
}

export interface ReceiverStats {
  requests: number;
  rejected: number;
  duplicates: number;
  processed: number;
  failuresInjected: number;
}

export class DemoReceiver {
  private routes = new Map<string, Route>();
  private dedup = new Map<string, string>(); // `${route}:${deliveryId}` -> eventId
  readonly sideEffects: SideEffect[] = [];
  readonly stats: Record<string, ReceiverStats> = {};
  readonly rejections: { route: string; reason: string }[] = [];
  private server: http.Server | undefined;
  url = '';

  constructor(private opts: { clock?: Clock; skewSeconds?: number; control?: boolean } = {}) {}

  addRoute(name: string, keyId: string, secret: string, mode: Mode = { kind: 'ok' }) {
    const existing = this.routes.get(name);
    if (existing) {
      existing.keys[keyId] = secret;
      existing.mode = mode;
    } else {
      this.routes.set(name, { keys: { [keyId]: secret }, mode, seenAttempts: new Map() });
    }
    this.stats[name] ??= { requests: 0, rejected: 0, duplicates: 0, processed: 0, failuresInjected: 0 };
  }

  /** Trust one more signing key on a route (key rotation: the receiver accepts old and new). */
  addKey(name: string, keyId: string, secret: string) {
    const r = this.routes.get(name);
    if (!r) throw new Error(`no route ${name}`);
    r.keys[keyId] = secret;
  }

  /** Stop trusting a key (after it was retired or revoked at the sender). */
  removeKey(name: string, keyId: string) {
    delete this.routes.get(name)?.keys[keyId];
  }

  setMode(name: string, mode: Mode) {
    const r = this.routes.get(name);
    if (!r) throw new Error(`no route ${name}`);
    r.mode = mode;
  }

  sideEffectsFor(route: string) {
    return this.sideEffects.filter((s) => s.route === route);
  }

  async listen(port = 0, host = '127.0.0.1'): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    const a = this.server.address() as AddressInfo;
    // A wildcard bind (containers) is still reached over loopback by the in-process worker.
    const reach = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    this.url = `http://${reach}:${a.port}`;
    return this.url;
  }

  async close() {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? '/', 'http://local');

    // Local control surface for the demo (switch failure modes, read state). Loopback only.
    if (this.opts.control && url.pathname === '/_state' && req.method === 'GET') {
      return send(200, { stats: this.stats, side_effects: this.sideEffects.length });
    }
    if (this.opts.control && url.pathname.startsWith('/_control/') && req.method === 'POST') {
      const name = decodeURIComponent(url.pathname.slice('/_control/'.length));
      const body = await readBody(req, 4096).catch(() => null);
      try {
        this.setMode(name, JSON.parse(Buffer.from(body ?? []).toString('utf8')) as Mode);
        return send(200, { route: name, mode: this.routes.get(name)!.mode });
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
    }

    const m = /^\/hooks\/([a-z0-9_-]+)$/i.exec(url.pathname);
    const route = m ? this.routes.get(m[1]!) : undefined;
    if (!m || !route || req.method !== 'POST') return send(404, { error: 'not found' });
    const name = m[1]!;
    const st = this.stats[name]!;
    st.requests++;

    let raw: Uint8Array;
    try {
      raw = await readBody(req, 256 * 1024);
    } catch {
      return send(413, { error: 'too large' });
    }
    // 1. verify over the raw bytes, before parsing anything
    const v = verify({
      headers: req.headers,
      body: raw,
      keys: route.keys,
      nowSeconds: Math.floor((this.opts.clock ?? systemClock).now().getTime() / 1000),
      skewSeconds: this.opts.skewSeconds,
    });
    if (!v.ok) {
      st.rejected++;
      this.rejections.push({ route: name, reason: v.reason });
      return send(401, { error: v.reason });
    }

    const attemptN = (route.seenAttempts.get(v.deliveryId) ?? 0) + 1;
    route.seenAttempts.set(v.deliveryId, attemptN);
    const mode = route.mode;

    // 2. injected failures (before any side effect)
    if (mode.kind === 'flaky' && attemptN <= mode.failures) {
      st.failuresInjected++;
      return send(mode.status ?? 503, { error: 'injected failure' }, mode.retryAfter ? { 'retry-after': mode.retryAfter } : {});
    }
    if (mode.kind === 'status') {
      st.failuresInjected++;
      return send(mode.status, { error: 'injected status' });
    }
    if (mode.kind === 'redirect') {
      st.failuresInjected++;
      return send(302, { moved: true }, { location: mode.location });
    }

    // 3. dedup marker + side effect, "committed" together (one synchronous step here)
    const key = `${name}:${v.deliveryId}`;
    if (this.dedup.has(key)) {
      st.duplicates++;
      return send(200, { ok: true, duplicate: true });
    }
    let type = 'unknown';
    try {
      type = String((JSON.parse(Buffer.from(raw).toString('utf8')) as { type?: unknown }).type ?? 'unknown');
    } catch {
      /* body was signed, so this would be a sender bug; still acknowledge */
    }
    this.dedup.set(key, v.eventId);
    this.sideEffects.push({ route: name, deliveryId: v.deliveryId, eventId: v.eventId, type, at: new Date().toISOString() });
    st.processed++;

    // 4. answer (slow-once: the work is committed but the sender gives up before we answer)
    if (mode.kind === 'slow-once' && attemptN === 1) {
      await new Promise((r) => setTimeout(r, mode.delayMs));
    }
    if (!res.destroyed) send(200, { ok: true });
  }
}

function readBody(req: http.IncomingMessage, max: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > max) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
