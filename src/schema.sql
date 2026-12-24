CREATE TABLE licenses (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL UNIQUE,
  key_hash BLOB NOT NULL UNIQUE,
  plan_code TEXT NOT NULL CHECK (plan_code IN ('free', 'pro', 'business', 'enterprise')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended', 'revoked')),
  starts_at TEXT NOT NULL,
  expires_at TEXT,
  max_nodes INTEGER NOT NULL CHECK (max_nodes > 0),
  allow_standalone INTEGER NOT NULL CHECK (allow_standalone IN (0, 1)),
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
  UNIQUE (license_id, name),
  UNIQUE (id, license_id)
) STRICT;

CREATE TABLE nodes (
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

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL,
  product_version TEXT NOT NULL,
  delivery_type TEXT NOT NULL CHECK (delivery_type IN ('oci', 'native')),
  profile TEXT NOT NULL,
  file_name TEXT NOT NULL CHECK (
    length(file_name) > 0
    AND instr(file_name, '/') = 0
    AND instr(file_name, char(92)) = 0
    AND file_name NOT IN ('.', '..')
  ),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  sha256 TEXT NOT NULL CHECK (
    length(sha256) = 64
    AND sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  required_features_json TEXT NOT NULL DEFAULT '[]'
    CHECK (
      CASE
        WHEN json_valid(required_features_json) THEN json_type(required_features_json) = 'array'
        ELSE 0
      END
    ),
  cpu_vendor TEXT CHECK (cpu_vendor IS NULL OR cpu_vendor IN ('intel', 'amd')),
  created_at TEXT NOT NULL,
  UNIQUE (product_id, product_version, delivery_type, profile),
  CHECK (
    (delivery_type = 'native' AND profile = 'native')
    OR (delivery_type = 'oci' AND profile <> 'native')
  )
) STRICT;

CREATE TABLE download_events (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL REFERENCES licenses(id) ON DELETE RESTRICT,
  node_id TEXT NOT NULL,
  artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL,
  product_version TEXT,
  delivery_type TEXT NOT NULL CHECK (delivery_type IN ('oci', 'native')),
  requested_profile TEXT,
  selected_profile TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes >= 0),
  bytes_transferred INTEGER NOT NULL DEFAULT 0 CHECK (bytes_transferred >= 0),
  usage_period_start TEXT,
  authorization_expires_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('authorized', 'streaming', 'completed', 'interrupted', 'rejected')),
  started_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (node_id, license_id)
    REFERENCES nodes(id, license_id) ON DELETE RESTRICT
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

CREATE TABLE request_nonces (
  key_thumbprint TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (key_thumbprint, nonce)
) STRICT;

CREATE TRIGGER deployments_entitlements_insert
BEFORE INSERT ON deployments
WHEN NOT EXISTS (
  SELECT 1
  FROM licenses
  WHERE id = NEW.license_id
    AND (NEW.clustering_enabled = 0 OR allow_clustering = 1)
    AND (NEW.distributed_services_enabled = 0 OR allow_distributed_services = 1)
    AND (
      NEW.clustering_enabled = 1
      OR NEW.distributed_services_enabled = 1
      OR allow_standalone = 1
    )
)
BEGIN
  SELECT RAISE(ABORT, 'deployment exceeds license entitlements');
END;

CREATE TRIGGER deployments_entitlements_update
BEFORE UPDATE OF license_id, clustering_enabled, distributed_services_enabled ON deployments
WHEN NOT EXISTS (
  SELECT 1
  FROM licenses
  WHERE id = NEW.license_id
    AND (NEW.clustering_enabled = 0 OR allow_clustering = 1)
    AND (NEW.distributed_services_enabled = 0 OR allow_distributed_services = 1)
    AND (
      NEW.clustering_enabled = 1
      OR NEW.distributed_services_enabled = 1
      OR allow_standalone = 1
    )
)
BEGIN
  SELECT RAISE(ABORT, 'deployment exceeds license entitlements');
END;

CREATE TRIGGER licenses_entitlements_update
BEFORE UPDATE OF allow_standalone, allow_clustering, allow_distributed_services ON licenses
WHEN EXISTS (
  SELECT 1
  FROM deployments
  WHERE license_id = OLD.id
    AND (
      (clustering_enabled = 1 AND NEW.allow_clustering = 0)
      OR (distributed_services_enabled = 1 AND NEW.allow_distributed_services = 0)
      OR (
        clustering_enabled = 0
        AND distributed_services_enabled = 0
        AND NEW.allow_standalone = 0
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'license entitlements conflict with existing deployments');
END;

CREATE INDEX nodes_license_status_idx ON nodes (license_id, status);
CREATE INDEX deployments_license_idx ON deployments (license_id);
CREATE INDEX download_events_license_started_idx ON download_events (license_id, started_at);
CREATE INDEX download_events_node_started_idx ON download_events (node_id, started_at);
CREATE INDEX download_events_authorization_expires_idx ON download_events (status, authorization_expires_at);
CREATE INDEX audit_events_subject_created_idx ON audit_events (subject_type, subject_id, created_at);
CREATE INDEX artifacts_lookup_idx ON artifacts (product_id, product_version, delivery_type);
CREATE INDEX request_nonces_expires_idx ON request_nonces (expires_at);
