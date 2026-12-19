// Thin client for the HookRelay API. The dashboard authenticates with the session cookie
// (HttpOnly, SameSite=Strict); every state-changing call carries the CSRF token.

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public fields?: Record<string, string>,
  ) {
    super(message);
  }
}

let csrf = '';
export const setCsrf = (t: string) => {
  csrf = t;
};

export async function api<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? `HTTP ${res.status}`, e.fields);
  }
  return data as T;
}

export const newKey = () => `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export interface Session {
  user_id: string;
  email: string;
  role: 'admin' | 'operator' | 'viewer';
  tenant_id: string;
  csrf_token: string;
  scopes: string[];
}

export interface Delivery {
  id: string;
  event_id: string;
  endpoint_id: string;
  endpoint_version: number;
  target_url: string;
  status: string;
  generation: number;
  attempt_count: number;
  max_attempts: number;
  manual_replays: number;
  next_attempt_at: string | null;
  deadline_at: string;
  last_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface Endpoint {
  id: string;
  name: string;
  url: string;
  description: string;
  status: string;
  version: number;
  key_id: string | null;
  created_at: string;
}

export const ago = (iso: string | null | undefined) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 0) return `in ${fmtDur(-s)}`;
  return `${fmtDur(s)} ago`;
};
export const fmtDur = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
export const short = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);
