#!/usr/bin/env bash
# Adapted from peak-scale/github-actions (Apache-2.0).
set -euo pipefail

[[ "$TASKFILE_TARGET" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_./:-]*$ ]] || { echo 'Expected a single Task target' >&2; exit 1; }
[[ "$REGISTRY" =~ ^[a-zA-Z0-9][a-zA-Z0-9.:-]*$ ]] || { echo 'Invalid registry host' >&2; exit 1; }
[[ "$REPO" =~ ^[a-z0-9][a-z0-9._/-]*$ ]] || { echo 'Invalid repository path' >&2; exit 1; }
[[ "$SBOM_NAME" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || { echo 'Invalid SBOM name' >&2; exit 1; }
[[ "$SIGN_IMAGE" == true || "$SIGN_IMAGE" == false ]] || exit 1
[[ "$VERSION_REQUIRED" == true || "$VERSION_REQUIRED" == false ]] || exit 1
if [[ "$VERSION_REQUIRED" == true && -z "$VERSION" ]]; then
  echo 'Version is required' >&2
  exit 1
fi
if [[ -n "$VERSION" && ! "$VERSION" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]]; then
  echo 'Version must be a valid image tag' >&2
  exit 1
fi

sbom_mode="${SBOM_MODE-cyclonedx}"
case "$sbom_mode" in
  cyclonedx)
    [[ -n "${MAIN_PATH:-}" && -n "${COSIGN_REPOSITORY:-}" ]] || {
      echo 'main-path and sbom-repository are required in cyclonedx mode' >&2; exit 1;
    }
    ;;
  ko) ;;
  *) echo 'sbom-mode must be cyclonedx or ko' >&2; exit 1 ;;
esac

sbom_dir=''
trap 'if [[ -n "$sbom_dir" ]]; then rm -rf -- "$sbom_dir"; fi' EXIT
if [[ "$sbom_mode" == ko ]]; then
  sbom_dir="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/task-ko-sbom.XXXXXX")"
  export SBOM_DIR="$sbom_dir"
fi

image="$(task --silent --output=interleaved "$TASKFILE_TARGET")"
# ko prints one immutable reference. Refuse to propagate build logs or malformed
# output into GitHub's output file or into subsequent signing commands.
if [[ ! "$image" =~ ^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$ ]]; then
  echo 'Task target must print exactly one image@sha256:digest reference; send logs to stderr' >&2
  exit 1
fi

if [[ "$sbom_mode" == ko ]]; then
  [[ -n "$(find "$sbom_dir" -type f -print -quit)" ]] || {
    echo 'Task target must retain native ko SBOMs using SBOM_DIR' >&2; exit 1;
  }
fi
printf 'image=%s\ndigest=%s\n' "$image" "${image##*@}" >> "$GITHUB_OUTPUT"
if [[ "$sbom_mode" == ko ]]; then
  printf 'sbom-directory=%s\n' "$sbom_dir" >> "$GITHUB_OUTPUT"
  # Retain files for the upload step; the final composite step removes them.
  sbom_dir=''
fi
