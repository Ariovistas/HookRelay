-- HookRelay schema v1 (beta). Forward-only migration.
-- All timestamps are timestamptz (UTC). Composite tenant keys stop rows crossing tenants.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tenants (
  tenant_id  text PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL
);

-- API keys: only a SHA-256 hash of the token is stored, never the raw token.
CREATE TABLE credentials (
  credential_id text PRIMARY KEY,
  tenant_id     text NOT NULL REFERENCES tenants (tenant_id),
  token_hash    text NOT NULL UNIQUE,
  token_prefix  text NOT NULL,
  label         text NOT NULL,
  scopes        text[] NOT NULL,
  created_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);

CREATE TABLE endpoints (
  tenant_id         text NOT NULL REFERENCES tenants (tenant_id),
  endpoint_id       text NOT NULL,
  name              text NOT NULL,
  url               text NOT NULL,
  status            text NOT NULL CHECK (status IN ('ACTIVE', 'DISABLED')),
  version           integer NOT NULL DEFAULT 1,
  key_id            text NOT NULL,
  secret_ciphertext text NOT NULL,   -- AES-256-GCM, never returned after creation
  created_at        timestamptz NOT NULL,
  updated_at        timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, endpoint_id)
);

CREATE TABLE subscriptions (
  tenant_id       text NOT NULL,
  subscription_id text NOT NULL,
  endpoint_id     text NOT NULL,
  event_type      text NOT NULL,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, subscription_id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES endpoints (tenant_id, endpoint_id)
);
CREATE UNIQUE INDEX subscriptions_active_uniq
  ON subscriptions (tenant_id, endpoint_id, event_type) WHERE active;

-- Events keep the exact request bytes: the signature and idempotency contract depend on them.
CREATE TABLE events (
  tenant_id       text NOT NULL REFERENCES tenants (tenant_id),
  event_id        text NOT NULL,
  idempotency_key text NOT NULL,
  event_type      text NOT NULL,
  payload         bytea NOT NULL,
  body_hash       text NOT NULL,
  fanout          integer NOT NULL,
  created_at      timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, event_id),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX events_tenant_created ON events (tenant_id, created_at DESC);

CREATE TABLE deliveries (
  tenant_id     text NOT NULL,
  delivery_id   text NOT NULL,
  event_id      text NOT NULL,
  endpoint_id   text NOT NULL,
  endpoint_version integer NOT NULL,
  target_url    text NOT NULL,
  status        text NOT NULL CHECK (status IN
                  ('PENDING', 'LEASED', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'FAILED_UNKNOWN', 'CANCELLED')),
  generation    integer NOT NULL DEFAULT 1,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL,
  deadline_at   timestamptz NOT NULL,
  next_due_at   timestamptz,
  lease_until   timestamptz,
  lease_token   text,
  last_reason   text,
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, delivery_id),
  UNIQUE (delivery_id),
  UNIQUE (tenant_id, event_id, endpoint_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES events (tenant_id, event_id),
  FOREIGN KEY (tenant_id, endpoint_id) REFERENCES endpoints (tenant_id, endpoint_id),
  -- a lease exists exactly while LEASED; terminal rows never hold a lease
  CHECK ((status = 'LEASED') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  -- only waiting rows are due
  CHECK ((status IN ('PENDING', 'RETRY_WAIT')) = (next_due_at IS NOT NULL))
);
CREATE INDEX deliveries_due ON deliveries (next_due_at, delivery_id)
  WHERE status IN ('PENDING', 'RETRY_WAIT');
CREATE INDEX deliveries_lease ON deliveries (lease_until) WHERE status = 'LEASED';
CREATE INDEX deliveries_tenant_history ON deliveries (tenant_id, created_at DESC);

CREATE TABLE attempts (
  delivery_id  text NOT NULL REFERENCES deliveries (delivery_id),
  generation   integer NOT NULL,
  attempt_no   integer NOT NULL,
  started_at   timestamptz NOT NULL,
  ended_at     timestamptz,
  outcome      text NOT NULL CHECK (outcome IN
                 ('STARTED', 'SUCCESS', 'TRANSIENT', 'PERMANENT', 'UNKNOWN', 'CANCELLED')),
  status_code  integer,
  duration_ms  integer,
  uncertain    boolean NOT NULL DEFAULT false,
  reason       text,
  PRIMARY KEY (delivery_id, generation, attempt_no)
);

-- Operator actions. No payloads or secrets are written here.
CREATE TABLE audit (
  audit_id    text PRIMARY KEY,
  tenant_id   text NOT NULL REFERENCES tenants (tenant_id),
  actor       text NOT NULL,
  action      text NOT NULL,
  target_id   text NOT NULL,
  reason      text,
  action_key  text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL
);
CREATE UNIQUE INDEX audit_action_key ON audit (tenant_id, action, action_key) WHERE action_key IS NOT NULL;

INSERT INTO schema_migrations (version) VALUES (1);
