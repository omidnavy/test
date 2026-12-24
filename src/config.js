import { resolve } from 'node:path';

function readPort(value) {
  const port = Number(value ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DISTRIBUTOR_PORT must be an integer between 1 and 65535');
  }
  return port;
}

function readSecret(value, name) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || Buffer.byteLength(value) < 32) {
    throw new Error(name + ' must contain at least 32 bytes when configured');
  }
  return value;
}

export function loadConfig(environment = process.env) {
  const host = environment.DISTRIBUTOR_HOST ?? '127.0.0.1';
  if (typeof host !== 'string' || host.trim() === '') {
    throw new Error('DISTRIBUTOR_HOST must not be empty');
  }

  const databasePath = environment.DISTRIBUTOR_DB_PATH ?? './data/distributor.sqlite';
  if (typeof databasePath !== 'string' || databasePath.trim() === '') {
    throw new Error('DISTRIBUTOR_DB_PATH must not be empty');
  }

  const artifactPath = environment.DISTRIBUTOR_ARTIFACTS_PATH ?? './artifacts';
  if (typeof artifactPath !== 'string' || artifactPath.trim() === '') {
    throw new Error('DISTRIBUTOR_ARTIFACTS_PATH must not be empty');
  }

  return {
    host,
    port: readPort(environment.DISTRIBUTOR_PORT),
    databasePath: resolve(databasePath),
    artifactPath: resolve(artifactPath),
    adminToken: readSecret(environment.DISTRIBUTOR_ADMIN_TOKEN, 'DISTRIBUTOR_ADMIN_TOKEN'),
    licensePepper: readSecret(environment.DISTRIBUTOR_LICENSE_PEPPER, 'DISTRIBUTOR_LICENSE_PEPPER'),
  };
}
