CREATE TABLE licenses (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL UNIQUE,
  key_hash BLOB NOT NULL UNIQUE,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('free', 'pro', 'business', 'enterprise')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
  starts_at TEXT NOT NULL,
  expires_at TEXT,
  max_nodes INTEGER NOT NULL CHECK (max_nodes > 0),
  allow_clustering INTEGER NOT NULL DEFAULT 0 CHECK (allow_clustering IN (0, 1)),
  allow_distributed_services INTEGER NOT NULL DEFAULT 0 CHECK (allow_distributed_services IN (0, 1)),
  support_level TEXT NOT NULL DEFAULT 'none' CHECK (support_level IN ('none', 'standard', 'priority', 'custom')),
  quota_bytes_per_period INTEGER CHECK (quota_bytes_per_period IS NULL OR quota_bytes_per_period >= 0),
  quota_period TEXT NOT NULL DEFAULT 'monthly' CHECK (quota_period IN ('monthly', 'yearly', 'lifetime')),
  max_downloads_per_period INTEGER CHECK (max_downloads_per_period IS NULL OR max_downloads_per_period >= 0),
  max_concurrent_downloads INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrent_downloads > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (expires_at IS NULL OR expires_at > starts_at)
) STRICT;

CREATE TABLE deployments (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  clustering_enabled INTEGER NOT NULL DEFAULT 0 CHECK (clustering_enabled IN (0, 1)),
  distributed_services_enabled INTEGER NOT NULL DEFAULT 0 CHECK (distributed_services_enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (license_id, name)
) STRICT;

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  deployment_id TEXT NOT NULL REFERENCES deployments(id) ON DELETE RESTRICT,
  public_key TEXT NOT NULL,
  key_thumbprint TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  operating_system TEXT NOT NULL,
  architecture TEXT NOT NULL,
  cpu_vendor TEXT,
  cpu_model TEXT,
  cpu_features_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cpu_features_json)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (license_id, public_key)
) STRICT;

CREATE TABLE usage_periods (
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  bytes_reserved INTEGER NOT NULL DEFAULT 0 CHECK (bytes_reserved >= 0),
  bytes_transferred INTEGER NOT NULL DEFAULT 0 CHECK (bytes_transferred >= 0),
  downloads_completed INTEGER NOT NULL DEFAULT 0 CHECK (downloads_completed >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (license_id, period_start),
  CHECK (period_end > period_start)
) STRICT;

CREATE TABLE download_events (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL,
  delivery_type TEXT NOT NULL CHECK (delivery_type IN ('oci', 'native')),
  requested_profile TEXT,
  selected_profile TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes >= 0),
  bytes_transferred INTEGER NOT NULL DEFAULT 0 CHECK (bytes_transferred >= 0),
  status TEXT NOT NULL CHECK (status IN ('authorized', 'streaming', 'completed', 'interrupted', 'rejected')),
  started_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('administrator', 'license', 'installation', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX nodes_license_status_idx ON nodes (license_id, status);
CREATE INDEX deployments_license_idx ON deployments (license_id);
CREATE INDEX download_events_license_started_idx ON download_events (license_id, started_at);
CREATE INDEX download_events_node_started_idx ON download_events (node_id, started_at);
CREATE INDEX audit_events_subject_created_idx ON audit_events (subject_type, subject_id, created_at);
