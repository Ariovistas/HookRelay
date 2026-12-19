import { api, ago, fmtDur, type Endpoint } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { StatusBar, ThroughputChart, type Bucket } from '../components/Charts.tsx';
import { Badge, Card, Stat, usePoll } from '../ui.tsx';

export function Overview({ ctx }: { ctx: Ctx }) {
  const [ov] = usePoll(() => api('GET', '/overview'), []);
  const [ts] = usePoll(() => api<{ buckets: Bucket[] }>('GET', '/timeseries?minutes=30'), []);
  const [eps] = usePoll(() => api<{ data: Endpoint[] }>('GET', '/endpoints?limit=100'), []);
  const [health] = usePoll(() => api<{ data: Record<string, any> }>('GET', '/endpoints/health'), []);
  const [workers] = usePoll(() => api<{ data: any[] }>('GET', '/workers'), []);
  const live = workers?.data.filter((w) => !w.stopped && w.last_seen_age_seconds < 30) ?? [];
  return (
    <>
      <h1>Overview</h1>
      <div className="stats">
        <Stat label="Events accepted" value={ov?.events_total ?? '…'} />
        <Stat label="Queue depth" value={ov?.queue_depth ?? '…'} hint="pending, leased or waiting to retry" tone={ov?.queue_depth > 100 ? 'warn' : undefined} />
        <Stat
          label="Oldest due"
          value={ov?.oldest_due_age_seconds == null ? 'none' : fmtDur(ov.oldest_due_age_seconds)}
          hint="age of the oldest delivery waiting for a worker"
          tone={ov?.oldest_due_age_seconds > 60 ? 'bad' : 'good'}
        />
        <Stat
          label="Failure rate"
          value={ov?.failure_rate == null ? '—' : `${(ov.failure_rate * 100).toFixed(1)}%`}
          hint="terminal deliveries that failed"
          tone={ov?.failure_rate > 0.05 ? 'bad' : 'good'}
        />
        <Stat label="Uncertain attempts" value={ov?.uncertain_attempts ?? '…'} hint="timeouts or lost responses; receivers dedup by delivery id" tone={ov?.uncertain_attempts ? 'warn' : undefined} />
        <Stat label="Live workers" value={live.length} tone={live.length ? 'good' : 'bad'} />
      </div>
      <Card title="Throughput, last 30 minutes">{ts ? <ThroughputChart buckets={ts.buckets} /> : <div className="muted">Loading…</div>}</Card>
      <div className="grid2">
        <Card title="Deliveries by state" actions={<a href="#/deliveries">Open deliveries</a>}>
          {ov ? <StatusBar counts={ov.deliveries_by_status} /> : null}
        </Card>
        <Card title="Endpoint health (24 h)" actions={<a href="#/endpoints">Manage</a>}>
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>State</th>
                <th className="num">Success</th>
                <th className="num">p95</th>
              </tr>
            </thead>
            <tbody>
              {eps?.data.map((e) => {
                const h = health?.data[e.id];
                const rate = h?.success_rate_24h;
                return (
                  <tr key={e.id} className="click" onClick={() => ctx.go('endpoints', e.id)}>
                    <td>{e.name}</td>
                    <td>
                      <Badge status={e.status} />
                    </td>
                    <td className={`num ${rate != null && rate < 0.9 ? 'bad' : ''}`}>{rate == null ? '—' : `${Math.round(rate * 100)}%`}</td>
                    <td className="num">{h?.p95_ms_24h == null ? '—' : `${h.p95_ms_24h} ms`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      </div>
      <Card title="Workers">
        <table>
          <thead>
            <tr>
              <th>Worker</th>
              <th>Host</th>
              <th>Version</th>
              <th className="num">In flight</th>
              <th className="num">Finalized</th>
              <th>Last heartbeat</th>
            </tr>
          </thead>
          <tbody>
            {workers?.data.map((w) => (
              <tr key={w.worker_id}>
                <td className="mono">{w.worker_id}</td>
                <td>{w.hostname}</td>
                <td>{w.version}</td>
                <td className="num">{w.in_flight}</td>
                <td className="num">{w.finalized}</td>
                <td>{w.stopped ? 'stopped' : ago(w.last_seen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}
