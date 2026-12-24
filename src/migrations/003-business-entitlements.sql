CREATE TABLE licenses_new (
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

INSERT INTO licenses_new (
  id, key_id, key_hash, plan_code, status, starts_at, expires_at, max_nodes,
  allow_standalone, allow_clustering, allow_distributed_services, support_level,
  quota_bytes_per_period, quota_period, max_downloads_per_period,
  max_concurrent_downloads, created_at, updated_at
)
SELECT
  id, key_id, key_hash,
  CASE plan_code WHEN 'commercial' THEN 'business' ELSE plan_code END,
  status, starts_at, expires_at, max_nodes,
  1, allow_clustering, allow_distributed_services, support_level,
  quota_bytes_per_period, quota_period, max_downloads_per_period,
  max_concurrent_downloads, created_at, updated_at
FROM licenses;

DROP TABLE licenses;
ALTER TABLE licenses_new RENAME TO licenses;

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
