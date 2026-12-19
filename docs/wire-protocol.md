# Wire protocol (v1)

Every delivery is an HTTP `POST` with the original event body and these headers:

| Header | Example | Meaning |
| --- | --- | --- |
| `HookRelay-Delivery-Id` | `dlv_ryq76g7xq41n` | Stable across retries and replays. **Deduplicate on this.** |
| `HookRelay-Event-Id` | `evt_asp0681dwc76` | The event; several endpoints share it. |
| `HookRelay-Timestamp` | `1767225600` | Unix seconds when this attempt was signed. |
| `HookRelay-Key-Id` | `key_ee4d0f…` | Which endpoint key signed it (useful during rotation). |
| `HookRelay-Signature` | `v1=wn3t7gz…` | Base64 HMAC-SHA256, see below. |
| `Content-Type` | `application/json` | |
| `User-Agent` | `HookRelay/1.0` | |

## Signature

```text
signed_content = delivery_id + "." + timestamp + "." + raw_body_bytes
signature      = "v1=" + base64( HMAC-SHA256( key_bytes, signed_content ) )
key_bytes      = base64_decode( secret without the "whsec_" prefix )
```

Rules for receivers:

1. Use the **raw body bytes** exactly as received. Parsing and re-serialising JSON changes
   whitespace and key order and breaks the signature.
2. Reject timestamps more than 300 seconds from your clock.
3. Compare in constant time.
4. The header may hold several space-separated `v1=` values; accept if any matches any of your
   current secrets.
5. Answer `2xx` only after your work is committed. Answer quickly; slow answers are timeouts.

Working receivers: [`examples/receiver-node/server.mjs`](../examples/receiver-node/server.mjs)
and [`examples/receiver-python/receiver.py`](../examples/receiver-python/receiver.py). Both run
`--self-test` against [`examples/test-vectors.json`](../examples/test-vectors.json), whose keys
are fixed test values.

This is HookRelay's own contract; it is not claimed to be compatible with any other webhook
signing scheme.

## How your answer is treated

| Response | Outcome | Retried? |
| --- | --- | --- |
| `2xx` | SUCCESS | no |
| `408`, `429`, `500`, `502`, `503`, `504` | TRANSIENT | yes, with backoff; `Retry-After` (seconds or HTTP date) is honoured as a minimum delay, up to 1 hour; a longer hint ends the delivery |
| timeout, connection reset, DNS failure | TRANSIENT, marked uncertain (the receiver may have acted) | yes |
| `3xx` | PERMANENT (redirects are never followed) | no |
| `410 Gone` and other `4xx`, `501`, `505` | PERMANENT | no |
| destination blocked by policy, TLS validation failure | PERMANENT | no |

Backoff is full-jitter exponential: `max(random(0, min(max_delay, base * 2^(attempt-1))), retry_after)`,
bounded by `max_attempts` (default 8) and the retry window (default 24 hours). Defaults: base 2 s,
max delay 15 min.

## Key rotation without downtime

1. `POST /endpoints/{id}/keys` stages a new key and shows its secret once.
2. Add it to the receiver next to the old one (comma-separated in the examples).
3. `POST /endpoints/{id}/keys/{keyId}/activate`. New attempts are signed with the new key;
   `HookRelay-Key-Id` tells you which.
4. Remove the old secret from the receiver.

Revoking the active key pauses the endpoint, so nothing is ever sent unsigned.
