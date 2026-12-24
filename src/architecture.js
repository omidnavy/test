import { readFile } from 'node:fs/promises';

const profileFile = new URL('./data/cpu-profiles.json', import.meta.url);
const catalogue = JSON.parse(await readFile(profileFile, 'utf8'));
const profiles = new Map(catalogue.profiles.map((profile, index) => [
  profile.id,
  { ...profile, order: index },
]));
const aliases = new Map();

for (const profile of catalogue.profiles) {
  for (const alias of profile.aliases ?? []) {
    aliases.set(alias, profile.id);
  }
}

export function canonicalProfileId(profileId) {
  return aliases.get(profileId) ?? profileId;
}

function isCompatible(profile, cpuFeatures, cpuVendor) {
  if (profile.vendor && profile.vendor !== cpuVendor) return false;
  return profile.minimum_features.every((feature) => cpuFeatures.has(feature));
}

function rankProfiles(left, right) {
  return right.minimum_features.length - left.minimum_features.length
    || right.order - left.order;
}

export function resolveArtifactProfile({
  candidates,
  requestedProfile,
  cpuFeatures,
  cpuVendor,
}) {
  const featureSet = new Set(cpuFeatures);
  const compatible = candidates
    .filter((artifact) => {
      const profile = profiles.get(artifact.profile);
      return profile && isCompatible(profile, featureSet, cpuVendor);
    })
    .sort((left, right) => {
      const leftProfile = profiles.get(left.profile);
      const rightProfile = profiles.get(right.profile);
      return rankProfiles(leftProfile, rightProfile);
    });

  if (requestedProfile) {
    const requested = canonicalProfileId(requestedProfile);
    const exact = candidates.find((artifact) => artifact.profile === requested);
    if (exact && compatible.some((artifact) => artifact.id === exact.id)) {
      return { artifact: exact, alternative: false };
    }

    return {
      error: exact ? 'profile_incompatible' : 'profile_unavailable',
      requested_profile: requestedProfile,
      recommended: compatible[0] ?? null,
      alternatives: compatible.slice(0, 3),
    };
  }

  if (compatible.length === 0) {
    return { error: 'no_compatible_profile', recommended: null, alternatives: [] };
  }

  return { artifact: compatible[0], alternative: false };
}

export function listCpuProfiles() {
  return catalogue.profiles.map(({ id, kind, vendor, baseline, minimum_features }) => ({
    id,
    kind,
    ...(vendor ? { vendor } : {}),
    baseline,
    minimum_features: [...minimum_features],
  }));
}
