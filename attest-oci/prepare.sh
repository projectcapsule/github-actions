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
printf 'subject-name=%s\nregistry=%s\n' "$subject" "${subject%%/*}" >> "$GITHUB_OUTPUT"
