import { readFile } from 'node:fs/promises';

const file = new URL('./data/cpu-profiles.json', import.meta.url);
const catalogue = JSON.parse(await readFile(file, 'utf8'));

export function cpuProfileDetails(profileId) {
  return catalogue.profiles.find((profile) => profile.id === profileId) ?? null;
}
