# Coverage of the design plan

The design plan defines fifteen mandatory
capabilities, C001 to C015. This table maps each one to the code and the tests that exercise it.
"Done" means implemented and tested locally; the last column lists what is still open.

| ID | Capability | Status | Where | Tests | Open |
| --- | --- | --- | --- | --- | --- |
| C001 | API authentication and tenant authorization | Done | `src/store.ts` (keys, scopes), `src/auth/` (sessions, roles, re-auth) | `api`, `sessions`, `isolation`, `contract` | SSO / MFA |
| C002 | Endpoint and subscription configuration | Done | endpoints with versions + `If-Match`, pause/resume/disable/enable, subscriptions | `endpoints` | |
| C003 | Event ingestion and validation | Done | `POST /events`: size limit, schema, raw bytes kept | `api`, `contract` | JSON Schema per event type |
| C004 | Idempotency and durable persistence | Done | unique (tenant, key) + byte comparison, one transaction | `api`, `delivery` | |
| C005 | Delivery scheduler and claim recovery | Done | leases, fencing, `SKIP LOCKED`, advisory-lock caps, tenant fairness, recovery | `worker`, `delivery`, `postgres` | |
| C006 | Outbound destination policy and resource bounds | Done | allow-list, address classes, DNS pinning, timeouts, body cap | `policy`, `transport` | |
| C007 | Signed requests and receiver verification | Done | `src/domain/signing.ts`, key rotation, examples in Node and Python | `signing`, `examples` | |
| C008 | Retry classification and bounded backoff | Done | `src/domain/retry.ts` | `retry`, `delivery` | |
| C009 | Attempt history and terminal states | Done | `attempts` table, timeline API and UI, uncertain flag | `delivery`, `worker` | |
| C010 | Authorized replay and audit | Done | single and bulk replay, reasons, idempotency, limits, audit log | `worker`, `endpoints` | |
| C011 | Operational dashboard and query API | Done | React dashboard (7 pages), cursor pagination, filters | `contract`, screenshots | Browser end-to-end tests |
| C012 | Metrics, health and redacted diagnostics | Done | `/metrics`, `/health/*`, redacting logger | `observability`, `worker` | |
| C013 | Retention and secret lifecycle | Done | retention job, encrypted secrets, backup/verify/restore | `backup`, `secrets`, `cli` | KMS integration |
| C014 | Installation and sample receiver | Done | Dockerfile, compose (api + 2 workers + PostgreSQL), CLI bootstrap, examples | `cli`, `examples`; image and compose started locally | Helm chart |
| C015 | Verification and benchmark harness | Done | 350+ tests, CI workflow, `scripts/bench.ts` | all | CI run on GitHub |

## Acceptance scenarios from the plan, as runnable checks

`npm run demo` runs the plan's acceptance story end to end against local fake receivers and
prints a pass/fail line per check: registration refusal for disallowed destinations,
idempotent ingest, tenant isolation, delivery with retries, permanent failure on `410`,
receiver-side deduplication, signature verification, audited replay, key rotation, DNS and IP
denial, pause and resume, session CSRF and viewer limits, tenant quota, metrics, audit, and
backup verification with the right and wrong key.

## Deliberate differences from the plan

- The plan leaves the database open between PostgreSQL and an embedded option. HookRelay supports
  both: PGlite for the single-process mode and tests, PostgreSQL for split processes. Backups move
  between them.
- Plan section S06 asks for feasibility experiments. Their results are folded into the test
  suite (`postgres.test.ts` for multi-pool claiming, `transport.test.ts` for DNS pinning and TLS)
  rather than kept as separate scripts.
