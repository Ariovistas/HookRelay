# Security model

HookRelay accepts data from tenants and makes HTTP requests to addresses tenants choose. The two
main risks are therefore **using HookRelay to reach things it should not** (server-side request
forgery) and **one tenant seeing or changing another's data**. This page lists what defends
against each threat and where it is tested.

| Threat | Defence | Tests |
| --- | --- | --- |
| Registering an endpoint that points at internal services | Operator allow-list of exact `host:port`; URL rules (https only, no credentials, no IP-literal tricks) at registration and on every change | `policy.test.ts`, `endpoints.test.ts` |
| DNS rebinding (public name resolves to a private address later) | Resolve per request, check **every** address, connect to the checked address only, SNI = original name | `transport.test.ts`, demo "DNS/IP denial" |
| Following a redirect into the network | Redirects are never followed; a 3xx is a permanent failure | `retry.test.ts`, `delivery.test.ts` |
| Slow or huge responses tying up workers | Connect and total timeouts; response body capped at 8 KiB | `transport.test.ts` |
| Cross-tenant reads or changes | Every query is scoped to the caller's tenant; other tenants get `404` | `isolation.test.ts` |
| Leaked API key | Only a SHA-256 hash is stored; keys can expire and be revoked; scopes limit what a key does | `api.test.ts`, `endpoints.test.ts` |
| Leaked database or backup | Signing secrets are AES-256-GCM encrypted under a master key kept outside the database | `secrets.test.ts`, `backup.test.ts` |
| Forged or replayed webhooks at the receiver | HMAC over delivery id, timestamp and exact bytes; 5-minute window; constant-time compare | `signing.test.ts`, `examples.test.ts` |
| Dashboard CSRF | Session cookie is `HttpOnly; SameSite=Strict`; unsafe methods also need `X-CSRF-Token` | `sessions.test.ts` |
| Stolen session doing damage | Idle and absolute expiry; key creation, user changes, bulk replay and settings need a password re-check within 10 minutes | `sessions.test.ts` |
| Password guessing | scrypt hashes; 5 failures in 15 minutes locks the account for that window | `sessions.test.ts` |
| Injected script in the dashboard | Strict CSP (`script-src 'self'`, no inline, no eval), React escaping, no `dangerouslySetInnerHTML` | `contract.test.ts` |
| Secrets in logs | Logger redacts tokens, secrets, cookies, signatures and passwords | `observability.test.ts` |
| Unbounded replay | Replay needs a reason and an `Idempotency-Key`, is limited to 3 manual replays per delivery and 500 per bulk request, and is audited | `worker.test.ts` |
| Noisy tenant starving others | Per-tenant share of each claim batch, per-tenant rate and backlog quotas | `worker.test.ts`, `endpoints.test.ts` |

## What is out of scope

- TLS termination: run HookRelay behind a reverse proxy that terminates HTTPS.
- Single sign-on and multi-factor sign-in for the dashboard.
- Encryption of event payloads at rest beyond what the database provides.
- Protection against an operator who holds both the database and the master key.

Reporting a vulnerability: see [SECURITY.md](../SECURITY.md).
