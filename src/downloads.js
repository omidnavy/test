import { randomUUID } from 'node:crypto';
import { httpError } from './errors.js';

const authorizationLifetimeMs = 5 * 60 * 1000;

function periodBounds(license, now) {
  const current = new Date(now);
  let start;
  let end;

  if (license.quota_period === 'yearly') {
    start = new Date(Date.UTC(current.getUTCFullYear(), 0, 1));
    end = new Date(Date.UTC(current.getUTCFullYear() + 1, 0, 1));
  } else if (license.quota_period === 'lifetime') {
    start = new Date(license.starts_at);
    end = license.expires_at
      ? new Date(license.expires_at)
      : new Date('9999-12-31T23:59:59.999Z');
  } else {
    start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1));
    end = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 1));
  }

  return { start: start.toISOString(), end: end.toISOString() };
}

function expireAuthorizedDownloadsInTransaction(database, timestamp) {
  const expired = database.prepare(\`
    SELECT * FROM download_events
    WHERE status = 'authorized' AND authorization_expires_at <= ?
  \`).all(timestamp);

  for (const event of expired) {
    const remaining = event.expected_bytes - event.bytes_transferred;
    if (event.usage_period_start && remaining > 0) {
      database.prepare(\`
        UPDATE usage_periods
        SET bytes_reserved = MAX(0, bytes_reserved - ?), updated_at = ?
        WHERE license_id = ? AND period_start = ?
      \`).run(remaining, timestamp, event.license_id, event.usage_period_start);
    }

    database.prepare(\`
      UPDATE download_events SET status = 'interrupted', completed_at = ?
      WHERE id = ? AND status = 'authorized'
    \`).run(timestamp, event.id);
  }
  return expired.length;
}

export function expireAuthorizedDownloads(database, now = new Date()) {
  const timestamp = now.toISOString();
  return database.transaction(() => expireAuthorizedDownloadsInTransaction(database, timestamp)).immediate();
}

export function reserveDownload(database, node, artifact, requestedProfile, now = new Date()) {
  const timestamp = now.toISOString();
  const authorizationExpiresAt = new Date(now.getTime() + authorizationLifetimeMs).toISOString();
  const period = periodBounds({
    starts_at: node.starts_at,
    expires_at: node.expires_at,
    quota_period: node.quota_period,
  }, now);
  const downloadId = randomUUID();

  return database.transaction(() => {
    expireAuthorizedDownloadsInTransaction(database, timestamp);
    const currentLicense = database.prepare('SELECT * FROM licenses WHERE id = ?').get(node.license_id);
    const currentNode = database.prepare('SELECT status FROM nodes WHERE id = ?').get(node.id);
    if (!currentLicense || currentLicense.status !== 'active') throw httpError(403, 'license_not_active');
    if (!currentNode || currentNode.status !== 'active') throw httpError(403, 'installation_not_active');
    if (new Date(currentLicense.starts_at).getTime() > now.getTime()) {
      throw httpError(403, 'license_not_started');
    }
    if (currentLicense.expires_at && currentLicense.expires_at <= timestamp) {
      throw httpError(403, 'license_expired');
    }

    const activeDownloads = database.prepare(`
      SELECT COUNT(*) AS count
      FROM download_events
      WHERE license_id = ? AND status IN ('authorized', 'streaming')
    `).get(node.license_id).count;
    if (activeDownloads >= currentLicense.max_concurrent_downloads) {
      throw httpError(429, 'concurrent_download_limit_reached');
    }

    database.prepare(`
      INSERT OR IGNORE INTO usage_periods (
        license_id, period_start, period_end, updated_at
      ) VALUES (?, ?, ?, ?)
    `).run(node.license_id, period.start, period.end, timestamp);

    const usage = database.prepare(`
      SELECT * FROM usage_periods WHERE license_id = ? AND period_start = ?
    `).get(node.license_id, period.start);

    const activePeriodDownloads = database.prepare(`
      SELECT COUNT(*) AS count
      FROM download_events
      WHERE license_id = ? AND usage_period_start = ?
        AND status IN ('authorized', 'streaming')
    `).get(node.license_id, period.start).count;

    if (
      currentLicense.max_downloads_per_period !== null
      && usage.downloads_completed + activePeriodDownloads >= currentLicense.max_downloads_per_period
    ) {
      throw httpError(429, 'download_quota_exceeded');
    }

    if (
      currentLicense.quota_bytes_per_period !== null
      && usage.bytes_transferred + usage.bytes_reserved + artifact.size_bytes > currentLicense.quota_bytes_per_period
    ) {
      throw httpError(429, 'bandwidth_quota_exceeded');
    }

    database.prepare(`
      INSERT INTO download_events (
        id, license_id, node_id, artifact_id, product_id, product_version,
        delivery_type, requested_profile, selected_profile, artifact_sha256,
        expected_bytes, bytes_transferred, usage_period_start, authorization_expires_at, status, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'authorized', ?)
    `).run(
      downloadId,
      node.license_id,
      node.id,
      artifact.id,
      artifact.product_id,
      artifact.product_version,
      artifact.delivery_type,
      requestedProfile ?? null,
      artifact.profile,
      artifact.sha256,
      artifact.size_bytes,
      period.start,
      authorizationExpiresAt,
      timestamp,
    );

    database.prepare(`
      UPDATE usage_periods
      SET bytes_reserved = bytes_reserved + ?, updated_at = ?
      WHERE license_id = ? AND period_start = ?
    `).run(artifact.size_bytes, timestamp, node.license_id, period.start);

    return {
      id: downloadId,
      product_id: artifact.product_id,
      product_version: artifact.product_version,
      delivery_type: artifact.delivery_type,
      profile: artifact.profile,
      sha256: artifact.sha256,
      size_bytes: artifact.size_bytes,
      authorization_expires_at: authorizationExpiresAt,
      started_at: timestamp,
    };
  }).immediate();
}

export function markDownloadStreaming(database, downloadId, nodeId, now = new Date()) {
  const result = database.prepare(`
    UPDATE download_events
    SET status = 'streaming'
    WHERE id = ? AND node_id = ? AND status = 'authorized'
      AND authorization_expires_at > ?
  `).run(downloadId, nodeId, now.toISOString());

  if (result.changes !== 1) throw httpError(404, 'download_not_available');

  return database.prepare('SELECT * FROM download_events WHERE id = ?').get(downloadId);
}

export function recordDownloadBytes(database, event, bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 1) return;
  const timestamp = new Date().toISOString();

  database.transaction(() => {
    const eventUpdate = database.prepare(`
      UPDATE download_events
      SET bytes_transferred = bytes_transferred + ?
      WHERE id = ? AND status = 'streaming'
        AND bytes_transferred + ? <= expected_bytes
    `).run(bytes, event.id, bytes);

    if (eventUpdate.changes !== 1) throw httpError(409, 'download_accounting_conflict');

    const usageUpdate = database.prepare(`
      UPDATE usage_periods
      SET bytes_reserved = bytes_reserved - ?,
          bytes_transferred = bytes_transferred + ?,
          updated_at = ?
      WHERE license_id = ? AND period_start = ? AND bytes_reserved >= ?
    `).run(
      bytes,
      bytes,
      timestamp,
      event.license_id,
      event.usage_period_start,
      bytes,
    );

    if (usageUpdate.changes !== 1) throw httpError(409, 'download_accounting_conflict');
  }).immediate();
}

export function finishDownload(database, event, completed) {
  const timestamp = new Date().toISOString();

  return database.transaction(() => {
    const current = database.prepare(
      'SELECT * FROM download_events WHERE id = ?',
    ).get(event.id);
    if (!current || !['authorized', 'streaming'].includes(current.status)) return;

    const success = completed && current.bytes_transferred === current.expected_bytes;
    const remaining = current.expected_bytes - current.bytes_transferred;
    if (current.usage_period_start && remaining > 0) {
      database.prepare(`
        UPDATE usage_periods
        SET bytes_reserved = MAX(0, bytes_reserved - ?), updated_at = ?
        WHERE license_id = ? AND period_start = ?
      `).run(remaining, timestamp, current.license_id, current.usage_period_start);
    }

    database.prepare(`
      UPDATE download_events
      SET status = ?, completed_at = ?
      WHERE id = ?
    `).run(success ? 'completed' : 'interrupted', timestamp, current.id);

    if (success) {
      database.prepare(`
        UPDATE usage_periods
        SET downloads_completed = downloads_completed + 1, updated_at = ?
        WHERE license_id = ? AND period_start = ?
      `).run(timestamp, current.license_id, current.usage_period_start);
    }
  }).immediate();
}

export function recoverOpenDownloads(database, now = new Date()) {
  const timestamp = now.toISOString();
  return database.transaction(() => {
    const open = database.prepare(`
      SELECT * FROM download_events WHERE status IN ('authorized', 'streaming')
    `).all();

    for (const event of open) {
      const remaining = event.expected_bytes - event.bytes_transferred;
      if (event.usage_period_start && remaining > 0) {
        database.prepare(`
          UPDATE usage_periods
          SET bytes_reserved = MAX(0, bytes_reserved - ?), updated_at = ?
          WHERE license_id = ? AND period_start = ?
        `).run(remaining, timestamp, event.license_id, event.usage_period_start);
      }

      database.prepare(`
        UPDATE download_events SET status = 'interrupted', completed_at = ? WHERE id = ?
      `).run(timestamp, event.id);
    }

    return open.length;
  }).immediate();
}
