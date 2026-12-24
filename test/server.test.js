import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/database.js';
import { createDistributorServer } from '../src/server.js';

test('serves liveness and readiness without exposing internal details', async () => {
  const database = await openDatabase(':memory:');
  const server = createDistributorServer({ database });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  const baseUrl = 'http://127.0.0.1:' + address.port;

  try {
    const live = await fetch(baseUrl + '/health/live');
    assert.equal(live.status, 200);
    assert.deepEqual(await live.json(), { status: 'ok' });
    assert.equal(live.headers.get('cache-control'), 'no-store');
    assert.equal(live.headers.get('x-content-type-options'), 'nosniff');

    const ready = await fetch(baseUrl + '/health/ready');
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { status: 'ready' });

    const missing = await fetch(baseUrl + '/not-found');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'not_found' });

    const wrongMethod = await fetch(baseUrl + '/health/live', { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    database.close();
  }
});
