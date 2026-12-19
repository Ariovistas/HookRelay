// Environment parsing and the unsafe-combination checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configFromEnv, ConfigError, validateConfig } from '../src/config.ts';

test('defaults are safe: loopback, no destinations, no demo exceptions', () => {
  const c = configFromEnv({});
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.port, 8080);
  assert.equal(c.production, false);
  assert.equal(c.destinations.allowed.size, 0);
  assert.equal(c.destinations.allowInsecureLoopback, false);
  assert.equal(c.destinations.demo.size, 0);
  assert.equal(c.session.secureCookie, false);
});

test('environment overrides are parsed', () => {
  const c = configFromEnv({
    HOOKRELAY_PORT: '9090',
    HOOKRELAY_HOST: '0.0.0.0',
    HOOKRELAY_ALLOWED_DESTINATIONS: 'a.example:443,B.example:8443',
    HOOKRELAY_DEMO_DESTINATIONS: 'receiver:9000',
    HOOKRELAY_MAX_ATTEMPTS: '5',
    HOOKRELAY_TIMEOUT_MS: '3000',
    HOOKRELAY_LEASE_MS: '20000',
    HOOKRELAY_PER_DESTINATION: '2',
    HOOKRELAY_GLOBAL_CONCURRENCY: '7',
    HOOKRELAY_METRICS_TOKEN: 'metrics-test-token',
    HOOKRELAY_SECURE_COOKIES: '1',
    DATABASE_URL: 'postgres://u:p@db:5432/x',
  });
  assert.equal(c.port, 9090);
  assert.deepEqual([...c.destinations.allowed], ['a.example:443', 'b.example:8443']);
  assert.deepEqual([...c.destinations.demo], ['receiver:9000']);
  assert.equal(c.retry.maxAttempts, 5);
  assert.equal(c.worker.timeoutMs, 3000);
  assert.equal(c.worker.leaseMs, 20000);
  assert.equal(c.worker.perDestination, 2);
  assert.equal(c.worker.globalConcurrency, 7);
  assert.equal(c.metricsToken, 'metrics-test-token');
  assert.equal(c.session.secureCookie, true);
  assert.equal(c.databaseUrl, 'postgres://u:p@db:5432/x');
});

test('production forces secure cookies', () => {
  assert.equal(configFromEnv({ NODE_ENV: 'production' }).session.secureCookie, true);
});

test('a lease shorter than the request timeout is refused', () => {
  const c = configFromEnv({ HOOKRELAY_TIMEOUT_MS: '10000', HOOKRELAY_LEASE_MS: '5000' });
  assert.throws(() => validateConfig(c, {}), ConfigError);
});

test('attempt limits outside 1..50 are refused', () => {
  assert.throws(() => validateConfig(configFromEnv({ HOOKRELAY_MAX_ATTEMPTS: '0' }), {}), /between 1 and 50/);
  assert.throws(() => validateConfig(configFromEnv({ HOOKRELAY_MAX_ATTEMPTS: '99' }), {}), /between 1 and 50/);
});

test('production refuses demo destinations, a missing master key and a missing database', () => {
  const env = { NODE_ENV: 'production', HOOKRELAY_ALLOW_INSECURE_LOOPBACK: '1', HOOKRELAY_MASTER_KEY: 'x', DATABASE_URL: 'postgres://x' };
  assert.throws(() => validateConfig(configFromEnv(env), env), /demo destinations/);
  const env2 = { NODE_ENV: 'production', DATABASE_URL: 'postgres://x' };
  assert.throws(() => validateConfig(configFromEnv(env2), env2), /MASTER_KEY/);
  const env3 = { NODE_ENV: 'production', HOOKRELAY_MASTER_KEY_FILE: '/run/secrets/k' };
  assert.throws(() => validateConfig(configFromEnv(env3), env3), /DATABASE_URL/);
  const ok = { NODE_ENV: 'production', HOOKRELAY_MASTER_KEY_FILE: '/run/secrets/k', DATABASE_URL: 'postgres://x', HOOKRELAY_ALLOWED_DESTINATIONS: 'a.example:443' };
  assert.deepEqual(validateConfig(configFromEnv(ok), ok), []);
});

test('warnings: empty allow-list and a public bind without secure cookies', () => {
  const w = validateConfig(configFromEnv({ HOOKRELAY_HOST: '0.0.0.0' }), {});
  assert.ok(w.some((x) => /ALLOWED_DESTINATIONS is empty/.test(x)));
  assert.ok(w.some((x) => /HTTPS/.test(x)));
  assert.deepEqual(validateConfig(configFromEnv({ HOOKRELAY_ALLOWED_DESTINATIONS: 'a.example:443' }), {}), []);
});
