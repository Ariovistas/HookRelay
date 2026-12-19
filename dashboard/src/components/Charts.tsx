// Small dependency-free SVG charts. Colours come from CSS custom properties so light and dark
// themes both work; series always carry a text legend (never colour alone).

export interface Bucket {
  minute: string;
  events: number;
  success: number;
  transient: number;
  permanent: number;
  unknown: number;
}

const SERIES = [
  ['success', 'Succeeded'],
  ['transient', 'Retryable failure'],
  ['permanent', 'Permanent failure'],
  ['unknown', 'Outcome unknown'],
] as const;

export function ThroughputChart({ buckets }: { buckets: Bucket[] }) {
  const W = 720;
  const H = 200;
  const pad = { l: 36, r: 8, t: 10, b: 22 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const max = Math.max(1, ...buckets.map((b) => Math.max(b.events, b.success + b.transient + b.permanent + b.unknown)));
  const nice = niceMax(max);
  const bw = iw / Math.max(1, buckets.length);
  const y = (v: number) => pad.t + ih - (v / nice) * ih;
  const line = buckets.map((b, i) => `${i === 0 ? 'M' : 'L'}${(pad.l + i * bw + bw / 2).toFixed(1)},${y(b.events).toFixed(1)}`).join(' ');
  const ticks = [0, nice / 2, nice];
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Events accepted and delivery attempts per minute">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={pad.l - 6} y={y(t) + 4} className="axis" textAnchor="end">
              {t}
            </text>
          </g>
        ))}
        {buckets.map((b, i) => {
          let acc = 0;
          return (
            <g key={b.minute}>
              {SERIES.map(([k]) => {
                const v = b[k];
                if (!v) return null;
                const y0 = y(acc + v);
                const h = y(acc) - y0;
                acc += v;
                return <rect key={k} x={pad.l + i * bw + 1} y={y0} width={Math.max(1, bw - 2)} height={h} className={`bar ${k}`} />;
              })}
              <title>{`${new Date(b.minute).toLocaleTimeString()}: ${b.events} events, ${b.success} ok, ${b.transient} retryable, ${b.permanent} permanent, ${b.unknown} unknown`}</title>
            </g>
          );
        })}
        <path d={line} className="events-line" fill="none" />
        {[0, Math.floor(buckets.length / 2), buckets.length - 1].map((i) =>
          buckets[i] ? (
            <text key={i} x={pad.l + i * bw + bw / 2} y={H - 6} className="axis" textAnchor="middle">
              {new Date(buckets[i]!.minute).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </text>
          ) : null,
        )}
      </svg>
      <figcaption className="legend">
        <span>
          <i className="sw events" /> Events accepted
        </span>
        {SERIES.map(([k, label]) => (
          <span key={k}>
            <i className={`sw ${k}`} /> {label}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

const STATUS_ORDER = ['SUCCEEDED', 'PENDING', 'LEASED', 'RETRY_WAIT', 'FAILED', 'FAILED_UNKNOWN', 'CANCELLED'];

export function StatusBar({ counts }: { counts: Record<string, number> }) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (!total) return <div className="muted">No deliveries yet.</div>;
  return (
    <div>
      <div className="statusbar" role="img" aria-label="Deliveries by state">
        {STATUS_ORDER.filter((s) => counts[s]).map((s) => (
          <div key={s} className={`seg s-${s.toLowerCase()}`} style={{ flexGrow: counts[s] }} title={`${s}: ${counts[s]}`} />
        ))}
      </div>
      <div className="legend">
        {STATUS_ORDER.filter((s) => counts[s]).map((s) => (
          <span key={s}>
            <i className={`sw s-${s.toLowerCase()}`} /> {s.replace('_', ' ').toLowerCase()} <b>{counts[s]}</b>
          </span>
        ))}
      </div>
    </div>
  );
}

export function Sparkline({ values }: { values: number[] }) {
  const W = 120;
  const H = 28;
  const max = Math.max(1, ...values);
  const d = values.map((v, i) => `${i === 0 ? 'M' : 'L'}${((i / Math.max(1, values.length - 1)) * W).toFixed(1)},${(H - 2 - (v / max) * (H - 4)).toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <path d={d} fill="none" />
    </svg>
  );
}

function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
