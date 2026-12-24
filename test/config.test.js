import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

test('uses safe local defaults', () => {
  const config = loadConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8080);
  assert.match(config.databasePath, /data[/\\]distributor\.sqlite$/);
  assert.match(config.artifactPath, /artifacts$/);
  assert.equal(config.adminToken, null);
  assert.equal(config.licensePepper, null);
});

test('accepts explicit listen, storage, and secret settings', () => {
  const config = loadConfig({
    DISTRIBUTOR_HOST: '0.0.0.0',
    DISTRIBUTOR_PORT: '9090',
    DISTRIBUTOR_DB_PATH: '/var/lib/distributor/state.sqlite',
    DISTRIBUTOR_ARTIFACTS_PATH: '/var/lib/distributor/artifacts',
    DISTRIBUTOR_ADMIN_TOKEN: 'a'.repeat(48),
    DISTRIBUTOR_LICENSE_PEPPER: 'p'.repeat(48),
  });
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.port, 9090);
  assert.equal(config.databasePath, '/var/lib/distributor/state.sqlite');
  assert.equal(config.artifactPath, '/var/lib/distributor/artifacts');
  assert.equal(config.adminToken, 'a'.repeat(48));
  assert.equal(config.licensePepper, 'p'.repeat(48));
});

test('rejects invalid ports, empty settings, and short secrets', () => {
  assert.throws(() => loadConfig({ DISTRIBUTOR_PORT: '0' }), /DISTRIBUTOR_PORT/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_PORT: 'not-a-port' }), /DISTRIBUTOR_PORT/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_HOST: ' ' }), /DISTRIBUTOR_HOST/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_DB_PATH: '' }), /DISTRIBUTOR_DB_PATH/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_ARTIFACTS_PATH: '' }), /DISTRIBUTOR_ARTIFACTS_PATH/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_ADMIN_TOKEN: 'short' }), /DISTRIBUTOR_ADMIN_TOKEN/);
  assert.throws(() => loadConfig({ DISTRIBUTOR_LICENSE_PEPPER: 'short' }), /DISTRIBUTOR_LICENSE_PEPPER/);
});
