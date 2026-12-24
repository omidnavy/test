import { randomUUID } from 'node:crypto';
import { httpError } from './errors.js';
import { publicKeyThumbprint, verifySignedRequest, getSignedRequestHeaders } from './auth.js';
import { hashLicenseKey } from './license-manager.js';

function validateText(value, field, maximumLength = 128) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maximumLength) {
    throw httpError(400, 'invalid_' + field);
  }
  return value.trim();
}

function validateFeatures(value) {
  if (
    !Array.isArray(value)
    || value.length > 256
    || value.some((feature) => typeof feature !== 'string' || !/^[a-z0-9_]{1,48}$/.test(feature))
  ) {
    throw httpError(400, 'invalid_cpu_features');
  }
  return [...new Set(value)].sort();
}

export function registerNode(database, request, rawBody, body, pepper, now = new Date()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'invalid_request');
  }
  if (typeof pepper !== 'string' || pepper.length < 32) {
    throw httpError(503, 'license_service_not_configured');
  }

  const licenseKey = validateText(body.license_key, 'license_key', 256);
  const publicKeyPem = validateText(body.public_key, 'public_key', 4096);
  const thumbprint = publicKeyThumbprint(publicKeyPem);
  const headers = getSignedRequestHeaders(request);

  verifySignedRequest({
    method: request.method,
    path: request.url,
    rawBody,
    headers,
    publicKeyPem,
    now: now.getTime(),
  });

  const nodeName = validateText(body.node_name, 'node_name', 128);
  const operatingSystem = validateText(body.operating_system, 'operating_system', 64);
  const architecture = validateText(body.architecture, 'architecture', 32);
  if (!['x86_64', 'amd64'].includes(architecture)) {
    throw httpError(400, 'unsupported_architecture');
  }

  const cpuVendor = body.cpu_vendor ?? null;
  if (cpuVendor !== null && !['intel', 'amd'].includes(cpuVendor)) {
    throw httpError(400, 'invalid_cpu_vendor');
  }

  const cpuModel = body.cpu_model === undefined
    ? null
    : validateText(body.cpu_model, 'cpu_model', 128);
  const cpuFeatures = validateFeatures(body.cpu_features);

  const hasDeployment = body.deployment !== undefined;
  const deployment = body.deployment ?? {};
  if (!deployment || typeof deployment !== 'object' || Array.isArray(deployment)) {
    throw httpError(400, 'invalid_deployment');
  }
  const deploymentName = validateText(deployment.name ?? 'Standalone', 'deployment_name', 128);
  const clusteringEnabled = deployment.clustering_enabled === true ? 1 : 0;
  const distributedEnabled = deployment.distributed_services_enabled === true ? 1 : 0;
  if (
    (deployment.clustering_enabled !== undefined && typeof deployment.clustering_enabled !== 'boolean')
    || (deployment.distributed_services_enabled !== undefined && typeof deployment.distributed_services_enabled !== 'boolean')
  ) {
    throw httpError(400, 'invalid_deployment');
  }

  const keyHash = hashLicenseKey(licenseKey, pepper);
  const timestamp = now.toISOString();
  const nonceExpiry = new Date(now.getTime() + 600_000).toISOString();

  try {
    return database.transaction(() => {
      database.prepare('DELETE FROM request_nonces WHERE expires_at <= ?').run(timestamp);
      database.prepare(`
        INSERT INTO request_nonces (key_thumbprint, nonce, expires_at, created_at)
        VALUES (?, ?, ?, ?)
      `).run(thumbprint, headers.nonce, nonceExpiry, timestamp);

      const license = database.prepare('SELECT * FROM licenses WHERE key_hash = ?').get(keyHash);
      if (!license) throw httpError(401, 'invalid_license_key');
      if (!['pending', 'active'].includes(license.status)) {
        throw httpError(403, 'license_not_active');
      }
      if (new Date(license.starts_at).getTime() > now.getTime()) {
        throw httpError(403, 'license_not_started');
      }
      if (license.expires_at && new Date(license.expires_at).getTime() <= now.getTime()) {
        throw httpError(403, 'license_expired');
      }

      const existingNode = database.prepare(
        'SELECT * FROM nodes WHERE key_thumbprint = ?',
      ).get(thumbprint);

      if (existingNode && existingNode.license_id !== license.id) {
        throw httpError(409, 'installation_already_registered');
      }
      if (existingNode && existingNode.status !== 'active') {
        throw httpError(403, 'installation_revoked');
      }

      let deploymentRow;
      if (existingNode) {
        deploymentRow = database.prepare(
          'SELECT * FROM deployments WHERE id = ? AND license_id = ?',
        ).get(existingNode.deployment_id, license.id);

        if (!deploymentRow) throw httpError(409, 'installation_deployment_missing');

        if (hasDeployment && (
          deploymentName !== deploymentRow.name
          || clusteringEnabled !== deploymentRow.clustering_enabled
          || distributedEnabled !== deploymentRow.distributed_services_enabled
        )) {
          throw httpError(409, 'deployment_reassignment_requires_admin');
        }
      } else {
        deploymentRow = database.prepare(
          'SELECT * FROM deployments WHERE license_id = ? AND name = ?',
        ).get(license.id, deploymentName);

        if (!deploymentRow) {
          const deploymentId = randomUUID();
          database.prepare(`
            INSERT INTO deployments (
              id, license_id, name, clustering_enabled, distributed_services_enabled,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(
            deploymentId,
            license.id,
            deploymentName,
            clusteringEnabled,
            distributedEnabled,
            timestamp,
            timestamp,
          );
          deploymentRow = database.prepare('SELECT * FROM deployments WHERE id = ?').get(deploymentId);
        } else if (
          deploymentRow.clustering_enabled !== clusteringEnabled
          || deploymentRow.distributed_services_enabled !== distributedEnabled
        ) {
          throw httpError(409, 'deployment_mode_conflict');
        }
      }

      if (!existingNode) {
        const count = database.prepare(
          "SELECT COUNT(*) AS count FROM nodes WHERE license_id = ? AND status = 'active'",
        ).get(license.id).count;
        if (count >= license.max_nodes) throw httpError(403, 'licensed_node_limit_reached');

        database.prepare(`
          INSERT INTO nodes (
            id, license_id, deployment_id, public_key, key_thumbprint, name,
            operating_system, architecture, cpu_vendor, cpu_model, cpu_features_json,
            status, first_seen_at, last_seen_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          randomUUID(),
          license.id,
          deploymentRow.id,
          publicKeyPem,
          thumbprint,
          nodeName,
          operatingSystem,
          architecture === 'amd64' ? 'x86_64' : architecture,
          cpuVendor,
          cpuModel,
          JSON.stringify(cpuFeatures),
          timestamp,
          timestamp,
          timestamp,
          timestamp,
        );
      } else {
        database.prepare(`
          UPDATE nodes
          SET name = ?, operating_system = ?, architecture = ?,
              cpu_vendor = ?, cpu_model = ?, cpu_features_json = ?,
              last_seen_at = ?, updated_at = ?
          WHERE id = ?
        `).run(
          nodeName,
          operatingSystem,
          architecture === 'amd64' ? 'x86_64' : architecture,
          cpuVendor,
          cpuModel,
          JSON.stringify(cpuFeatures),
          timestamp,
          timestamp,
          existingNode.id,
        );
      }

      if (license.status === 'pending') {
        database.prepare(
          "UPDATE licenses SET status = 'active', updated_at = ? WHERE id = ?",
        ).run(timestamp, license.id);
      }

      const node = database.prepare(
        'SELECT id, license_id, deployment_id, name, architecture, cpu_vendor, cpu_model, cpu_features_json FROM nodes WHERE key_thumbprint = ?',
      ).get(thumbprint);

      database.prepare(`
        INSERT INTO audit_events (
          id, actor_type, actor_id, action, subject_type, subject_id,
          details_json, created_at
        ) VALUES (?, 'installation', ?, 'node.registered', 'node', ?, ?, ?)
      `).run(
        randomUUID(),
        node.id,
        node.id,
        JSON.stringify({ deployment_id: deploymentRow.id }),
        timestamp,
      );

      return {
        node_id: node.id,
        deployment_id: deploymentRow.id,
        license: {
          id: license.id,
          plan_code: license.plan_code,
          status: 'active',
          max_nodes: license.max_nodes,
          entitlements: {
            standalone: Boolean(license.allow_standalone),
            clustering: Boolean(license.allow_clustering),
            distributed_services: Boolean(license.allow_distributed_services),
            support_level: license.support_level,
          },
        },
        node: {
          id: node.id,
          name: node.name,
          architecture: node.architecture,
          cpu_vendor: node.cpu_vendor,
          cpu_model: node.cpu_model,
          cpu_features: JSON.parse(node.cpu_features_json),
        },
      };
    }).immediate();
  } catch (error) {
    if (error.statusCode) throw error;
    if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw httpError(409, 'request_replayed_or_conflict');
    }
    if (error.code === 'SQLITE_CONSTRAINT_TRIGGER') {
      throw httpError(403, 'deployment_not_allowed_by_license');
    }
    throw error;
  }
}

export function revokeNode(database, nodeId) {
  const timestamp = new Date().toISOString();
  return database.transaction(() => {
    const result = database.prepare(
      "UPDATE nodes SET status = 'revoked', updated_at = ? WHERE id = ? AND status = 'active'",
    ).run(timestamp, nodeId);

    if (result.changes === 0) throw httpError(404, 'active_node_not_found');

    database.prepare(`
      INSERT INTO audit_events (
        id, actor_type, actor_id, action, subject_type, subject_id, created_at
      ) VALUES (?, 'administrator', NULL, 'node.revoked', 'node', ?, ?)
    `).run(randomUUID(), nodeId, timestamp);

    return { id: nodeId, status: 'revoked' };
  }).immediate();
}
