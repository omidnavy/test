# System Atlas Factory Distributor

## Regression test harness

This public repository also runs the private Forge and Distributor integration branches without exposing either source repository.

The **Forge and Distributor regression** workflow checks out:
- `omidnavy/forge` branch `integration/release-bundles`
- `omidnavy/distributor` branch `integration/forge-build-supervision`

It runs both applications' complete Node.js test suites, validates all 23 Forge product manifests/default recipes, then performs a rootless Podman HAProxy OCI build, signed release import/publication, and a separate native-context release.

The Forge release-key test uses an isolated temporary key path and an invalid version to verify automatic Ed25519 key creation without starting a real image build.
Its CLI fixture tests create temporary products with valid `product.json` and `versions/<version>/recipe.json` files, matching Forge's current catalogue rules.

Because both source repositories are private, configure one repository secret before running that workflow:

1. Create a fine-grained GitHub token with **Contents: read-only** access to `omidnavy/forge` and `omidnavy/distributor`.
2. In this repository, open **Settings → Secrets and variables → Actions → New repository secret**.
3. Name it `TEST_SOURCE_READ_TOKEN` and paste the token as its value. Do not put the token in source files or chat.
4. Open **Actions → Forge and Distributor regression → Run workflow**.

The workflow can also be run against other branch names or commit SHAs using its `forge_ref` and `distributor_ref` inputs.

---


Distributor is the license-aware delivery service for artifacts produced by System Atlas Factory Forge.

Forge builds OCI images and native build contexts. Distributor validates licenses and installation identities, resolves compatible published artifacts, enforces download entitlements and streams authorized artifacts. Distributor never compiles products.

## Runtime

Requires Node.js 26 or newer.

Install dependencies and run the test suite:

```sh
npm install
npm test
npm run check
```

Start Distributor:

```sh
npm start
```

By default, the service binds to `127.0.0.1:8080`, stores SQLite at `./data/distributor.sqlite`, and reads artifacts from `./artifacts`.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `DISTRIBUTOR_HOST` | `127.0.0.1` | Listen address |
| `DISTRIBUTOR_PORT` | `8080` | Listen port |
| `DISTRIBUTOR_DB_PATH` | `./data/distributor.sqlite` | SQLite database path |
| `DISTRIBUTOR_ARTIFACTS_PATH` | `./artifacts` | Directory containing immutable Forge artifacts |
| `DISTRIBUTOR_ADMIN_TOKEN` | unset | Required for administrative API calls; at least 32 bytes |
| `DISTRIBUTOR_LICENSE_PEPPER` | unset | Required for issuing and validating license keys; at least 32 bytes |

Generate both secrets independently from a cryptographically secure random source. Keep the license pepper stable and back it up securely: changing it makes previously issued license keys unverifiable. The API server defaults to loopback; expose it through a deliberately configured HTTPS reverse proxy.

SQLite uses foreign keys, WAL, full synchronous durability, explicit migrations and local filesystem storage. The database directory is created with restrictive permissions. Keep the database and artifact directory on local persistent storage, not a shared network filesystem.

## Administrative API

All administrative routes require:

```http
Authorization: Bearer YOUR_DISTRIBUTOR_ADMIN_TOKEN
```

- `POST /v1/admin/licenses` — issue a license. The secret key is returned once.
- `PATCH /v1/admin/licenses/:id` — set license status to `active`, `suspended` or `revoked`.
- `DELETE /v1/admin/nodes/:id` — revoke a registered node.
- `POST /v1/admin/artifacts` — publish an artifact already present in the local artifact directory.

Example license request:

```json
{
  "plan_code": "business",
  "max_nodes": 8,
  "quota_bytes_per_period": 107374182400,
  "quota_period": "monthly",
  "max_concurrent_downloads": 2
}
```

Free and Pro have fixed plan ceilings. Business and Enterprise require an explicit `max_nodes` value so contracts can define their own capacity. Issued licenses carry explicit entitlements: standalone, clustering, distributed services and support level.

Artifact publication accepts a file name, not a client-supplied path. The file must be a regular file directly inside `DISTRIBUTOR_ARTIFACTS_PATH`. Distributor calculates its size and SHA-256 digest. Artifacts should be treated as immutable after publication.

Example OCI artifact request:

```json
{
  "product_id": "haproxy",
  "product_version": "3.4.9",
  "delivery_type": "oci",
  "profile": "broadwell",
  "file_name": "haproxy-3.4.9-broadwell.oci.tar.gz"
}
```

A native context uses `delivery_type: "native"` and `profile: "native"`. It is never treated as an OCI image.

## Installation authentication

Installations create an Ed25519 key pair locally and retain the private key. The public key is registered with the license using `POST /v1/nodes/register`. Registration proves possession of the private key and activates a pending license.

Every signed request includes:

- `X-Atlas-Timestamp`: Unix time in seconds.
- `X-Atlas-Nonce`: a fresh random URL-safe nonce.
- `X-Atlas-Signature`: Ed25519 signature encoded as base64url.
- `X-Atlas-Node-Id`: registered node ID after enrollment.

The signed message is UTF-8 encoded as:

```text
METHOD
PATH_AND_QUERY
TIMESTAMP
NONCE
SHA256_OF_EXACT_REQUEST_BODY
```

The signature authenticates the request and the nonce prevents replay. The server allows five minutes of clock skew. HTTPS is still required to protect credentials and traffic in transit.

The registration JSON includes the license key, public key, node name, operating system, architecture, CPU vendor/model/features, and a deployment object. Nodes are licensed machines or VMs; running several products on one node does not consume several node slots.

## Artifact resolution and downloads

A signed installation requests an exact product version and delivery type using `POST /v1/downloads`. For OCI artifacts, it can also request a CPU profile.

Distributor uses the CPU profile requirements copied from Forge's catalogue at commit `123351d359a291c659a9bf45fd86d700d8c7660e`. A profile is eligible only when its required instruction features are present and its vendor matches. If the requested profile is unavailable or incompatible, Distributor responds with HTTP 409 and a compatible recommendation. The installation must explicitly accept the alternative by making a new request.

Native contexts are delivered only when explicitly requested; the resolver never selects them as a fallback. Distributor does not build the native image.

Download authorization reserves the expected artifact size inside a SQLite transaction and expires after five minutes when unused. Streaming happens outside that transaction. Bytes are moved from reserved to transferred as the response writes them, and incomplete transfers release their remaining reservation. Concurrent-download and per-period byte/download limits are checked atomically.

## Health and metadata

- `GET /health/live` — process is running.
- `GET /health/ready` — database is open and can execute a query.
- `GET /v1/cpu-profiles` — read-only x86-64 CPU profile metadata.

## Scope

The initial implementation is one Node.js application with native ESM, modern JavaScript, SQLite, local storage and the built-in HTTP server. The License Manager is an internal module. No cloud storage, Redis, message queue, external database, or build toolchain is required.


## Current integration regression candidate

The latest Forge and Distributor pull-request branches contain build-history controls, isolated build activity scrolling, published-artifact links, and host-derived compile parallelism.

- Forge: `omidnavy/forge@53446c093720ee3860bcd31820981e94a90a9e4c`
- Distributor: `omidnavy/distributor@69e98b5d4b8edbf52dd82f2360babb46d2cb6d3b`

A push to this repository's `main` branch runs the regression workflow against those integration branch names. The workflow checks both applications and the signed OCI/native release handoff.
