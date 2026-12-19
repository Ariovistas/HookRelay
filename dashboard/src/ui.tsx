import { useEffect, useState, type ReactNode } from 'react';
import { api, ApiError } from './api.ts';

export interface Toast {
  id: number;
  kind: 'ok' | 'error';
  text: string;
}

export function Toasts({ items }: { items: Toast[] }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function Badge({ status }: { status: string }) {
  return <span className={`badge s-${status.toLowerCase()}`}>{status.replace('_', ' ')}</span>;
}

export function Card({ title, actions, children }: { title?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header>
          <h2>{title}</h2>
          <div className="actions">{actions}</div>
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'good' | 'bad' | 'warn' }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h3>{title}</h3>
        {children}
      </div>
    </div>
  );
}

export function ReauthDialog({ onDone }: { onDone: (ok: boolean) => void }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  return (
    <Modal title="Confirm your password" onClose={() => onDone(false)}>
      <p className="muted">This action changes credentials or many records, so HookRelay asks for your password again.</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api('POST', '/session/reauth', { password: pw });
            onDone(true);
          } catch (x) {
            setErr(x instanceof ApiError ? x.message : 'failed');
          }
        }}
      >
        <input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} placeholder="Password" aria-label="Password" />
        {err && <div className="error">{err}</div>}
        <div className="row end">
          <button type="button" onClick={() => onDone(false)}>
            Cancel
          </button>
          <button className="primary" type="submit">
            Confirm
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Poll a loader every `ms` while the page is visible. */
export function usePoll<T>(load: () => Promise<T>, deps: unknown[], ms = 4000): [T | undefined, () => void, string] {
  const [data, setData] = useState<T>();
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const go = () =>
      load()
        .then((d) => alive && (setData(d), setErr('')))
        .catch((e) => alive && setErr(e instanceof Error ? e.message : String(e)));
    go();
    const t = setInterval(() => document.visibilityState === 'visible' && go(), ms);
    return () => {
      alive = false;
      clearInterval(t);
    };
    // deps are spread on purpose: callers pass the values the request depends on
  }, [...deps, n]);
  return [data, () => setN((x) => x + 1), err];
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Secret({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="secret">
      <div className="label">{label} (shown once, copy it now)</div>
      <code>{value}</code>
      <button
        onClick={() => {
          void navigator.clipboard?.writeText(value);
          setCopied(true);
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}
