import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveArtifactProfile } from '../src/architecture.js';
import { cpuProfileDetails } from '../src/cpu-profile-data.js';

test('selects the most specific published profile supported by CPU features', () => {
  const candidates = [
    { id: 'generic-id', profile: 'generic' },
    { id: 'haswell-id', profile: 'haswell' },
    { id: 'broadwell-id', profile: 'broadwell' },
    { id: 'skylake-id', profile: 'skylake' },
  ];

  const result = resolveArtifactProfile({
    candidates,
    cpuFeatures: cpuProfileDetails('broadwell').minimum_features,
    cpuVendor: 'intel',
  });

  assert.equal(result.artifact.profile, 'broadwell');
});

test('suggests a compatible profile when a requested future profile is unavailable', () => {
  const candidates = [
    { id: 'generic-id', profile: 'generic' },
    { id: 'broadwell-id', profile: 'broadwell' },
  ];

  const result = resolveArtifactProfile({
    candidates,
    requestedProfile: 'znver6',
    cpuFeatures: cpuProfileDetails('broadwell').minimum_features,
    cpuVendor: 'intel',
  });

  assert.equal(result.error, 'profile_unavailable');
  assert.equal(result.recommended.profile, 'broadwell');
});

test('does not select a vendor-specific profile for the other CPU vendor', () => {
  const candidates = [
    { id: 'generic-id', profile: 'generic' },
    { id: 'broadwell-id', profile: 'broadwell' },
    { id: 'znver4-id', profile: 'znver4' },
  ];

  const result = resolveArtifactProfile({
    candidates,
    cpuFeatures: cpuProfileDetails('znver4').minimum_features,
    cpuVendor: 'amd',
  });

  assert.equal(result.artifact.profile, 'znver4');
});
