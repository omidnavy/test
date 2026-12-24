import Database from 'better-sqlite3';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const schemaPath = new URL('./schema.sql', import.meta.url);
const integrityMigrationPath = new URL('./migrations/002-integrity.sql', import.meta.url);
const entitlementMigrationPath = new URL('./migrations/003-business-entitlements.sql', import.meta.url);
const artifactMigrationPath = new URL('./migrations/004-artifacts.sql', import.meta.url);
const downloadExpiryMigrationPath = new URL('./migrations/005-download-expiry.sql', import.meta.url);
const supportedSchemaVersion = 5;

function rollback(database) {
  if (database.inTransaction) {
    database.exec('ROLLBACK');
  }
}

function assertValidLegacyRelationships(database) {
  const invalidNode = database.prepare(`
    SELECT nodes.id
    FROM nodes
    JOIN deployments ON deployments.id = nodes.deployment_id
    WHERE nodes.license_id <> deployments.license_id
    LIMIT 1
  `).get();

  if (invalidNode) {
    throw new Error(
      'Cannot migrate database: node ' + invalidNode.id +
      ' belongs to a different license than its deployment',
    );
  }

  const invalidDownload = database.prepare(`
    SELECT download_events.id
    FROM download_events
    JOIN nodes ON nodes.id = download_events.node_id
    WHERE download_events.license_id <> nodes.license_id
    LIMIT 1
  `).get();

  if (invalidDownload) {
    throw new Error(
      'Cannot migrate database: download event ' + invalidDownload.id +
      ' belongs to a different license than its node',
    );
  }
}

async function applyMigration(database, path, fromVersion, toVersion) {
  const migration = await readFile(path, 'utf8');

  database.pragma('foreign_keys = OFF');
  try {
    database.exec('BEGIN IMMEDIATE');
    const version = database.pragma('user_version', { simple: true });

    if (version === fromVersion) {
      if (fromVersion === 1) {
        assertValidLegacyRelationships(database);
      }

      database.exec(migration);
      database.pragma('user_version = ' + toVersion);
    } else if (version > supportedSchemaVersion) {
      throw new Error('Database schema was upgraded beyond this Distributor version');
    }

    const violations = database.pragma('foreign_key_check');
    if (violations.length > 0) {
      throw new Error('Database migration would leave invalid foreign-key relationships');
    }

    database.exec('COMMIT');
  } catch (error) {
    rollback(database);
    throw error;
  } finally {
    database.pragma('foreign_keys = ON');
  }
}

async function initializeSchema(database) {
  let version = database.pragma('user_version', { simple: true });

  if (version > supportedSchemaVersion) {
    throw new Error(
      'Database schema version ' + version +
      ' is newer than this Distributor supports (' + supportedSchemaVersion + ')',
    );
  }

  if (version === 0) {
    const schema = await readFile(schemaPath, 'utf8');

    database.exec('BEGIN IMMEDIATE');
    try {
      version = database.pragma('user_version', { simple: true });
      if (version === 0) {
        database.exec(schema);
        database.pragma('user_version = ' + supportedSchemaVersion);
      } else if (version > supportedSchemaVersion) {
        throw new Error('Database schema was upgraded beyond this Distributor version');
      }
      database.exec('COMMIT');
    } catch (error) {
      rollback(database);
      throw error;
    }
  }

  version = database.pragma('user_version', { simple: true });
  if (version === 1) {
    await applyMigration(database, integrityMigrationPath, 1, 2);
  }

  version = database.pragma('user_version', { simple: true });
  if (version === 2) {
    await applyMigration(database, entitlementMigrationPath, 2, 3);
  }

  version = database.pragma('user_version', { simple: true });
  if (version === 3) {
    await applyMigration(database, artifactMigrationPath, 3, 4);
  }

  version = database.pragma('user_version', { simple: true });
  if (version === 4) {
    await applyMigration(database, downloadExpiryMigrationPath, 4, 5);
  }

  version = database.pragma('user_version', { simple: true });
  if (version !== supportedSchemaVersion) {
    throw new Error('No migration path exists for database schema version ' + version);
  }
}

export async function openDatabase(databasePath) {
  if (typeof databasePath !== 'string' || databasePath.trim() === '') {
    throw new Error('A SQLite database path is required');
  }

  if (databasePath !== ':memory:') {
    await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  }

  const database = new Database(databasePath, {
    timeout: 5000,
    fileMustExist: false,
  });

  try {
    if (databasePath !== ':memory:') {
      await chmod(databasePath, 0o600);
    }

    database.pragma('foreign_keys = ON');
    database.pragma('journal_mode = WAL');
    database.pragma('synchronous = FULL');
    database.pragma('busy_timeout = 5000');
    database.pragma('trusted_schema = OFF');

    await initializeSchema(database);

    const violations = database.pragma('foreign_key_check');
    if (violations.length > 0) {
      throw new Error('Database contains invalid foreign-key relationships');
    }

    database.prepare('SELECT 1').get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
