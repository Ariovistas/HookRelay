import { useState } from 'react';
import { api, ago, newKey, short, type Delivery, type Endpoint } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { Badge, Card, Empty, Modal, usePoll } from '../ui.tsx';
import { ReasonDialog } from './Endpoints.tsx';

const FILTERS = ['', 'PENDING,RETRY_WAIT,LEASED', 'SUCCEEDED', 'FAILED,FAILED_UNKNOWN', 'CANCELLED'] as const;
const FILTER_LABEL: Record<string, string> = {
  '': 'All',
  'PENDING,RETRY_WAIT,LEASED': 'In flight',
  SUCCEEDED: 'Succeeded',
  'FAILED,FAILED_UNKNOWN': 'Failed',
  CANCELLED: 'Cancelled',
};

export function Deliveries({ ctx }: { ctx: Ctx }) {
  const initialEndpoint = ctx.param?.startsWith('endpoint:') ? ctx.param.slice(9) : '';
  const [status, setStatus] = useState<string>(initialEndpoint ? '' : 'FAILED,FAILED_UNKNOWN');
  const [endpoint, setEndpoint] = useState(initialEndpoint);
  const [uncertain, setUncertain] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(ctx.param && !ctx.param.startsWith('endpoint:') ? ctx.param : null);
  const [bulk, setBulk] = useState(false);
  const [eps] = usePoll(() => api<{ data: Endpoint[] }>('GET', '/endpoints?limit=100'), [], 30000);
  const qs = new URLSearchParams({ limit: '50', ...(status ? { status } : {}), ...(endpoint ? { endpoint_id: endpoint } : {}), ...(uncertain ? { uncertain: 'true' } : {}), ...(cursor ? { cursor } : {}) });
  const [list, reload] = usePoll(() => api<{ data: Delivery[]; next_cursor: string | null }>('GET', `/deliveries?${qs}`), [qs.toString()]);
  const name = (id: string) => eps?.data.find((e) => e.id === id)?.name ?? short(id);
  return (
    <>
      <h1>Deliveries</h1>
      <div className="toolbar">
        <div className="seg-control" role="tablist">
          {FILTERS.map((f) => (
            <button key={f} role="tab" aria-selected={status === f} className={status === f ? 'on' : ''} onClick={() => (setStatus(f), setCursor(null))}>
              {FILTER_LABEL[f]}
            </button>
          ))}
        </div>
        <select value={endpoint} onChange={(e) => (setEndpoint(e.target.value), setCursor(null))} aria-label="Endpoint">
          <option value="">All endpoints</option>
          {eps?.data.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <label className="inline">
          <input type="checkbox" checked={uncertain} onChange={(e) => (setUncertain(e.target.checked), setCursor(null))} /> uncertain only
        </label>
        <span className="spacer" />
        {ctx.can('deliveries:replay') && (
          <button onClick={() => setBulk(true)} disabled={!endpoint}>
            Bulk replay…
          </button>
        )}
      </div>
      <div className={selected ? 'split' : ''}>
        <Card>
          {list?.data.length === 0 ? (
            <Empty>No deliveries match these filters.</Empty>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Delivery</th>
                  <th>Endpoint</th>
                  <th>State</th>
                  <th className="num">Attempts</th>
                  <th>Updated</th>
                  <th>Last reason</th>
                </tr>
              </thead>
              <tbody>
                {list?.data.map((d) => (
                  <tr key={d.id} className={`click ${selected === d.id ? 'sel' : ''}`} onClick={() => setSelected(d.id)}>
                    <td className="mono">{short(d.id)}</td>
                    <td>{name(d.endpoint_id)}</td>
                    <td>
                      <Badge status={d.status} />
                    </td>
                    <td className="num">
                      {d.attempt_count}/{d.max_attempts}
                      {d.generation > 1 && <span className="muted"> · gen {d.generation}</span>}
                    </td>
                    <td>{ago(d.updated_at)}</td>
                    <td className="small muted clip">{d.last_reason ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="row end">
            {cursor && <button onClick={() => setCursor(null)}>First page</button>}
            {list?.next_cursor && <button onClick={() => setCursor(list.next_cursor)}>Next page</button>}
          </div>
        </Card>
        {selected && <DeliveryPanel ctx={ctx} id={selected} name={name} onClose={() => setSelected(null)} onChanged={reload} />}
      </div>
      {bulk && endpoint && (
        <BulkReplay
          endpointName={name(endpoint)}
          onClose={() => setBulk(false)}
          onSubmit={async (reason, statuses) => {
            const r = await ctx.run('Bulk replay queued', () => api('POST', '/deliveries/replay', { endpoint_id: endpoint, statuses, reason }, { 'idempotency-key': newKey() }));
            if (r) setBulk(false);
            reload();
          }}
        />
      )}
    </>
  );
}

function DeliveryPanel({ ctx, id, name, onClose, onChanged }: { ctx: Ctx; id: string; name: (id: string) => string; onClose: () => void; onChanged: () => void }) {
  const [d, reload] = usePoll(() => api<Delivery>('GET', `/deliveries/${id}`), [id], 2500);
  const [att, reloadA] = usePoll(() => api<{ attempts: any[] }>('GET', `/deliveries/${id}/attempts?limit=100`), [id], 2500);
  const [replaying, setReplaying] = useState(false);
  if (!d) return null;
  const replayable = d.status === 'FAILED' || d.status === 'FAILED_UNKNOWN';
  return (
    <Card title={<span className="mono">{d.id}</span>} actions={<button className="link" onClick={onClose} aria-label="Close">Close</button>}>
      <dl className="kv">
        <dt>State</dt>
        <dd>
          <Badge status={d.status} /> {d.next_attempt_at && <span className="muted">next attempt {ago(d.next_attempt_at)}</span>}
        </dd>
        <dt>Endpoint</dt>
        <dd>
          {name(d.endpoint_id)} <span className="muted">v{d.endpoint_version}</span>
        </dd>
        <dt>Target</dt>
        <dd className="mono small">{d.target_url}</dd>
        <dt>Event</dt>
        <dd>
          <a href={`#/events/${d.event_id}`} className="mono">
            {d.event_id}
          </a>
        </dd>
        <dt>Generation</dt>
        <dd>
          {d.generation} <span className="muted">({d.manual_replays} manual replays used)</span>
        </dd>
        <dt>Retry window ends</dt>
        <dd>{new Date(d.deadline_at).toLocaleString()}</dd>
      </dl>
      <h3>Attempts</h3>
      <ol className="timeline">
        {att?.attempts.map((a) => (
          <li key={`${a.generation}.${a.attempt}`} className={`o-${String(a.outcome).toLowerCase()}`}>
            <div className="t-head">
              <b>
                #{a.attempt}
                {a.generation > 1 ? ` (gen ${a.generation})` : ''}
              </b>{' '}
              <Badge status={a.outcome} /> {a.status_code ? <span className="mono">HTTP {a.status_code}</span> : null}
              {a.duration_ms != null && <span className="muted"> · {a.duration_ms} ms</span>}
              {a.uncertain && <span className="warn-tag">uncertain</span>}
            </div>
            <div className="small muted">
              {new Date(a.started_at).toLocaleTimeString()} · key {a.key_id ?? '—'} · worker {a.worker_id ?? '—'}
            </div>
            {a.reason && <div className="small">{a.reason}</div>}
          </li>
        ))}
      </ol>
      {ctx.can('deliveries:replay') && replayable && (
        <button className="primary" onClick={() => setReplaying(true)}>
          Replay…
        </button>
      )}
      {replaying && (
        <ReasonDialog
          title="Replay this delivery"
          note="The same delivery id is sent again with a new generation and a fresh retry budget. Receivers that dedup on the delivery id stay safe."
          onClose={() => setReplaying(false)}
          onSubmit={async (reason) => {
            await ctx.run('Replay queued', () => api('POST', `/deliveries/${id}/replay`, { reason }, { 'idempotency-key': newKey() }));
            setReplaying(false);
            reload();
            reloadA();
            onChanged();
          }}
        />
      )}
    </Card>
  );
}

function BulkReplay({ endpointName, onSubmit, onClose }: { endpointName: string; onSubmit: (reason: string, statuses: string[]) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [unknown, setUnknown] = useState(true);
  return (
    <Modal title={`Bulk replay: ${endpointName}`} onClose={onClose}>
      <p className="muted">Replays up to 500 failed deliveries of this endpoint. Each one is audited, and deliveries that used up their manual replays are skipped.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(reason, unknown ? ['FAILED', 'FAILED_UNKNOWN'] : ['FAILED']);
        }}
      >
        <label className="inline">
          <input type="checkbox" checked={unknown} onChange={(e) => setUnknown(e.target.checked)} /> include deliveries whose last outcome is unknown
        </label>
        <label>
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} required autoFocus />
        </label>
        <div className="row end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Replay</button>
        </div>
      </form>
    </Modal>
  );
}
