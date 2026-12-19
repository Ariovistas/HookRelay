// Structured JSON logging with redaction at the logger boundary (capability C012).
// Field names that look sensitive are replaced, and secret-shaped values (API tokens, signing
// secrets, session cookies, bearer headers) are masked wherever they appear in a string.

export type LogFields = Record<string, unknown>;
export type LogFn = (msg: string, fields?: LogFields) => void;

const SENSITIVE_KEY = /(secret|token|password|passwd|authorization|cookie|api[_-]?key|master[_-]?key|signature|payload|body)$/i;
const SECRET_VALUE = /(hr_[A-Za-z0-9_-]{16,}|whsec_[A-Za-z0-9+/=]{16,}|hrs_[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/g;

export function redactString(s: string): string {
  return s.replace(SECRET_VALUE, (m) => `${m.slice(0, m.startsWith('Bearer') ? 6 : 4)}[REDACTED]`);
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[depth]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    return out;
  }
  return value;
}

/** A JSON-lines logger. `write` is injectable so tests can capture every line. */
export function createLogger(opts: { write?: (line: string) => void; base?: LogFields; level?: 'debug' | 'info' } = {}): LogFn {
  const write = opts.write ?? ((l: string) => process.stdout.write(l + '\n'));
  return (msg, fields) => {
    const entry = { t: new Date().toISOString(), msg: redactString(msg), ...(redact({ ...opts.base, ...fields }) as LogFields) };
    write(JSON.stringify(entry));
  };
}

export const silentLogger: LogFn = () => {};
