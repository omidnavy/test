import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/database.js';
import { issueLicense } from '../src/license-manager.js';

const pepper = 'test-license-pepper-'.padEnd(48, 'x');

test('issues plan-specific licenses and stores only an HMAC hash', async () => {
  const database = await openDatabase(':memory:');
  try {
    const free = issueLicense(database, { plan_code: 'free' }, pepper);
    assert.equal(free.license.plan_code, 'free');
    assert.equal(free.license.max_nodes, 1);
    assert.deepEqual(free.license.entitlements, {
      standalone: true,
      clustering: false,
      distributed_services: false,
      support_level: 'none',
    });

    const pro = issueLicense(database, { plan_code: 'pro', max_nodes: 3 }, pepper);
    assert.equal(pro.license.max_nodes, 3);

    const business = issueLicense(database, {
      plan_code: 'business',
      max_nodes: 8,
    }, pepper);
    assert.deepEqual(business.license.entitlements, {
      standalone: true,
      clustering: true,
      distributed_services: false,
      support_level: 'standard',
    });

    const enterprise = issueLicense(database, {
      plan_code: 'enterprise',
      max_nodes: 32,
      quota_bytes_per_period: 1024 * 1024,
      quota_period: 'monthly',
      max_concurrent_downloads: 4,
      support_level: 'priority',
    }, pepper);
    assert.equal(enterprise.license.max_nodes, 32);
    assert.equal(enterprise.license.entitlements.distributed_services, true);
    assert.equal(enterprise.license.entitlements.support_level, 'priority');

    const stored = database.prepare(
      'SELECT key_hash FROM licenses WHERE id = ?',
    ).get(business.license.id);
    assert.equal(Buffer.isBuffer(stored.key_hash), true);
    assert.notEqual(stored.key_hash.toString('utf8'), business.license_key);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM audit_events').get().count, 4);
  } finally {
    database.close();
  }
});

test('rejects invalid plan allowances and incomplete Business or Enterprise licenses', async () => {
  const database = await openDatabase(':memory:');
  try {
    assert.throws(
      () => issueLicense(database, { plan_code: 'free', max_nodes: 2 }, pepper),
      /free_plan_allows_one_node/,
    );
    assert.throws(
      () => issueLicense(database, { plan_code: 'pro', max_nodes: 6 }, pepper),
      /pro_plan_node_limit_exceeded/,
    );
    assert.throws(
      () => issueLicense(database, { plan_code: 'business' }, pepper),
      /max_nodes_required/,
    );
    assert.throws(
      () => issueLicense(database, { plan_code: 'enterprise', max_nodes: 0 }, pepper),
      /invalid_max_nodes/,
    );
  } finally {
    database.close();
  }
});
