#!/usr/bin/env bash
set -euo pipefail

[[ "$DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'Expected a sha256 digest' >&2; exit 1; }
if [[ "$IMAGE" == *@* ]]; then
  [[ "${IMAGE##*@}" == "$DIGEST" ]] || { echo 'Image digest does not match digest input' >&2; exit 1; }
fi
subject="${IMAGE%@*}"
# Strip a tag only from the final path segment; preserve registry ports.
if [[ "${subject##*/}" == *:* ]]; then
  tag="${subject##*:}"
  [[ "$tag" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]] || { echo 'Invalid image tag' >&2; exit 1; }
  subject="${subject%:*}"
fi
[[ "$subject" =~ ^[a-z0-9][a-z0-9.-]*(:[0-9]+)?/[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$ ]] || {
  echo 'Expected a fully qualified lowercase OCI reference without a URL scheme' >&2; exit 1;
}
[[ -n "$REGISTRY_USERNAME" && -n "$REGISTRY_PASSWORD" ]] || { echo 'Registry credentials are required' >&2; exit 1; }

# Do not depend on the publisher retaining its login or alter caller credentials.
# In particular, helm-oci-chart removes its isolated credentials after publishing.
config_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/attest-oci.XXXXXX")"
trap 'if [[ -n "$config_dir" ]]; then rm -rf -- "$config_dir"; fi' EXIT
export DOCKER_CONFIG="$config_dir"
printf '%s' "$REGISTRY_PASSWORD" | docker login "${subject%%/*}" --username "$REGISTRY_USERNAME" --password-stdin >&2
unset REGISTRY_PASSWORD
printf 'subject-name=%s\ndocker-config=%s\n' "$subject" "$config_dir" >> "$GITHUB_OUTPUT"
# The composite's final step removes credentials after attestation, even on failure.
config_dir=''
