# Attest OCI build provenance

Create a GitHub build provenance attestation for a published OCI image or Helm
chart. The action wraps the pinned official [`actions/attest`](https://github.com/actions/attest)
action in its default SLSA provenance mode, records the attestation in the caller's
GitHub repository, and attaches the Sigstore bundle to the OCI registry by digest.
Call it in the job that builds and publishes the artifact, after publication
succeeds. It does not build, publish, or generate an SBOM for the artifact.

```yaml
permissions:
  contents: read
  packages: write
  id-token: write
  attestations: write

steps:
  # Check out the source and publish with task-ko-publish or helm-oci-chart first.
  - uses: projectcapsule/github-actions/attest-oci@main
    id: provenance
    with:
      image: ${{ steps.publish.outputs.image }}
      digest: ${{ steps.publish.outputs.digest }}
      registry-username: ${{ github.actor }}
      registry-password: ${{ secrets.GITHUB_TOKEN }}
```

Pin a reviewed commit SHA in production. Use the publishing action's actual
`image` and `digest` outputs. A tagged Helm reference, an immutable ko reference,
and a registry port are supported. The action strips tags and embedded digests
from the attestation subject name, validates the SHA-256 digest, and rejects a
conflicting embedded digest. Repository paths must be lowercase.

Run on a trusted release event, with Bash and Docker CLI available on `PATH`.
GitHub-hosted Ubuntu runners include both. The registry credentials need
permission to push the attestation. `packages: write` is needed for GHCR; for
other registries, provide a token with equivalent rights. The optional
`github-token` defaults to the caller's GitHub token. Its job must grant
`id-token: write` and `attestations: write`; composites cannot grant permissions.

Registry login uses the SHA-pinned `docker/login-action`, independently of the
publisher's login. It writes to the default Docker configuration because the
OCI client bundled with `actions/attest` ignores `DOCKER_CONFIG`. The login
action logs out at the end of the job, including when attestation fails.
Outputs `attestation-url` and `bundle-path` come from `actions/attest`.
The bundle remains on disk after credential cleanup. Artifact Metadata storage
records are disabled; provenance publication does not need the separate
`artifact-metadata: write` permission.

## Verification and migration

Replace each `slsa-framework/slsa-github-generator` provenance job with this step
in the publishing job, and add `attestations: write` to that job. Keep existing
image signing and SBOM handling if consumers depend on them. No SLSA tag pinning
exception is required; both this action and the official action can be SHA-pinned.

Consumers verify the digest with the GitHub CLI, for example:

```sh
gh attestation verify "oci://ghcr.io/projectcapsule/example@$DIGEST" --repo projectcapsule/example
```

Set `DIGEST` to the released `sha256:...` value. OCI Helm charts use the same
command with the chart's registry path. These attestations use GitHub's SLSA v1
build provenance and are verified with `gh attestation verify`, rather than
`slsa-verifier`. Existing SLSA generator attestations remain valid.

A composite action in the caller's build job provides SLSA Build Level 2. Level 3
requires an appropriately isolated reusable build workflow; this composite does
not supply that isolation. See [GitHub artifact attestations](https://docs.github.com/en/actions/concepts/security/artifact-attestations)
for the security model and plan availability. Public repositories are supported
on current GitHub plans; private/internal repositories require Enterprise Cloud.
GitHub Enterprise Server does not support artifact attestations.

For releases targeting SLSA Build Level 3, use the central
[isolated reusable release workflows](../release-builder/README.md). They isolate
caller build steps from the job holding publishing and provenance credentials.
