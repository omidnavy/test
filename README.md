# Public regression and test harness

This public repository hosts CI-backed and regression tests for projects whose private source repositories cannot run GitHub Actions because of billing restrictions.

## Projects

### Forge and Distributor

The existing workflow tests the private [Forge](https://github.com/omidnavy/forge) and [Distributor](https://github.com/omidnavy/distributor) repositories. It checks out selected refs, runs syntax checks and test suites, validates Forge product manifests and recipes, and performs rootless Podman integration tests.

See the workflow and its existing instructions for the required read-only source access token.

### System Atlas

This repository is also the designated public test repository for the private [System Atlas application](https://github.com/omidnavy/system-atlas).

System Atlas-specific regression tests and workflows must be kept separate from the Forge/Distributor harness so each project can evolve and run independently. The application source remains in the private System Atlas repository; do not copy the full application source here.

The isolated [System Atlas regression workflow](.github/workflows/system-atlas-regression.yml) checks out the selected private branch, verifies the pinned Node.js 26.15.1 runtime, builds the production frontend, and runs the complete test suite. Its current tests include sequential host-assessment and license wizard progression, the two-form deployment model (Standalone or Multi-node, with clustering and distributed services independently composable), the accessible deployment selector markup, metallic-gold compass geometry, theme catalogue, and signed Distributor license inspection.

## General rules

- Keep credentials in GitHub Actions secrets; never commit tokens.
- Keep project-specific tests and workflows isolated.
- Test the actual source revision selected for the run.
- Do not treat a successful test workflow as permission to publish or deploy.


System Atlas local development uses `.env.example` as the committed template. Copy it to `.env`; the API server loads it with Node.js built-in `--env-file-if-exists=.env`, and `.env` is ignored by Git.
