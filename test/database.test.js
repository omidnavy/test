import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';

function insertLicense(database, id, now, {
  allowStandalone = 1,
  allowClustering = 1,
  allowDistributedServices = 0,
} = {}) {
  database.prepare(`
    INSERT INTO licenses (
      id, key_id, key_hash, plan_code, status, starts_at, max_nodes,
      allow_standalone, allow_clustering, allow_distributed_services,
      support_level, quota_period, max_concurrent_downloads, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, 'key-' + id, Buffer.from('hash-' + id), 'business', 'active',
    now, 8, allowStandalone, allowClustering, allowDistributedServices,
    'standard', 'monthly', 2, now, now,
  );
}

function insertDeployment(database, id, licenseId, now, {
  clusteringEnabled = 1,
  distributedServicesEnabled = 0,
} = {}) {
  database.prepare(`
    INSERT INTO deployments (
      id, license_id, name, clustering_enabled, distributed_services_enabled,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, licenseId, id, clusteringEnabled, distributedServicesEnabled, now, now,
  );
}

function insertNode(database, {
  id,
  licenseId,
  deploymentId,
  publicKey = 'public-' + id,
  thumbprint = 'thumbprint-' + id,
  features = '["avx2"]',
  now,
}) {
  database.prepare(`
    INSERT INTO nodes (
      id, license_id, deployment_id, public_key, key_thumbprint, name,
      operating_system, architecture, cpu_features_json,
      first_seen_at, last_seen_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, licenseId, deploymentId, publicKey, thumbprint, 'Edge node',
    'debian', 'x86_64', features, now, now, now, now,
  );
}

test('creates the schema and enforces ownership and entitlement constraints', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'distributor-db-'));
  const databasePath = join(directory, 'distributor.sqlite');
  const database = await openDatabase(databasePath);

  try {
    assert.equal(database.pragma('user_version', { simple: true }), 5);
    assert.equal(database.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(database.pragma('journal_mode', { simple: true }), 'wal');
    assert.equal(database.pragma('synchronous', { simple: true }), 2);

    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ).all().map((row) => row.name);

    for (const table of [
      'licenses',
      'deployments',
      'nodes',
      'usage_periods',
      'artifacts',
      'download_events',
      'audit_events',
      'request_nonces',
    ]) {
      assert.ok(tables.includes(table), 'missing table: ' + table);
    }

    const now = '2026-12-24T00:00:00.000Z';
    insertLicense(database, 'license-1', now);
    insertLicense(database, 'license-2', now, { allowStandalone: 0 });
    insertDeployment(database, 'deployment-1', 'license-1', now);

    assert.equal(
      database.prepare('SELECT allow_standalone FROM licenses WHERE id = ?').get('license-1').allow_standalone,
      1,
    );

    assert.throws(
      () => insertDeployment(database, 'standalone-not-allowed', 'license-2', now, {
        clusteringEnabled: 0,
      }),
      /deployment exceeds license entitlements/,
    );

    assert.throws(
      () => database.prepare('UPDATE licenses SET allow_clustering = 0 WHERE id = ?').run('license-1'),
      /license entitlements conflict with existing deployments/,
    );

    insertDeployment(database, 'deployment-2', 'license-2', now);
    insertNode(database, {
      id: 'node-1',
      licenseId: 'license-1',
      deploymentId: 'deployment-1',
      now,
    });
    insertNode(database, {
      id: 'node-2',
      licenseId: 'license-2',
      deploymentId: 'deployment-2',
      now,
    });

    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM nodes').get().count, 2);

    assert.throws(() => insertNode(database, {
      id: 'node-wrong-deployment',
      licenseId: 'license-1',
      deploymentId: 'deployment-2',
      now,
    }));

    assert.throws(() => insertNode(database, {
      id: 'node-invalid-features',
      licenseId: 'license-1',
      deploymentId: 'deployment-1',
      features: '{"avx2":true}',
      now,
    }));

    assert.throws(() => database.prepare(`
      INSERT INTO download_events (
        id, license_id, node_id, product_id, delivery_type, selected_profile,
        artifact_sha256, expected_bytes, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'download-wrong-license', 'license-1', 'node-2', 'haproxy', 'oci',
      'broadwell', 'a'.repeat(64), 1024, 'authorized', now,
    ));

    assert.throws(() => database.prepare(`
      INSERT INTO licenses (
        id, key_id, key_hash, plan_code, status, starts_at, max_nodes,
        allow_standalone, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'license-invalid', 'key-invalid', Buffer.from('hash-invalid'),
      'commercial', 'active', now, 1, 1, now, now,
    ));
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
