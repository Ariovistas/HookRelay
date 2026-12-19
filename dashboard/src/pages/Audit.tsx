import { useState } from 'react';
import { api, short } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { Card, Empty, usePoll } from '../ui.tsx';

const ACTIONS = [
  'endpoint.create', 'endpoint.update', 'endpoint.pause', 'endpoint.resume', 'endpoint.disable', 'endpoint.enable',
  'key.create', 'key.stage', 'key.activate', 'key.revoke', 'subscription.create', 'subscription.delete',
  'delivery.replay', 'delivery.bulk_replay', 'user.create', 'user.disable', 'tenant.settings', 'retention.run',
];

export function Audit({ ctx }: { ctx: Ctx }) {
  const [action, setAction] = useState('');
  const [target, setTarget] = useState(ctx.param ?? '');
  const [pages, setPages] = useState<(string | null)[]>([null]);
  const cursor = pages[pages.length - 1];
  const qs = new URLSearchParams({ limit: '50', ...(action ? { action } : {}), ...(target ? { target } : {}), ...(cursor ? { cursor } : {}) });
  const [list] = usePoll(() => api<{ data: any[]; next_cursor: string | null }>('GET', `/audit?${qs}`), [qs.toString()], 8000);
  if (!ctx.can('tenant:admin')) return <Empty>The audit log needs the admin role.</Empty>;
  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">Every change and every replay is recorded with who did it, why, and a request id. Entries are append-only.</p>
      <div className="toolbar">
        <select value={action} onChange={(e) => (setAction(e.target.value), setPages([null]))} aria-label="Action">
          <option value="">All actions</option>
          {ACTIONS.map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <input placeholder="Target id" value={target} onChange={(e) => (setTarget(e.target.value.trim()), setPages([null]))} aria-label="Target id" />
      </div>
      <Card>
        {list?.data.length === 0 ? (
          <Empty>No audit entries match.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Target</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {list?.data.map((a) => (
                <tr key={a.audit_id} title={JSON.stringify(a.detail ?? {})}>
                  <td className="small">{new Date(a.created_at).toLocaleString()}</td>
                  <td className="small">{a.actor}</td>
                  <td>
                    <span className="tag">{a.action}</span>
                  </td>
                  <td className="mono small">{a.target_id ? short(a.target_id) : '—'}</td>
                  <td className="small">{a.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row end">
          {pages.length > 1 && <button onClick={() => setPages(pages.slice(0, -1))}>Previous</button>}
          {list?.next_cursor && <button onClick={() => setPages([...pages, list.next_cursor])}>Older</button>}
        </div>
      </Card>
    </>
  );
}
