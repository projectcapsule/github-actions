# Isolated release builder

The `release-ko.yml` and `release-helm.yml` reusable workflows implement the
isolation and provenance controls for SLSA Build Level 3 on GitHub-hosted runners.
Callers pin a reviewed workflow commit; consumers enforce that workflow identity
and commit when verifying an artifact. See [GitHub's reusable-builder guidance](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/increase-security-rating)
and the [SLSA build requirements](https://slsa.dev/spec/v1.2/build-requirements).

## Trust boundary

Each invocation has two fresh `ubuntu-24.04` jobs:

1. **Build:** checks out the caller's exact triggering commit with persisted Git
   credentials disabled. Its GitHub token has only `contents: read`; it has no
   OIDC permission, registry credentials, or inherited secrets. The ko workflow
   runs the caller's Task export target; the Helm workflow packages the chart.
   Both upload an immutable artifact and return its artifact ID.
2. **Publish:** downloads that artifact from the current run by ID into a data
   directory. It never checks out the caller, executes its scripts, or restores
   its caches. All executable steps and dependencies are pinned central code.
   It validates the artifact, publishes it, signs the immutable reference, and
   generates GitHub provenance with `id-token: write`, `attestations: write`, and
   registry push permission. Credentials are isolated and cleaned on failure.

The composite in this directory is an internal implementation detail of these
workflows. Calling it directly does not supply the build isolation; provenance
generation rejects execution outside the central reusable release workflow.
The existing `attest-oci` action remains available for other Build Level 2 jobs.

The central repository requires a pull request and an approving review. Review
changes to the reusable workflows, this implementation, its lockfile, and tool
pins before updating callers. Pin every dependency; keep publisher runners fresh
and keep caches disabled across the trust boundary. Release only on version tag
pushes. Reproducibility and hermetic builds are separate properties and are not
claimed by this implementation.

## Caller examples

```yaml
jobs:
  image:
    permissions:
      contents: read
      packages: write
      id-token: write
      attestations: write
    uses: projectcapsule/github-actions/.github/workflows/release-ko.yml@REVIEWED_COMMIT_SHA
    with:
      component: example
      image: ghcr.io/projectcapsule/example
      taskfile-target: image:export
      platforms: linux/amd64,linux/arm64
  chart:
    permissions:
      contents: read
      packages: write
      id-token: write
      attestations: write
    uses: projectcapsule/github-actions/.github/workflows/release-helm.yml@REVIEWED_COMMIT_SHA
    with:
      chart-name: example
      chart-path: charts/example
      image: ghcr.io/projectcapsule/charts/example
```

Both callers and publishing jobs need these permissions. The build jobs explicitly
reduce their token to read-only access. Do not add `secrets: inherit`. For GHCR,
the workflows use the caller's GitHub actor and token in the publish job only.
For another registry, set `registry-username` and pass the specific
`registry-password` secret. No other secrets are accepted. `sign-image` defaults
to `true`; setting it to `false` still generates build provenance.

Versions come from canonical `v<SemVer>` tag pushes, such as `v1.2.3` or
`v1.2.3-rc.1`. OCI tag build metadata uses `_` for SemVer's `+`. No source-ref,
shell command, caller-provided predicate, digest, or publisher runner input is
accepted. Outputs are `image`, `digest`, and `attestation-url`.

## Export contract

The ko workflow installs pinned Task and the Go toolchain from `go-version-file`
(default `go.mod`). It invokes the single `taskfile-target` with `COMPONENT`,
`PLATFORMS`, `KO_DOCKER_REPO`, `VERSION`, `KO_TAGS`, and `EXPORT_DIR` in the
environment. The target must export without logging in or publishing:

```sh
ko build "./cmd/$COMPONENT/" --bare --push=false --platform="$PLATFORMS" \
  --tags="$KO_TAGS" --oci-layout-path="$EXPORT_DIR/image" \
  --sbom-dir="$EXPORT_DIR/sbom"
```

Install ko in that target using the caller's normal tool management. The resulting
payload contains only `image/` and `sbom/`. The OCI layout must contain exactly one
image or multi-platform index, with SHA-256 blobs, no external descriptor URLs,
and the requested Linux amd64/arm64 platforms. Each exported image and index must
have its native ko SPDX JSON file. Symlinks, hard links, unexpected files,
conflicting or corrupted descriptors, and unrelated SBOMs are rejected before
registry access. The builder rehashes the actual blobs and uses their validated
digest, ignoring any digest printed by the caller.

The privileged job pushes the OCI image without executing it, preserves version
and `latest` tags, and publishes each native SBOM using ko's existing
`sha256-<target-digest>.sbom` attachment format. SPDX contents and workflow artifact
names `sbom-<component>` are retained. The supported registry client uploads these
attachments directly; no deprecated `cosign attach sbom` command is invoked.

The Helm build job uses pinned Helm to package `chart-path`, overriding chart and
app versions from the release tag. Dependency updates default to `false`.
It exports one `chart.tgz`. The publisher validates the bounded archive without
extracting it, rejects links/traversal/duplicate metadata, checks chart name and
versions, and pushes that package. Regular USTAR members and directories are
supported; extended tar headers and oversized packages fail closed.

## Build type v1

`https://github.com/projectcapsule/github-actions/blob/main/release-builder/README.md#build-type-v1`
identifies this builder's SLSA v1 provenance schema. The trusted publisher uses
`@actions/attest` to verify GitHub's OIDC claims and generate the base predicate.
It requires matching source repository, ref, commit, and the central reusable
workflow identity, then records all additional external parameters:

- `workflow`: caller repository URI, workflow path, and triggering ref, from
  verified GitHub claims.
- `inputs`: the complete effective `workflow_call` input object, including all
  defaults, supplied directly by the central reusable workflow.
- `release`: derived `kind`, canonical `version`, and destination `image`.

The source commit remains in `resolvedDependencies`; `runDetails.builder.id`
identifies the reusable workflow, and the invocation identifies the run/attempt.
Registry tokens and signing credentials are not included. No predicate fields
come from the build payload. `actions/attest` signs this predicate with the
standard `https://slsa.dev/provenance/v1` predicate type and uploads the bundle to
GitHub and the OCI registry. Artifact Metadata storage records are disabled.

## Consumer policy

Require the source repository, approved signer workflow and builder commit, and
the released source commit. For an image:

```sh
gh attestation verify "oci://ghcr.io/projectcapsule/example@$IMAGE_DIGEST" \
  --repo projectcapsule/example \
  --signer-workflow projectcapsule/github-actions/.github/workflows/release-ko.yml \
  --signer-digest "$BUILDER_COMMIT" \
  --source-digest "$SOURCE_COMMIT" \
  --deny-self-hosted-runners
```

For charts, use the chart registry path and `release-helm.yml`. Resolve and approve
the variables independently from the attestation. For stricter policies, also
check the recorded build type and expected external parameters in verification
JSON. A valid signature alone does not enforce the approved builder policy.

Tests exercise artifact integrity, source/signer matching, cleanup and failure
paths, real local OCI/Helm publication, and the workflow permission boundary.
GitHub-hosted release execution is needed to exercise live OIDC issuance and
Sigstore/GitHub attestation uploads. Validate that end-to-end release and its
consumer policy before representing released artifacts as meeting Level 3.
