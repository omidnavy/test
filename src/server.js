import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { httpError } from './errors.js';
import { authenticateNode } from './auth.js';
import { issueLicense, updateLicenseStatus } from './license-manager.js';
import { registerNode, revokeNode } from './registration.js';
import { registerArtifact, findArtifact, getArtifactPath } from './artifacts.js';
import {
  expireAuthorizedDownloads,
  finishDownload,
  markDownloadStreaming,
  recoverOpenDownloads,
  recordDownloadBytes,
  reserveDownload,
} from './downloads.js';
import { listCpuProfiles } from './architecture.js';

const maximumRequestBytes = 1024 * 1024;

function sendJson(response, statusCode, body) {
  if (response.headersSent || response.destroyed) return;
  const content = Buffer.from(JSON.stringify(body));
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': content.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  response.end(content);
}

async function readBody(request) {
  const chunks = [];
  let length = 0;

  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximumRequestBytes) {
      throw httpError(413, 'request_body_too_large');
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

function parseJson(rawBody) {
  if (rawBody.length === 0) return {};
  try {
    return JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw httpError(400, 'invalid_json');
  }
}

function requireJson(request) {
  const contentType = request.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw httpError(415, 'application_json_required');
  }
}

function requireAdmin(request, config) {
  if (typeof config.adminToken !== 'string' || Buffer.byteLength(config.adminToken) < 32) {
    throw httpError(503, 'admin_api_not_configured');
  }

  const authorization = request.headers.authorization;
  const prefix = 'Bearer ';
  if (typeof authorization !== 'string' || !authorization.startsWith(prefix)) {
    throw httpError(401, 'administrator_authentication_required');
  }

  const supplied = Buffer.from(authorization.slice(prefix.length));
  const expected = Buffer.from(config.adminToken);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw httpError(401, 'invalid_administrator_token');
  }
}

function validateDownloadRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw httpError(400, 'invalid_request');
  }

  for (const [field, value] of [
    ['product_id', body.product_id],
    ['product_version', body.product_version],
    ['delivery_type', body.delivery_type],
  ]) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw httpError(400, 'invalid_' + field);
    }
  }

  if (
    body.profile !== undefined
    && (typeof body.profile !== 'string' || body.profile.length > 64)
  ) {
    throw httpError(400, 'invalid_profile');
  }

  return {
    productId: body.product_id,
    productVersion: body.product_version,
    deliveryType: body.delivery_type,
    requestedProfile: body.profile,
  };
}

function getLicenseView(node) {
  return {
    id: node.license_id,
    plan_code: node.plan_code,
    max_nodes: node.max_nodes,
    entitlements: {
      standalone: Boolean(node.allow_standalone),
      clustering: Boolean(node.allow_clustering),
      distributed_services: Boolean(node.allow_distributed_services),
      support_level: node.support_level,
    },
  };
}

async function waitForResponseFinish(response) {
  return new Promise((resolve, reject) => {
    const onFinish = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Download connection closed'));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      response.off('finish', onFinish);
      response.off('close', onClose);
      response.off('error', onError);
    };

    response.once('finish', onFinish);
    response.once('close', onClose);
    response.once('error', onError);
    response.end();
  });
}

async function streamDownload(database, node, downloadId, response, config) {
  expireAuthorizedDownloads(database);
  const event = database.prepare(`
    SELECT download_events.*, artifacts.file_name, artifacts.size_bytes, artifacts.sha256 AS sha256
    FROM download_events
    JOIN artifacts ON artifacts.id = download_events.artifact_id
    WHERE download_events.id = ? AND download_events.node_id = ?
      AND download_events.status = 'authorized'
  `).get(downloadId, node.id);

  if (!event) throw httpError(404, 'download_not_available');

  let path;
  try {
    path = await getArtifactPath(event, config.artifactPath);
  } catch (error) {
    finishDownload(database, event, false);
    throw error;
  }

  markDownloadStreaming(database, downloadId, node.id);
  const stream = createReadStream(path);

  response.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': event.expected_bytes,
    'content-disposition': 'attachment; filename="' + event.file_name + '"',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-artifact-sha256': event.artifact_sha256,
  });

  try {
    for await (const chunk of stream) {
      if (response.destroyed || !response.writable) {
        throw new Error('Download connection closed');
      }

      await new Promise((resolve, reject) => {
        response.write(chunk, (error) => error ? reject(error) : resolve());
      });
      recordDownloadBytes(database, event, chunk.length);
    }

    await waitForResponseFinish(response);
    finishDownload(database, event, true);
  } catch (error) {
    stream.destroy();
    finishDownload(database, event, false);
    if (!response.destroyed) {
      if (response.headersSent) response.destroy(error);
      else sendJson(response, 500, { error: 'download_failed' });
    }
  }
}

async function handleRequest(request, response, database, config) {
  const url = new URL(request.url, 'http://localhost');
  const pathname = url.pathname;

  if (request.method === 'GET' && pathname === '/health/live') {
    sendJson(response, 200, { status: 'ok' });
    return;
  }

  if (request.method === 'GET' && pathname === '/health/ready') {
    try {
      database.prepare('SELECT 1').get();
      sendJson(response, 200, { status: 'ready' });
    } catch {
      sendJson(response, 503, { status: 'unavailable' });
    }
    return;
  }

  if (request.method === 'GET' && pathname === '/v1/cpu-profiles') {
    sendJson(response, 200, {
      architecture: 'x86_64',
      profiles: listCpuProfiles(),
    });
    return;
  }

  if (['/health/live', '/health/ready', '/v1/cpu-profiles'].includes(pathname)) {
    sendJson(response, 405, { error: 'method_not_allowed' });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/admin/licenses') {
    requireAdmin(request, config);
    requireJson(request);
    const rawBody = await readBody(request);
    const result = issueLicense(database, parseJson(rawBody), config.licensePepper);
    sendJson(response, 201, result);
    return;
  }

  const licenseStatusMatch = pathname.match(/^\/v1\/admin\/licenses\/([0-9a-f-]{36})$/);
  if (request.method === 'PATCH' && licenseStatusMatch) {
    requireAdmin(request, config);
    requireJson(request);
    const body = parseJson(await readBody(request));
    const license = updateLicenseStatus(database, licenseStatusMatch[1], body.status);
    sendJson(response, 200, { license });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/admin/artifacts') {
    requireAdmin(request, config);
    requireJson(request);
    const body = parseJson(await readBody(request));
    const artifact = await registerArtifact(database, body, config.artifactPath);
    sendJson(response, 201, { artifact });
    return;
  }

  const nodeRevokeMatch = pathname.match(/^\/v1\/admin\/nodes\/([0-9a-f-]{36})$/);
  if (request.method === 'DELETE' && nodeRevokeMatch) {
    requireAdmin(request, config);
    sendJson(response, 200, { node: revokeNode(database, nodeRevokeMatch[1]) });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/nodes/register') {
    requireJson(request);
    const rawBody = await readBody(request);
    const node = registerNode(
      database,
      request,
      rawBody,
      parseJson(rawBody),
      config.licensePepper,
    );
    sendJson(response, 201, node);
    return;
  }

  if (request.method === 'GET' && pathname === '/v1/nodes/me') {
    const node = authenticateNode(database, request, Buffer.alloc(0));
    sendJson(response, 200, {
      node: {
        id: node.id,
        name: node.name,
        architecture: node.architecture,
        cpu_vendor: node.cpu_vendor,
        cpu_model: node.cpu_model,
        cpu_features: node.cpu_features,
        deployment_id: node.deployment_id,
        clustering_enabled: Boolean(node.clustering_enabled),
        distributed_services_enabled: Boolean(node.distributed_services_enabled),
      },
      license: getLicenseView(node),
    });
    return;
  }

  if (request.method === 'POST' && pathname === '/v1/downloads') {
    requireJson(request);
    const rawBody = await readBody(request);
    const node = authenticateNode(database, request, rawBody);
    const input = validateDownloadRequest(parseJson(rawBody));
    const { artifact } = findArtifact(database, {
      ...input,
      node,
    });
    const download = reserveDownload(
      database,
      node,
      artifact,
      input.requestedProfile,
    );

    sendJson(response, 201, {
      download,
      download_url: '/v1/downloads/' + download.id,
    });
    return;
  }

  const downloadMatch = pathname.match(/^\/v1\/downloads\/([0-9a-f-]{36})$/);
  if (request.method === 'GET' && downloadMatch) {
    const node = authenticateNode(database, request, Buffer.alloc(0));
    await streamDownload(database, node, downloadMatch[1], response, config);
    return;
  }

  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) {
    sendJson(response, 405, { error: 'method_not_allowed' });
    return;
  }

  sendJson(response, 404, { error: 'not_found' });
}

export function createDistributorServer({ database, config = {} }) {
  if (!database || typeof database.prepare !== 'function') {
    throw new Error('An open Distributor database is required');
  }

  recoverOpenDownloads(database);

  const server = createServer((request, response) => {
    handleRequest(request, response, database, config).catch((error) => {
      if (response.headersSent) {
        if (!response.destroyed) response.destroy(error);
        return;
      }

      const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (statusCode >= 500) {
        process.stderr.write('Distributor request failed: ' + (error.stack ?? error.message) + '\\n');
      }
      const body = { error: error.code ?? 'internal_error' };
      if (error.recommended) body.recommended = error.recommended;
      if (error.alternatives) body.alternatives = error.alternatives;
      if (error.requested_profile) body.requested_profile = error.requested_profile;
      sendJson(response, statusCode, body);
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  return server;
}
