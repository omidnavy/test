# Forge and Distributor regression tests

This repository is a small, public regression harness for the private [Forge](https://github.com/omidnavy/forge) and [Distributor](https://github.com/omidnavy/distributor) repositories.

It does not contain copies of either application's source code. The workflow checks out the selected refs from those repositories, runs their complete syntax checks and test suites, validates all 23 Forge product manifests and default recipes, and performs a real rootless Podman integration test:

- Build HAProxy and its declared dependencies as a signed OCI release.
- Verify and publish that release through Distributor.
- Build and publish a separate native context-only release (never an OCI image).

## Run

A push to `main` or a manual workflow dispatch starts the regression suite. The default refs are `main` for both repositories. For manual runs, the workflow also accepts explicit branch names, tags, or commit SHAs.

Because Forge and Distributor are private, configure a repository secret:

1. Create a fine-grained GitHub token with **Contents: read-only** access to `omidnavy/forge` and `omidnavy/distributor`.
2. Add it under **Settings → Secrets and variables → Actions**.
3. Name the secret `TEST_SOURCE_READ_TOKEN`.
4. Run **Actions → Forge and Distributor regression → Run workflow**.

Never commit the token or place it in workflow logs.

## Scope

This repository contains only the regression workflow, its documentation, and the minimal ignore rules. Application code, application tests, runtime dependencies, and release logic remain in their respective source repositories.
