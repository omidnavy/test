import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const sourceRoot = resolve(process.argv[2] || "system-atlas");
const { importAgentArtifactTask } = await import(
  pathToFileURL(join(sourceRoot, "src", "agent", "artifacts.js")).href
);

const root = await mkdtemp(join(tmpdir(), "atlas-host-bundle-podman-smoke-"));
const imageReference = "localhost/forge/crowdsec-firewall-bouncer:generic";
const dataDirectory = join(root, "agent-data");
let imageBuilt = false;

try {
  const distDirectory = join(root, "dist");
  const bundleRoot = join(root, "bundle-root");
  await Promise.all([
    mkdir(distDirectory, { recursive: true }),
    mkdir(bundleRoot, { recursive: true }),
    mkdir(dataDirectory, { recursive: true })
  ]);

  const productId = "crowdsec-firewall-bouncer";
  const productVersion = "v0.0.38";
  const profile = "generic";
  const metadata = {
    schemaVersion: 1,
    product: productId,
    version: productVersion,
    target: { platform: "linux/amd64", architecture: "amd64", cpuTarget: profile },
    artifact: { kind: "host-native-bundle", format: "tar.gz", runtimeContainerRequired: false }
  };
  await writeFile(join(root, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");

  await writeFile(join(bundleRoot, "atlas-host-bundle-smoke.txt"), "verified native bundle\n");
  const bundleName = productId + "-" + productVersion + "-linux-amd64-generic.tar.gz";
  const bundlePath = join(distDirectory, bundleName);
  await run("tar", ["-czf", bundlePath, "-C", bundleRoot, "."]);
  const bundleSha = createHash("sha256").update(await readFile(bundlePath)).digest("hex");
  await writeFile(join(distDirectory, bundleName + ".sha256"), bundleSha + "  " + bundleName + "\n");

  const containerfile = [
    "FROM scratch",
    'LABEL io.system-atlas-factory.product="' + productId + '"',
    'LABEL io.system-atlas-factory.artifact-kind="host-native-bundle"',
    'LABEL org.opencontainers.image.version="' + productVersion + '"',
    "COPY metadata.json /metadata.json",
    "COPY dist/ /dist/",
    ""
  ].join("\n");
  await writeFile(join(root, "Containerfile"), containerfile);

  await run("podman", [
    "build", "--pull=never", "--tag", imageReference,
    "--file", join(root, "Containerfile"), root
  ], { timeout: 5 * 60 * 1000 });
  imageBuilt = true;

  const archivePath = join(root, "host-bundle.oci.tar.gz");
  await run("podman", [
    "save", "--format", "oci-archive", "--output", archivePath, imageReference
  ], { timeout: 5 * 60 * 1000 });

  const archive = await readFile(archivePath);
  const archiveSha = createHash("sha256").update(archive).digest("hex");
  const cacheDirectory = join(dataDirectory, "artifacts", "cache");
  await mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(cacheDirectory, 0o700);
  await writeFile(
    join(cacheDirectory, archiveSha + ".oci.tar.gz"),
    archive,
    { flag: "wx", mode: 0o600 }
  );

  const result = await importAgentArtifactTask({
    taskId: "123e4567-e89b-42d3-a456-426614174099",
    type: "oci_import",
    version: 1,
    planId: "podman-host-bundle-smoke",
    artifacts: [{
      sha256: archiveSha,
      sizeBytes: archive.length,
      productId,
      productVersion,
      profile,
      artifactKind: "host-bundle"
    }]
  }, {
    dataDirectory,
    inventory: { containerRuntime: { podman: { installed: true, runtimeUsable: true, rootless: true } } },
    runCommand: run
  });

  assert.equal(result.count, 1);
  assert.equal(result.imported[0].artifactKind, "host-bundle");
  assert.equal(result.imported[0].staged, true);
  assert.equal(result.imported[0].payloadSha256, bundleSha);
  const stagedPath = join(dataDirectory, "artifacts", "staged", archiveSha, "bundle.tar.gz");
  assert.deepEqual(await readFile(stagedPath), await readFile(bundlePath));

  const remaining = await run("podman", [
    "ps", "--all", "--filter", "name=atlas-bundle-inspect-", "--format", "{{.Names}}"
  ]);
  assert.equal(remaining.stdout.trim(), "", "inspection container must be removed without starting");

  console.log(JSON.stringify({
    status: "passed",
    podman_image: imageReference,
    source_oci_sha256: archiveSha,
    payload_sha256: bundleSha,
    extracted_payload_bytes: (await readFile(stagedPath)).length,
    inspection_container_started: false,
    host_install_performed: false
  }, null, 2));
} finally {
  if (imageBuilt) {
    await run("podman", ["image", "rm", "--force", imageReference]).catch(() => {});
  }
  await rm(root, { recursive: true, force: true });
}
