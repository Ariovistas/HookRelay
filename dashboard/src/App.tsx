import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, setCsrf, type Session } from './api.ts';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { Endpoints } from './pages/Endpoints.tsx';
import { Deliveries } from './pages/Deliveries.tsx';
import { Events } from './pages/Events.tsx';
import { Audit } from './pages/Audit.tsx';
import { Settings } from './pages/Settings.tsx';
import { ReauthDialog, Toasts, type Toast } from './ui.tsx';

const PAGES = [
  ['overview', 'Overview'],
  ['endpoints', 'Endpoints'],
  ['deliveries', 'Deliveries'],
  ['events', 'Events'],
  ['audit', 'Audit log'],
  ['settings', 'Settings'],
] as const;
type Page = (typeof PAGES)[number][0];

function readHash(): { page: Page; param?: string } {
  const [p, param] = location.hash.replace(/^#\/?/, '').split('/');
  const page = (PAGES.find(([k]) => k === p)?.[0] ?? 'overview') as Page;
  return { page, param: param ? decodeURIComponent(param) : undefined };
}

export interface Ctx {
  session: Session;
  can: (scope: string) => boolean;
  /** Run a write; if the server asks for re-authentication, prompt once and retry. */
  run: <T>(label: string, fn: () => Promise<T>) => Promise<T | undefined>;
  go: (page: Page, param?: string) => void;
  param?: string;
}

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [route, setRoute] = useState(readHash());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [reauth, setReauth] = useState<{ resolve: (ok: boolean) => void } | null>(null);

  useEffect(() => {
    api<Session>('GET', '/session')
      .then((s) => {
        setCsrf(s.csrf_token);
        setSession(s);
      })
      .catch(() => setSession(null));
    const onHash = () => setRoute(readHash());
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  const toast = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Math.random();
    setToasts((x) => [...x, { ...t, id }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 5000);
  }, []);

  const run = useCallback(
    async <T,>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
      try {
        const r = await fn();
        toast({ kind: 'ok', text: label });
        return r;
      } catch (e) {
        if (e instanceof ApiError && e.code === 'reauth_required') {
          const ok = await new Promise<boolean>((resolve) => setReauth({ resolve }));
          setReauth(null);
          if (ok) return run(label, fn);
          return undefined;
        }
        if (e instanceof ApiError && e.status === 401) setSession(null);
        toast({ kind: 'error', text: e instanceof Error ? e.message : String(e) });
        return undefined;
      }
    },
    [toast],
  );

  if (session === undefined) return <div className="boot">Loading…</div>;
  if (session === null)
    return (
      <Login
        onLogin={(s) => {
          setCsrf(s.csrf_token);
          setSession(s);
        }}
      />
    );

  const ctx: Ctx = {
    session,
    can: (s) => session.scopes.includes(s),
    run,
    go: (page, param) => {
      location.hash = `#/${page}${param ? `/${encodeURIComponent(param)}` : ''}`;
    },
    param: route.param,
  };

  const logout = async () => {
    await api('DELETE', '/session').catch(() => {});
    setSession(null);
  };

  return (
    <div className="shell">
      <aside className="nav">
        <div className="brand">
          <span className="logo" aria-hidden>
            ⇢
          </span>
          HookRelay
        </div>
        <nav>
          {PAGES.map(([k, label]) => (
            <a key={k} href={`#/${k}`} className={route.page === k ? 'active' : ''}>
              {label}
            </a>
          ))}
        </nav>
        <div className="me">
          <div className="email">{session.email}</div>
          <div className="role">{session.role}</div>
          <button className="link" onClick={logout}>
            Sign out
          </button>
        </div>
      </aside>
      <main>
        {route.page === 'overview' && <Overview ctx={ctx} />}
        {route.page === 'endpoints' && <Endpoints ctx={ctx} />}
        {route.page === 'deliveries' && <Deliveries ctx={ctx} />}
        {route.page === 'events' && <Events ctx={ctx} />}
        {route.page === 'audit' && <Audit ctx={ctx} />}
        {route.page === 'settings' && <Settings ctx={ctx} />}
      </main>
      {reauth && <ReauthDialog onDone={reauth.resolve} />}
      <Toasts items={toasts} />
    </div>
  );
}
