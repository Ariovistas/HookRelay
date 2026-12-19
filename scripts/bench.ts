// Local benchmark: embedded PostgreSQL (PGlite), a local fake receiver, real clock, one process.
// Measures ingest rate, end-to-end delivery latency and how retries spread a flaky receiver's load.
// Writes docs/benchmarks.json and SVG charts in docs/img/. Numbers depend on the machine; the
// point is the shape (fairness, caps, retry spread), not a headline throughput figure.
//
//   npm run bench                 # default sizes
//   BENCH_EVENTS=2000 npm run bench
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configFromEnv, type Config } from '../src/config.ts';
import { openPglite, migrate } from '../src/db.ts';
import { DemoReceiver } from '../src/receiver/receiver.ts';
import { createRuntime } from '../src/runtime.ts';

const N = Number(process.env.BENCH_EVENTS ?? 600);
const OUT = path.resolve(import.meta.dirname, '..', 'docs');

async function run(label: string, workerOver: Partial<Config['worker']>, flaky: boolean) {
  const receiver = new DemoReceiver();
  const rUrl = await receiver.listen();
  const base = configFromEnv({});
  const config: Config = {
    ...base,
    destinations: { allowed: new Set([new URL(rUrl).host]), allowInsecureLoopback: true, demo: new Set() },
    retry: { ...base.retry, baseDelayMs: 200, maxDelayMs: 2_000, maxAttempts: 6 },
    worker: { ...base.worker, pollMs: 20, heartbeatMs: 60_000, ...workerOver },
    limits: { ...base.limits },
  };
  const db = await openPglite();
  await migrate(db);
  const rt = await createRuntime(config, { db, masterKey: randomBytes(32) });
  const api = await rt.listen(0, '127.0.0.1');
  const tenants = await Promise.all(['Acme', 'Globex'].map((n) => rt.store.bootstrap(`${n} bench`)));
  await db.query(`UPDATE tenants SET events_per_minute = 1000000, backlog_cap = 1000000`);
  for (const [i, t] of tenants.entries()) {
    for (const r of ['a', 'b']) {
      const route = `t${i}${r}`;
      const res = await fetch(`${api}/api/v1/endpoints`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: route, url: `${rUrl}/hooks/${route}` }),
      }).then((x) => x.json());
      receiver.addRoute(route, res.key_id, res.signing_secret, flaky ? { kind: 'flaky', failures: 2, status: 503 } : { kind: 'ok' });
      await fetch(`${api}/api/v1/subscriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint_id: res.id, event_type: 'bench.event' }),
      });
    }
  }
  // Ingest: tenant 0 sends 80%, tenant 1 sends 20% (a noisy neighbour).
  const t0 = performance.now();
  const sent: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = i % 5 === 0 ? tenants[1]! : tenants[0]!;
    const s = performance.now();
    const r = await fetch(`${api}/api/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json', 'idempotency-key': `b-${i}` },
      body: JSON.stringify({ type: 'bench.event', data: { i } }),
    });
    if (r.status !== 202) throw new Error(`ingest ${r.status}`);
    sent.push(performance.now() - s);
  }
  const ingestMs = performance.now() - t0;
  const d0 = performance.now();
  rt.worker.start();
  const progress: { t: number; done: number }[] = [];
  const total = N * 2;
  for (;;) {
    const [{ n }] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM deliveries WHERE status IN ('SUCCEEDED','FAILED','FAILED_UNKNOWN')`)) as [{ n: number }];
    progress.push({ t: (performance.now() - d0) / 1000, done: n });
    if (n >= total || performance.now() - d0 > 180_000) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const drainS = (performance.now() - d0) / 1000;
  const lat = await db.query<{ ms: number; tenant_id: string }>(
    `SELECT extract(epoch FROM (d.updated_at - e.created_at)) * 1000 AS ms, d.tenant_id FROM deliveries d JOIN events e USING (event_id) WHERE d.status = 'SUCCEEDED'`,
  );
  const attempts = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM attempts`);
  await rt.worker.stop();
  await rt.close();
  await receiver.close();
  await db.close();
  const sorted = lat.map((x) => Number(x.ms)).sort((a, b) => a - b);
  const pct = (p: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0);
  const ingSorted = [...sent].sort((a, b) => a - b);
  return {
    label,
    events: N,
    deliveries: total,
    succeeded: sorted.length,
    attempts: attempts[0]!.n,
    ingest_per_s: Math.round(N / (ingestMs / 1000)),
    ingest_p95_ms: Math.round((ingSorted[Math.floor(0.95 * ingSorted.length)] ?? 0) * 10) / 10,
    drain_s: Math.round(drainS * 10) / 10,
    deliveries_per_s: Math.round(total / drainS),
    end_to_end_p50_ms: pct(50),
    end_to_end_p95_ms: pct(95),
    progress,
  };
}

function lineChart(series: { label: string; color: string; pts: { t: number; done: number }[] }[], total: number, title: string) {
  const W = 640, H = 300, L = 56, B = 40, T = 36, R = 16;
  const maxT = Math.max(...series.flatMap((s) => s.pts.map((p) => p.t)), 1);
  const x = (t: number) => L + (t / maxT) * (W - L - R);
  const y = (v: number) => H - B - (v / total) * (H - B - T);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => `<line x1="${L}" x2="${W - R}" y1="${y(f * total)}" y2="${y(f * total)}" stroke="#8884" /><text x="${L - 8}" y="${y(f * total) + 4}" text-anchor="end" font-size="11" fill="#888">${Math.round(f * total)}</text>`)
    .join('');
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => `<text x="${x(f * maxT)}" y="${H - B + 16}" text-anchor="middle" font-size="11" fill="#888">${(f * maxT).toFixed(1)}s</text>`).join('');
  const lines = series
    .map((s, i) => `<polyline fill="none" stroke="${s.color}" stroke-width="2.5" points="${s.pts.map((p) => `${x(p.t).toFixed(1)},${y(p.done).toFixed(1)}`).join(' ')}" /><rect x="${L + 10 + i * 190}" y="${T - 22}" width="12" height="12" fill="${s.color}" rx="2"/><text x="${L + 28 + i * 190}" y="${T - 12}" font-size="12" fill="#888">${s.label}</text>`)
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif"><title>${title}</title>${grid}${ticks}${lines}<text x="${W / 2}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#888">time since workers started</text></svg>\n`;
}

function barChart(rows: { label: string; p50: number; p95: number }[], title: string) {
  const W = 640, H = 260, L = 150, R = 60, T = 30, rowH = 70;
  const max = Math.max(...rows.map((r) => r.p95), 1);
  const w = (v: number) => (v / max) * (W - L - R);
  const bars = rows
    .map((r, i) => {
      const y0 = T + i * rowH;
      return `<text x="${L - 10}" y="${y0 + 26}" text-anchor="end" font-size="12" fill="#888">${r.label}</text>
<rect x="${L}" y="${y0 + 6}" width="${w(r.p50)}" height="18" fill="#3b82f6" rx="3"/><text x="${L + w(r.p50) + 6}" y="${y0 + 20}" font-size="11" fill="#888">p50 ${r.p50} ms</text>
<rect x="${L}" y="${y0 + 30}" width="${w(r.p95)}" height="18" fill="#f59e0b" rx="3"/><text x="${L + w(r.p95) + 6}" y="${y0 + 44}" font-size="11" fill="#888">p95 ${r.p95} ms</text>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif"><title>${title}</title>${bars}</svg>\n`;
}

const healthy = await run('healthy receivers', {}, false);
const flaky = await run('flaky receivers (2 x 503 first)', {}, true);
const capped = await run('per-destination cap 1', { perDestination: 1 }, false);
const results = [healthy, flaky, capped];
fs.mkdirSync(path.join(OUT, 'img'), { recursive: true });
fs.writeFileSync(
  path.join(OUT, 'benchmarks.json'),
  JSON.stringify({ machine: { cpus: os.cpus().length, node: process.version, platform: process.platform }, results: results.map(({ progress: _p, ...r }) => r) }, null, 2) + '\n',
);
fs.writeFileSync(
  path.join(OUT, 'img', 'bench-drain.svg'),
  lineChart(
    [
      { label: 'healthy', color: '#10b981', pts: healthy.progress },
      { label: 'flaky (retries)', color: '#f59e0b', pts: flaky.progress },
      { label: 'cap 1 per destination', color: '#6366f1', pts: capped.progress },
    ],
    N * 2,
    'Deliveries finished over time',
  ),
);
fs.writeFileSync(
  path.join(OUT, 'img', 'bench-latency.svg'),
  barChart(results.map((r) => ({ label: r.label.split(' (')[0]!, p50: r.end_to_end_p50_ms, p95: r.end_to_end_p95_ms })), 'End-to-end latency'),
);
console.table(results.map(({ progress: _p, ...r }) => r));
