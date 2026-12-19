# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-18

### Added
- **Worker:** exact global and per-destination concurrency caps across any number of workers,
  per-tenant share of each claim batch, release (no attempt) when an endpoint is paused between
  claim and send, retry-window expiry, worker heartbeats and graceful shutdown.
- **Outbound transport:** DNS resolved per request with every address checked and the connection
  pinned to it, TLS with SNI, separate connect and total timeouts, 8 KiB response cap, optional
  extra CA bundle.
- **Signing keys:** keys per endpoint with stage, activate and revoke; `HookRelay-Key-Id` header;
  secrets encrypted with AES-256-GCM under a master key (`HOOKRELAY_MASTER_KEY` or `_FILE`).
- **Endpoints:** version history, `ETag` and `If-Match`, pause/resume, disable/enable with
  reasons, per-endpoint health (success rate, p95).
- **Replay:** bulk replay per endpoint with `Idempotency-Key`, limit of 3 manual replays per
  delivery, clear refusals (`payload_expired`, `endpoint_inactive`, `replay_limit`).
- **Dashboard (React 19 + Vite):** overview with throughput chart, endpoints, deliveries with
  attempt timeline and replay, events with payload preview, audit log, settings (quotas,
  retention, workers, API keys, users).
- **Accounts:** dashboard users with admin/operator/viewer roles, scrypt passwords, sessions with
  CSRF tokens, idle and absolute expiry, re-authentication for sensitive actions, login lockout.
  API keys with scopes and expiry.
- **Tenancy:** per-tenant event-rate quota and backlog cap.
- **Operations:** retention job, logical backup / verify / restore (PGlite and PostgreSQL in
  either direction), Prometheus metrics, readiness with schema version and live workers,
  redacting JSON logger, OpenAPI 3.1 generated from the route table.
- **Packaging:** multi-stage non-root Dockerfile, compose file with PostgreSQL, a migrate step,
  the API and two workers, a demo profile, Makefile, GitHub Actions CI.
- **Examples:** dependency-free receivers in Node.js and Python with `--self-test` against
  published test vectors; sample events; `send-event.sh`.
- **Docs:** architecture with diagrams, wire protocol, API guide, operations runbook, security
  model, plan coverage, benchmarks, ADRs, screenshots.
- **Tests:** from 31 to 350+ (policy tables, retry tables, signing vectors, transport with TLS,
  sessions, endpoints, worker fairness and caps, backup, contract, tenant isolation, CLI,
  examples, PostgreSQL multi-pool tests).

### Changed
- Single-process mode now builds the dashboard from `dashboard/` into `public/`
  (`npm run build:web`).
- One-shot CLI commands print JSON on stdout and log to stderr.

## [0.1.0-beta] - 2026-12-17

### Added
- First working slice: durable idempotent ingest, signed delivery with retries, audited replay,
  demo receiver, minimal dashboard and a scripted demo.
