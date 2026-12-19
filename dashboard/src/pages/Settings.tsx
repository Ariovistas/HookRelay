import { useState } from 'react';
import { api, ago } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { Badge, Card, Empty, Modal, Secret, usePoll } from '../ui.tsx';

const SCOPES = ['events:write', 'events:read', 'endpoints:admin', 'deliveries:replay', 'tenant:admin'];

export function Settings({ ctx }: { ctx: Ctx }) {
  const admin = ctx.can('tenant:admin');
  return (
    <>
      <h1>Settings</h1>
      <div className="grid2">
        <TenantCard ctx={ctx} admin={admin} />
        <WorkersCard />
      </div>
      {admin ? (
        <>
          <ApiKeysCard ctx={ctx} />
          <UsersCard ctx={ctx} />
        </>
      ) : (
        <Card title="Access">
          <Empty>API keys and users are managed by admins.</Empty>
        </Card>
      )}
    </>
  );
}

function TenantCard({ ctx, admin }: { ctx: Ctx; admin: boolean }) {
  const [s, reload] = usePoll(() => api('GET', '/settings'), [], 30000);
  const [edit, setEdit] = useState<Record<string, number> | null>(null);
  const [lastRun, setLastRun] = useState<any>(null);
  if (!s) return <Card title="Tenant">Loading…</Card>;
  const fields: [string, string][] = [
    ['events_per_minute', 'Events per minute'],
    ['backlog_cap', 'Backlog cap (active deliveries)'],
    ['payload_retention_days', 'Keep payloads (days)'],
    ['metadata_retention_days', 'Keep metadata (days)'],
  ];
  return (
    <Card
      title={`Tenant: ${s.name}`}
      actions={admin && !edit && <button onClick={() => setEdit(Object.fromEntries(fields.map(([k]) => [k, s[k]])))}>Edit</button>}
    >
      {edit ? (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await ctx.run('Settings saved', () => api('PATCH', '/settings', edit));
            if (r) {
              setEdit(null);
              reload();
            }
          }}
        >
          {fields.map(([k, label]) => (
            <label key={k}>
              {label}
              <input type="number" min={1} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: Number(e.target.value) })} />
            </label>
          ))}
          <div className="row end">
            <button type="button" onClick={() => setEdit(null)}>
              Cancel
            </button>
            <button className="primary">Save</button>
          </div>
        </form>
      ) : (
        <dl className="kv">
          {fields.map(([k, label]) => (
            <div key={k} className="kvrow">
              <dt>{label}</dt>
              <dd>{s[k].toLocaleString()}</dd>
            </div>
          ))}
          <dt>Max attempts</dt>
          <dd>
            {s.limits.max_attempts} over {s.limits.retry_window_hours} h
          </dd>
          <dt>Max body</dt>
          <dd>{Math.round(s.limits.max_body_bytes / 1024)} KiB</dd>
          <dt>Manual replays per delivery</dt>
          <dd>{s.limits.max_manual_replays}</dd>
        </dl>
      )}
      {admin && !edit && (
        <div className="row">
          <button
            onClick={async () => {
              const r = await ctx.run('Retention finished', () => api('POST', '/retention/run'));
              if (r) setLastRun(r);
            }}
          >
            Run retention now
          </button>
          {lastRun && (
            <span className="small muted">
              purged {lastRun.payloadsPurged} payloads, removed {lastRun.eventsDeleted} events and {lastRun.deliveriesDeleted} deliveries
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

function WorkersCard() {
  const [w] = usePoll(() => api<{ data: any[] }>('GET', '/workers'), [], 5000);
  return (
    <Card title="Workers">
      {w?.data.length === 0 ? (
        <Empty>No worker has reported in. Start one with `hookrelay worker`.</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Worker</th>
              <th>Seen</th>
              <th className="num">In flight</th>
              <th className="num">Finished</th>
            </tr>
          </thead>
          <tbody>
            {w?.data.map((x) => (
              <tr key={x.worker_id}>
                <td>
                  <span className={`dot ${x.stopped ? 'off' : x.last_seen_age_seconds < 30 ? 'on' : 'stale'}`} />
                  <span className="mono small">{x.worker_id}</span>
                </td>
                <td>{x.stopped ? 'stopped' : ago(x.last_seen)}</td>
                <td className="num">{x.in_flight}</td>
                <td className="num">{x.finalized.toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function ApiKeysCard({ ctx }: { ctx: Ctx }) {
  const [keys, reload] = usePoll(() => api<{ data: any[] }>('GET', '/keys'), [], 15000);
  const [creating, setCreating] = useState(false);
  const [made, setMade] = useState<{ token: string } | null>(null);
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<string[]>(['events:write']);
  const [days, setDays] = useState(90);
  return (
    <Card title="API keys" actions={<button onClick={() => (setCreating(true), setMade(null))}>New key</button>}>
      <table>
        <thead>
          <tr>
            <th>Label</th>
            <th>Prefix</th>
            <th>Scopes</th>
            <th>Last used</th>
            <th>Expires</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys?.data.map((k) => (
            <tr key={k.id} className={k.revoked ? 'dim' : ''}>
              <td>{k.label}</td>
              <td className="mono small">{k.prefix}</td>
              <td className="small">{k.scopes.join(', ')}</td>
              <td>{k.last_used_at ? ago(k.last_used_at) : 'never'}</td>
              <td>{k.expires_at ? new Date(k.expires_at).toLocaleDateString() : 'never'}</td>
              <td className="num">
                {k.revoked ? (
                  <Badge status="REVOKED" />
                ) : (
                  <button
                    className="danger small"
                    onClick={async () => {
                      if (!confirm(`Revoke "${k.label}"? Callers using it start getting 401 at once.`)) return;
                      await ctx.run('Key revoked', () => api('DELETE', `/keys/${k.id}`));
                      reload();
                    }}
                  >
                    Revoke
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {creating && (
        <Modal title="New API key" onClose={() => setCreating(false)}>
          {made ? (
            <>
              <Secret label="API key" value={made.token} />
              <div className="row end">
                <button className="primary" onClick={() => setCreating(false)}>
                  Done
                </button>
              </div>
            </>
          ) : (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const r = await ctx.run('Key created', () => api('POST', '/keys', { label, scopes, expires_in_days: days }));
                if (r) {
                  setMade(r);
                  reload();
                }
              }}
            >
              <label>
                Label
                <input value={label} onChange={(e) => setLabel(e.target.value)} required autoFocus placeholder="billing-service" />
              </label>
              <fieldset>
                <legend>Scopes</legend>
                {SCOPES.map((s) => (
                  <label key={s} className="inline">
                    <input type="checkbox" checked={scopes.includes(s)} onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))} /> {s}
                  </label>
                ))}
              </fieldset>
              <label>
                Expires after (days)
                <input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} />
              </label>
              <div className="row end">
                <button type="button" onClick={() => setCreating(false)}>
                  Cancel
                </button>
                <button className="primary" disabled={scopes.length === 0}>
                  Create
                </button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </Card>
  );
}

function UsersCard({ ctx }: { ctx: Ctx }) {
  const [users, reload] = usePoll(() => api<{ data: any[] }>('GET', '/users'), [], 15000);
  const [form, setForm] = useState<{ email: string; password: string; role: string } | null>(null);
  return (
    <Card title="Dashboard users" actions={<button onClick={() => setForm({ email: '', password: '', role: 'viewer' })}>Add user</button>}>
      <table>
        <thead>
          <tr>
            <th>Email</th>
            <th>Role</th>
            <th>Added</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users?.data.map((u) => (
            <tr key={u.id} className={u.disabled ? 'dim' : ''}>
              <td>{u.email}</td>
              <td>
                <span className="tag">{u.role}</span>
              </td>
              <td>{ago(u.created_at)}</td>
              <td className="num">
                {u.disabled ? (
                  <span className="muted">disabled</span>
                ) : u.id === ctx.session.user_id ? (
                  <span className="muted">you</span>
                ) : (
                  <button
                    className="danger small"
                    onClick={async () => {
                      if (!confirm(`Disable ${u.email}? Their sessions end at once.`)) return;
                      await ctx.run('User disabled', () => api('DELETE', `/users/${u.id}`));
                      reload();
                    }}
                  >
                    Disable
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {form && (
        <Modal title="Add a dashboard user" onClose={() => setForm(null)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await ctx.run('User added', () => api('POST', '/users', form));
              if (r) {
                setForm(null);
                reload();
              }
            }}
          >
            <label>
              Email
              <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required autoFocus />
            </label>
            <label>
              Initial password (12+ characters)
              <input type="password" minLength={12} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required autoComplete="new-password" />
            </label>
            <label>
              Role
              <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                <option value="viewer">viewer: read only</option>
                <option value="operator">operator: replay and manage endpoints</option>
                <option value="admin">admin: everything, including keys and users</option>
              </select>
            </label>
            <div className="row end">
              <button type="button" onClick={() => setForm(null)}>
                Cancel
              </button>
              <button className="primary">Add</button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  );
}
