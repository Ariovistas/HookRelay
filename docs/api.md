# API guide

The full reference is generated from the route table: `GET /api/v1/openapi.json` on a running
server, or [`openapi.json`](openapi.json) in this folder (`npm run openapi` regenerates it).

Authenticate with `Authorization: Bearer hr_...` (API keys) or the dashboard session cookie plus
`X-CSRF-Token` on unsafe methods. Errors always look like:

```json
{ "error": { "code": "invalid_request", "message": "request failed validation", "request_id": "req_ab12cd34", "fields": { "type": "Required" } } }
```

## A full round trip with curl

```sh
export HR=http://127.0.0.1:8080 KEY=hr_...   # from `hookrelay bootstrap` or the demo output

# 1. Register an endpoint. The signing secret is shown once.
curl -s -X POST $HR/api/v1/endpoints -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"name":"orders","url":"https://hooks.example.test/orders","description":"Order service"}'

# 2. Subscribe it to an event type.
curl -s -X POST $HR/api/v1/subscriptions -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"endpoint_id":"ep_...","event_type":"order.created"}'

# 3. Send an event. Repeating the same key and body is safe; a different body with the same key is 409.
curl -s -X POST $HR/api/v1/events -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1001-created" -d '{"type":"order.created","data":{"order_id":"ord_1001"}}'

# 4. Watch it.
curl -s "$HR/api/v1/deliveries?status=FAILED,FAILED_UNKNOWN" -H "Authorization: Bearer $KEY"
curl -s $HR/api/v1/deliveries/dlv_.../attempts -H "Authorization: Bearer $KEY"

# 5. Replay a failure once the receiver is fixed.
curl -s -X POST $HR/api/v1/deliveries/dlv_.../replay -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -H "Idempotency-Key: replay-dlv-1" -d '{"reason":"receiver fixed"}'
```

## Permissions

| Scope | Admin | Operator | Viewer |
| --- | :-: | :-: | :-: |
| `events:read` (lists, details, overview) | ✓ | ✓ | ✓ |
| `events:write` (submit events) | ✓ | ✓ | |
| `deliveries:replay` | ✓ | ✓ | |
| `endpoints:admin` (endpoints, keys, subscriptions) | ✓ | ✓ | |
| `tenant:admin` (API keys, users, settings, audit, payload view) | ✓ | | |

API keys carry an explicit list of scopes chosen when they are created.

## Conventions

- **Pagination:** list routes return `{ data, next_cursor }`; pass `cursor=` for the next page.
- **Optimistic concurrency:** `GET /endpoints/{id}` returns an `ETag`; `PATCH` needs `If-Match`
  (`428` without it, `412` when someone else changed it first). Pause/resume/disable/enable also
  bump the version.
- **Idempotency:** `POST /events`, single replay and bulk replay require `Idempotency-Key`.
- **Re-authentication:** routes marked `x-hookrelay-reauth` in the spec need a password check
  within the last 10 minutes when called from a dashboard session (`403 reauth_required`).
- **Quotas:** `POST /events` answers `429` when a tenant exceeds its events-per-minute quota
  (`rate_limited`) or when its undelivered backlog is at the cap (`backlog_full`). Rejected
  events are counted in `hookrelay_events_rejected_total{reason}`.
