# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | yes |
| 0.1.0-beta | no |

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private
vulnerability reporting ("Report a vulnerability" on the repository's Security tab).

Include what you found, how to reproduce it, and the impact you expect. You can expect an
acknowledgement within a week. Please give us a reasonable time to fix it before you disclose it.

## Scope

In scope: the API, worker, dashboard, CLI, Docker image and the example receivers in this
repository. Particularly interesting: ways to make HookRelay request addresses outside the
allow-list, cross-tenant access, signature bypasses, and secrets appearing in logs, backups or
API responses.

Out of scope: denial of service by an authenticated tenant within its quotas, findings that need
the master key or database access, and issues in dependencies without a working exploit here.

## Hardening checklist for operators

- Run with `NODE_ENV=production`, behind HTTPS, with `HOOKRELAY_SECURE_COOKIES=1` (on by default
  in production).
- Generate the master key with `openssl rand -base64 32`, keep it in a secret store, and keep it
  away from your backups.
- Keep `HOOKRELAY_ALLOWED_DESTINATIONS` as narrow as possible.
- Protect `/metrics` with `HOOKRELAY_METRICS_TOKEN` if it is reachable beyond loopback.
- Replace every development value in `compose.yaml` before using it outside your machine.

The threat model and the defences in place are described in
[docs/security-model.md](docs/security-model.md).
