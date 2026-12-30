import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { openUserStore, saveWorkspaceConfiguration } from "../../system-atlas/src/auth/user-store.js";
import {
  createAdministratorRecord,
  saveInitialSetup
} from "../../system-atlas/src/setup/initial-setup.js";
import { loadOrCreateInstallationIdentity } from "../../system-atlas/src/installation-identity.js";
import { registerInstallation } from "../../system-atlas/src/distributor/client.js";
import { ARCHITECTURE_CATALOGUE } from "../../system-atlas/src/architecture/catalogue.js";
import { enableProduct } from "../../system-atlas/src/architecture/model.js";
import { createInitialWorkspaceConfiguration } from "../../system-atlas/src/architecture/workspace-configuration.js";
import {
  loadOrCreateAgentIdentity,
  markAgentRegistered
} from "../../system-atlas/src/agent/identity.js";
import {
  sendAgentHeartbeat,
  sendAgentTaskCompletion
} from "../../system-atlas/src/agent/client.js";
import { importAgentArtifactTask } from "../../system-atlas/src/agent/artifacts.js";

const forgeRoot = resolve(process.env.FORGE_DIR || "forge-crowdsec");
const distributorRoot = resolve(process.env.DISTRIBUTOR_DIR || "distributor");
const atlasRoot = resolve(process.env.ATLAS_DIR || "system-atlas");
const forgeExpectedSha = process.env.FORGE_EXPECTED_SHA || "956825821120c8241741bd6c5df7976b17936432";
const distributorExpectedSha = process.env.DISTRIBUTOR_EXPECTED_SHA || "3aebc9e1066676bc0557a0f1c5af0fea4e62c0a9";
const atlasExpectedSha = process.env.ATLAS_EXPECTED_SHA || "d6fedc31ee2a3ebd3aa66f51cc14ca470900a39e";
const workRoot = await mkdtemp(join(tmpdir(), "system-atlas-crowdsec-e2e-"));
const logs = new Map();
const children = new Map();
let atlasDataDirectory = join(workRoot, "atlas-data");
let runtimeContainerName = "atlas-crowdsec-runtime-" + process.pid;
let extractionContainerId = null;
let success = false;

function output(name, stream, chunk) {
  const value = String(chunk);
  const buffer = logs.get(name) || [];
  for (const line of value.split(/\r?\n/).filter(Boolean)) {
    const entry = "[" + name + "/" + stream + "] " + line;
    buffer.push(entry);
    if (buffer.length > 300) buffer.shift();
    process[stream === "stderr" ? "stderr" : "stdout"].write(entry + "\n");
  }
  logs.set(name, buffer);
}

function startService(name, args, cwd, env) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => output(name, "stdout", chunk));
  child.stderr.on("data", (chunk) => output(name, "stderr", chunk));
  child.once("error", (error) => output(name, "stderr", error.stack || error.message));
  children.set(name, child);
  return child;
}

async function stopService(name) {
  const child = children.get(name);
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolveClose) => child.once("close", resolveClose));
  child.kill("SIGTERM");
  await Promise.race([closed, delay(12000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await Promise.race([closed, delay(3000)]);
  }
  children.delete(name);
}

async function runCommand(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env || process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const result = await new Promise((resolveResult, rejectResult) => {
    const timeoutMs = options.timeoutMs ?? 120000;
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      rejectResult(new Error(command + " timed out: " + args.join(" ")));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timeout);
      rejectResult(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (code === 0) resolveResult({ stdout, stderr, code, signal });
      else rejectResult(new Error(
        command + " exited with " + String(code ?? signal) + ": " + args.join(" ") +
        "\nstdout:\n" + stdout.slice(-6000) +
        "\nstderr:\n" + stderr.slice(-12000)
      ));
    });
  });
  return result;
}

async function waitForReady(name, url, child, headers = {}) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(name + " exited before becoming ready.");
    }
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(3000)
      });
      if (response.ok) return;
    } catch {}
    await delay(1000);
  }
  throw new Error(name + " did not become ready: " + url);
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: options.signal || AbortSignal.timeout(options.timeoutMs ?? 15000)
  });
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    throw new Error("Invalid JSON response from " + url + ": " + text.slice(0, 1000));
  }
  return { response, payload };
}

async function fetchThroughRemoteAgentProxy(url, options = {}) {
  const target = new URL(url);
  if (target.origin !== "https://atlas.example.test") {
    throw new Error("Remote Agent attempted an unexpected origin: " + target.origin);
  }

  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port: atlasPort,
      path: target.pathname + target.search,
      method: options.method ?? "GET",
      setHost: false,
      headers: {
        host: "atlas.example.test",
        "x-forwarded-proto": "https",
        ...(options.headers ?? {})
      }
    }, (incoming) => {
      const headers = {
        "content-type": String(incoming.headers["content-type"] ?? "application/octet-stream")
      };
      for (const name of ["content-length", "cache-control", "x-content-type-options", "content-disposition"]) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      resolveRequest(new Response(Readable.toWeb(incoming), {
        status: incoming.statusCode ?? 502,
        headers
      }));
    });

    request.once("error", rejectRequest);
    if (options.signal) {
      options.signal.addEventListener("abort", () => request.destroy(options.signal.reason), { once: true });
    }
    request.end(options.body);
  });
}

async function getFreePorts(count) {
  const servers = Array.from({ length: count }, () => createServer());
  await Promise.all(servers.map((server) => new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  })));
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map((server) => new Promise((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  })));
  return ports;
}

async function submitCrowdSecBuild(distributorUrl, adminToken) {
  const request = {
    schema_version: 1,
    products: [{ product_id: "crowdsec", product_version: "v1.8.3" }],
    delivery_type: "oci",
    profile: "generic",
    engine: "podman",
    jobs: 4
  };
  const submitted = await requestJson(distributorUrl + "/v1/admin/builds", {
    method: "POST",
    headers: {
      authorization: "Bearer " + adminToken,
      "content-type": "application/json"
    },
    body: JSON.stringify(request)
  });
  assert.equal(submitted.response.status, 202, JSON.stringify(submitted.payload));
  const buildId = submitted.payload.build?.id;
  assert.equal(typeof buildId, "string", "Distributor did not return a build ID");
  assert.equal(submitted.payload.build?.status, "queued");
  console.log("Distributor accepted CrowdSec build request: " + buildId);

  const deadline = Date.now() + 150 * 60 * 1000;
  while (Date.now() < deadline) {
    const current = await requestJson(distributorUrl + "/v1/admin/builds/" + buildId, {
      headers: { authorization: "Bearer " + adminToken }
    });
    assert.equal(current.response.status, 200);
    const build = current.payload.build;
    if (build?.status === "failed" || build?.publication_status === "failed") {
      const logResponse = await requestJson(
        distributorUrl + "/v1/admin/builds/" + buildId + "/logs?after=0",
        { headers: { authorization: "Bearer " + adminToken } }
      );
      const logLines = logResponse.payload.logs?.entries?.slice(-50).map((entry) => entry.line) ?? [];
      throw new Error("Distributor/Forge CrowdSec build failed:\n" + JSON.stringify({
        build,
        logs: logLines
      }, null, 2));
    }
    if (build?.status === "completed" && build?.publication_status === "published") {
      assert.equal(build.request?.products?.[0]?.product_id, "crowdsec");
      assert.equal(build.request?.products?.[0]?.product_version, "v1.8.3");
      assert.equal(build.request?.delivery_type, "oci");
      assert.equal(build.request?.profile, "generic");
      assert.equal(typeof build.forge_job_id, "string");
      assert.equal(typeof build.release_id, "string");
      console.log("Forge build completed and Distributor published the signed release: " + build.release_id);
      return build;
    }
    await delay(4000);
  }
  throw new Error("CrowdSec build did not complete within the 150-minute limit.");
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function countFiles(directory) {
  let count = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) count += await countFiles(path);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

function adminHeaders(baseUrl, cookie) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Origin: baseUrl,
    Cookie: cookie
  };
}

try {
  for (const [name, root, expected] of [
    ["Forge", forgeRoot, forgeExpectedSha],
    ["Distributor", distributorRoot, distributorExpectedSha],
    ["System Atlas", atlasRoot, atlasExpectedSha]
  ]) {
    const actual = (await runCommand("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
    assert.equal(actual, expected, name + " checkout did not match the pinned commit");
    console.log(name + " source pinned: " + actual);
  }

  const forgeToken = randomBytes(48).toString("base64url");
  const adminToken = randomBytes(48).toString("base64url");
  const licensePepper = randomBytes(48).toString("base64url");
  const [forgePort, distributorPort, atlasPort] = await getFreePorts(3);
  const forgeUrl = "http://127.0.0.1:" + forgePort;
  const distributorUrl = "http://127.0.0.1:" + distributorPort;
  const atlasUrl = "http://127.0.0.1:" + atlasPort;
  const agentPublicUrl = "https://atlas.example.test";
  const artifactsDirectory = join(workRoot, "distributor-artifacts");
  const distributorDatabase = join(workRoot, "distributor.sqlite");
  const forgeWorkspace = join(workRoot, "forge-workspace");
  await mkdir(artifactsDirectory, { recursive: true });

  const baseEnvironment = {
    ...process.env,
    FORGE_API_TOKEN: forgeToken,
    FORGE_RELEASE_PRIVATE_KEY_PATH: join(workRoot, "forge-release-ed25519-private.pem"),
    DISTRIBUTOR_HOST: "127.0.0.1",
    DISTRIBUTOR_PORT: String(distributorPort),
    DISTRIBUTOR_DB_PATH: distributorDatabase,
    DISTRIBUTOR_ARTIFACTS_PATH: artifactsDirectory,
    DISTRIBUTOR_ADMIN_TOKEN: adminToken,
    DISTRIBUTOR_LICENSE_PEPPER: licensePepper,
    DISTRIBUTOR_FORGE_URL: forgeUrl,
    DISTRIBUTOR_FORGE_TOKEN: forgeToken
  };

  assert.equal(
    (await runCommand("podman", ["info", "--format", "{{.Host.Security.Rootless}}"])).stdout.trim(),
    "true",
    "Podman must be running rootless"
  );

  const forge = startService("Forge", [
    "forge-app/src/cli.js", "serve",
    "--workspace", forgeWorkspace,
    "--port", String(forgePort)
  ], forgeRoot, baseEnvironment);
  await waitForReady("Forge", forgeUrl + "/v1/catalogue", forge, {
    authorization: "Bearer " + forgeToken
  });

  const distributor = startService("Distributor", ["src/index.js"], distributorRoot, baseEnvironment);
  await waitForReady("Distributor", distributorUrl + "/health/ready", distributor);

  const catalogue = await requestJson(distributorUrl + "/v1/admin/forge/catalogue", {
    headers: { authorization: "Bearer " + adminToken }
  });
  assert.equal(catalogue.response.status, 200, JSON.stringify(catalogue.payload));
  assert.equal(catalogue.payload.build_supervision_ready, true);
  assert.equal(catalogue.payload.release_trust_configured, true);
  assert.equal(catalogue.payload.release_key_id_matches, true);
  const crowdsecProduct = catalogue.payload.catalogue.products.find((item) => item.product_id === "crowdsec");
  assert.equal(crowdsecProduct?.buildable, true, "CrowdSec must be buildable in Forge");
  assert.equal(crowdsecProduct.default_version, "v1.8.3");
  assert.ok(crowdsecProduct.versions.some((item) => item.version === "v1.8.3" && item.status === "valid"));
  console.log("Distributor sees the pinned Forge CrowdSec catalogue and trusted release signer.");

  const build = await submitCrowdSecBuild(distributorUrl, adminToken);
  const publishedCatalogue = await requestJson(distributorUrl + "/v1/admin/artifacts", {
    headers: { authorization: "Bearer " + adminToken }
  });
  assert.equal(publishedCatalogue.response.status, 200);
  const published = publishedCatalogue.payload.artifacts.filter((item) =>
    item.product_id === "crowdsec" &&
    item.product_version === "v1.8.3" &&
    item.delivery_type === "oci" &&
    item.profile === "generic"
  );
  assert.equal(published.length, 1, "Distributor must publish exactly one selected CrowdSec OCI artifact");
  const publishedArtifact = published[0];
  assert.equal(typeof publishedArtifact.sha256, "string");
  assert.match(publishedArtifact.sha256, /^[a-f0-9]{64}$/);
  assert.ok(publishedArtifact.size_bytes > 0);
  console.log("Distributor catalogue exposes CrowdSec OCI " + publishedArtifact.sha256);

  await mkdir(atlasDataDirectory, { recursive: true, mode: 0o700 });
  const issued = await requestJson(distributorUrl + "/v1/admin/licenses", {
    method: "POST",
    headers: {
      authorization: "Bearer " + adminToken,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      plan_code: "business",
      max_nodes: 5,
      max_concurrent_downloads: 2
    })
  });
  assert.equal(issued.response.status, 201, JSON.stringify(issued.payload));
  assert.equal(typeof issued.payload.license_key, "string");
  const atlasIdentity = await loadOrCreateInstallationIdentity(atlasDataDirectory);
  const registration = await registerInstallation({
      baseUrl: distributorUrl,
      licenseKey: issued.payload.license_key,
      nodeName: "system-atlas-e2e-main",
      identity: atlasIdentity
    });
  assert.equal(typeof registration.node_id, "string");
  assert.equal(registration.license?.status, "active");
  assert.equal(registration.license?.plan_code, "business");
  console.log("Main installation registered with Distributor: " + registration.node_id);

  const atlasAdminPassword = randomBytes(32).toString("base64url") + "Aa1!";
  const setup = {
    version: 1,
    completed_at: new Date().toISOString(),
    license: registration.license,
    node: { id: registration.node_id, name: "system-atlas-e2e-main" },
    administrator: createAdministratorRecord({
      displayName: "Atlas E2E Administrator",
      username: "admin",
      password: atlasAdminPassword
    })
  };
  await saveInitialSetup({ dataDirectory: atlasDataDirectory, setup });

  const workspace = createInitialWorkspaceConfiguration();
  const enabledMain = enableProduct(
    workspace.deployment.desired,
    ARCHITECTURE_CATALOGUE,
    "mcc.lapi"
  ).architecture;
  workspace.deployment.desired = enabledMain;
  workspace.deployment.active = structuredClone(enabledMain);
  workspace.deployment.last_applied_at = new Date().toISOString();
  const remoteWorkerNodeId = "atlas-e2e-remote-worker";
  for (const topology of [workspace.deployment_topology, workspace.active_deployment_topology]) {
    topology.mode = "cluster";
    topology.cluster.main.id = registration.node_id;
    topology.cluster.main.name = "system-atlas-e2e-main";
    topology.cluster.mainWorkloadRole = "worker";
    topology.cluster.mainHostsWorkloads = true;
    topology.cluster.workers[0].id = remoteWorkerNodeId;
    topology.cluster.workers[0].name = "CrowdSec Remote Worker";
    topology.cluster.edge.enabled = false;
    topology.cluster.missionControl.hostId = remoteWorkerNodeId;
  }
  const atlasDatabase = await openUserStore(atlasDataDirectory);
  try {
    saveWorkspaceConfiguration(atlasDatabase, {
      configuration: workspace,
      expectedRevision: 0,
      updatedBy: null
    });
  } finally {
    atlasDatabase.close();
  }
  console.log("Seeded an active Main architecture containing CrowdSec (mcc.lapi) for the artifact-planning test.");

  const atlasEnvironment = {
    ...baseEnvironment,
    ATLAS_DATA_DIR: atlasDataDirectory,
    ATLAS_PORT: String(atlasPort),
    ATLAS_DISTRIBUTOR_URL: distributorUrl,
    ATLAS_AGENT_PUBLIC_URL: agentPublicUrl
  };
  const atlas = startService("System Atlas Main", ["src/index.js"], atlasRoot, atlasEnvironment);
  await waitForReady("System Atlas Main", atlasUrl + "/api/auth/status", atlas);

  const login = await requestJson(atlasUrl + "/api/auth/login", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: atlasUrl
    },
    body: JSON.stringify({ username: "admin", password: atlasAdminPassword })
  });
  assert.equal(login.response.status, 200, JSON.stringify(login.payload));
  const cookie = login.response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "Main did not issue an authenticated session cookie");

  let localAgent = null;
  const inventoryDeadline = Date.now() + 90000;
  while (Date.now() < inventoryDeadline) {
    const agents = await requestJson(atlasUrl + "/api/app/agents", {
      headers: { Accept: "application/json", Cookie: cookie }
    });
    assert.equal(agents.response.status, 200, JSON.stringify(agents.payload));
    localAgent = (agents.payload.agents || []).find((agent) => agent.isLocal === true);
    if (localAgent?.status === "online" && localAgent.inventory?.operatingSystem) break;
    await delay(1500);
  }
  assert.ok(localAgent, "Main did not enroll its local Agent");
  assert.equal(localAgent.status, "online");
  assert.equal(localAgent.inventory.operatingSystem.platform, "linux");
  assert.equal(localAgent.inventory.operatingSystem.architecture, "x86_64");
  assert.equal(localAgent.inventory.containerRuntime?.podman?.installed, true);
  assert.ok(localAgent.inventory.processor?.features?.length > 0);
  console.log("Main received live local Agent inventory: " + JSON.stringify({
    hostname: localAgent.inventory.host.hostname,
    distribution: localAgent.inventory.operatingSystem.distribution,
    architecture: localAgent.inventory.operatingSystem.architecture,
    kernel: localAgent.inventory.operatingSystem.kernel,
    cpu_profile: localAgent.inventory.processor.cpuProfile?.level,
    podman: localAgent.inventory.containerRuntime.podman
  }));

  const sameOriginHeaders = adminHeaders(atlasUrl, cookie);
  const planResponse = await requestJson(
    atlasUrl + "/api/app/agents/" + localAgent.agentId + "/artifacts/plan",
    {
      method: "POST",
      headers: sameOriginHeaders,
      body: "{}"
    }
  );
  assert.equal(planResponse.response.status, 201, JSON.stringify(planResponse.payload));
  const plan = planResponse.payload.plan;
  assert.equal(plan.agent_id, localAgent.agentId);
  assert.equal(plan.status, "planned");
  const crowdsecEntry = plan.entries.find((entry) => entry.artifact_product_id === "crowdsec");
  assert.ok(crowdsecEntry, "Main did not resolve CrowdSec from the active architecture");
  assert.equal(crowdsecEntry.status, "ready", JSON.stringify(crowdsecEntry));
  assert.equal(crowdsecEntry.delivery_type, "oci");
  assert.equal(crowdsecEntry.product_version, "v1.8.3");
  assert.equal(crowdsecEntry.profile, "generic");
  assert.equal(crowdsecEntry.sha256, publishedArtifact.sha256);
  assert.equal(crowdsecEntry.size_bytes, publishedArtifact.size_bytes);
  console.log("Main planned the exact Distributor artifact against live Agent inventory: " + JSON.stringify({
    product: crowdsecEntry.artifact_product_id,
    version: crowdsecEntry.product_version,
    profile: crowdsecEntry.profile,
    target_architecture: plan.target?.architecture ?? localAgent.inventory.operatingSystem.architecture,
    target_distribution: plan.target?.distribution ?? localAgent.inventory.operatingSystem.distribution,
    sha256: crowdsecEntry.sha256
  }));

  const downloadResponse = await requestJson(
    atlasUrl + "/api/app/agents/" + localAgent.agentId + "/artifacts/download",
    {
      method: "POST",
      headers: sameOriginHeaders,
      body: JSON.stringify({ plan_id: plan.plan_id }),
      timeoutMs: 180000
    }
  );
  assert.equal(downloadResponse.response.status, 200, JSON.stringify(downloadResponse.payload));
  const downloadedPlan = downloadResponse.payload.plan;
  assert.equal(downloadedPlan.status, "complete", JSON.stringify(downloadedPlan));
  assert.equal(downloadedPlan.summary.cached, 1);
  assert.equal(downloadedPlan.summary.failed, 0);
  const downloadedEntry = downloadedPlan.entries.find((entry) => entry.artifact_product_id === "crowdsec");
  assert.equal(downloadedEntry.status, "cached");
  assert.equal(downloadedEntry.sha256, publishedArtifact.sha256);

  const cacheResponse = await requestJson(atlasUrl + "/api/app/artifacts/cache", {
    headers: { Accept: "application/json", Cookie: cookie }
  });
  assert.equal(cacheResponse.response.status, 200);
  assert.equal(cacheResponse.payload.count, 1);
  const cachedRecord = cacheResponse.payload.artifacts.find((entry) => entry.sha256 === publishedArtifact.sha256);
  assert.ok(cachedRecord, "Main protected cache did not record the downloaded digest");
  const artifactPath = join(atlasDataDirectory, "artifacts", "cache", publishedArtifact.sha256 + ".oci.tar.gz");
  const artifactInfo = await stat(artifactPath);
  assert.equal(artifactInfo.size, publishedArtifact.size_bytes);
  assert.equal(await hashFile(artifactPath), publishedArtifact.sha256);
  console.log("Main downloaded the published OCI artifact from Distributor and verified SHA-256: " + publishedArtifact.sha256);

  const importRequest = await requestJson(
    atlasUrl + "/api/app/agents/" + localAgent.agentId + "/artifacts/import",
    {
      method: "POST",
      headers: sameOriginHeaders,
      body: JSON.stringify({ plan_id: plan.plan_id }),
      timeoutMs: 15000
    }
  );
  assert.equal(importRequest.response.status, 202, JSON.stringify(importRequest.payload));
  assert.equal(importRequest.payload.task?.status, "queued");
  const importTaskId = importRequest.payload.task.taskId;

  let completedImport = null;
  const importDeadline = Date.now() + 120000;
  while (Date.now() < importDeadline) {
    const status = await requestJson(
      atlasUrl + "/api/app/agents/" + localAgent.agentId + "/artifacts/import",
      { headers: { Accept: "application/json", Cookie: cookie } }
    );
    assert.equal(status.response.status, 200, JSON.stringify(status.payload));
    completedImport = status.payload.task;
    if (completedImport?.taskId === importTaskId && completedImport.status === "succeeded") break;
    if (completedImport?.taskId === importTaskId && completedImport.status === "failed") {
      throw new Error("Main's local Agent failed the OCI import: " + JSON.stringify(completedImport));
    }
    await delay(1000);
  }
  assert.equal(completedImport?.taskId, importTaskId, "Main did not expose the queued Agent import task");
  assert.equal(completedImport?.status, "succeeded", "Main's local Agent did not complete podman load within two minutes");
  assert.equal(completedImport.result?.count, 1);
  assert.equal(completedImport.result?.imported?.[0]?.sha256, publishedArtifact.sha256);
  assert.equal(completedImport.result?.imported?.[0]?.productId, "crowdsec");
  assert.match(completedImport.result?.imported?.[0]?.output ?? "", /Loaded image/i);
  console.log("Main's local Agent verified and imported the cached CrowdSec OCI image into its Podman image store.");

  const loadedIds = (await runCommand("podman", ["images", "--format", "{{.ID}}"])).stdout.split(/\s+/).filter(Boolean);
  let artifactImageId = null;
  for (const id of [...new Set(loadedIds)]) {
    const labels = await runCommand("podman", ["image", "inspect", "--format", "{{json .Labels}}", id]);
    let parsed = {};
    try { parsed = JSON.parse(labels.stdout.trim()); } catch {}
    if (parsed && parsed["io.system-atlas-factory.product"] === "crowdsec") {
      artifactImageId = id;
      break;
    }
  }
  assert.ok(artifactImageId, "The Main-downloaded OCI artifact did not import into rootless Podman as a CrowdSec artifact image");
  console.log("The downloaded CrowdSec OCI artifact imports into rootless Podman: " + artifactImageId);

  const imageUser = (await runCommand("podman", [
    "image", "inspect", "--format", "{{.Config.User}}", artifactImageId
  ])).stdout.trim();
  assert.equal(imageUser, "65532:65532", "Published CrowdSec runtime must run as its unprivileged user");

  const remoteEnrollmentResponse = await requestJson(atlasUrl + "/api/app/agents/enrollment", {
    method: "POST",
    headers: sameOriginHeaders,
    body: JSON.stringify({
      node_id: remoteWorkerNodeId,
      node_role: "worker"
    })
  });
  assert.equal(remoteEnrollmentResponse.response.status, 201, JSON.stringify(remoteEnrollmentResponse.payload));
  const remoteEnrollment = remoteEnrollmentResponse.payload;
  assert.equal(remoteEnrollment.agent_url, agentPublicUrl);

  const remoteAgentDirectory = join(workRoot, "remote-agent-data");
  await mkdir(remoteAgentDirectory, { recursive: true, mode: 0o700 });
  let remoteIdentity = await loadOrCreateAgentIdentity(remoteAgentDirectory);
  const remoteInventory = structuredClone(localAgent.inventory);
  remoteInventory.collectedAt = new Date().toISOString();
  remoteInventory.host.hostname = "system-atlas-e2e-remote-worker";

  const remoteRegistration = await fetchThroughRemoteAgentProxy(agentPublicUrl + "/api/agent/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent_id: remoteIdentity.agentId,
      public_key: remoteIdentity.publicKey,
      bootstrap_token: remoteEnrollment.enrollment_token,
      inventory: remoteInventory
    })
  });
  const remoteRegistrationPayload = await remoteRegistration.json();
  assert.equal(remoteRegistration.status, 201, JSON.stringify(remoteRegistrationPayload));
  assert.equal(remoteRegistrationPayload.node_id, remoteWorkerNodeId);
  remoteIdentity = await markAgentRegistered(remoteAgentDirectory, remoteIdentity);

  const remoteInitialHeartbeat = await sendAgentHeartbeat({
    baseUrl: agentPublicUrl,
    dataDirectory: remoteAgentDirectory,
    identity: remoteIdentity,
    inventory: remoteInventory,
    fetchImpl: fetchThroughRemoteAgentProxy
  });
  remoteIdentity = remoteInitialHeartbeat.identity;
  assert.equal(remoteInitialHeartbeat.response.acknowledged_sequence, 1);

  const remotePlanResponse = await requestJson(
    atlasUrl + "/api/app/agents/" + remoteIdentity.agentId + "/artifacts/plan",
    {
      method: "POST",
      headers: sameOriginHeaders,
      body: "{}"
    }
  );
  assert.equal(remotePlanResponse.response.status, 201, JSON.stringify(remotePlanResponse.payload));
  const remotePlan = remotePlanResponse.payload.plan;
  assert.equal(remotePlan.agent_id, remoteIdentity.agentId);
  const remoteCrowdsecEntry = remotePlan.entries.find((entry) => entry.artifact_product_id === "crowdsec");
  assert.ok(remoteCrowdsecEntry, "Main did not plan CrowdSec for the remote Worker");
  assert.equal(remoteCrowdsecEntry.sha256, publishedArtifact.sha256);
  assert.equal(remoteCrowdsecEntry.size_bytes, publishedArtifact.size_bytes);
  assert.equal(remoteCrowdsecEntry.delivery_type, "oci");

  if (remoteCrowdsecEntry.status !== "cached") {
    const remoteDownload = await requestJson(
      atlasUrl + "/api/app/agents/" + remoteIdentity.agentId + "/artifacts/download",
      {
        method: "POST",
        headers: sameOriginHeaders,
        body: JSON.stringify({ plan_id: remotePlan.plan_id }),
        timeoutMs: 180000
      }
    );
    assert.equal(remoteDownload.response.status, 200, JSON.stringify(remoteDownload.payload));
  }

  const remoteImportRequest = await requestJson(
    atlasUrl + "/api/app/agents/" + remoteIdentity.agentId + "/artifacts/import",
    {
      method: "POST",
      headers: sameOriginHeaders,
      body: JSON.stringify({ plan_id: remotePlan.plan_id }),
      timeoutMs: 15000
    }
  );
  assert.equal(remoteImportRequest.response.status, 202, JSON.stringify(remoteImportRequest.payload));
  const remoteImportTaskId = remoteImportRequest.payload.task?.taskId;
  assert.equal(remoteImportRequest.payload.task?.status, "queued");

  const remoteTaskHeartbeat = await sendAgentHeartbeat({
    baseUrl: agentPublicUrl,
    dataDirectory: remoteAgentDirectory,
    identity: remoteIdentity,
    inventory: remoteInventory,
    fetchImpl: fetchThroughRemoteAgentProxy
  });
  remoteIdentity = remoteTaskHeartbeat.identity;
  const remoteTask = remoteTaskHeartbeat.response.task;
  assert.equal(remoteTask?.taskId, remoteImportTaskId);
  assert.equal(remoteTask?.type, "oci_import");

  const remotePodmanRoot = join(workRoot, "remote-podman", "root");
  const remotePodmanRunRoot = join(workRoot, "remote-podman", "runroot");
  await mkdir(remotePodmanRoot, { recursive: true, mode: 0o700 });
  await mkdir(remotePodmanRunRoot, { recursive: true, mode: 0o700 });
  const remotePodmanCommand = (command, args, options = {}) => runCommand(
    command,
    ["--root", remotePodmanRoot, "--runroot", remotePodmanRunRoot, ...args],
    { timeoutMs: options.timeout ?? 10 * 60 * 1000 }
  );

  const remoteImport = await importAgentArtifactTask(remoteTask, {
    dataDirectory: remoteAgentDirectory,
    inventory: remoteInventory,
    baseUrl: agentPublicUrl,
    identity: remoteIdentity,
    fetchImpl: fetchThroughRemoteAgentProxy,
    runCommand: remotePodmanCommand
  });
  remoteIdentity = remoteImport.agentIdentity;
  assert.equal(remoteImport.count, 1);
  assert.equal(remoteImport.imported[0].sha256, publishedArtifact.sha256);
  assert.match(remoteImport.imported[0].output, /Loaded image/i);

  const remoteCachedArchive = join(
    remoteAgentDirectory,
    "artifacts",
    "cache",
    publishedArtifact.sha256 + ".oci.tar.gz"
  );
  assert.equal((await stat(remoteCachedArchive)).size, publishedArtifact.size_bytes);
  assert.equal(await hashFile(remoteCachedArchive), publishedArtifact.sha256);

  const remoteImageIds = (await remotePodmanCommand("podman", [
    "images", "--format", "{{.ID}}"
  ])).stdout.split(/\s+/).filter(Boolean);
  let remoteArtifactImageId = null;
  for (const id of [...new Set(remoteImageIds)]) {
    const labels = await remotePodmanCommand("podman", [
      "image", "inspect", "--format", "{{json .Labels}}", id
    ]);
    let parsed = {};
    try { parsed = JSON.parse(labels.stdout.trim()); } catch {}
    if (parsed?.["io.system-atlas-factory.product"] === "crowdsec") {
      remoteArtifactImageId = id;
      break;
    }
  }
  assert.ok(remoteArtifactImageId, "Remote Agent did not import CrowdSec into its separate Podman store");

  const remoteCompletion = await sendAgentTaskCompletion({
    baseUrl: agentPublicUrl,
    dataDirectory: remoteAgentDirectory,
    identity: remoteIdentity,
    taskId: remoteImportTaskId,
    status: "succeeded",
    result: {
      imported: remoteImport.imported,
      count: remoteImport.count,
      sizeBytes: remoteImport.sizeBytes
    },
    fetchImpl: fetchThroughRemoteAgentProxy
  });
  remoteIdentity = remoteCompletion.identity;

  let completedRemoteImport = null;
  const remoteImportDeadline = Date.now() + 120000;
  while (Date.now() < remoteImportDeadline) {
    const status = await requestJson(
      atlasUrl + "/api/app/agents/" + remoteIdentity.agentId + "/artifacts/import",
      { headers: { Accept: "application/json", Cookie: cookie } }
    );
    assert.equal(status.response.status, 200, JSON.stringify(status.payload));
    completedRemoteImport = status.payload.task;
    if (completedRemoteImport?.taskId === remoteImportTaskId && completedRemoteImport.status === "succeeded") break;
    if (completedRemoteImport?.taskId === remoteImportTaskId && completedRemoteImport.status === "failed") {
      throw new Error("Remote Agent failed OCI import: " + JSON.stringify(completedRemoteImport));
    }
    await delay(1000);
  }
  assert.equal(completedRemoteImport?.taskId, remoteImportTaskId);
  assert.equal(completedRemoteImport?.status, "succeeded");
  assert.equal(completedRemoteImport.result?.imported?.[0]?.sha256, publishedArtifact.sha256);
  console.log("The remote Worker fetched the assigned CrowdSec archive from Main, verified it, and imported it into a separate rootless Podman image store: " + remoteArtifactImageId);



  // The downloaded product archive is the runtime image itself. The runtime
  // target has its root filesystem at /; it does not contain the build-stage
  // /opt/forge/artifacts/runtime path used by the intermediate artifact image.
  extractionContainerId = (await runCommand("podman", [
    "create", "--entrypoint", "/bin/true", artifactImageId
  ])).stdout.trim();
  assert.ok(extractionContainerId);

  const hubSeed = join(workRoot, "crowdsec-hub-seed");
  const dataSeed = join(workRoot, "crowdsec-data-seed");
  const metadataPath = join(workRoot, "crowdsec-runtime-metadata.json");
  await mkdir(hubSeed, { recursive: true });
  await mkdir(dataSeed, { recursive: true });
  await runCommand("podman", [
    "cp",
    extractionContainerId + ":/usr/share/crowdsec/defaults/etc/crowdsec/hub/.",
    hubSeed + "/"
  ], { timeoutMs: 30000 });
  await runCommand("podman", [
    "cp",
    extractionContainerId + ":/usr/share/crowdsec/defaults/var/lib/crowdsec/data/.",
    dataSeed + "/"
  ], { timeoutMs: 30000 });
  await runCommand("podman", [
    "cp",
    extractionContainerId + ":/usr/share/forge/metadata.json",
    metadataPath
  ], { timeoutMs: 30000 });
  await runCommand("podman", ["rm", extractionContainerId]);
  extractionContainerId = null;

  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  assert.equal(metadata.product, "crowdsec");
  assert.equal(metadata.version, "v1.8.3");
  assert.equal(metadata.hub?.preload?.policy, "all-indexed-items");
  assert.equal(metadata.hub?.preload?.operation, "download-only");
  assert.equal(metadata.hub?.preload?.install, false);

  const hubFiles = await countFiles(hubSeed);
  const dataFiles = await countFiles(dataSeed);
  assert.ok(hubFiles > 100, "The downloaded CrowdSec runtime does not contain the full Hub package cache");
  assert.ok(dataFiles > 0, "The downloaded CrowdSec runtime does not contain the Hub data cache");
  const requiredOfflineCollection = join(hubSeed, "collections", "crowdsecurity", "base-http-scenarios.yaml");
  await stat(requiredOfflineCollection);
  console.log("Downloaded runtime contains " + hubFiles + " Hub package files and " + dataFiles + " Hub data files.");

  // Start the exact OCI runtime imported from Main's verified cache. No
  // rebuild/repack is performed by Main or by this test harness.
  await runCommand("podman", [
    "run", "--detach",
    "--name", runtimeContainerName,
    "--network", "none",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m,mode=1777",
    "--tmpfs", "/etc/crowdsec:rw,nosuid,nodev,size=64m,mode=0777",
    "--tmpfs", "/var/lib/crowdsec/data:rw,nosuid,nodev,size=128m,mode=0777",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    artifactImageId
  ]);
  let lapiReady = false;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      await runCommand("podman", [
        "exec", runtimeContainerName,
        "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
        "bouncers", "list", "-o", "json"
      ], { timeoutMs: 5000 });
      lapiReady = true;
      break;
    } catch {
      const running = (await runCommand("podman", [
        "inspect", "--format", "{{.State.Running}}", runtimeContainerName
      ])).stdout.trim();
      if (running !== "true") {
        const logsResult = await runCommand("podman", ["logs", runtimeContainerName]).catch((error) => ({ stdout: "", stderr: error.message }));
        throw new Error("CrowdSec runtime exited before LAPI readiness:\n" + logsResult.stdout + "\n" + logsResult.stderr);
      }
      await delay(1000);
    }
  }
  assert.equal(lapiReady, true, "CrowdSec LAPI did not start in the network-isolated rootless runtime");
  assert.equal(
    (await runCommand("podman", ["inspect", "--format", "{{.Config.User}}", runtimeContainerName])).stdout.trim(),
    "65532:65532"
  );
  assert.equal(
    (await runCommand("podman", ["inspect", "--format", "{{.HostConfig.ReadonlyRootfs}}", runtimeContainerName])).stdout.trim(),
    "true"
  );

  await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "collections", "install", "crowdsecurity/base-http-scenarios", "--error"
  ], { timeoutMs: 30000 });
  const installed = await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "collections", "list", "-o", "raw"
  ]);
  assert.ok(installed.stdout.includes("crowdsecurity/base-http-scenarios"),
    "The preloaded HTTP scenarios collection was not installable without network access");

  const bouncerKey = randomBytes(32).toString("hex");
  await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "bouncers", "add", "system-atlas-e2e", "-k", bouncerKey
  ]);
  await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "decisions", "add", "--ip", "198.51.100.10", "--duration", "5m",
    "--type", "ban", "--reason", "system-atlas-crowdsec-e2e"
  ]);
  const bouncers = await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "bouncers", "list", "-o", "json"
  ]);
  const decisions = await runCommand("podman", [
    "exec", runtimeContainerName,
    "/usr/local/bin/cscli", "-c", "/etc/crowdsec/config.yaml",
    "decisions", "list", "-o", "json"
  ]);
  assert.ok(bouncers.stdout.includes("system-atlas-e2e"));
  assert.ok(decisions.stdout.includes("198.51.100.10"));

  console.log(JSON.stringify({
    status: "passed",
    forge_commit: forgeExpectedSha,
    distributor_commit: distributorExpectedSha,
    atlas_commit: atlasExpectedSha,
    forge_job_id: build.forge_job_id,
    distributor_build_id: build.id,
    release_id: build.release_id,
    agent_id: localAgent.agentId,
    inventory: {
      distribution: localAgent.inventory.operatingSystem.distribution,
      architecture: localAgent.inventory.operatingSystem.architecture,
      cpu_profile: localAgent.inventory.processor.cpuProfile?.level,
      podman: localAgent.inventory.containerRuntime.podman
    },
    downloaded_artifact: {
      product: crowdsecEntry.artifact_product_id,
      version: crowdsecEntry.product_version,
      profile: crowdsecEntry.profile,
      sha256: crowdsecEntry.sha256,
      size_bytes: crowdsecEntry.size_bytes
    },
    main_cache: {
      count: cacheResponse.payload.count,
      verified_sha256: await hashFile(artifactPath)
    },
    agent_import: {
      agent_id: localAgent.agentId,
      task_id: importTaskId,
      status: completedImport.status,
      imported_count: completedImport.result.count,
      imported_sha256: completedImport.result.imported[0].sha256,
      podman_output: completedImport.result.imported[0].output
    },
    remote_agent: {
      agent_id: remoteIdentity.agentId,
      node_id: remoteWorkerNodeId,
      task_id: remoteImportTaskId,
      status: completedRemoteImport.status,
      downloaded_sha256: await hashFile(remoteCachedArchive),
      imported_sha256: completedRemoteImport.result.imported[0].sha256,
      podman_image_id: remoteArtifactImageId,
      separate_podman_root: remotePodmanRoot
    },
    runtime_cache: {
      hub_files: hubFiles,
      data_files: dataFiles
    },
    offline_runtime: {
      rootless: true,
      read_only: true,
      network_none: true,
      offline_collection_install: "crowdsecurity/base-http-scenarios",
      lapi_bouncer_and_decision: "passed"
    }
  }, null, 2));
  success = true;
} catch (error) {
  console.error("System Atlas / Distributor / Forge integrated test failed:", error.stack || error.message);
  for (const [name, entries] of logs) {
    console.error("\nRecent " + name + " process output:");
    for (const entry of entries.slice(-80)) console.error(entry);
  }
  throw error;
} finally {
  await runCommand("podman", ["rm", "-f", runtimeContainerName]).catch(() => {});
  if (extractionContainerId) await runCommand("podman", ["rm", "-f", extractionContainerId]).catch(() => {});
  await stopService("System Atlas Main");
  await stopService("Distributor");
  await stopService("Forge");
  if (success) await rm(workRoot, { recursive: true, force: true });
  else console.error("Temporary E2E workspace preserved until the runner is discarded: " + workRoot);
}
