import { useState } from 'react';
import { api, ago, type Endpoint } from '../api.ts';
import type { Ctx } from '../App.tsx';
import { Badge, Card, Empty, Modal, Secret, usePoll } from '../ui.tsx';

export function Endpoints({ ctx }: { ctx: Ctx }) {
  const [list, reload] = usePoll(() => api<{ data: Endpoint[] }>('GET', '/endpoints?limit=100'), []);
  const [health] = usePoll(() => api<{ data: Record<string, any> }>('GET', '/endpoints/health'), []);
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<{ key_id: string; signing_secret: string } | null>(null);
  const admin = ctx.can('endpoints:admin');
  if (ctx.param) return <EndpointDetail ctx={ctx} id={ctx.param} />;
  return (
    <>
      <h1>Endpoints</h1>
      {secret && (
        <Card title="Endpoint created">
          <Secret label={`Signing secret for ${secret.key_id}`} value={secret.signing_secret} />
        </Card>
      )}
      <Card title={`${list?.data.length ?? 0} endpoints`} actions={admin && <button className="primary" onClick={() => setCreating(true)}>New endpoint</button>}>
        {list?.data.length === 0 ? (
          <Empty>No endpoints yet. Register a receiver URL on the approved destination list.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>URL</th>
                <th>State</th>
                <th className="num">Version</th>
                <th className="num">Waiting</th>
                <th className="num">Failed</th>
                <th className="num">Success 24 h</th>
              </tr>
            </thead>
            <tbody>
              {list?.data.map((e) => {
                const h = health?.data[e.id];
                const waiting = (h?.by_status.PENDING ?? 0) + (h?.by_status.RETRY_WAIT ?? 0) + (h?.by_status.LEASED ?? 0);
                const failed = (h?.by_status.FAILED ?? 0) + (h?.by_status.FAILED_UNKNOWN ?? 0);
                return (
                  <tr key={e.id} className="click" onClick={() => ctx.go('endpoints', e.id)}>
                    <td>
                      <b>{e.name}</b>
                      <div className="muted small">{e.description}</div>
                    </td>
                    <td className="mono small">{e.url}</td>
                    <td>
                      <Badge status={e.status} />
                    </td>
                    <td className="num">v{e.version}</td>
                    <td className="num">{waiting}</td>
                    <td className={`num ${failed ? 'bad' : ''}`}>{failed}</td>
                    <td className="num">{h?.success_rate_24h == null ? '—' : `${Math.round(h.success_rate_24h * 100)}%`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
      {creating && (
        <EndpointForm
          title="New endpoint"
          onClose={() => setCreating(false)}
          onSave={async (b) => {
            const r = await ctx.run('Endpoint created', () => api('POST', '/endpoints', b));
            if (r) {
              setSecret(r);
              setCreating(false);
              reload();
            }
          }}
        />
      )}
    </>
  );
}

function EndpointForm({ title, initial, onSave, onClose }: { title: string; initial?: Partial<Endpoint>; onSave: (b: any) => void; onClose: () => void }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [url, setUrl] = useState(initial?.url ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [pending, setPending] = useState<'keep' | 'cancel'>('keep');
  const editing = !!initial;
  return (
    <Modal title={title} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSave(editing ? { name, url, description, pending } : { name, url, description });
        }}
      >
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
        </label>
        <label>
          URL (https, on the approved destination list)
          <input value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://hooks.example.test/incoming" />
        </label>
        <label>
          Description
          <input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </label>
        {editing && (
          <fieldset>
            <legend>Deliveries already queued for the current version</legend>
            <label className="inline">
              <input type="radio" checked={pending === 'keep'} onChange={() => setPending('keep')} /> keep them on their original URL
            </label>
            <label className="inline">
              <input type="radio" checked={pending === 'cancel'} onChange={() => setPending('cancel')} /> cancel them (audited)
            </label>
          </fieldset>
        )}
        <div className="row end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Save</button>
        </div>
      </form>
    </Modal>
  );
}

function EndpointDetail({ ctx, id }: { ctx: Ctx; id: string }) {
  const [ep, reload] = usePoll(() => api<Endpoint>('GET', `/endpoints/${id}`), [id]);
  const [versions, reloadV] = usePoll(() => api<{ data: any[] }>('GET', `/endpoints/${id}/versions`), [id], 10000);
  const [keys, reloadK] = usePoll(() => (ctx.can('endpoints:admin') ? api<{ data: any[] }>('GET', `/endpoints/${id}/keys`) : Promise.resolve({ data: [] })), [id], 10000);
  const [subs, reloadS] = usePoll(() => api<{ data: any[] }>('GET', `/subscriptions?endpoint_id=${id}`), [id], 10000);
  const [editing, setEditing] = useState(false);
  const [reasonFor, setReasonFor] = useState<null | 'pause' | 'resume' | 'disable' | 'enable' | { revoke: string }>(null);
  const [secret, setSecret] = useState<{ key_id: string; signing_secret: string } | null>(null);
  const [newType, setNewType] = useState('');
  const admin = ctx.can('endpoints:admin');
  const refresh = () => (reload(), reloadV(), reloadK(), reloadS());
  if (!ep) return <div className="muted">Loading…</div>;
  return (
    <>
      <div className="crumbs">
        <a href="#/endpoints">Endpoints</a> / {ep.name}
      </div>
      <h1>
        {ep.name} <Badge status={ep.status} />
      </h1>
      <Card
        title="Configuration"
        actions={
          admin && (
            <>
              <button onClick={() => setEditing(true)}>Edit</button>
              {ep.status === 'ACTIVE' && <button onClick={() => setReasonFor('pause')}>Pause</button>}
              {ep.status === 'PAUSED' && <button onClick={() => setReasonFor('resume')}>Resume</button>}
              {ep.status !== 'DISABLED' ? (
                <button className="danger" onClick={() => setReasonFor('disable')}>
                  Disable
                </button>
              ) : (
                <button onClick={() => setReasonFor('enable')}>Enable</button>
              )}
              <a className="button" href={`#/deliveries/${encodeURIComponent(`endpoint:${ep.id}`)}`}>
                Deliveries
              </a>
            </>
          )
        }
      >
        <dl className="kv">
          <dt>URL</dt>
          <dd className="mono">{ep.url}</dd>
          <dt>Description</dt>
          <dd>{ep.description || '—'}</dd>
          <dt>Version</dt>
          <dd>v{ep.version}</dd>
          <dt>Active signing key</dt>
          <dd className="mono">{ep.key_id ?? 'none (endpoint paused until a key is activated)'}</dd>
          <dt>Created</dt>
          <dd>{ago(ep.created_at)}</dd>
        </dl>
      </Card>
      {secret && (
        <Card title="New signing key staged">
          <p className="muted">Add this key to your receiver so it accepts both keys, then activate it.</p>
          <Secret label={secret.key_id} value={secret.signing_secret} />
        </Card>
      )}
      <div className="grid2">
        <Card
          title="Signing keys"
          actions={
            admin && (
              <button
                onClick={async () => {
                  const r = await ctx.run('Key staged', () => api('POST', `/endpoints/${id}/keys`));
                  if (r) setSecret(r);
                  refresh();
                }}
              >
                Stage new key
              </button>
            )
          }
        >
          <table>
            <thead>
              <tr>
                <th>Key</th>
                <th>State</th>
                <th>Since</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {keys?.data.map((k) => (
                <tr key={k.key_id}>
                  <td className="mono">{k.key_id}</td>
                  <td>
                    <Badge status={k.status} />
                  </td>
                  <td>{ago(k.revoked_at ?? k.retired_at ?? k.activated_at ?? k.created_at)}</td>
                  <td className="right">
                    {admin && k.status === 'STAGED' && (
                      <button
                        onClick={async () => {
                          await ctx.run('Key activated', () => api('POST', `/endpoints/${id}/keys/${k.key_id}/activate`));
                          setSecret(null);
                          refresh();
                        }}
                      >
                        Activate
                      </button>
                    )}
                    {admin && k.status !== 'REVOKED' && (
                      <button className="danger" onClick={() => setReasonFor({ revoke: k.key_id })}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        <Card title="Subscriptions">
          <ul className="chips">
            {subs?.data
              .filter((s) => s.active)
              .map((s) => (
                <li key={s.id}>
                  {s.event_type}
                  {admin && (
                    <button
                      className="x"
                      aria-label={`Remove ${s.event_type}`}
                      onClick={async () => {
                        await ctx.run('Subscription removed', () => api('DELETE', `/subscriptions/${s.id}`));
                        reloadS();
                      }}
                    >
                      ×
                    </button>
                  )}
                </li>
              ))}
          </ul>
          {admin && (
            <form
              className="row"
              onSubmit={async (e) => {
                e.preventDefault();
                if (await ctx.run('Subscribed', () => api('POST', '/subscriptions', { endpoint_id: id, event_type: newType }))) setNewType('');
                reloadS();
              }}
            >
              <input value={newType} onChange={(e) => setNewType(e.target.value)} placeholder="event type, e.g. order.created" aria-label="Event type" required />
              <button>Subscribe</button>
            </form>
          )}
        </Card>
      </div>
      <Card title="Change history">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>URL</th>
              <th>State</th>
              <th>Change</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {versions?.data.map((v) => (
              <tr key={v.version}>
                <td>v{v.version}</td>
                <td className="mono small">{v.url}</td>
                <td>
                  <Badge status={v.status} />
                </td>
                <td>{v.change}</td>
                <td>{ago(v.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {editing && (
        <EndpointForm
          title={`Edit ${ep.name} (v${ep.version})`}
          initial={ep}
          onClose={() => setEditing(false)}
          onSave={async (b) => {
            const ok = await ctx.run('Endpoint updated', () => api('PATCH', `/endpoints/${id}`, b, { 'if-match': `"${ep.version}"` }));
            if (ok) setEditing(false);
            refresh();
          }}
        />
      )}
      {reasonFor && (
        <ReasonDialog
          title={typeof reasonFor === 'string' ? `${reasonFor[0]!.toUpperCase()}${reasonFor.slice(1)} ${ep.name}` : `Revoke key ${reasonFor.revoke}`}
          note={
            reasonFor === 'disable'
              ? 'Waiting deliveries are cancelled. Use Pause to keep them queued.'
              : typeof reasonFor === 'object'
                ? 'Revoking the active key pauses the endpoint until another key is activated.'
                : undefined
          }
          onClose={() => setReasonFor(null)}
          onSubmit={async (reason) => {
            const path = typeof reasonFor === 'string' ? `/endpoints/${id}/${reasonFor}` : `/endpoints/${id}/keys/${reasonFor.revoke}/revoke`;
            await ctx.run('Done', () => api('POST', path, { reason }));
            setReasonFor(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

export function ReasonDialog({ title, note, onSubmit, onClose }: { title: string; note?: string; onSubmit: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal title={title} onClose={onClose}>
      {note && <p className="muted">{note}</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(reason);
        }}
      >
        <label>
          Reason (kept in the audit log)
          <input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={500} required autoFocus />
        </label>
        <div className="row end">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary">Confirm</button>
        </div>
      </form>
    </Modal>
  );
}
