// Configuration comes from environment variables (see .env.example). It is validated at
// startup: a production setup with demo-only options refuses to start.

import { DEFAULT_POLICY, type RetryPolicy } from './domain/retry.ts';
import { parseAllowlist, type DestinationPolicy } from './domain/policy.ts';

export interface WorkerConfig {
  pollMs: number;
  batchSize: number;
  concurrency: number; // in-flight requests per worker process
  globalConcurrency: number; // in-flight requests across ALL workers (counted from LEASED rows)
  perDestination: number; // in-flight requests per endpoint across all workers
  perTenantBatchShare: number; // largest share of one claim batch a single tenant may take (0-1]
  leaseMs: number;
  timeoutMs: number; // total HTTP timeout
  connectTimeoutMs: number;
  maxResponseBytes: number; // response body is read up to this size, then discarded
  heartbeatMs: number;
}

export interface Limits {
  maxBodyBytes: number;
  maxSubscriptionsPerType: number;
  maxManualReplays: number; // manual replay generations per delivery
  bulkReplayMax: number;
}

export interface SessionConfig {
  ttlMs: number; // absolute session lifetime
  idleMs: number; // idle timeout
  reauthMs: number; // how recent the password check must be for sensitive actions
  secureCookie: boolean;
  maxLoginFailures: number; // per email per window
  loginWindowMs: number;
}

export interface RetentionConfig {
  intervalMs: number; // 0 disables the background job
  batchSize: number;
}

export interface Config {
  host: string;
  port: number;
  databaseUrl?: string;
  dataDir?: string;
  production: boolean;
  destinations: DestinationPolicy;
  retry: RetryPolicy;
  worker: WorkerConfig;
  limits: Limits;
  session: SessionConfig;
  retention: RetentionConfig;
  metricsToken?: string;
  extraCaFile?: string;
}

export const DEFAULT_WORKER: WorkerConfig = {
  pollMs: 500,
  batchSize: 32,
  concurrency: 16,
  globalConcurrency: 64,
  perDestination: 2,
  perTenantBatchShare: 0.5,
  leaseMs: 45_000,
  timeoutMs: 10_000,
  connectTimeoutMs: 5_000,
  maxResponseBytes: 8 * 1024,
  heartbeatMs: 5_000,
};

export const DEFAULT_LIMITS: Limits = {
  maxBodyBytes: 256 * 1024,
  maxSubscriptionsPerType: 20,
  maxManualReplays: 3,
  bulkReplayMax: 500,
};

export const DEFAULT_SESSION: SessionConfig = {
  ttlMs: 8 * 3_600_000,
  idleMs: 30 * 60_000,
  reauthMs: 10 * 60_000,
  secureCookie: false,
  maxLoginFailures: 5,
  loginWindowMs: 15 * 60_000,
};

export const DEFAULT_RETENTION: RetentionConfig = { intervalMs: 3_600_000, batchSize: 500 };

const num = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);

export class ConfigError extends Error {}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === 'production';
  return {
    host: env.HOOKRELAY_HOST ?? '127.0.0.1',
    port: num(env.HOOKRELAY_PORT, 8080),
    databaseUrl: env.DATABASE_URL || undefined,
    dataDir: env.HOOKRELAY_DATA_DIR || undefined,
    production,
    destinations: {
      allowed: parseAllowlist(env.HOOKRELAY_ALLOWED_DESTINATIONS),
      allowInsecureLoopback: env.HOOKRELAY_ALLOW_INSECURE_LOOPBACK === '1',
      demo: parseAllowlist(env.HOOKRELAY_DEMO_DESTINATIONS),
    },
    retry: {
      ...DEFAULT_POLICY,
      maxAttempts: num(env.HOOKRELAY_MAX_ATTEMPTS, DEFAULT_POLICY.maxAttempts),
      baseDelayMs: num(env.HOOKRELAY_RETRY_BASE_MS, DEFAULT_POLICY.baseDelayMs),
      maxDelayMs: num(env.HOOKRELAY_RETRY_MAX_MS, DEFAULT_POLICY.maxDelayMs),
      windowMs: num(env.HOOKRELAY_RETRY_WINDOW_MS, DEFAULT_POLICY.windowMs),
    },
    worker: {
      ...DEFAULT_WORKER,
      pollMs: num(env.HOOKRELAY_POLL_MS, DEFAULT_WORKER.pollMs),
      timeoutMs: num(env.HOOKRELAY_TIMEOUT_MS, DEFAULT_WORKER.timeoutMs),
      leaseMs: num(env.HOOKRELAY_LEASE_MS, DEFAULT_WORKER.leaseMs),
      concurrency: num(env.HOOKRELAY_WORKER_CONCURRENCY, DEFAULT_WORKER.concurrency),
      globalConcurrency: num(env.HOOKRELAY_GLOBAL_CONCURRENCY, DEFAULT_WORKER.globalConcurrency),
      perDestination: num(env.HOOKRELAY_PER_DESTINATION, DEFAULT_WORKER.perDestination),
    },
    limits: DEFAULT_LIMITS,
    session: { ...DEFAULT_SESSION, secureCookie: env.HOOKRELAY_SECURE_COOKIES === '1' || production },
    retention: { ...DEFAULT_RETENTION, intervalMs: num(env.HOOKRELAY_RETENTION_INTERVAL_MS, DEFAULT_RETENTION.intervalMs) },
    metricsToken: env.HOOKRELAY_METRICS_TOKEN || undefined,
    extraCaFile: env.HOOKRELAY_EXTRA_CA_FILE || undefined,
  };
}

/** Refuse unsafe combinations. Returns warnings for things that are allowed but worth saying. */
export function validateConfig(cfg: Config, env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = [];
  if (cfg.worker.leaseMs <= cfg.worker.timeoutMs) {
    throw new ConfigError('HOOKRELAY_LEASE_MS must be longer than HOOKRELAY_TIMEOUT_MS (a lease must outlive a request)');
  }
  if (cfg.retry.maxAttempts < 1 || cfg.retry.maxAttempts > 50) throw new ConfigError('HOOKRELAY_MAX_ATTEMPTS must be between 1 and 50');
  if (cfg.production) {
    if (cfg.destinations.allowInsecureLoopback || cfg.destinations.demo.size > 0) {
      throw new ConfigError('demo destinations (plain http, private addresses) are not allowed with NODE_ENV=production');
    }
    if (!env.HOOKRELAY_MASTER_KEY && !env.HOOKRELAY_MASTER_KEY_FILE) {
      throw new ConfigError('NODE_ENV=production needs HOOKRELAY_MASTER_KEY or HOOKRELAY_MASTER_KEY_FILE');
    }
    if (!cfg.databaseUrl && !cfg.dataDir) throw new ConfigError('NODE_ENV=production needs DATABASE_URL or HOOKRELAY_DATA_DIR');
  }
  if (cfg.destinations.allowed.size === 0) warnings.push('HOOKRELAY_ALLOWED_DESTINATIONS is empty: no endpoint can be registered');
  if (!['127.0.0.1', 'localhost', '::1'].includes(cfg.host) && !cfg.session.secureCookie) {
    warnings.push('listening beyond loopback without HOOKRELAY_SECURE_COOKIES=1; put HookRelay behind HTTPS');
  }
  return warnings;
}
