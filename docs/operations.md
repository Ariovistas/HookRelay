# Operations runbook

## Ways to run it

| Mode | Command | Database | When |
| --- | --- | --- | --- |
| Demo | `npm run demo:serve` | in memory | trying it out; seeded data, demo receiver, demo-only account |
| Single process | `npm start` (`hookrelay serve`) | PGlite in `HOOKRELAY_DATA_DIR`, or PostgreSQL | small installs |
| Split | `hookrelay api` + N × `hookrelay worker` | PostgreSQL (`DATABASE_URL`) | anything with real traffic |
| Containers | `docker compose up --build` | PostgreSQL 16 | the split mode, packaged |

In containers, a one-shot `migrate` service applies migrations first and the long-running
services start with `HOOKRELAY_SKIP_MIGRATE=1`, so several replicas never race to migrate.
`/health/ready` reports `503` until the schema version matches what the code expects.

## First tenant

```sh
HOOKRELAY_DATA_DIR=./.data HOOKRELAY_MASTER_KEY="$(openssl rand -base64 32)" \
  npx hookrelay bootstrap --name "Acme" --admin-email ops@acme.example
```

The API key and generated admin password are printed once. Store them in your password manager.

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | | `production` refuses demo destinations and needs a master key and storage. Secure cookies are on. |
| `HOOKRELAY_HOST` / `HOOKRELAY_PORT` | `127.0.0.1` / `8080` | Put TLS in front before binding beyond loopback. |
| `DATABASE_URL` | | PostgreSQL 14+ (tested on 16). Needed for `api`/`worker`. |
| `HOOKRELAY_DATA_DIR` | | PGlite directory when `DATABASE_URL` is empty. |
| `HOOKRELAY_MASTER_KEY` / `HOOKRELAY_MASTER_KEY_FILE` | | 32 bytes, base64. Encrypts signing secrets. Without either, outside production, a key file is created in the data dir (mode 0600). |
| `HOOKRELAY_ALLOWED_DESTINATIONS` | | Comma-separated `host:port` list. Nothing else can be registered or called. |
| `HOOKRELAY_ALLOW_INSECURE_LOOPBACK` | `0` | Local demos only: plain `http://` to loopback. Refused in production. |
| `HOOKRELAY_EXTRA_CA_FILE` | | Extra PEM CA bundle for receivers on a private CA. |
| `HOOKRELAY_MAX_ATTEMPTS` | `8` | Automatic attempts per delivery generation. |
| `HOOKRELAY_RETRY_BASE_MS` / `_MAX_MS` / `_WINDOW_MS` | `2000` / `900000` / `86400000` | Backoff base, cap and overall window. |
| `HOOKRELAY_TIMEOUT_MS` | `10000` | Whole request. Must be shorter than the lease. |
| `HOOKRELAY_LEASE_MS` | `45000` | How long a claim is held before recovery. |
| `HOOKRELAY_POLL_MS` | `500` | Idle poll interval. |
| `HOOKRELAY_WORKER_CONCURRENCY` | `16` | In-flight requests per worker. |
| `HOOKRELAY_GLOBAL_CONCURRENCY` | `64` | In-flight requests across all workers (exact). |
| `HOOKRELAY_PER_DESTINATION` | `2` | In-flight requests per destination across all workers (exact). |
| `HOOKRELAY_RETENTION_INTERVAL_MS` | `3600000` | `0` turns the background retention job off. |
| `HOOKRELAY_METRICS_TOKEN` | | Bearer token for `/metrics` from non-loopback callers. |
| `HOOKRELAY_SECURE_COOKIES` | on in production | Set to `1` behind HTTPS in any mode. |
| `HOOKRELAY_SKIP_MIGRATE` | `0` | `1` for replicas when a separate step migrates. |

Per-tenant quotas (events per minute, backlog cap) and retention days are changed in the
dashboard's Settings page or `PATCH /api/v1/settings`.

## Health and metrics

- `GET /health/live`: process is up.
- `GET /health/ready`: database reachable and schema current; includes `live_workers`.
- `GET /metrics`: Prometheus text. Loopback callers need no token.

| Metric | Watch for |
| --- | --- |
| `hookrelay_oldest_due_seconds` | Growing steadily: workers are not keeping up or are stuck. Alert above a few minutes. |
| `hookrelay_live_workers` | `0` while deliveries are due. |
| `hookrelay_deliveries{status}` | `FAILED` and `FAILED_UNKNOWN` climbing. |
| `hookrelay_delivery_attempts_total{outcome}` | Share of `TRANSIENT`/`UNKNOWN` per minute. |
| `hookrelay_leases_recovered_total` | Workers dying mid-request (OOM kills, deploys without graceful stop). |
| `hookrelay_stale_finalize_total` | Above zero means a worker held a claim past its lease; raise `HOOKRELAY_LEASE_MS` or lower the timeout. |
| `hookrelay_events_rejected_total{reason}` | Producers hitting quotas or sending invalid events. |
| `hookrelay_http_request_duration_seconds` | API latency by route template. |

Logs are JSON lines. Secrets, tokens, cookies and signatures are redacted before writing.

## Common situations

**A receiver was down for an hour.** Its deliveries back off and keep retrying within the 24-hour
window. If they ran out, fix the receiver, then on Deliveries pick the endpoint and use
**Bulk replay** (or `POST /api/v1/deliveries/replay` with an `Idempotency-Key`). Each delivery keeps
its id, so receivers that deduplicate are safe.

**A receiver needs a maintenance window.** Pause the endpoint. Nothing is sent and the queue is
kept. Resume when ready. Disabling instead cancels everything waiting.

**A signing secret leaked.** Stage a new key, give it to the receiver, activate it, then revoke
the old one. Revoking the active key without a replacement pauses the endpoint.

**Uncertain attempts.** A timeout or lost connection means the receiver may have acted. HookRelay
retries with the same delivery id. Filter Deliveries by "uncertain only" to find them.

**Worker crashed.** Its leases expire after `HOOKRELAY_LEASE_MS`, the attempt is marked UNKNOWN
and another worker picks the delivery up. No operator action is needed.

## Backup and restore

```sh
hookrelay backup --out /backups/hookrelay-2026-12-18     # one consistent snapshot, JSON lines + manifest
hookrelay verify-backup --dir /backups/hookrelay-2026-12-18   # hashes, row counts, and the key if set
hookrelay restore --dir /backups/hookrelay-2026-12-18    # into an EMPTY, migrated database only
```

Secrets stay encrypted in the backup, so **a backup is useless without the master key**. Keep the
key somewhere separate from the backups. Restore checks the key before writing a row. Backups move
between PGlite and PostgreSQL in either direction.

## Retention

The retention job first drops event payloads older than the tenant's payload retention (default
30 days; replay then reports `payload_expired`), then deletes delivery and attempt metadata older
than the metadata retention (default 90 days). It runs in batches so it never holds long locks.
Run it on demand with `hookrelay retention` or the Settings page.

## Upgrades

1. Back up.
2. Deploy the new image; the `migrate` step applies new SQL migrations.
3. Roll workers. On `SIGTERM` a worker stops claiming, finishes in-flight requests, and stops.
