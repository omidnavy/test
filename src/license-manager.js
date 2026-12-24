import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { httpError } from './errors.js';

const PLAN_RULES = {
  free: {
    maxNodes: 1,
    allowStandalone: 1,
    allowClustering: 0,
    allowDistributedServices: 0,
    supportLevel: 'none',
  },
  pro: {
    maxNodes: 5,
    allowStandalone: 1,
    allowClustering: 0,
    allowDistributedServices: 0,
    supportLevel: 'none',
  },
  business: {
    maxNodes: null,
    allowStandalone: 1,
    allowClustering: 1,
    allowDistributedServices: 0,
    supportLevel: 'standard',
  },
  enterprise: {
    maxNodes: null,
    allowStandalone: 1,
    allowClustering: 1,
    allowDistributedServices: 1,
    supportLevel: 'custom',
  },
};

export function hashLicenseKey(key, pepper) {
  if (typeof key !== 'string' || typeof pepper !== 'string' || pepper.length < 32) {
    throw httpError(503, 'license_service_not_configured');
  }

  return createHmac('sha256', pepper).update(key, 'utf8').digest();
}

function normalizeDate(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw httpError(400, 'invalid_' + field);
  }
  return date.toISOString();
}

function validateIssueInput(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw httpError(400, 'invalid_request');
  }

  const plan = PLAN_RULES[input.plan_code];
  if (!plan) throw httpError(400, 'invalid_plan');

  let maxNodes = plan.maxNodes;
  if (input.max_nodes !== undefined) {
    if (!Number.isInteger(input.max_nodes) || input.max_nodes < 1) {
      throw httpError(400, 'invalid_max_nodes');
    }
    maxNodes = input.max_nodes;
  }

  if (maxNodes === null) {
    throw httpError(400, 'max_nodes_required');
  }
  if (input.plan_code === 'free' && maxNodes !== 1) {
    throw httpError(400, 'free_plan_allows_one_node');
  }
  if (input.plan_code === 'pro' && maxNodes > 5) {
    throw httpError(400, 'pro_plan_node_limit_exceeded');
  }

  const startsAt = normalizeDate(input.starts_at, 'starts_at', now.toISOString());
  const expiresAt = normalizeDate(input.expires_at, 'expires_at', null);
  if (expiresAt && expiresAt <= startsAt) {
    throw httpError(400, 'invalid_expiration');
  }

  const quotaBytes = input.quota_bytes_per_period ?? null;
  if (quotaBytes !== null && (!Number.isSafeInteger(quotaBytes) || quotaBytes < 0)) {
    throw httpError(400, 'invalid_quota_bytes');
  }

  const quotaPeriod = input.quota_period ?? 'monthly';
  if (!['monthly', 'yearly', 'lifetime'].includes(quotaPeriod)) {
    throw httpError(400, 'invalid_quota_period');
  }

  const maxDownloads = input.max_downloads_per_period ?? null;
  if (maxDownloads !== null && (!Number.isSafeInteger(maxDownloads) || maxDownloads < 0)) {
    throw httpError(400, 'invalid_max_downloads');
  }

  const maxConcurrent = input.max_concurrent_downloads ?? 1;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100) {
    throw httpError(400, 'invalid_max_concurrent_downloads');
  }

  let supportLevel = plan.supportLevel;
  if (input.plan_code === 'enterprise' && input.support_level !== undefined) {
    if (!['standard', 'priority', 'custom'].includes(input.support_level)) {
      throw httpError(400, 'invalid_support_level');
    }
    supportLevel = input.support_level;
  }

  return {
    planCode: input.plan_code,
    maxNodes,
    allowStandalone: plan.allowStandalone,
    allowClustering: plan.allowClustering,
    allowDistributedServices: plan.allowDistributedServices,
    supportLevel,
    startsAt,
    expiresAt,
    quotaBytes,
    quotaPeriod,
    maxDownloads,
    maxConcurrent,
  };
}

export function issueLicense(database, input, pepper, now = new Date()) {
  if (typeof pepper !== 'string' || pepper.length < 32) {
    throw httpError(503, 'license_service_not_configured');
  }

  const details = validateIssueInput(input, now);
  const licenseId = randomUUID();
  const keyId = randomUUID();
  const licenseKey = 'atlas_' + randomBytes(32).toString('base64url');
  const keyHash = hashLicenseKey(licenseKey, pepper);
  const timestamp = now.toISOString();

  database.transaction(() => {
    database.prepare(`
      INSERT INTO licenses (
        id, key_id, key_hash, plan_code, status, starts_at, expires_at,
        max_nodes, allow_standalone, allow_clustering, allow_distributed_services,
        support_level, quota_bytes_per_period, quota_period,
        max_downloads_per_period, max_concurrent_downloads, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      licenseId,
      keyId,
      keyHash,
      details.planCode,
      details.startsAt,
      details.expiresAt,
      details.maxNodes,
      details.allowStandalone,
      details.allowClustering,
      details.allowDistributedServices,
      details.supportLevel,
      details.quotaBytes,
      details.quotaPeriod,
      details.maxDownloads,
      details.maxConcurrent,
      timestamp,
      timestamp,
    );

    database.prepare(`
      INSERT INTO audit_events (
        id, actor_type, actor_id, action, subject_type, subject_id, created_at
      ) VALUES (?, 'administrator', NULL, 'license.created', 'license', ?, ?)
    `).run(randomUUID(), licenseId, timestamp);
  }).immediate();

  return {
    license: {
      id: licenseId,
      key_id: keyId,
      plan_code: details.planCode,
      status: 'pending',
      max_nodes: details.maxNodes,
      entitlements: {
        standalone: Boolean(details.allowStandalone),
        clustering: Boolean(details.allowClustering),
        distributed_services: Boolean(details.allowDistributedServices),
        support_level: details.supportLevel,
      },
      starts_at: details.startsAt,
      expires_at: details.expiresAt,
    },
    license_key: licenseKey,
  };
}

export function updateLicenseStatus(database, licenseId, status) {
  if (!['active', 'suspended', 'revoked'].includes(status)) {
    throw httpError(400, 'invalid_license_status');
  }

  const timestamp = new Date().toISOString();
  const result = database.transaction(() => {
    const update = database.prepare(
      'UPDATE licenses SET status = ?, updated_at = ? WHERE id = ?',
    ).run(status, timestamp, licenseId);

    if (update.changes === 0) throw httpError(404, 'license_not_found');

    database.prepare(`
      INSERT INTO audit_events (
        id, actor_type, actor_id, action, subject_type, subject_id, created_at
      ) VALUES (?, 'administrator', NULL, ?, 'license', ?, ?)
    `).run(randomUUID(), 'license.' + status, licenseId, timestamp);

    return database.prepare(`
      SELECT id, key_id, plan_code, status, starts_at, expires_at, max_nodes,
             allow_standalone, allow_clustering, allow_distributed_services,
             support_level, quota_bytes_per_period, quota_period,
             max_downloads_per_period, max_concurrent_downloads
      FROM licenses WHERE id = ?
    `).get(licenseId);
  }).immediate();

  return result;
}
