BEGIN;

CREATE EXTENSION IF NOT EXISTS timescaledb;

CREATE TABLE projects (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        text NOT NULL,
  timezone    text NOT NULL DEFAULT 'UTC',   -- defines where a "day" starts
  currency    text NOT NULL DEFAULT 'USD',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sources (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  int NOT NULL REFERENCES projects ON DELETE CASCADE,
  platform    text NOT NULL CHECK (platform IN ('ios','android','web','desktop','backend')),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  key_hash    bytea PRIMARY KEY,             -- SHA-256 of the key; the key itself is never stored
  project_id  int NOT NULL REFERENCES projects ON DELETE CASCADE,
  source_id   int REFERENCES sources ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('write','read')),
  prefix      text NOT NULL,                 -- shown in the dashboard to tell keys apart
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz,
  CHECK ((kind = 'write') = (source_id IS NOT NULL))
);

COMMIT;
