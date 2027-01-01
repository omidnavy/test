# Public regression and test harness

This public repository is the external CI and regression harness for the private System Atlas, Forge, and Distributor source repositories. **Run project validation here only**; do not trigger GitHub Actions in the private source repositories.

## Current source baseline

The workflows are pinned to these reviewed `main` revisions:

| Project | Source revision |
| --- | --- |
| [System Atlas](https://github.com/omidnavy/system-atlas) | `6bce166843b18d07fafaa5cd554350314904a8294` |
| [Forge](https://github.com/omidnavy/forge) | `4001a8cdace2dd6ed40dae860d30936a9d993e8e` |
| [Distributor](https://github.com/omidnavy/distributor) | `ff32d37d9f1a37cbc24c90acc3ad9960b3fb8b75` |

Forge currently exposes 24 version-catalogued products. Its CrowdSec Firewall and eBPF Bouncer products declare host-native payloads but are transported in OCI release archives; the System Atlas Agent verifies, extracts, stages, and installs those payloads through its restricted helper. Podman Runtime is the current direct OS-targeted host-package delivery.

## Workflows

### System Atlas

[`.github/workflows/system-atlas-regression.yml`](.github/workflows/system-atlas-regression.yml) checks out the pinned System Atlas source, verifies Node.js 26.15.1, validates installer and privileged Agent helper sources, builds the frontend, runs the complete test suite, verifies the live Leader Overview and reduced-motion-aware Architecture interactions, and exercises verified host-bundle extraction from a real OCI archive with rootless Podman.

### Forge and Distributor

[`.github/workflows/forge-distributor-regression.yml`](.github/workflows/forge-distributor-regression.yml) checks out the pinned Forge, Distributor, and System Atlas sources. It validates all Forge product manifests and recipes, runs both application test suites, exercises signed release publication, and tests the real Agent OCI-import and CrowdSec extraction path.

The separate [Distributor License Manager regression](.github/workflows/distributor-license-manager-regression.yml) covers signed license inspection and the License Manager UI/API contract. The [Podman host-runtime regression](.github/workflows/podman-host-runtime-regression.yml) validates supported OS package targets. Additional workflows cover focused product/build and package-inspection regressions.

## Rules

- Store source-read credentials only in GitHub Actions secrets; never commit tokens.
- Keep project-specific tests isolated in their dedicated workflows.
- Test exact source revisions and report those SHAs with every result.
- Do not interpret a passing test workflow as permission to publish an artifact or deploy it to a host.
- No private source repository Actions should be triggered for this project.
