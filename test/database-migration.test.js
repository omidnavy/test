import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';

const legacySchemaPath = new URL('./fixtures/schema-v1.sql', import.meta.url);
const integrityMigrationPath = new URL('../src/migrations/002-integrity.sql', import.meta.url);

async function createVersionOneDatabase(databasePath, { mismatchedNode = false } = {}) {
  const database = new Database(databasePath);
  try {
    database.pragma('foreign_keys = ON');
    database.exec(await readFile(legacySchemaPath, 'utf8'));

    const now = '2026-12-24T00:00:00.000Z';
    const insertLicense = database.prepare(`
      INSERT INTO licenses (
        id, key_id, key_hash, plan_code, status, starts_at, max_nodes,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertLicense.run(
      'license-1', 'key-1', Buffer.from('hash-1'), 'business',
      'active', now, 5, now, now,
    );
    insertLicense.run(
      'license-2', 'key-2', Buffer.from('hash-2'), 'pro',
      'active', now, 2, now, now,
    );

    database.prepare(`
      INSERT INTO deployments (id, license_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('deployment-1', 'license-1', 'Production', now, now);
    database.prepare(`
      INSERT INTO deployments (id, license_id, name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('deployment-2', 'license-2', 'Production', now, now);

    database.prepare(`
      INSERT INTO nodes (
        id, license_id, deployment_id, public_key, key_thumbprint, name,
        operating_system, architecture, cpu_features_json,
        first_seen_at, last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'node-1', 'license-1', mismatchedNode ? 'deployment-2' : 'deployment-1',
      'public-1', 'thumbprint-1', 'Edge node', 'debian', 'x86_64',
      '["avx2"]', now, now, now, now,
    );

    database.prepare(`
      INSERT INTO download_events (
        id, license_id, node_id, product_id, delivery_type, selected_profile,
        artifact_sha256, expected_bytes, bytes_transferred, status,
        started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'download-1', 'license-1', 'node-1', 'haproxy', 'oci',
      'broadwell', 'a'.repeat(64), 1024, 1024, 'completed', now, now,
    );

    database.pragma('user_version = 1');
  } finally {
    database.close();
  }
}

async function createVersionTwoDatabase(databasePath) {
  await createVersionOneDatabase(databasePath);

  const database = new Database(databasePath);
  try {
    database.pragma('foreign_keys = OFF');
    database.exec('BEGIN IMMEDIATE');
    database.exec(await readFile(integrityMigrationPath, 'utf8'));
    database.pragma('user_version = 2');
    database.exec('COMMIT');
  } finally {
    database.close();
  }
}

test('migrates v1 data through v5 and preserves license and download history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'distributor-migration-'));
  const databasePath = join(directory, 'distributor.sqlite');
  await createVersionOneDatabase(databasePath);

  const database = await openDatabase(databasePath);
  try {
    assert.equal(database.pragma('user_version', { simple: true }), 5);
    assert.equal(database.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(
      database.prepare('SELECT plan_code FROM licenses WHERE id = ?').get('license-1').plan_code,
      'business',
    );
    assert.equal(
      database.prepare('SELECT allow_standalone FROM licenses WHERE id = ?').get('license-1').allow_standalone,
      1,
    );
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM nodes').get().count, 1);
    const event = database.prepare('SELECT * FROM download_events WHERE id = ?').get('download-1');
    assert.equal(event.status, 'completed');
    assert.equal(event.artifact_id, null);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM request_nonces").get().count, 0);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('migrates v2 schema through v5 and adds standalone entitlement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'distributor-v2-migration-'));
  const databasePath = join(directory, 'distributor.sqlite');
  await createVersionTwoDatabase(databasePath);

  const database = await openDatabase(databasePath);
  try {
    assert.equal(database.pragma('user_version', { simple: true }), 5);
    assert.equal(
      database.prepare('SELECT plan_code FROM licenses WHERE id = ?').get('license-1').plan_code,
      'business',
    );
    assert.equal(
      database.prepare('SELECT allow_standalone FROM licenses WHERE id = ?').get('license-1').allow_standalone,
      1,
    );
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('refuses to migrate legacy cross-license node relationships', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'distributor-invalid-migration-'));
  const databasePath = join(directory, 'distributor.sqlite');
  await createVersionOneDatabase(databasePath, { mismatchedNode: true });

  try {
    await assert.rejects(
      openDatabase(databasePath),
      /node node-1 belongs to a different license than its deployment/,
    );

    const database = new Database(databasePath);
    try {
      assert.equal(database.pragma('user_version', { simple: true }), 1);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
