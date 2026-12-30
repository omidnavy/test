#!/usr/bin/env bash
set -Eeuo pipefail

FORGE_DIR="${FORGE_DIR:-forge-crowdsec}"
if [ ! -d "$FORGE_DIR/.git" ]; then
  : "${TEST_SOURCE_READ_TOKEN:?TEST_SOURCE_READ_TOKEN is required to fetch the private Forge revision}"
  mkdir -p "$(dirname "$FORGE_DIR")"
  git init "$FORGE_DIR"
  git -C "$FORGE_DIR" remote add origin https://github.com/omidnavy/forge.git
  git_auth="$(printf 'x-access-token:%s' "$TEST_SOURCE_READ_TOKEN" | base64 -w0)"
  git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $git_auth" \
    -C "$FORGE_DIR" fetch --no-tags --depth=1 origin "$CROWDSEC_FORGE_REF"
  git -C "$FORGE_DIR" checkout --detach FETCH_HEAD
  unset TEST_SOURCE_READ_TOKEN git_auth
fi
WORK_DIR="${RUNNER_TEMP:-/tmp}/crowdsec-hub-preload-regression"
PLATFORM="linux/amd64"
BUILD_JOBS="4"

command -v docker >/dev/null
command -v podman >/dev/null
command -v jq >/dev/null
command -v curl >/dev/null
command -v git >/dev/null
command -v openssl >/dev/null

ACTUAL_FORGE_SHA="$(git -C "$FORGE_DIR" rev-parse HEAD)"
if [ -n "${CROWDSEC_FORGE_REF:-}" ]; then
  test "$ACTUAL_FORGE_SHA" = "$CROWDSEC_FORGE_REF"
fi
echo "Validated Forge source revision: $ACTUAL_FORGE_SHA"

test -d "$FORGE_DIR/products/crowdsec"
test -f "$FORGE_DIR/products/crowdsec/Containerfile"
test -f "$FORGE_DIR/products/crowdsec/scripts/preload-hub-items.sh"

rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR"

cleanup() {
  if [ -n "${CONTAINER_NAME:-}" ]; then
    podman rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

lock="$FORGE_DIR/products/crowdsec/source.lock"
selection="$FORGE_DIR/products/crowdsec/hub-items.lock"

CROWDSEC_VERSION="$(jq -er '.version' "$lock")"
CROWDSEC_COMMIT="$(jq -er '.source.commit' "$lock")"
GO_BUILDER_IMAGE="$(jq -er '.build.goBuilderImage' "$lock")"
GO_VERSION="$(jq -er '.build.goVersion' "$lock")"
RE2_URL="$(jq -er '.build.re2.archiveUrl' "$lock")"
RE2_SHA256="$(jq -er '.build.re2.archiveSha256' "$lock")"
RE2_VERSION="$(jq -er '.build.re2.tag' "$lock")"
RE2_PROVIDER_REF="$(jq -er '.build.re2.providerRef' "$lock")"
HUB_REPO="$(jq -er '.hub.repository' "$lock")"
HUB_COMMIT="$(jq -er '.hub.commit' "$lock")"
BUILD_TIMESTAMP="$(jq -er '.build.buildTimestamp' "$lock")"

test "$CROWDSEC_VERSION" = "v1.8.3"
test "$GO_VERSION" = "1.27.5"
test "$RE2_VERSION" = "2023-03-01"
test "$HUB_REPO" = "https://github.com/crowdsecurity/hub.git"
printf '%s' "$CROWDSEC_COMMIT" | grep -Eq '^[0-9a-f]{40}$'
printf '%s' "$HUB_COMMIT" | grep -Eq '^[0-9a-f]{40}$'
printf '%s' "$RE2_SHA256" | grep -Eq '^[0-9a-f]{64}$'

echo "Forge source: $(git -C "$FORGE_DIR" rev-parse HEAD)"
echo "CrowdSec source: $CROWDSEC_VERSION ($CROWDSEC_COMMIT)"
echo "RE2 provider: $RE2_VERSION ($RE2_SHA256)"
echo "CrowdSec Hub index: $HUB_COMMIT"

# Fetch the exact upstream CrowdSec source pinned by this Forge revision.
CROWDSEC_SOURCE_CONTEXT="$WORK_DIR/crowdsec-source"
git init "$CROWDSEC_SOURCE_CONTEXT"
git -C "$CROWDSEC_SOURCE_CONTEXT" remote add origin https://github.com/crowdsecurity/crowdsec.git
git -C "$CROWDSEC_SOURCE_CONTEXT" fetch --depth=1 origin "$CROWDSEC_COMMIT"
git -C "$CROWDSEC_SOURCE_CONTEXT" checkout --detach FETCH_HEAD
test "$(git -C "$CROWDSEC_SOURCE_CONTEXT" rev-parse HEAD)" = "$CROWDSEC_COMMIT"
rm -rf "$CROWDSEC_SOURCE_CONTEXT/.git"

# Fetch and verify the exact native RE2 source archive, then build Forge's
# standalone static provider before CrowdSec consumes its exported interface.
mkdir -p "$FORGE_DIR/products/re2/sources"
RE2_ARCHIVE="$WORK_DIR/re2-$RE2_VERSION.tar.gz"
curl --fail --location --retry 3 --output "$RE2_ARCHIVE" "$RE2_URL"
printf '%s  %s\n' "$RE2_SHA256" "$RE2_ARCHIVE" | sha256sum --check --strict
cp "$RE2_ARCHIVE" "$FORGE_DIR/products/re2/sources/re2-$RE2_VERSION.tar.gz"

docker buildx build \
  --progress=plain \
  --load \
  --platform "$PLATFORM" \
  --build-arg GO_BUILDER_IMAGE="$GO_BUILDER_IMAGE" \
  --build-arg RE2_VERSION="$RE2_VERSION" \
  --build-arg RE2_SHA256="$RE2_SHA256" \
  --build-arg BUILD_JOBS="$BUILD_JOBS" \
  --build-arg CPU_TARGET=generic \
  --target artifact \
  --tag "$RE2_PROVIDER_REF" \
  --file "$FORGE_DIR/products/re2/Containerfile" \
  "$FORGE_DIR/products/re2/"

RE2_BUILD_CONTEXT="$WORK_DIR/re2-provider-context"
mkdir -p "$RE2_BUILD_CONTEXT/opt/forge/licenses/re2" "$RE2_BUILD_CONTEXT/opt/forge"
RE2_CONTAINER="$(docker create "$RE2_PROVIDER_REF" /bin/true)"
docker cp "$RE2_CONTAINER:/opt/forge/artifacts/development/." "$RE2_BUILD_CONTEXT/"
docker cp "$RE2_CONTAINER:/opt/forge/metadata.json" "$RE2_BUILD_CONTEXT/opt/forge/metadata.json"
docker cp "$RE2_CONTAINER:/opt/forge/licenses/re2/." "$RE2_BUILD_CONTEXT/opt/forge/licenses/re2/"
docker rm "$RE2_CONTAINER" >/dev/null

test -s "$RE2_BUILD_CONTEXT/usr/local/include/re2/re2.h"
test -s "$RE2_BUILD_CONTEXT/usr/local/lib/libre2.a"
test -s "$RE2_BUILD_CONTEXT/usr/local/lib/pkgconfig/re2.pc"
jq -e --arg version "$RE2_VERSION" --arg sha "$RE2_SHA256" '
  .product == "re2" and
  .version == $version and
  .source.archiveSha256 == $sha and
  .target.platform == "linux/amd64" and
  .target.cpuTarget == "generic" and
  .build.testsRun == true and
  .build.linkage == "static"
' "$RE2_BUILD_CONTEXT/opt/forge/metadata.json" >/dev/null
if find "$RE2_BUILD_CONTEXT" -type f -name 'libre2.so*' | grep -q .; then
  echo "RE2 provider unexpectedly exported a shared library." >&2
  exit 1
fi

# Fetch the pinned Hub commit and ensure Forge's curated selections still
# resolve against that immutable index before running the full-index preloader.
HUB_SOURCE="$WORK_DIR/crowdsec-hub"
git init "$HUB_SOURCE"
git -C "$HUB_SOURCE" remote add origin "$HUB_REPO"
git -C "$HUB_SOURCE" fetch --depth=1 origin "$HUB_COMMIT"
git -C "$HUB_SOURCE" checkout --detach FETCH_HEAD
test "$(git -C "$HUB_SOURCE" rev-parse HEAD)" = "$HUB_COMMIT"
test -s "$HUB_SOURCE/.index.json"
jq -e 'type == "object"' "$HUB_SOURCE/.index.json" >/dev/null

while IFS='|' read -r lock_key index_key; do
  while IFS= read -r item; do
    [ -n "$item" ] || continue
    jq -e --arg type "$index_key" --arg item "$item" '.[$type][$item] != null' "$HUB_SOURCE/.index.json" >/dev/null
  done < <(jq -r --arg key "$lock_key" '.[$key][]?' "$selection")
done <<'MAP'
collections|collections
parsers|parsers
scenarios|scenarios
appsecConfigs|appsec-configs
appsecRules|appsec-rules
postoverflows|postoverflows
MAP

HUB_BUILD_CONTEXT="$WORK_DIR/hub-context"
mkdir -p "$HUB_BUILD_CONTEXT"
cp "$HUB_SOURCE/.index.json" "$HUB_BUILD_CONTEXT/.index.json"

build_args=(
  --build-context "crowdsec=$CROWDSEC_SOURCE_CONTEXT"
  --build-context "re2=$RE2_BUILD_CONTEXT"
  --build-context "hub=$HUB_BUILD_CONTEXT"
  --build-arg "GO_BUILDER_IMAGE=$GO_BUILDER_IMAGE"
  --build-arg "CROWDSEC_VERSION=$CROWDSEC_VERSION"
  --build-arg "CROWDSEC_COMMIT=$CROWDSEC_COMMIT"
  --build-arg "GO_VERSION=$GO_VERSION"
  --build-arg "RE2_VERSION=$RE2_VERSION"
  --build-arg "RE2_SHA256=$RE2_SHA256"
  --build-arg "RE2_PROVIDER_REF=$RE2_PROVIDER_REF"
  --build-arg "HUB_COMMIT=$HUB_COMMIT"
  --build-arg "BUILD_TIMESTAMP=$BUILD_TIMESTAMP"
  --build-arg "BUILD_JOBS=$BUILD_JOBS"
  --build-arg "CPU_TARGET=generic"
)

CROWDSEC_ARTIFACT_IMAGE="localhost/forge/crowdsec:$CROWDSEC_VERSION-generic"
CROWDSEC_RUNTIME_IMAGE="localhost/forge/crowdsec:$CROWDSEC_VERSION-generic-runtime"

# This is the core test: run the exact Forge Containerfile and preloader with
# the pinned CrowdSec, RE2, and Hub inputs. Preserve the BuildKit log so the
# preloader's all-items/download-only summary is asserted below.
set -o pipefail
docker buildx build \
  --progress=plain \
  --load \
  --platform "$PLATFORM" \
  "${build_args[@]}" \
  --target artifact \
  --tag "$CROWDSEC_ARTIFACT_IMAGE" \
  --file "$FORGE_DIR/products/crowdsec/Containerfile" \
  "$FORGE_DIR/products/crowdsec/" 2>&1 | tee "$WORK_DIR/crowdsec-artifact-build.log"

PRELOAD_SUMMARY="$(grep -E 'Pre-downloaded [0-9]+ CrowdSec Hub item\(s\) across [0-9]+ item type\(s\); none were installed\\.' "$WORK_DIR/crowdsec-artifact-build.log" | tail -n 1 || true)"
if [ -z "$PRELOAD_SUMMARY" ]; then
  echo "The CrowdSec build did not report a successful full Hub download-only preload." >&2
  exit 1
fi
PRELOADED_ITEM_COUNT="$(printf '%s\n' "$PRELOAD_SUMMARY" | sed -E 's/.*Pre-downloaded ([0-9]+) CrowdSec Hub item.*/\1/')"
PRELOADED_TYPE_COUNT="$(printf '%s\n' "$PRELOAD_SUMMARY" | sed -E 's/.* across ([0-9]+) item type.*/\1/')"
test "$PRELOADED_ITEM_COUNT" -gt 0
test "$PRELOADED_TYPE_COUNT" -gt 0
echo "$PRELOAD_SUMMARY"

# Inspect the actual artifact filesystem, not just the build log or metadata.
ARTIFACT_CONTAINER="$(docker create "$CROWDSEC_ARTIFACT_IMAGE" /bin/true)"
ARTIFACT_METADATA="$WORK_DIR/crowdsec-metadata.json"
HUB_CACHE="$WORK_DIR/hub-cache"
HUB_DATA="$WORK_DIR/hub-data"
mkdir -p "$HUB_CACHE" "$HUB_DATA"
docker cp "$ARTIFACT_CONTAINER:/opt/forge/metadata.json" "$ARTIFACT_METADATA"
docker cp "$ARTIFACT_CONTAINER:/opt/forge/artifacts/runtime/usr/share/crowdsec/defaults/etc/crowdsec/hub/." "$HUB_CACHE/"
docker cp "$ARTIFACT_CONTAINER:/opt/forge/artifacts/runtime/usr/share/crowdsec/defaults/var/lib/crowdsec/data/." "$HUB_DATA/"
docker rm "$ARTIFACT_CONTAINER" >/dev/null

jq -e --arg version "$CROWDSEC_VERSION" --arg source "$CROWDSEC_COMMIT" --arg hub "$HUB_COMMIT" '
  .product == "crowdsec" and
  .version == $version and
  .source.commit == $source and
  .hub.commit == $hub and
  .hub.preload.policy == "all-indexed-items" and
  .hub.preload.operation == "download-only" and
  .hub.preload.install == false and
  .hub.preload.contentIncluded == true and
  .hub.onlineUpdates == "operator-initiated" and
  .build.testsRun == true
' "$ARTIFACT_METADATA" >/dev/null

HUB_CACHE_FILE_COUNT="$(find "$HUB_CACHE" -type f | wc -l | tr -d ' ')"
HUB_DATA_FILE_COUNT="$(find "$HUB_DATA" -type f | wc -l | tr -d ' ')"
test -s "$HUB_CACHE/.index.json"
test -s "$HUB_CACHE/collections/crowdsecurity/base-http-scenarios.yaml"
test "$HUB_CACHE_FILE_COUNT" -gt 1
test "$HUB_DATA_FILE_COUNT" -gt 0

echo "Artifact cache: $HUB_CACHE_FILE_COUNT Hub files and $HUB_DATA_FILE_COUNT data files."
echo "Metadata confirms full-index, download-only preload; no items were installed by the preload."

# Build the standalone runtime target with the same contexts and arguments.
docker buildx build \
  --progress=plain \
  --load \
  --platform "$PLATFORM" \
  "${build_args[@]}" \
  --target runtime \
  --tag "$CROWDSEC_RUNTIME_IMAGE" \
  --file "$FORGE_DIR/products/crowdsec/Containerfile" \
  "$FORGE_DIR/products/crowdsec/"

test "$(docker image inspect "$CROWDSEC_RUNTIME_IMAGE" --format='{{.Config.User}}')" = "65532:65532"
test "$(docker image inspect "$CROWDSEC_RUNTIME_IMAGE" --format='{{.Config.StopSignal}}')" = "SIGTERM"
docker run --rm "$CROWDSEC_RUNTIME_IMAGE" -version | grep -F "$CROWDSEC_VERSION"

# Import the tested runtime into rootless Podman. The container has no external
# network, a read-only root filesystem, and only its declared writable tmpfs
# paths; this makes the subsequent collection install a real offline test.
podman info --format '{{.Host.Security.Rootless}}' | grep -Fx true
RUNTIME_ARCHIVE="$WORK_DIR/crowdsec-runtime.tar"
docker save --output "$RUNTIME_ARCHIVE" "$CROWDSEC_RUNTIME_IMAGE"
podman load --input "$RUNTIME_ARCHIVE"

CONTAINER_NAME="forge-crowdsec-hub-offline-$RANDOM"
podman run --detach \
  --name "$CONTAINER_NAME" \
  --network none \
  --read-only \
  --tmpfs /tmp:rw,nosuid,nodev,size=16m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /etc/crowdsec:rw,nosuid,nodev,size=64m,uid=65532,gid=65532,mode=0750 \
  --tmpfs /var/lib/crowdsec/data:rw,nosuid,nodev,size=128m,uid=65532,gid=65532,mode=0750 \
  --cap-drop=ALL \
  --security-opt=no-new-privileges \
  "$CROWDSEC_RUNTIME_IMAGE" >/dev/null

ready=0
for attempt in $(seq 1 90); do
  if podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml bouncers list -o json >/dev/null 2>&1; then
    ready=1
    break
  fi
  if [ "$(podman inspect --format='{{.State.Running}}' "$CONTAINER_NAME")" != "true" ]; then
    podman logs "$CONTAINER_NAME" >&2 || true
    exit 1
  fi
  sleep 1
done
if [ "$ready" != "1" ]; then
  echo "CrowdSec LAPI did not become ready in rootless Podman." >&2
  podman logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi

test "$(podman inspect --format='{{.Config.User}}' "$CONTAINER_NAME")" = "65532:65532"
test "$(podman inspect --format='{{.HostConfig.ReadonlyRootfs}}' "$CONTAINER_NAME")" = "true"

# Network mode is none, so this must succeed using only the image-seeded Hub
# index/package/data cache and must not reach GitHub or CrowdSec Hub servers.
podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
  collections install crowdsecurity/base-http-scenarios --error

installed_collections="$(
  podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
    collections list -o raw
)"
printf '%s\n' "$installed_collections" | grep -Fq 'crowdsecurity/base-http-scenarios'

RUNTIME_HUB="$WORK_DIR/runtime-hub"
mkdir -p "$RUNTIME_HUB"
podman cp "$CONTAINER_NAME:/etc/crowdsec/hub/." "$RUNTIME_HUB/"
test -s "$RUNTIME_HUB/.index.json"
test -s "$RUNTIME_HUB/collections/crowdsecurity/base-http-scenarios.yaml"

# Keep the existing LAPI smoke contract: register a bouncer and persist a
# synthetic decision while the rootless, read-only container remains isolated.
BOUNCER_KEY="$(openssl rand -hex 32)"
podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
  bouncers add forge-hub-preload-smoke -k "$BOUNCER_KEY" >/dev/null
podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
  decisions add --ip 198.51.100.10 --duration 5m --type ban --reason forge-hub-preload-smoke >/dev/null
podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
  bouncers list -o json | grep -Fq 'forge-hub-preload-smoke'
podman exec "$CONTAINER_NAME" /usr/local/bin/cscli -c /etc/crowdsec/config.yaml \
  decisions list -o json | grep -Fq '198.51.100.10'

echo "PASS: pinned Forge CrowdSec artifact build, full Hub download-only preload, cache seeding, offline collection installation, and rootless read-only LAPI smoke test."
