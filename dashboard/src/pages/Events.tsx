import { useState } from 'react';
import { api, ago, short } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { Badge, Card, Empty, usePoll } from '../ui.tsx';

export function Events({ ctx }: { ctx: Ctx }) {
  const [type, setType] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [types] = usePoll(() => api<{ data: string[] }>('GET', '/event-types'), [], 30000);
  const qs = new URLSearchParams({ limit: '50', ...(type ? { type } : {}), ...(cursor ? { cursor } : {}) });
  const [list] = usePoll(() => api<{ data: any[]; next_cursor: string | null }>('GET', `/events?${qs}`), [qs.toString()]);
  if (ctx.param) return <EventDetail ctx={ctx} id={ctx.param} />;
  return (
    <>
      <h1>Events</h1>
      <div className="toolbar">
        <select value={type} onChange={(e) => (setType(e.target.value), setCursor(null))} aria-label="Event type">
          <option value="">All types</option>
          {types?.data.map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
      </div>
      <Card>
        {list?.data.length === 0 ? (
          <Empty>No events yet. Send one with POST /api/v1/events and an Idempotency-Key.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Event</th>
                <th>Type</th>
                <th>Idempotency key</th>
                <th className="num">Size</th>
                <th className="num">Fan-out</th>
                <th>Received</th>
              </tr>
            </thead>
            <tbody>
              {list?.data.map((e) => (
                <tr key={e.id} className="click" onClick={() => ctx.go('events', e.id)}>
                  <td className="mono">{short(e.id)}</td>
                  <td>{e.type}</td>
                  <td className="mono small">{e.idempotency_key}</td>
                  <td className="num">{e.payload_purged ? 'purged' : `${e.size_bytes} B`}</td>
                  <td className="num">{e.fanout}</td>
                  <td>{ago(e.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row end">{list?.next_cursor && <button onClick={() => setCursor(list.next_cursor)}>Next page</button>}</div>
      </Card>
    </>
  );
}

function EventDetail({ ctx, id }: { ctx: Ctx; id: string }) {
  const admin = ctx.can('tenant:admin');
  const [ev] = usePoll(() => api('GET', `/events/${id}${admin ? '?include=payload' : ''}`), [id], 10000);
  const [ds] = usePoll(() => api<{ data: any[] }>('GET', `/deliveries?event_id=${id}&limit=100`), [id]);
  if (!ev) return <div className="muted">Loading…</div>;
  let pretty = '';
  if (ev.payload) {
    try {
      pretty = JSON.stringify(JSON.parse(ev.payload), null, 2);
    } catch {
      pretty = ev.payload;
    }
  }
  return (
    <>
      <div className="crumbs">
        <a href="#/events">Events</a> / <span className="mono">{ev.id}</span>
      </div>
      <h1>{ev.type}</h1>
      <div className="grid2">
        <Card title="Event">
          <dl className="kv">
            <dt>Idempotency key</dt>
            <dd className="mono">{ev.idempotency_key}</dd>
            <dt>Body SHA-256</dt>
            <dd className="mono small">{ev.body_sha256}</dd>
            <dt>Size</dt>
            <dd>{ev.size_bytes} bytes</dd>
            <dt>Received</dt>
            <dd>{new Date(ev.created_at).toLocaleString()}</dd>
          </dl>
        </Card>
        <Card title="Deliveries">
          <table>
            <tbody>
              {ds?.data.map((d) => (
                <tr key={d.id} className="click" onClick={() => ctx.go('deliveries', d.id)}>
                  <td className="mono">{short(d.id)}</td>
                  <td>
                    <Badge status={d.status} />
                  </td>
                  <td className="num">{d.attempt_count} attempts</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </div>
      <Card title="Payload">
        {ev.payload_purged ? (
          <Empty>The payload was removed by the retention policy. Its size and SHA-256 are kept.</Empty>
        ) : admin ? (
          <pre className="code">{pretty}</pre>
        ) : (
          <Empty>Payload previews need the admin role.</Empty>
        )}
      </Card>
    </>
  );
}
