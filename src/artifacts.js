import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { httpError } from './errors.js';
import { resolveArtifactProfile, canonicalProfileId } from './architecture.js';
import { cpuProfileDetails } from './cpu-profile-data.js';

const safeId = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const safeVersion = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const safeFileName = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/;

async function locateArtifactFile(rootPath, fileName) {
  if (
    typeof fileName !== 'string'
    || !safeFileName.test(fileName)
    || fileName === '.'
    || fileName === '..'
  ) {
    throw httpError(400, 'invalid_artifact_file_name');
  }

  let root;
  try {
    root = await realpath(rootPath);
  } catch {
    throw httpError(503, 'artifact_storage_unavailable');
  }

  const path = resolve(root, fileName);
  if (!path.startsWith(root + sep)) {
    throw httpError(400, 'invalid_artifact_file_name');
  }

  let info;
  try {
    info = await lstat(path);
  } catch {
    throw httpError(404, 'artifact_file_not_found');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw httpError(400, 'artifact_must_be_regular_file');
  }

  const actualPath = await realpath(path);
  if (!actualPath.startsWith(root + sep)) {
    throw httpError(400, 'artifact_path_outside_storage');
  }

  return { path: actualPath, info };
}

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function registerArtifact(database, input, artifactRoot) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw httpError(400, 'invalid_request');
  }

  const productId = input.product_id;
  const productVersion = input.product_version;
  const deliveryType = input.delivery_type;
  let profile = input.profile;

  if (typeof productId !== 'string' || !safeId.test(productId)) {
    throw httpError(400, 'invalid_product_id');
  }
  if (typeof productVersion !== 'string' || !safeVersion.test(productVersion)) {
    throw httpError(400, 'invalid_product_version');
  }
  if (!['oci', 'native'].includes(deliveryType)) {
    throw httpError(400, 'invalid_delivery_type');
  }

  let requiredFeatures = [];
  let cpuVendor = null;

  if (deliveryType === 'native') {
    if (profile !== 'native') throw httpError(400, 'native_profile_required');
  } else {
    if (typeof profile !== 'string') throw httpError(400, 'invalid_cpu_profile');
    profile = canonicalProfileId(profile);
    const profileDetails = cpuProfileDetails(profile);
    if (!profileDetails) throw httpError(400, 'unknown_cpu_profile');
    requiredFeatures = profileDetails.minimum_features;
    cpuVendor = profileDetails.vendor ?? null;
  }

  const { path, info } = await locateArtifactFile(artifactRoot, input.file_name);
  const sha256 = await hashFile(path);
  const timestamp = new Date().toISOString();
  const artifact = {
    id: randomUUID(),
    product_id: productId,
    product_version: productVersion,
    delivery_type: deliveryType,
    profile,
    file_name: input.file_name,
    size_bytes: info.size,
    sha256,
    required_features_json: JSON.stringify(requiredFeatures),
    cpu_vendor: cpuVendor,
    created_at: timestamp,
  };

  try {
    database.prepare(`
      INSERT INTO artifacts (
        id, product_id, product_version, delivery_type, profile, file_name,
        size_bytes, sha256, required_features_json, cpu_vendor, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      artifact.id,
      artifact.product_id,
      artifact.product_version,
      artifact.delivery_type,
      artifact.profile,
      artifact.file_name,
      artifact.size_bytes,
      artifact.sha256,
      artifact.required_features_json,
      artifact.cpu_vendor,
      artifact.created_at,
    );
  } catch (error) {
    if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw httpError(409, 'artifact_profile_already_published');
    }
    throw error;
  }

  return {
    id: artifact.id,
    product_id: productId,
    product_version: productVersion,
    delivery_type: deliveryType,
    profile,
    file_name: input.file_name,
    size_bytes: info.size,
    sha256,
  };
}

export function findArtifact(database, {
  productId,
  productVersion,
  deliveryType,
  requestedProfile,
  node,
}) {
  const candidates = database.prepare(`
    SELECT * FROM artifacts
    WHERE product_id = ? AND product_version = ? AND delivery_type = ?
  `).all(productId, productVersion, deliveryType);

  if (candidates.length === 0) throw httpError(404, 'artifact_version_not_found');

  if (deliveryType === 'native') {
    if (requestedProfile !== 'native') throw httpError(400, 'native_profile_required');
    const artifact = candidates.find((candidate) => candidate.profile === 'native');
    if (!artifact) throw httpError(404, 'native_context_not_published');
    return { artifact, alternative: false };
  }

  const result = resolveArtifactProfile({
    candidates,
    requestedProfile,
    cpuFeatures: node.cpu_features,
    cpuVendor: node.cpu_vendor,
  });

  if (result.error) {
    throw Object.assign(
      httpError(409, result.error),
      {
        requested_profile: result.requested_profile,
        recommended: result.recommended
          ? { profile: result.recommended.profile, artifact_id: result.recommended.id }
          : null,
        alternatives: result.alternatives.map((artifact) => ({
          profile: artifact.profile,
          artifact_id: artifact.id,
        })),
      },
    );
  }

  return result;
}

export async function getArtifactPath(artifact, artifactRoot) {
  const { path, info } = await locateArtifactFile(artifactRoot, artifact.file_name);
  if (info.size !== artifact.size_bytes) {
    throw httpError(409, 'artifact_size_changed');
  }

  const digest = await hashFile(path);
  if (digest !== artifact.sha256) {
    throw httpError(409, 'artifact_integrity_check_failed');
  }

  return path;
}
