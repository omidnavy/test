import { createHash, createPublicKey, verify } from 'node:crypto';
import { httpError } from './errors.js';

const maximumClockSkewSeconds = 300;

export function getSignedRequestHeaders(request) {
  const timestamp = request.headers['x-atlas-timestamp'];
  const nonce = request.headers['x-atlas-nonce'];
  const signature = request.headers['x-atlas-signature'];

  if (
    typeof timestamp !== 'string'
    || !/^\d{10}$/.test(timestamp)
    || typeof nonce !== 'string'
    || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)
    || typeof signature !== 'string'
  ) {
    throw httpError(401, 'invalid_signature_headers');
  }

  return { timestamp, nonce, signature };
}

export function signedRequestMessage(method, path, timestamp, nonce, rawBody) {
  const bodyHash = createHash('sha256').update(rawBody).digest('hex');
  return Buffer.from([
    method.toUpperCase(),
    path,
    timestamp,
    nonce,
    bodyHash,
  ].join('\n'));
}

export function publicKeyThumbprint(publicKeyPem) {
  let publicKey;
  try {
    publicKey = createPublicKey(publicKeyPem);
  } catch {
    throw httpError(400, 'invalid_public_key');
  }

  if (publicKey.asymmetricKeyType !== 'ed25519') {
    throw httpError(400, 'ed25519_key_required');
  }

  const der = publicKey.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('base64url');
}

export function verifySignedRequest({
  method,
  path,
  rawBody,
  headers,
  publicKeyPem,
  now = Date.now(),
}) {
  const { timestamp, nonce, signature } = headers;
  const requestTime = Number(timestamp);
  if (Math.abs(Math.floor(now / 1000) - requestTime) > maximumClockSkewSeconds) {
    throw httpError(401, 'request_timestamp_expired');
  }

  const signatureBytes = Buffer.from(signature, 'base64url');
  if (signatureBytes.length !== 64) {
    throw httpError(401, 'invalid_signature');
  }

  let valid = false;
  try {
    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      throw httpError(401, 'ed25519_key_required');
    }

    valid = verify(
      null,
      signedRequestMessage(method, path, timestamp, nonce, rawBody),
      publicKey,
      signatureBytes,
    );
  } catch (error) {
    if (error.statusCode) throw error;
    throw httpError(401, 'invalid_signature');
  }

  if (!valid) throw httpError(401, 'invalid_signature');
  return { timestamp, nonce };
}

export function recordRequestNonce(database, thumbprint, nonce, now = new Date()) {
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + 600_000).toISOString();

  try {
    database.transaction(() => {
      database.prepare('DELETE FROM request_nonces WHERE expires_at <= ?').run(createdAt);
      database.prepare(`
        INSERT INTO request_nonces (key_thumbprint, nonce, expires_at, created_at)
        VALUES (?, ?, ?, ?)
      `).run(thumbprint, nonce, expiresAt, createdAt);
    }).immediate();
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw httpError(409, 'request_replayed');
    }
    throw error;
  }
}

export function authenticateNode(database, request, rawBody, now = new Date()) {
  const nodeId = request.headers['x-atlas-node-id'];
  if (typeof nodeId !== 'string' || nodeId.length > 64) {
    throw httpError(401, 'installation_identity_required');
  }

  const node = database.prepare(`
    SELECT
      nodes.id, nodes.license_id, nodes.public_key, nodes.key_thumbprint,
      nodes.name, nodes.architecture, nodes.cpu_vendor, nodes.cpu_model,
      nodes.cpu_features_json, nodes.status,
      licenses.status AS license_status, licenses.starts_at, licenses.expires_at,
      licenses.plan_code, licenses.max_nodes, licenses.allow_standalone,
      licenses.allow_clustering, licenses.allow_distributed_services,
      licenses.support_level, licenses.quota_bytes_per_period,
      licenses.quota_period, licenses.max_downloads_per_period,
      licenses.max_concurrent_downloads,
      deployments.id AS deployment_id, deployments.clustering_enabled,
      deployments.distributed_services_enabled
    FROM nodes
    JOIN licenses ON licenses.id = nodes.license_id
    JOIN deployments ON deployments.id = nodes.deployment_id
    WHERE nodes.id = ?
  `).get(nodeId);

  if (!node || node.status !== 'active') throw httpError(401, 'installation_not_active');
  if (node.license_status !== 'active') throw httpError(403, 'license_not_active');

  const nowMs = now.getTime();
  if (new Date(node.starts_at).getTime() > nowMs) throw httpError(403, 'license_not_started');
  if (node.expires_at && new Date(node.expires_at).getTime() <= nowMs) {
    throw httpError(403, 'license_expired');
  }

  const headers = getSignedRequestHeaders(request);
  verifySignedRequest({
    method: request.method,
    path: request.url,
    rawBody,
    headers,
    publicKeyPem: node.public_key,
    now: nowMs,
  });
  recordRequestNonce(database, node.key_thumbprint, headers.nonce, now);

  return {
    ...node,
    cpu_features: JSON.parse(node.cpu_features_json),
  };
}
