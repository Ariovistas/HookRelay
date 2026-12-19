# ADR 0002: Exact concurrency caps with a transaction-scoped advisory lock

**Status:** accepted

## Context
Receivers need protection from bursts: at most N in-flight requests per destination and M in
total, however many workers run. Counting leased rows and claiming in the same statement is racy
under `READ COMMITTED`: two workers can both see room for one more.

## Decision
The claim transaction first takes `pg_advisory_xact_lock(80080001)`, then counts leased rows and
claims. The lock is released at commit, before any HTTP request is made.

## Consequences
- Caps are exact (tested with four separate connection pools against PostgreSQL 16).
- Claims are serialized, but a claim is a few milliseconds of SQL, so this is not the bottleneck;
  the HTTP requests, which take the time, run in parallel.
- PGlite has a single connection, so claims are serialized there anyway; the same code runs on both.
