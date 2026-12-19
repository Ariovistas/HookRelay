// A small Prometheus text-format registry (capability C012). Labels are a fixed, bounded set:
// outcome class, component, route template, status class. Never endpoint URLs, tenant IDs or
// event types, so cardinality cannot grow with traffic.

type Labels = Record<string, string>;

const key = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${String(l[k]).replace(/["\\\n]/g, '_')}"`)
    .join(',');

abstract class Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
  ) {}
  protected check(l: Labels) {
    for (const k of Object.keys(l)) if (!this.labelNames.includes(k)) throw new Error(`${this.name}: unexpected label ${k}`);
  }
  abstract render(): string[];
}

export class Counter extends Metric {
  private values = new Map<string, number>();
  inc(labels: Labels = {}, by = 1) {
    this.check(labels);
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  get(labels: Labels = {}) {
    return this.values.get(key(labels)) ?? 0;
  }
  series() {
    return this.values.size;
  }
  render() {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [k, v] of this.values) out.push(`${this.name}${k ? `{${k}}` : ''} ${v}`);
    return out;
  }
}

export class Histogram extends Metric {
  private data = new Map<string, { buckets: number[]; sum: number; count: number }>();
  constructor(name: string, help: string, labelNames: readonly string[], readonly bounds: number[]) {
    super(name, help, labelNames);
  }
  observe(labels: Labels, value: number) {
    this.check(labels);
    const k = key(labels);
    let d = this.data.get(k);
    if (!d) this.data.set(k, (d = { buckets: this.bounds.map(() => 0), sum: 0, count: 0 }));
    this.bounds.forEach((b, i) => {
      if (value <= b) d!.buckets[i]!++;
    });
    d.sum += value;
    d.count++;
  }
  count(labels: Labels = {}) {
    return this.data.get(key(labels))?.count ?? 0;
  }
  series() {
    return this.data.size;
  }
  render() {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, d] of this.data) {
      const pre = k ? `${k},` : '';
      this.bounds.forEach((b, i) => out.push(`${this.name}_bucket{${pre}le="${b}"} ${d.buckets[i]}`));
      out.push(`${this.name}_bucket{${pre}le="+Inf"} ${d.count}`);
      out.push(`${this.name}_sum${k ? `{${k}}` : ''} ${Number(d.sum.toFixed(6))}`);
      out.push(`${this.name}_count${k ? `{${k}}` : ''} ${d.count}`);
    }
    return out;
  }
}

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export class Metrics {
  readonly eventsAccepted = new Counter('hookrelay_events_accepted_total', 'Events committed by the API (idempotent repeats excluded).', []);
  readonly eventsRejected = new Counter('hookrelay_events_rejected_total', 'Event submissions refused, by reason.', ['reason']);
  readonly attempts = new Counter('hookrelay_delivery_attempts_total', 'Delivery attempts finalized by this process, by outcome.', ['outcome']);
  readonly transitions = new Counter('hookrelay_delivery_transitions_total', 'Delivery state transitions written by this process.', ['to']);
  readonly recovered = new Counter('hookrelay_leases_recovered_total', 'Expired leases recovered (attempt outcome UNKNOWN).', []);
  readonly staleFinalize = new Counter('hookrelay_stale_finalize_total', 'Finalize calls rejected because the lease was lost.', []);
  readonly attemptSeconds = new Histogram('hookrelay_attempt_duration_seconds', 'Outbound attempt duration.', ['outcome'], SECONDS);
  readonly httpRequests = new Counter('hookrelay_http_requests_total', 'API requests by route template and status class.', ['route', 'code']);
  readonly httpSeconds = new Histogram('hookrelay_http_request_duration_seconds', 'API request duration.', ['route'], SECONDS);
  readonly retention = new Counter('hookrelay_retention_rows_total', 'Rows changed by retention, by kind.', ['kind']);

  all(): Metric[] {
    return [
      this.eventsAccepted,
      this.eventsRejected,
      this.attempts,
      this.transitions,
      this.recovered,
      this.staleFinalize,
      this.attemptSeconds,
      this.httpRequests,
      this.httpSeconds,
      this.retention,
    ];
  }

  render(extra: string[] = []): string {
    return [...extra, ...this.all().flatMap((m) => m.render())].join('\n') + '\n';
  }
}
