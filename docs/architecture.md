# Architecture

HookRelay is one TypeScript codebase that runs as one process (`serve`) or as separate `api` and
`worker` processes that share a PostgreSQL database. Workers coordinate only through the database,
so you can run as many as you like.

```mermaid
flowchart LR
  subgraph producer[Your services]
    app[App or job]
  end
  subgraph hr[HookRelay]
    api[API<br/>Express 5 + zod]
    dash[Dashboard<br/>React 19 + Vite]
    w1[Worker]
    w2[Worker]
    ret[Retention job]
  end
  db[(PostgreSQL 16<br/>or embedded PGlite)]
  subgraph receivers[Subscribers]
    r1[Receiver A]
    r2[Receiver B]
  end
  app -- "POST /api/v1/events<br/>Idempotency-Key" --> api
  dash -- "same-origin JSON<br/>session + CSRF" --> api
  api -- "one transaction:<br/>event + deliveries" --> db
  w1 & w2 -- "claim: FOR UPDATE SKIP LOCKED<br/>finalize: lease token + generation" --> db
  w1 & w2 -- "signed POST<br/>DNS-pinned, allow-listed" --> r1 & r2
  ret -- "purge payloads, then metadata" --> db
```

## Source layout

| Path | What it is |
| --- | --- |
| `src/api/app.ts` | Express app. Every route is registered once with its zod schema and permission; the same table produces `/api/v1/openapi.json`. |
| `src/store.ts` | All tenant-scoped reads and writes: ingest, endpoints, keys, subscriptions, replay, audit, quotas. |
| `src/worker/worker.ts` | Claim, send, finalize, release, recover, expire, heartbeats. |
| `src/worker/transport.ts` | Outbound HTTP with DNS pinning, per-address policy checks, TLS, size and time limits. |
| `src/domain/` | Pure logic: retry classification and backoff, signing, destination policy, clock. |
| `src/auth/` | Password hashing (scrypt), sessions, CSRF, roles and re-authentication. |
| `src/secrets.ts` | Master key loading and AES-256-GCM envelope for signing secrets. |
| `src/backup.ts`, `src/retention.ts` | Logical backup/verify/restore and the retention job. |
| `src/obs/` | JSON logger with redaction, Prometheus metrics. |
| `src/receiver/receiver.ts` | A local fake receiver with failure modes, used by tests, the demo and the benchmark. |
| `dashboard/` | Operator UI; builds into `public/`, served by the API with a strict CSP. |
| `migrations/` | Plain SQL, applied in order, recorded in `schema_migrations`. |

## Ingest

```mermaid
sequenceDiagram
  participant P as Producer
  participant A as API
  participant D as PostgreSQL
  P->>A: POST /events (Idempotency-Key, raw JSON)
  A->>A: authenticate key, check scope, validate, size limit
  A->>D: BEGIN
  A->>D: quota window + backlog cap (row lock on tenant)
  A->>D: INSERT event ON CONFLICT (tenant, key) DO NOTHING
  alt same key, same bytes
    A-->>P: 200 original event (no new deliveries)
  else same key, different bytes
    A-->>P: 409 idempotency_conflict
  else new
    A->>D: snapshot matching subscriptions, INSERT one delivery per endpoint
    A->>D: COMMIT
    A-->>P: 202 event + deliveries
  end
```

The exact request bytes are stored because they are what gets signed and sent. Nothing is
answered `202` until the transaction commits, so a crash can lose a request but never an
acknowledged event.

## Delivery state machine

```mermaid
stateDiagram-v2
  [*] --> PENDING: event accepted
  PENDING --> LEASED: claimed (lease token, attempt STARTED)
  RETRY_WAIT --> LEASED: due again
  LEASED --> SUCCEEDED: 2xx
  LEASED --> RETRY_WAIT: retryable failure, budget left
  LEASED --> RETRY_WAIT: endpoint paused before send (released, no attempt)
  LEASED --> FAILED: permanent failure, or budget/window used up
  LEASED --> FAILED_UNKNOWN: lease expired with no budget left
  LEASED --> RETRY_WAIT: lease expired (attempt marked UNKNOWN)
  RETRY_WAIT --> FAILED: retry window ended
  PENDING --> CANCELLED: endpoint disabled
  RETRY_WAIT --> CANCELLED: endpoint disabled
  FAILED --> PENDING: audited replay (generation + 1)
  FAILED_UNKNOWN --> PENDING: audited replay (generation + 1)
  SUCCEEDED --> [*]
```

Database `CHECK` constraints enforce the shape of each state: a lease exists exactly while
`LEASED`, and only waiting rows have a due time.

### Claiming

A worker claims in one transaction:

1. Take a transaction-scoped advisory lock, so the global and per-destination caps are exact even
   with many workers. The lock is held for milliseconds; the HTTP request happens after commit.
2. Count what is already leased per destination and in total.
3. Select due rows with `FOR UPDATE SKIP LOCKED`, skipping paused or disabled endpoints, ordered
   by due time, and cap any one tenant at `perTenantBatchShare` of the batch so a noisy tenant
   cannot starve the others.
4. Set `LEASED`, a random lease token, `lease_until`, and write a `STARTED` attempt row.

### Finalizing

The result is written only if the row still has the same lease token and generation. A worker
that stalled past its lease, or a delivery that was replayed in the meantime, cannot overwrite
newer state. Those late writes are counted in `hookrelay_stale_finalize_total`.

### Recovery

A lease that expires means the worker may or may not have sent the request. The attempt is
marked `UNKNOWN` and the delivery is retried (or ends `FAILED_UNKNOWN` without budget). The
dashboard's "uncertain only" filter and the overview card count these.

## Outbound requests

- Destination must be on the operator allow-list (`host:port`), checked at registration, on
  every change and again before each send.
- DNS is resolved once per request; every returned address is checked (no loopback, private,
  link-local, multicast, CGNAT, metadata or IPv4-mapped tricks), and the connection is pinned
  to the checked address with TLS SNI set to the original host name.
- Redirects are not followed. Response bodies are read up to 8 KiB. Connect and total timeouts
  are separate.

## Multi-tenancy

Every table carries `tenant_id`; every query in `store.ts` filters on the caller's tenant. A
second tenant gets `404` (not `403`) for another tenant's objects, so ids cannot be probed.
`tests/isolation.test.ts` checks this route by route.

## What is not guaranteed

Delivery is at least once. A receiver can commit its work and lose the connection before
HookRelay records success, so the same delivery id can arrive again; receivers deduplicate on
`HookRelay-Delivery-Id`. There is no ordering across deliveries, and retries are bounded, so a
delivery can end `FAILED`.
