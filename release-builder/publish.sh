#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/tags/v* && "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]] || { echo 'Expected a version tag push' >&2; exit 1; }
VERSION=${GITHUB_REF#refs/tags/v}
[[ "$VERSION" =~ ^[0-9] ]] || exit 1
# The standard CLI validates the full version. Its normalized stdout omits build
# metadata, so keep the original validated version for Helm and OCI tagging.
npx --yes --ignore-scripts --package semver@7.8.5 -- semver "$VERSION" >/dev/null
TAG=${VERSION//+/_}
IMAGE=$(jq -er '.image' <<< "$BUILDER_INPUTS")
SIGN_IMAGE=$(jq -er '."sign-image" | if type == "boolean" then tostring else error("sign-image must be boolean") end' <<< "$BUILDER_INPUTS")
[[ "$IMAGE" =~ ^[a-z0-9][a-z0-9.-]*(:[0-9]+)?/[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$ ]] || exit 1
[[ -d "$PAYLOAD_DIRECTORY" && ! -L "$PAYLOAD_DIRECTORY" ]] || exit 1
[[ -z $(find "$PAYLOAD_DIRECTORY" ! -type f ! -type d -print -quit) ]] || { echo 'Only regular artifact files and directories are supported' >&2; exit 1; }
[[ -z $(find "$PAYLOAD_DIRECTORY" -type f -links +1 -print -quit) ]] || exit 1
PAYLOAD_DIRECTORY=$(cd "$PAYLOAD_DIRECTORY" && pwd)
shopt -s nullglob dotglob
entries=("$PAYLOAD_DIRECTORY"/*)
REGISTRY=${IMAGE%%/*}
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-publish.XXXXXX")
trap 'if [[ -n "$work" ]]; then rm -rf -- "$work"; fi' EXIT

case "$RELEASE_KIND" in
  ko)
    [[ ${#entries[@]} == 2 && -d "$PAYLOAD_DIRECTORY/image" && -d "$PAYLOAD_DIRECTORY/sbom" ]] || exit 1
    PLATFORMS=$(jq -er '.platforms' <<< "$BUILDER_INPUTS")
    [[ "$PLATFORMS" =~ ^linux/(amd64|arm64)(,linux/(amd64|arm64))*$ ]] || exit 1
    layout="$PAYLOAD_DIRECTORY/image"
    jq -e '.imageLayoutVersion == "1.0.0"' "$layout/oci-layout" >/dev/null
    digest=$(jq -er '.manifests | if length == 1 and (.[0] | has("urls") or has("data") | not) then .[0].digest else error("Expected one local image") end' "$layout/index.json")
    [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
    manifest="$layout/blobs/sha256/${digest#sha256:}"
    [[ "sha256:$(shasum -a 256 "$manifest" | cut -d ' ' -f 1)" == "$digest" ]] || exit 1
    printf '%s\n' "$digest" > "$work/subjects"
    if jq -e 'has("manifests")' "$manifest" >/dev/null; then
      # ko exports flat indexes. Reject nested indexes and repeated descriptors;
      # crane's validator checks each advertised platform against its config.
      jq -e --arg platforms "$PLATFORMS" '
        .schemaVersion == 2 and
        all(.manifests[]; (.mediaType == "application/vnd.oci.image.manifest.v1+json" or .mediaType == "application/vnd.docker.distribution.manifest.v2+json") and (has("urls") or has("data") | not)) and
        ([.manifests[].platform | .os + "/" + .architecture] | sort) == ($platforms | split(",") | unique | sort) and
        ([.manifests[].digest] | length == (unique | length))
      ' "$manifest" >/dev/null
      jq -er '.manifests[].digest' "$manifest" >> "$work/subjects"
      tail -n +2 "$work/subjects" > "$work/images"
    else
      printf '%s\n' "$digest" > "$work/images"
    fi
    while IFS= read -r image_digest; do
      [[ "$image_digest" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
      jq -e '.schemaVersion == 2 and
        (.config.mediaType == "application/vnd.oci.image.config.v1+json" or .config.mediaType == "application/vnd.docker.container.image.v1+json") and
        all(.config, .layers[]; (has("urls") or has("data") | not))' "$layout/blobs/sha256/${image_digest#sha256:}" >/dev/null
    done < "$work/images"
    sboms=("$PAYLOAD_DIRECTORY/sbom"/*)
    [[ ${#sboms[@]} -gt 0 ]] || exit 1
    for sbom in "${sboms[@]}"; do
      [[ ${sbom##*/} =~ ^[a-zA-Z0-9._-]+\.spdx\.json$ ]] || exit 1
      subject=$(jq -er 'select(.spdxVersion | startswith("SPDX-2.")) | .packages[0] | select(.primaryPackagePurpose == "CONTAINER") | .name' "$sbom")
      grep -Fxq "$subject" "$work/subjects" || exit 1
      printf '%s\n' "$subject" >> "$work/sbom-subjects"
    done
    diff -u <(sort -u "$work/subjects") <(sort "$work/sbom-subjects")
    ;;
  helm)
    [[ ${#entries[@]} == 1 && -f "$PAYLOAD_DIRECTORY/chart.tgz" ]] || exit 1
    CHART_NAME=$(jq -er '."chart-name"' <<< "$BUILDER_INPUTS")
    [[ "$CHART_NAME" =~ ^[a-z0-9][a-z0-9._-]*$ && "$IMAGE" == */"$CHART_NAME" ]] || exit 1
    # Use the same Helm parser for inspection and publication. No custom tar or
    # YAML parser can disagree with Helm about a hidden/duplicate Chart.yaml.
    helm show chart "$PAYLOAD_DIRECTORY/chart.tgz" | yq -o=json > "$work/chart.json"
    jq -e --arg name "$CHART_NAME" --arg version "$VERSION" '.name == $name and .version == $version and .appVersion == $version' "$work/chart.json" >/dev/null
    ;;
  *) exit 1 ;;
esac

: "${REGISTRY_USERNAME:?Registry username is required}" "${REGISTRY_PASSWORD:?Registry token is required}"
export DOCKER_CONFIG="$work" HELM_REGISTRY_CONFIG="$work/config.json"
auth=$(printf '%s:%s' "$REGISTRY_USERNAME" "$REGISTRY_PASSWORD" | base64 | tr -d '\r\n')
jq -n --arg registry "$REGISTRY" --arg auth "$auth" '{auths:{($registry):{auth:$auth}}}' > "$DOCKER_CONFIG/config.json"
chmod 600 "$DOCKER_CONFIG/config.json"
unset REGISTRY_PASSWORD auth

if [[ "$RELEASE_KIND" == ko ]]; then
  # Upload by digest, without creating a release tag until validation succeeds.
  reference=$(crane push "$layout" "$IMAGE@$digest")
  [[ "$reference" == "$IMAGE@$digest" ]] || exit 1
  crane validate --remote "$reference"
  if ! jq -e 'has("manifests")' "$manifest" >/dev/null; then
    crane config "$reference" | jq -e --arg platform "$PLATFORMS" '.os + "/" + .architecture == $platform' >/dev/null
  fi
  crane tag "$reference" "$TAG"
  crane tag "$reference" latest
  for sbom in "${sboms[@]}"; do
    subject=$(jq -er '.packages[0].name' "$sbom")
    # ORAS writes the standard OCI manifest and preserves ko's legacy SBOM tag.
    jq -n '{architecture:"",os:"",config:{}}' > "$work/sbom-config.json"
    (cd "$PAYLOAD_DIRECTORY/sbom" && oras push --registry-config "$DOCKER_CONFIG/config.json" --config "$work/sbom-config.json:application/vnd.oci.image.config.v1+json" "$IMAGE:sha256-${subject#sha256:}.sbom" "${sbom##*/}:application/spdx+json")
  done
else
  helm push "$PAYLOAD_DIRECTORY/chart.tgz" "oci://${IMAGE%/*}" 2>&1 | tee "$work/push.log"
  digest=$(sed -n 's/^Digest: \(sha256:[a-f0-9]*\)\r\{0,1\}$/\1/p' "$work/push.log")
  [[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 1
  reference="$IMAGE@$digest"
fi
[[ $(crane digest "$reference") == "$digest" ]] || exit 1
if [[ "$SIGN_IMAGE" == true ]]; then cosign sign --yes -a "repo=$GITHUB_REPOSITORY" -a "ref=$GITHUB_SHA" "$reference"; fi
printf 'image=%s\ndigest=%s\nregistry=%s\ndocker-config=%s\n' "$reference" "$digest" "$REGISTRY" "$work" >> "$GITHUB_OUTPUT"
work='' # The composite cleanup step retains credentials until attestation ends.
