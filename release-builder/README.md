# Isolated OCI releases

Use the SHA-pinned `release-ko.yml` and `release-helm.yml` reusable workflows for
image and chart releases. Each has two fresh GitHub-hosted jobs:

- **Build:** checks out the triggering source commit, has only `contents: read`,
  and exports an image or packages a chart. It receives no publishing secrets or
  OIDC signing permission. The resulting artifact is immutable.
- **Publish:** downloads that artifact by ID, runs only trusted central code,
  and does not check out caller code or restore build caches. It validates,
  publishes, signs, and attests the release with isolated registry credentials.

This follows [GitHub's reusable-builder guidance](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/increase-security-rating)
for SLSA Build Level 3. Consumers must enforce the approved signer workflow and
revision. Review central changes before updating pins. Live release signing and
consumer verification must be exercised before claiming that level for artifacts.
The separate `attest-oci` composite remains available for Build Level 2 jobs.

## Calling the workflows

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
```

For a chart, call `release-helm.yml` with `chart-name`, `chart-path`, and an `image`
ending in that chart name. Versions come from `v<SemVer>` tag pushes. Build
metadata is retained, with `+` represented by `_` in OCI tags. Outputs are `image`,
`digest`, and `attestation-url`.

For GHCR, publishing uses the caller's GitHub actor and token. Other registries
require an explicit `registry-username` and `registry-password` secret. Do not use
`secrets: inherit`. `sign-image` defaults to `true`; provenance is always generated.

## Export and publication

The ko export target receives `COMPONENT`, `PLATFORMS`, `KO_DOCKER_REPO`, `VERSION`,
`KO_TAGS`, and `EXPORT_DIR`. It installs ko through the caller's normal tooling
and exports without login or publication:

```sh
ko build "./cmd/$COMPONENT/" --bare --push=false --platform="$PLATFORMS" \
  --tags="$KO_TAGS" --oci-layout-path="$EXPORT_DIR/image" \
  --sbom-dir="$EXPORT_DIR/sbom"
```

The payload contains `image/` and `sbom/`. Images may be single-platform or flat
multi-platform indexes for Linux amd64/arm64. Nested indexes, repeated descriptors,
external content URLs, and links in the payload are rejected. Each image/index
must have its native ko SPDX file.

The publisher uploads the image by digest, then runs `crane validate` to check
manifest/config platform agreement and content integrity. Only validated images
receive version/latest tags, signatures, and provenance. ORAS publishes native
SPDX files at ko's existing `sha256-<image-digest>.sbom` tags. The build also retains
`sbom-<component>` workflow artifacts.

The Helm workflow exports one `chart.tgz`. Publication uses `helm show chart` and
`yq` to check the name, full chart version, and appVersion before `helm push`.
Inspection and publication use the same Helm parser, avoiding custom tar/YAML
parsing. The SemVer CLI validates versions; no custom version parser is used.

`actions/attest` directly generates GitHub's standard SLSA v1 provenance from the
workflow identity and source metadata. No custom predicate or publisher JavaScript is maintained, and there is no
publisher npm dependency tree. The standard predicate records
the caller workflow/ref, source commit, reusable builder identity, and invocation;
we do not add custom fields for individual workflow inputs. Bundles are uploaded
to GitHub and the OCI registry. A pinned `docker/login-action` logs in through
the default Docker configuration for attestation: the OCI client in
`actions/attest` ignores `DOCKER_CONFIG`. The publisher's isolated credentials
are cleaned up immediately after attestation; the login action logs out of the
default configuration at job end. Artifact Metadata storage records are disabled.

## Verification

Require the approved workflow and builder commit alongside the released source:

```sh
gh attestation verify "oci://ghcr.io/projectcapsule/example@$IMAGE_DIGEST" \
  --repo projectcapsule/example \
  --signer-workflow projectcapsule/github-actions/.github/workflows/release-ko.yml \
  --signer-digest "$BUILDER_COMMIT" \
  --source-digest "$SOURCE_COMMIT" \
  --deny-self-hosted-runners
```

For charts, use the chart path and `release-helm.yml`. Obtain these digests from
independently trusted release information. The focused local-registry checks
cover valid image/chart publication, swapped/repeated/nested platform descriptors,
a malformed chart directory header, and SemVer build metadata. They do not invoke
live OIDC signing or publish to GHCR.
