# ADR 0001: PostgreSQL is the queue

**Status:** accepted

## Context
HookRelay must never acknowledge an event it could lose, and every delivery needs a queryable
history. A separate broker (Redis, RabbitMQ, SQS) would add a second system whose state has to be
kept consistent with the database through crashes.

## Decision
Events, deliveries and attempts live in PostgreSQL. Ingest writes the event and all deliveries in
one transaction. Workers claim with `FOR UPDATE SKIP LOCKED` and hold a lease token; results are
written only if the token and generation still match.

## Consequences
- One system to back up and reason about; the API answers `202` only after commit.
- Throughput is bounded by the database. At the scale this project targets (thousands of
  deliveries per minute) that is far from a limit; `tests/postgres.test.ts` and `scripts/bench.ts`
  exercise it.
- Polling adds up to `HOOKRELAY_POLL_MS` of latency when idle. `LISTEN/NOTIFY` could remove it later.
