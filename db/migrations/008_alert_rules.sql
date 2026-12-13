-- Alert rules created in the dashboard. Each one posts to its own webhook.
BEGIN;

CREATE TABLE alert_rules (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       int         NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name             text        NOT NULL,
  metric           text        NOT NULL,
  op               text        NOT NULL CHECK (op IN ('>', '<')),
  threshold        float8      NOT NULL,
  for_minutes      int         NOT NULL DEFAULT 5 CHECK (for_minutes BETWEEN 1 AND 1440),
  route            text        NOT NULL DEFAULT '',
  target           text        NOT NULL DEFAULT '',
  min_requests     int         NOT NULL DEFAULT 20,
  webhook_url      text        NOT NULL,
  enabled          boolean     NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  last_test_at     timestamptz,
  last_test_status text
);
CREATE UNIQUE INDEX alert_rules_name ON alert_rules (project_id, lower(name));

-- What happened to the webhook call when an alert fired ("200", or "failed").
ALTER TABLE alert_events ADD COLUMN delivery text;

COMMIT;
