import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/database.js';
import { createDistributorServer } from '../src/server.js';
import { signedRequestMessage } from '../src/auth.js';
import { cpuProfileDetails } from '../src/cpu-profile-data.js';

const adminToken = 'distributor-test-admin-token'.padEnd(48, 'a');
const licensePepper = 'distributor-test-license-pepper'.padEnd(48, 'p');

function signedHeaders(method, path, rawBody, privateKey, nodeId) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(24).toString('base64url');
  const signature = sign(
    null,
    signedRequestMessage(method, path, timestamp, nonce, rawBody),
    privateKey,
  ).toString('base64url');

  return {
    ...(nodeId ? { 'x-atlas-node-id': nodeId } : {}),
    'x-atlas-timestamp': timestamp,
    'x-atlas-nonce': nonce,
    'x-atlas-signature': signature,
  };
}

test('issues a license, registers a signed node, resolves profiles, and streams artifacts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'distributor-api-'));
  const databasePath = join(directory, 'distributor.sqlite');
  const artifactPath = join(directory, 'artifacts');
  await mkdir(artifactPath, { recursive: true });
  const broadwellBytes = Buffer.from('forge-broadwell-oci-archive');
  const genericBytes = Buffer.from('forge-generic-oci-archive');
  const nativeBytes = Buffer.from('forge-native-build-context');
  await writeFile(join(artifactPath, 'haproxy-broadwell.tar.gz'), broadwellBytes);
  await writeFile(join(artifactPath, 'haproxy-generic.tar.gz'), genericBytes);
  await writeFile(join(artifactPath, 'haproxy-native.tar.gz'), nativeBytes);

  const database = await openDatabase(databasePath);
  const server = createDistributorServer({
    database,
    config: { adminToken, licensePepper, artifactPath },
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const adminHeaders = {
    authorization: 'Bearer ' + adminToken,
    'content-type': 'application/json',
  };

  try {
    const issueResponse = await fetch(baseUrl + '/v1/admin/licenses', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        plan_code: 'business',
        max_nodes: 3,
        quota_bytes_per_period: 10000,
        quota_period: 'monthly',
        max_downloads_per_period: 10,
        max_concurrent_downloads: 2,
      }),
    });
    assert.equal(issueResponse.status, 201);
    const issued = await issueResponse.json();
    assert.equal(issued.license.plan_code, 'business');
    assert.equal(typeof issued.license_key, 'string');

    const keys = generateKeyPairSync('ed25519');
    const publicKeyPem = keys.publicKey.export({
      format: 'pem',
      type: 'spki',
    }).toString();

    const registration = {
      license_key: issued.license_key,
      public_key: publicKeyPem,
      node_name: 'Broadwell test node',
      operating_system: 'debian',
      architecture: 'x86_64',
      cpu_vendor: 'intel',
      cpu_model: 'Xeon Broadwell',
      cpu_features: cpuProfileDetails('broadwell').minimum_features,
      deployment: {
        name: 'Production',
        clustering_enabled: true,
        distributed_services_enabled: false,
      },
    };
    const registrationBody = Buffer.from(JSON.stringify(registration));
    const registrationHeaders = {
      'content-type': 'application/json',
      ...signedHeaders(
        'POST',
        '/v1/nodes/register',
        registrationBody,
        keys.privateKey,
      ),
    };
    const registrationResponse = await fetch(baseUrl + '/v1/nodes/register', {
      method: 'POST',
      headers: registrationHeaders,
      body: registrationBody,
    });
    assert.equal(registrationResponse.status, 201);
    const registered = await registrationResponse.json();
    assert.equal(registered.license.status, 'active');
    assert.equal(registered.license.entitlements.clustering, true);

    const replayResponse = await fetch(baseUrl + '/v1/nodes/register', {
      method: 'POST',
      headers: registrationHeaders,
      body: registrationBody,
    });
    assert.equal(replayResponse.status, 409);

    for (const [profile, fileName] of [
      ['generic', 'haproxy-generic.tar.gz'],
      ['broadwell', 'haproxy-broadwell.tar.gz'],
    ]) {
      const response = await fetch(baseUrl + '/v1/admin/artifacts', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          product_id: 'haproxy',
          product_version: '3.4.9',
          delivery_type: 'oci',
          profile,
          file_name: fileName,
        }),
      });
      assert.equal(response.status, 201);
    }

    const nativeResponse = await fetch(baseUrl + '/v1/admin/artifacts', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: 'haproxy',
        product_version: '3.4.9',
        delivery_type: 'native',
        profile: 'native',
        file_name: 'haproxy-native.tar.gz',
      }),
    });
    assert.equal(nativeResponse.status, 201);

    const unavailableBody = Buffer.from(JSON.stringify({
      product_id: 'haproxy',
      product_version: '3.4.9',
      delivery_type: 'oci',
      profile: 'znver6',
    }));
    const unavailableResponse = await fetch(baseUrl + '/v1/downloads', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders('POST', '/v1/downloads', unavailableBody, keys.privateKey, registered.node_id),
      },
      body: unavailableBody,
    });
    assert.equal(unavailableResponse.status, 409);
    const unavailable = await unavailableResponse.json();
    assert.equal(unavailable.error, 'profile_unavailable');
    assert.equal(unavailable.recommended.profile, 'broadwell');

    const downloadRequest = Buffer.from(JSON.stringify({
      product_id: 'haproxy',
      product_version: '3.4.9',
      delivery_type: 'oci',
      profile: 'broadwell',
    }));
    const authorizeResponse = await fetch(baseUrl + '/v1/downloads', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders('POST', '/v1/downloads', downloadRequest, keys.privateKey, registered.node_id),
      },
      body: downloadRequest,
    });
    assert.equal(authorizeResponse.status, 201);
    const authorized = await authorizeResponse.json();

    const downloadPath = authorized.download_url;
    const downloadResponse = await fetch(baseUrl + downloadPath, {
      headers: signedHeaders('GET', downloadPath, Buffer.alloc(0), keys.privateKey, registered.node_id),
    });
    assert.equal(downloadResponse.status, 200);
    assert.equal(downloadResponse.headers.get('x-artifact-sha256'), authorized.download.sha256);
    assert.deepEqual(Buffer.from(await downloadResponse.arrayBuffer()), broadwellBytes);

    const nativeRequest = Buffer.from(JSON.stringify({
      product_id: 'haproxy',
      product_version: '3.4.9',
      delivery_type: 'native',
      profile: 'native',
    }));
    const nativeAuthorize = await fetch(baseUrl + '/v1/downloads', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders('POST', '/v1/downloads', nativeRequest, keys.privateKey, registered.node_id),
      },
      body: nativeRequest,
    });
    assert.equal(nativeAuthorize.status, 201);
    const nativeDownload = await nativeAuthorize.json();
    assert.equal(nativeDownload.download.delivery_type, 'native');

    const nativeTransfer = await fetch(baseUrl + nativeDownload.download_url, {
      headers: signedHeaders('GET', nativeDownload.download_url, Buffer.alloc(0), keys.privateKey, registered.node_id),
    });
    assert.equal(nativeTransfer.status, 200);
    assert.deepEqual(Buffer.from(await nativeTransfer.arrayBuffer()), nativeBytes);


    const abandonedRequest = Buffer.from(JSON.stringify({
      product_id: 'haproxy',
      product_version: '3.4.9',
      delivery_type: 'oci',
      profile: 'broadwell',
    }));
    const abandonedResponse = await fetch(baseUrl + '/v1/downloads', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...signedHeaders('POST', '/v1/downloads', abandonedRequest, keys.privateKey, registered.node_id),
      },
      body: abandonedRequest,
    });
    assert.equal(abandonedResponse.status, 201);
    const abandoned = await abandonedResponse.json();
    database.prepare(
      'UPDATE download_events SET authorization_expires_at = ? WHERE id = ?',
    ).run('2020-01-01T00:00:00.000Z', abandoned.download.id);

    const expiredTransfer = await fetch(baseUrl + abandoned.download_url, {
      headers: signedHeaders('GET', abandoned.download_url, Buffer.alloc(0), keys.privateKey, registered.node_id),
    });
    assert.equal(expiredTransfer.status, 404);

    const usage = database.prepare(
      'SELECT * FROM usage_periods WHERE license_id = ?',
    ).get(issued.license.id);
    assert.equal(usage.bytes_reserved, 0);
    assert.equal(usage.bytes_transferred, broadwellBytes.length + nativeBytes.length);
    assert.equal(usage.downloads_completed, 2);

    const events = database.prepare(
      'SELECT status FROM download_events',
    ).all();
    assert.equal(events.filter((event) => event.status === 'completed').length, 2);
    assert.equal(events.filter((event) => event.status === 'interrupted').length, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
