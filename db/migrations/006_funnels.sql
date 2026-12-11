BEGIN;

-- A funnel is a saved list of steps. Results are always computed from events, never stored.
CREATE TABLE funnels (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   int NOT NULL REFERENCES projects ON DELETE CASCADE,
  name         text NOT NULL,
  steps        jsonb NOT NULL,   -- [{"event": "app_opened", "filter": {"key": "screen", "value": "Home"}}]
  window_hours int NOT NULL,     -- how long after the first step the others may happen
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX funnels_project ON funnels (project_id);

COMMIT;
