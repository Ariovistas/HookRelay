# HookRelay

**Send a business event once. HookRelay delivers it, signed, to every subscriber, retries what can
be retried, and keeps a record you can inspect and replay.**

HookRelay is a self-hosted outbound webhook service: a TypeScript + Express API, PostgreSQL-backed
delivery workers that you can scale out, and a React operator dashboard. It is built from the
HookRelay design plan and covers all fifteen of its mandatory capabilities
([coverage table](docs/plan-coverage.md)).

[![CI](https://img.shields.io/badge/CI-GitHub_Actions-2088FF)](.github/workflows/ci.yml)
![Node 22+](https://img.shields.io/badge/Node.js-22%2B-339933)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-336791)
![React 19](https://img.shields.io/badge/React-19-61DAFB)
![Tests 350+](https://img.shields.io/badge/tests-350%2B-brightgreen)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow)

![Overview dashboard](docs/screenshots/overview.png)

## Contents

- [Why](#why) · [Features](#features) · [Quick start](#quick-start) · [Architecture](#architecture)
- [Screenshots](#screenshots) · [Receiving webhooks](#receiving-webhooks) · [Running in production](#running-in-production)
- [Testing](#testing) · [Benchmarks](#benchmarks) · [Project layout](#project-layout) · [Docs](#docs)

## Why

Sending webhooks well is harder than a `fetch` in a loop. Receivers go down, answer slowly, or
answer `200` after the connection already dropped. Tenants register URLs that point at your
internal network. Retries pile onto a struggling service. Someone asks "did customer X get the
invoice event last Tuesday?" and nobody can say. HookRelay handles those cases on purpose and
shows you what happened.

## Features

| | |
| --- | --- |
| **Durable, idempotent ingest** | Event and all its deliveries are written in one transaction; `202` only after commit. Same `Idempotency-Key` + same bytes returns the original; different bytes is `409`. |
| **Signed delivery** | HMAC-SHA256 over delivery id, timestamp and the exact bytes. Per-endpoint keys with zero-downtime rotation. |
| **Bounded, polite retries** | Full-jitter backoff, `Retry-After` honoured, retry budget and window, exact per-destination and global concurrency caps across all workers, per-tenant fairness. |
| **Safe outbound requests** | Operator allow-list, every resolved address checked, connection pinned to the checked address, no redirects, timeouts and size caps. |
| **Crash-safe workers** | Leases with fencing tokens; a dead worker's claims are recovered and marked uncertain; stale workers cannot overwrite newer state. |
| **Audited replay** | Single or bulk replay with a reason and idempotency key; same delivery id, new generation; limits and clear refusals. |
| **Operator dashboard** | Overview with throughput chart, endpoint health, delivery timelines, events, audit log, settings, API keys and users. |
| **Accounts and tenancy** | API keys with scopes and expiry; dashboard users with admin/operator/viewer roles, CSRF, re-auth for sensitive actions, lockout; per-tenant quotas. |
| **Operations** | Prometheus metrics, readiness checks, redacting JSON logs, retention, encrypted secrets, backup/verify/restore, OpenAPI 3.1. |
| **Two storage modes** | Embedded PostgreSQL (PGlite) for one process with zero setup, or PostgreSQL for split API and worker processes. |

## Quick start

Needs Node.js 22.4 or newer. Everything below runs locally; the demo's receivers are local fakes.

```sh
npm ci
npm run build:web     # builds the dashboard into public/
npm run demo          # scripted end-to-end demo: prints each check and exits 0 when all pass
```

```text
2. Submit events (each acknowledged only after the event and its deliveries are committed)
  PASS  Same Idempotency-Key and body returns the original event (HTTP 200, same event id)
  PASS  Same key with a different body is rejected (HTTP 409 idempotency_conflict)
  PASS  Another tenant cannot read Acme's event (HTTP 404)

3. Worker delivers: signs exact bytes, retries transient failures, records every attempt
  PASS  Billing recovered after two 503s per delivery (20 deliveries x 3 attempts)
  PASS  410 Gone is terminal, no automatic retry (FAILED after 1 attempt: HTTP 410 (not retryable))
  PASS  Lost response is retried, receiver dedup keeps ONE side effect
  ...
Demo passed: 19/19 checks.
```

To click around, start the demo server and open <http://127.0.0.1:8080>:

```sh
npm run demo:serve
# sign in as admin@acme.example with the demo-only password it prints
```

It runs with an in-memory database, a second tenant, and four local receivers that behave
differently: one healthy, one that fails twice before succeeding, one that answers `410 Gone`,
and one that answers too late once. Try making the `410` one healthy and replaying its failures:

```sh
curl -s -X POST http://127.0.0.1:4100/_control/legacy -d '{"kind":"ok"}'
```

With Docker instead:

```sh
docker compose --profile demo up --build demo     # same demo, in a container
docker compose up --build                         # PostgreSQL + migrate + API + 2 workers
```

## Architecture

```mermaid
flowchart LR
  app[Your services] -- "POST /api/v1/events" --> api[API]
  ui[Dashboard] -- "session + CSRF" --> api
  api -- "event + deliveries,<br/>one transaction" --> db[(PostgreSQL / PGlite)]
  w[Workers ×N] -- "claim with lease<br/>finalize with fencing" --> db
  w -- "signed POST,<br/>DNS-pinned, allow-listed" --> r[Receivers]
```

```mermaid
stateDiagram-v2
  direction LR
  [*] --> PENDING
  PENDING --> LEASED
  RETRY_WAIT --> LEASED
  LEASED --> SUCCEEDED: 2xx
  LEASED --> RETRY_WAIT: retryable
  LEASED --> FAILED: permanent / budget used
  LEASED --> FAILED_UNKNOWN: lease lost, no budget
  FAILED --> PENDING: audited replay
  FAILED_UNKNOWN --> PENDING: audited replay
```

The details, including the claim algorithm and what is *not* guaranteed, are in
[docs/architecture.md](docs/architecture.md). Key decisions are recorded as
[ADRs](docs/adr/).

## Screenshots

| | |
| --- | --- |
| ![Deliveries with attempt timeline](docs/screenshots/delivery-detail.png) | ![Endpoints](docs/screenshots/endpoints.png) |
| Delivery detail: every attempt, which key signed it, and replay | Endpoints with health, pause/resume and key rotation |
| ![Events](docs/screenshots/events.png) | ![Audit log](docs/screenshots/audit.png) |
| Events and their fan-out | Audit log of every change and replay |

More in [docs/screenshots](docs/screenshots). They are captured from the demo with
`scripts/screenshots.py`.

## Receiving webhooks

Every request carries `HookRelay-Delivery-Id`, `-Event-Id`, `-Timestamp`, `-Key-Id` and
`HookRelay-Signature: v1=<base64 HMAC-SHA256(key, delivery_id.timestamp.body)>`.

A receiver should check the signature over the **raw** body, reject timestamps older than five
minutes, compare in constant time, and deduplicate on the delivery id (delivery is
at-least-once). Copy one of the dependency-free examples:

```sh
node examples/receiver-node/server.mjs --self-test           # checks the published test vectors
python3 examples/receiver-python/receiver.py --self-test
```

Full contract, status-code handling and key rotation: [docs/wire-protocol.md](docs/wire-protocol.md).

## Running in production

```sh
export DATABASE_URL=postgres://hookrelay:...@db:5432/hookrelay
export HOOKRELAY_MASTER_KEY="$(openssl rand -base64 32)"   # keep it in a secret store
export HOOKRELAY_ALLOWED_DESTINATIONS=hooks.partner-a.example:443,api.partner-b.example:443
export NODE_ENV=production

npx hookrelay migrate
npx hookrelay bootstrap --name "Acme" --admin-email ops@acme.example   # prints the API key once
npx hookrelay api        # one or more
npx hookrelay worker     # as many as you need
```

Put HTTPS in front of the API. Every setting, the metrics to alert on, backup and restore, and
what to do when a receiver is down are in the [operations runbook](docs/operations.md).
The threat model is in [docs/security-model.md](docs/security-model.md).

## Testing

```sh
npm run lint && npm run typecheck && npm test                 # 350+ tests, about two minutes
HOOKRELAY_TEST_DATABASE_URL=postgres://... npm test          # also runs the PostgreSQL tests
```

| Area | What is checked |
| --- | --- |
| Policy, retry, signing | Table tests for every address class and URL rule, every status code and `Retry-After` form, published signing vectors |
| Transport | DNS pinning, rebinding, timeouts, body cap, TLS with a test CA generated at run time |
| Worker | Tenant fairness, exact caps across workers, pause between claim and send, expiry, purged payloads, missing keys, heartbeats, replay limits |
| API | OpenAPI contract, permissions per route, error shape, security headers, tenant isolation matrix |
| Accounts | Cookies, CSRF, roles, re-auth, idle and absolute expiry, lockout |
| Operations | Backup tamper detection, wrong key, restore, CLI end to end, retention |
| PostgreSQL | Two and four separate connection pools: no double claims, exact caps, backup into PGlite |

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint, typecheck and tests on Node
22 and 24, the PostgreSQL tests against a `postgres:16` service, the demo, the example receivers,
a served-dashboard smoke test, and a Docker build with a health check.

## Benchmarks

`npm run bench` runs 1,200 deliveries against local fake receivers in three scenarios. On a
4-vCPU container the worker drained healthy receivers at about 317 deliveries per second, and
with receivers that fail twice per delivery every delivery still succeeded with exactly three
attempts each, spread out by backoff.

![Deliveries finished over time](docs/img/bench-drain.svg)

Method and caveats: [docs/benchmarks.md](docs/benchmarks.md).

## Project layout

```text
src/
  api/app.ts          routes, validation, auth, OpenAPI from the route table
  store.ts            tenant-scoped data access: ingest, endpoints, keys, replay, audit
  worker/             claim / send / finalize, DNS-pinned transport
  domain/             retry, signing, destination policy (pure functions)
  auth/               passwords, sessions, roles
  backup.ts retention.ts secrets.ts obs/ receiver/ cli.ts
dashboard/            React 19 + Vite operator UI (builds into public/)
migrations/           plain SQL
examples/             Node and Python receivers, test vectors, sample events
scripts/              benchmark, OpenAPI export, screenshots
tests/                node:test suites
docs/                 architecture, protocol, API, operations, security, ADRs
```

## Docs

[Architecture](docs/architecture.md) · [Wire protocol](docs/wire-protocol.md) ·
[API guide](docs/api.md) · [OpenAPI](docs/openapi.json) · [Operations](docs/operations.md) ·
[Security model](docs/security-model.md) · [Plan coverage](docs/plan-coverage.md) ·
[Benchmarks](docs/benchmarks.md) · [ADRs](docs/adr/) · [Changelog](CHANGELOG.md) ·
[Security policy](SECURITY.md)

## License

[MIT](LICENSE)

---

Part of [my software portfolio](https://ariovistas.github.io): projects across AI, security, cloud, DevOps, backend and web.
