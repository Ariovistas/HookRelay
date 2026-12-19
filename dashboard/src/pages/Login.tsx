import { useState } from 'react';
import { api, ApiError, type Session } from '../api.ts';

export function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <div className="login">
      <form
        className="card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setErr('');
          try {
            onLogin(await api<Session>('POST', '/session', { email, password }));
          } catch (x) {
            setErr(x instanceof ApiError ? x.message : 'sign-in failed');
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="brand big">
          <span className="logo" aria-hidden>
            ⇢
          </span>
          HookRelay
        </div>
        <p className="muted">Reliable, signed webhook delivery. Sign in to operate your tenant.</p>
        <label>
          Email
          <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {err && <div className="error">{err}</div>}
        <button className="primary" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="hint">
          Running <code>npm run demo:serve</code>? Use <code>admin@acme.example</code> with the demo password it prints.
        </p>
      </form>
    </div>
  );
}
