CREATE TABLE licenses_new (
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

INSERT INTO licenses_new (
  id, key_id, key_hash, plan_code, status, starts_at, expires_at, max_nodes,
  allow_clustering, allow_distributed_services, support_level,
  quota_bytes_per_period, quota_period, max_downloads_per_period,
  max_concurrent_downloads, created_at, updated_at
)
SELECT
  id, key_id, key_hash, plan_code, status, starts_at, expires_at, max_nodes,
  allow_clustering, allow_distributed_services, support_level, quota_bytes_per_period,
  quota_period, max_downloads_per_period, max_concurrent_downloads, created_at, updated_at
FROM licenses;

DROP TABLE licenses;
ALTER TABLE licenses_new RENAME TO licenses;

CREATE UNIQUE INDEX deployments_id_license_uidx ON deployments (id, license_id);

CREATE TABLE nodes_new (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  deployment_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  key_thumbprint TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  operating_system TEXT NOT NULL,
  architecture TEXT NOT NULL,
  cpu_vendor TEXT,
  cpu_model TEXT,
  cpu_features_json TEXT NOT NULL DEFAULT '[]'
    CHECK (
      CASE
        WHEN json_valid(cpu_features_json) THEN json_type(cpu_features_json) = 'array'
        ELSE 0
      END
    ),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (license_id, public_key),
  UNIQUE (id, license_id),
  FOREIGN KEY (deployment_id, license_id)
    REFERENCES deployments(id, license_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO nodes_new (
  id, license_id, deployment_id, public_key, key_thumbprint, name,
  operating_system, architecture, cpu_vendor, cpu_model, cpu_features_json,
  status, first_seen_at, last_seen_at, created_at, updated_at
)
SELECT
  id, license_id, deployment_id, public_key, key_thumbprint, name,
  operating_system, architecture, cpu_vendor, cpu_model, cpu_features_json,
  status, first_seen_at, last_seen_at, created_at, updated_at
FROM nodes;

DROP TABLE nodes;
ALTER TABLE nodes_new RENAME TO nodes;

CREATE TABLE download_events_new (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  delivery_type TEXT NOT NULL CHECK (delivery_type IN ('oci', 'native')),
  requested_profile TEXT,
  selected_profile TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes >= 0),
  bytes_transferred INTEGER NOT NULL DEFAULT 0 CHECK (bytes_transferred >= 0),
  status TEXT NOT NULL CHECK (status IN ('authorized', 'streaming', 'completed', 'interrupted', 'rejected')),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (node_id, license_id)
    REFERENCES nodes(id, license_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO download_events_new (
  id, license_id, node_id, product_id, delivery_type, requested_profile,
  selected_profile, artifact_sha256, expected_bytes, bytes_transferred,
  status, started_at, completed_at
)
SELECT
  id, license_id, node_id, product_id, delivery_type, requested_profile,
  selected_profile, artifact_sha256, expected_bytes, bytes_transferred,
  status, started_at, completed_at
FROM download_events;

DROP TABLE download_events;
ALTER TABLE download_events_new RENAME TO download_events;

CREATE INDEX nodes_license_status_idx ON nodes (license_id, status);
CREATE INDEX download_events_license_started_idx ON download_events (license_id, started_at);
CREATE INDEX download_events_node_started_idx ON download_events (node_id, started_at);
