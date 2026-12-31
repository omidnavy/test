# Public regression and test harness

## Current factory integration baseline

The Forge–Distributor regression pins the CrowdSec offline-cache candidate at
`956825821120c8241741bd6c5df7976b17936432` and Distributor `main` at
`0c639617cdfdbaaec57e04f63fb5872cd318d984`. Its Forge catalogue assertions
expect 23 versioned products and the workflows use Node.js 26.15.1.


This public repository hosts CI-backed and regression tests for projects whose private source repositories cannot run GitHub Actions because of billing restrictions.

## Projects

### Forge and Distributor

The existing workflow tests the private [Forge](https://github.com/omidnavy/forge) and [Distributor](https://github.com/omidnavy/distributor) repositories. It checks out selected refs, runs syntax checks and test suites, validates Forge product manifests and recipes, and performs rootless Podman integration tests.

See the workflow and its existing instructions for the required read-only source access token.

### System Atlas

This repository is also the designated public test repository for the private [System Atlas application](https://github.com/omidnavy/system-atlas).

System Atlas-specific regression tests and workflows must be kept separate from the Forge/Distributor harness so each project can evolve and run independently. The application source remains in the private System Atlas repository; do not copy the full application source here.

The isolated [System Atlas regression workflow](.github/workflows/system-atlas-regression.yml) currently pins System Atlas `8ece98c2d9d5fa55b871cbdda5f8cfd0261b1f58`. It checks out the selected private revision, verifies the pinned Node.js 26.15.1 runtime, validates Agent-owned host-service helper and Debian installer sources, builds the production frontend, runs the complete test suite, and exercises verified host-bundle extraction with a real OCI archive under rootless Podman. Its current tests include sequential host-assessment and license wizard progression, the two-form deployment model (Standalone or Multi-node; each Multi-node setup selects exactly one of clustering or distributed services), the accessible deployment selector markup, metallic-gold compass geometry, theme catalogue, and signed Distributor license inspection.

## General rules

- Keep credentials in GitHub Actions secrets; never commit tokens.
- Keep project-specific tests and workflows isolated.
- Test the actual source revision selected for the run.
- Do not treat a successful test workflow as permission to publish or deploy.


System Atlas local development uses `.env.example` as the committed template. Copy it to `.env`; the API server loads it with Node.js built-in `--env-file-if-exists=.env`, and `.env` is ignored by Git.


## Current license UI and inspection regression

- System Atlas's license client maps a missing `POST /v1/licenses/inspect` route on an older Distributor deployment to an actionable API-version error rather than a generic invalid-key message.
- Distributor's License Manager branch now supports selecting a license row to open its installation identities, copying the reference Key ID, and copying the one-time secret license key while it remains available in the active page session.
- The Distributor branch also includes the signed, read-only inspection endpoint so the License Manager UI branch can be run locally with Atlas.

The Distributor branch also includes a signed installation-only `GET /v1/catalogue` endpoint for published artifacts, host CPU compatibility, and server-side rejection of combined clustering plus distributed-services registrations.

To validate the License Manager branch, manually dispatch [Forge and Distributor regression](.github/workflows/forge-distributor-regression.yml) with `forge_ref=main` and `distributor_ref=feature/license-manager-ui`. The branch is intentionally still a draft PR pending that run and review.
