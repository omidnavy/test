ALTER TABLE download_events ADD COLUMN authorization_expires_at TEXT;
CREATE INDEX download_events_authorization_expires_idx
  ON download_events (status, authorization_expires_at);
