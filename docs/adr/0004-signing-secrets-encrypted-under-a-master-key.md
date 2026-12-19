# ADR 0004: Signing secrets are encrypted under a master key outside the database

**Status:** accepted

## Context
HookRelay must be able to sign with each endpoint's secret, so it cannot store only a hash. A
database dump or a backup must not hand out every secret.

## Decision
Each signing secret is encrypted with AES-256-GCM under a 32-byte master key supplied through
`HOOKRELAY_MASTER_KEY`, `HOOKRELAY_MASTER_KEY_FILE`, or (outside production) a 0600 key file in
the data directory. Secrets are shown once when created and never returned again. Backups keep the
ciphertext and record a key check value so a restore with the wrong key is refused before any
row is written.

## Consequences
- Losing the master key makes stored secrets unusable: stage new keys for every endpoint.
- Key rotation for endpoints is built in (stage, activate, revoke). Rotating the master key
  itself is a planned feature, not yet implemented.
