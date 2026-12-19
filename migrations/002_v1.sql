-- HookRelay schema v2 (1.0). Forward-only. Adds operator users and sessions, endpoint versions,
-- signing-key lifecycle, tenant quotas and retention settings, worker heartbeats, payload retention.

-- ---------- tenant settings and quota counter (one locked row per tenant) ----------
ALTER TABLE tenants ADD COLUMN events_per_minute       integer NOT NULL DEFAULT 6000;
ALTER TABLE tenants ADD COLUMN backlog_cap             integer NOT NULL DEFAULT 10000;
ALTER TABLE tenants ADD COLUMN payload_retention_days  integer NOT NULL DEFAULT 30;
ALTER TABLE tenants ADD COLUMN metadata_retention_days integer NOT NULL DEFAULT 90;
ALTER TABLE tenants ADD COLUMN quota_window_start      timestamptz;
ALTER TABLE tenants ADD COLUMN quota_window_count      integer NOT NULL DEFAULT 0;
ALTER TABLE tenants ADD CONSTRAINT tenants_retention_order CHECK (metadata_retention_days >= payload_retention_days);

-- ---------- API keys: expiry and last use ----------
ALTER TABLE credentials ADD COLUMN expires_at   timestamptz;
ALTER TABLE credentials ADD COLUMN last_used_at timestamptz;

-- ---------- operator users and sessions (dashboard) ----------
CREATE TABLE users (
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id),
  user_id       text NOT NULL,
  email         text NOT NULL,
  password_hash text NOT NULL,                -- scrypt, see src/auth/passwords.ts
  role          text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  created_at    timestamptz NOT NULL,
  disabled_at   timestamptz,
  PRIMARY KEY (tenant_id, user_id),
  UNIQUE (user_id)
);
CREATE UNIQUE INDEX users_email_uniq ON users (lower(email));

CREATE TABLE sessions (
  session_hash     text PRIMARY KEY,           -- SHA-256 of the cookie value; the raw value is never stored
  tenant_id        text NOT NULL,
  user_id          text NOT NULL,
  csrf_token       text NOT NULL,
  created_at       timestamptz NOT NULL,
  authenticated_at timestamptz NOT NULL,       -- last password check (re-authentication for sensitive actions)
  last_seen_at     timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  revoked_at       timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES users (tenant_id, user_id)
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE login_failures (
  email     text NOT NULL,
  failed_at timestamptz NOT NULL
);
CREATE INDEX login_failures_email ON login_failures (lower(email), failed_at);

-- ---------- endpoint versions: an edit never silently retargets queued work ----------
CREATE TABLE endpoint_versions (
  tenant_id   text NOT NULL,
  endpoint_id text NOT NULL,
  version     integer NOT NULL,
  name        text NOT NULL,
  url         text NOT NULL,
  status      text NOT NULL,
  change      text NOT NULL,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, endpoint_id, version),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES endpoints (tenant_id, endpoint_id)
);
INSERT INTO endpoint_versions (tenant_id, endpoint_id, version, name, url, status, change, created_at)
  SELECT tenant_id, endpoint_id, version, name, url, status, 'migrated', updated_at FROM endpoints;

ALTER TABLE endpoints ADD COLUMN description text NOT NULL DEFAULT '';

-- ---------- signing keys: STAGED -> ACTIVE -> RETIRED, or REVOKED at any time ----------
CREATE TABLE signing_keys (
  tenant_id         text NOT NULL,
  endpoint_id       text NOT NULL,
  key_id            text NOT NULL,
  secret_ciphertext text NOT NULL,             -- AES-256-GCM under the master key; never returned after creation
  status            text NOT NULL CHECK (status IN ('STAGED', 'ACTIVE', 'RETIRED', 'REVOKED')),
  created_at        timestamptz NOT NULL,
  activated_at      timestamptz,
  retired_at        timestamptz,
  revoked_at        timestamptz,
  PRIMARY KEY (tenant_id, endpoint_id, key_id),
  UNIQUE (key_id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES endpoints (tenant_id, endpoint_id)
);
CREATE UNIQUE INDEX signing_keys_one_active ON signing_keys (tenant_id, endpoint_id) WHERE status = 'ACTIVE';
INSERT INTO signing_keys (tenant_id, endpoint_id, key_id, secret_ciphertext, status, created_at, activated_at)
  SELECT tenant_id, endpoint_id, key_id, secret_ciphertext, 'ACTIVE', created_at, created_at FROM endpoints;
ALTER TABLE endpoints DROP COLUMN key_id;
ALTER TABLE endpoints DROP COLUMN secret_ciphertext;
ALTER TABLE endpoints DROP CONSTRAINT IF EXISTS endpoints_status_check;
ALTER TABLE endpoints ADD CONSTRAINT endpoints_status_check CHECK (status IN ('ACTIVE', 'PAUSED', 'DISABLED'));

-- ---------- events: payload retention keeps an idempotency tombstone ----------
ALTER TABLE events ALTER COLUMN payload DROP NOT NULL;
ALTER TABLE events ADD COLUMN payload_bytes     integer NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN payload_purged_at timestamptz;
UPDATE events SET payload_bytes = length(payload) WHERE payload IS NOT NULL;
ALTER TABLE events ADD CONSTRAINT events_payload_or_purged CHECK ((payload IS NULL) = (payload_purged_at IS NOT NULL));

-- ---------- deliveries / attempts: policy version, signing key and worker identity ----------
ALTER TABLE deliveries ADD COLUMN retry_policy text NOT NULL DEFAULT 'v1';
ALTER TABLE deliveries ADD COLUMN manual_replays integer NOT NULL DEFAULT 0;
CREATE INDEX deliveries_tenant_status ON deliveries (tenant_id, status);
CREATE INDEX deliveries_tenant_endpoint ON deliveries (tenant_id, endpoint_id, status);
ALTER TABLE attempts ADD COLUMN key_id    text;
ALTER TABLE attempts ADD COLUMN worker_id text;
CREATE INDEX attempts_ended ON attempts (ended_at);

-- ---------- worker heartbeats (readiness, scheduler visibility) ----------
CREATE TABLE worker_heartbeats (
  worker_id   text PRIMARY KEY,
  hostname    text NOT NULL,
  version     text NOT NULL,
  started_at  timestamptz NOT NULL,
  last_seen   timestamptz NOT NULL,
  in_flight   integer NOT NULL DEFAULT 0,
  finalized   bigint NOT NULL DEFAULT 0,
  stopped_at  timestamptz
);

CREATE INDEX audit_tenant_created ON audit (tenant_id, created_at DESC);

INSERT INTO schema_migrations (version) VALUES (2);
