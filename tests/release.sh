#!/usr/bin/env bash
# Focused end-to-end checks for the three release review findings.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
export PATH="${RELEASE_TOOLS:-$root/bin}:$PATH"
work=$(mktemp -d "${TMPDIR:-/tmp}/release-review.XXXXXX")
pid=''
trap 'if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; rm -rf -- "$work"' EXIT
registry -port 0 > "$work/registry.log" 2>&1 &
pid=$!
for _ in {1..100}; do
  port=$(sed -n 's/.*serving on port \([0-9]*\).*/\1/p' "$work/registry.log")
  [[ -z "$port" ]] || break
  kill -0 "$pid" 2>/dev/null || { cat "$work/registry.log"; exit 1; }
  sleep 0.1
done
: "${port:?Registry did not start}"
registry="localhost:$port"
export REAL_HELM REAL_ORAS
REAL_HELM=$(command -v helm)
REAL_ORAS=$(command -v oras)
mkdir "$work/wrappers" "$work/tmp"
# Plain HTTP is allowed only for this temporary localhost fixture.
cat > "$work/wrappers/helm" <<'WRAPPER'
#!/usr/bin/env bash
if [[ "$1" == push ]]; then exec "$REAL_HELM" "$@" --plain-http; fi
exec "$REAL_HELM" "$@"
WRAPPER
cat > "$work/wrappers/oras" <<'WRAPPER'
#!/usr/bin/env bash
if [[ "$1" == push ]]; then exec "$REAL_ORAS" "$@" --plain-http; fi
exec "$REAL_ORAS" "$@"
WRAPPER
chmod +x "$work/wrappers/helm" "$work/wrappers/oras"
export PATH="$work/wrappers:$PATH"
export RUNNER_TEMP="$work/tmp" GITHUB_EVENT_NAME=push GITHUB_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa GITHUB_REPOSITORY=team/source
export REGISTRY_USERNAME=fixture REGISTRY_PASSWORD=fixture

export_image() {
  local source=$1 destination=$2
  mkdir -p "$destination/sbom"
  crane pull --format=oci "$source" "$destination/image"
  local digest manifest subject
  digest=$(jq -r '.manifests[0].digest' "$destination/image/index.json")
  manifest="$destination/image/blobs/sha256/${digest#sha256:}"
  while IFS= read -r subject; do
    jq -n --arg digest "$subject" '{spdxVersion:"SPDX-2.3",packages:[{name:$digest,primaryPackagePurpose:"CONTAINER"}]}' > "$destination/sbom/${subject#sha256:}.spdx.json"
  done < <(printf '%s\n' "$digest"; jq -r '.manifests[]?.digest' "$manifest")
}
run_publisher() {
  local kind=$1 payload=$2 image=$3 tag=$4
  export RELEASE_KIND="$kind" PAYLOAD_DIRECTORY="$payload" GITHUB_REF="refs/tags/v$tag" GITHUB_OUTPUT="$work/outputs"
  rm -f "$GITHUB_OUTPUT"
  BUILDER_INPUTS=$(jq -n --arg image "$image" '{image:$image,platforms:"linux/amd64,linux/arm64","chart-name":"example","sign-image":false}')
  export BUILDER_INPUTS
  bash "$root/release-builder/publish.sh" > "$work/publish.log" 2>&1
}
expect_rejection() {
  local kind=$1 payload=$2 image=$3
  if run_publisher "$kind" "$payload" "$image" 1.2.3; then echo "Unexpected publication: $image" >&2; exit 1; fi
  [[ ! -e "$GITHUB_OUTPUT" ]]
  if crane digest "$image:1.2.3" >/dev/null 2>&1; then echo 'Rejected artifact received a release tag' >&2; exit 1; fi
}

# Build valid platform/config pairs with the actual registry client.
tar -cf "$work/empty.tar" -T /dev/null
fixture="$registry/fixture"
crane append --oci-empty-base -f "$work/empty.tar" -t "$fixture:base" >/dev/null
crane mutate --set-platform linux/amd64 -t "$fixture:amd64" "$fixture:base" >/dev/null
crane mutate --set-platform linux/arm64 -t "$fixture:arm64" "$fixture:base" >/dev/null
crane index append -m "$fixture:amd64" -m "$fixture:arm64" -t "$fixture:valid" >/dev/null
export_image "$fixture:valid" "$work/valid"
run_publisher ko "$work/valid" "$registry/released/image" 1.2.3+build.1 || { cat "$work/publish.log"; exit 1; }
digest=$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT")
[[ $(crane digest "$registry/released/image:1.2.3_build.1") == "$digest" ]]
[[ $(crane digest "$registry/released/image:latest") == "$digest" ]]
crane manifest "$registry/released/image:sha256-${digest#sha256:}.sbom" | jq -e '.layers[0].mediaType == "application/spdx+json"' >/dev/null
rm -rf -- "$(sed -n 's/^docker-config=//p' "$GITHUB_OUTPUT")"
echo 'PASS: full build metadata, multi-platform publication, latest tag and native SBOMs'

# A swapped or repeated descriptor must never be signed/promoted. Nested indexes
# are outside ko's flat-index export contract and are rejected explicitly.
crane manifest "$fixture:valid" | jq '.manifests[0].platform.architecture = "arm64" | .manifests[1].platform.architecture = "amd64"' > "$work/swapped.json"
"$REAL_ORAS" manifest push --plain-http --media-type application/vnd.oci.image.index.v1+json "$fixture:swapped" "$work/swapped.json" >/dev/null
crane manifest "$fixture:valid" | jq '.manifests[1].digest = .manifests[0].digest | .manifests[1].size = .manifests[0].size' > "$work/repeated.json"
"$REAL_ORAS" manifest push --plain-http --media-type application/vnd.oci.image.index.v1+json "$fixture:repeated" "$work/repeated.json" >/dev/null
crane index append --flatten=false -m "$fixture:valid" -t "$fixture:nested" >/dev/null
for kind in swapped repeated nested; do
  export_image "$fixture:$kind" "$work/$kind"
  expect_rejection ko "$work/$kind" "$registry/rejected/$kind"
  echo "PASS: rejects $kind platform descriptors without release tags or attestation outputs"
done

mkdir -p "$work/charts/example" "$work/chart-payload"
printf 'apiVersion: v2\nname: example\nversion: 0.0.0\n' > "$work/charts/example/Chart.yaml"
helm package "$work/charts/example" --version 1.2.3+build.1 --app-version 1.2.3+build.1 --destination "$work" >/dev/null
cp "$work/example-1.2.3+build.1.tgz" "$work/chart-payload/chart.tgz"
run_publisher helm "$work/chart-payload" "$registry/charts/example" 1.2.3+build.1 || { cat "$work/publish.log"; exit 1; }
[[ $(crane digest "$registry/charts/example:1.2.3_build.1") == "$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT")" ]]
rm -rf -- "$(sed -n 's/^docker-config=//p' "$GITHUB_OUTPUT")"
echo 'PASS: Helm package and metadata tag use the full validated version'

mkdir "$work/malformed"
# The only hand-built fixture recreates the reviewed tar-parser disagreement:
# a directory's declared body hides a second Chart.yaml from a naive parser.
python3 - "$work/malformed/chart.tgz" <<'PY'
import gzip, io, sys, tarfile

def member(version):
    content = f'apiVersion: v2\nname: example\nversion: {version}\nappVersion: "{version}"\n'.encode()
    info = tarfile.TarInfo('example/Chart.yaml')
    info.size = len(content)
    return info.tobuf(format=tarfile.USTAR_FORMAT) + content.ljust(512, b'\0')

hidden = member('2.0.0')
directory = tarfile.TarInfo('example/hide/')
directory.type = tarfile.DIRTYPE
directory.size = len(hidden)
with gzip.open(sys.argv[1], 'wb') as archive:
    archive.write(member('1.2.3') + directory.tobuf(format=tarfile.USTAR_FORMAT) + hidden + b'\0' * 1024)
PY
expect_rejection helm "$work/malformed" "$registry/malformed/example"
echo 'PASS: rejects a hidden chart version using the same Helm parser as publication'
