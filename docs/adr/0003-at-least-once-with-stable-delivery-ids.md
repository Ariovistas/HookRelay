# ADR 0003: At-least-once delivery with stable delivery ids

**Status:** accepted

## Context
Exactly-once delivery over HTTP is impossible: a receiver can commit its work and the response
can be lost. Pretending otherwise leads to silent drops.

## Decision
HookRelay guarantees at-least-once delivery and makes duplicates easy to detect: the
`HookRelay-Delivery-Id` stays the same across retries **and** replays (a replay bumps a
generation number internally instead of creating a new delivery). Attempts whose outcome cannot
be known (timeouts, lost connections, expired leases) are marked uncertain so operators can see
them.

## Consequences
- Receivers must deduplicate on the delivery id. Both example receivers show how.
- The dashboard can answer "did this possibly happen twice?" with the uncertain filter.
