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

ALTER TABLE download_events ADD COLUMN artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT;
ALTER TABLE download_events ADD COLUMN product_version TEXT;
ALTER TABLE download_events ADD COLUMN usage_period_start TEXT;

CREATE TABLE request_nonces (
  key_thumbprint TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (key_thumbprint, nonce)
) STRICT;

CREATE INDEX artifacts_lookup_idx ON artifacts (product_id, product_version, delivery_type);
CREATE INDEX request_nonces_expires_idx ON request_nonces (expires_at);
