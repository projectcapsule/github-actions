# Publish a ko image through Task

Runs the caller's Task target, retains SBOMs as workflow artifacts, and optionally
signs the image. By default it generates and attaches a CycloneDX SBOM. Set
`sbom-mode: ko` to retain the native SBOMs already generated and attached by ko.
Check out the source and install [Task](https://taskfile.dev), Go, ko, and Cosign
first, for example through the caller's Devbox environment. These tools must be
available on `PATH` for the composite action. In the default CycloneDX mode,
Cosign is required even when signing is disabled because it attaches the SBOM.
In ko mode, Cosign is needed only for signing. Add vulnerability scanning and
provenance steps separately if needed.

```yaml
- uses: projectcapsule/github-actions/task-ko-publish@main
  id: image
  with:
    taskfile-target: image:publish
    registry: ghcr.io
    registry-username: ${{ github.actor }}
    registry-password: ${{ secrets.GITHUB_TOKEN }}
    repository: projectcapsule/example
    version: ${{ github.ref_name }}
    sign-image: 'true'
    sbom-name: example
    sbom-repository: ghcr.io/projectcapsule/sbom
    signature-repository: ghcr.io/projectcapsule/signatures
    main-path: ./cmd
```

Pin a reviewed commit SHA in production. For GHCR, the job needs `contents: read`
and `packages: write`, plus `id-token: write` for keyless signing. The caller's
target must authenticate to the registry and leave credentials available to Cosign,
normally through `DOCKER_CONFIG`. Use password-stdin and avoid echoing credentials.

The action runs `task --silent --output=interleaved TARGET` in the caller's working
directory, using Task's normal Taskfile discovery. Namespaced targets such as
`image:publish` are supported. Pass one target name; shell commands, flags, variable
assignments, and wildcard target patterns are rejected.

The target receives these environment variables:

| Variable | Value |
| --- | --- |
| `REGISTRY` | `registry` |
| `REGISTRY_USERNAME` | `registry-username` |
| `REGISTRY_PASSWORD` | `registry-password` |
| `REPO` | `repository` |
| `REPOSITORY` | Caller's existing `REPOSITORY`, or `repository` when unset |
| `VERSION` | `version` |
| `COSIGN_REPOSITORY` | `sbom-repository` |

Use these environment variables directly or respect them when defining Taskfile
variables. For example:

```yaml
version: '3'
tasks:
  image:publish:
    cmds:
      - printf '%s' "$REGISTRY_PASSWORD" | ko login "$REGISTRY" --username "$REGISTRY_USERNAME" --password-stdin >&2
      - KO_DOCKER_REPO="$REGISTRY/$REPOSITORY" ko build ./cmd --bare --tags="$VERSION"
```

The target must print exactly one immutable image reference to stdout, such as
`ghcr.io/projectcapsule/example:1.2.3@sha256:<64 hex digits>`. Send build and login
progress to stderr; additional stdout is rejected before signing or attaching an
SBOM. Task command echoing is disabled by the action, but commands' own output
still follows this contract. A failed target fails the action without success
outputs, even if it printed an image reference before failing.

`version-required` defaults to `true`; set it to `'false'` to allow an empty
version. Nonempty versions must be valid image tags. `sign-image` defaults to
`false`. `signature-repository` is optional and otherwise uses Cosign's default
repository. `sbom-name` is a filename base, not a path.

The CycloneDX installer selects the latest compatible `v1` generator version.
The external action itself is pinned by commit. See [action.yaml](action.yaml)
for all inputs. Outputs: `digest` contains `sha256:...`; `image` contains the
complete immutable reference.

## Native ko SBOMs

Set `sbom-mode: ko` to reuse ko's native SBOM generation instead of installing
CycloneDX and generating another SBOM. The action supplies a fresh `SBOM_DIR`
environment variable to the Task target; pass it to `ko build --sbom-dir`.
The target must leave at least one SBOM file in that directory. Missing files,
an invalid image reference, or a failed target fail the action without success
outputs. Temporary files are removed after upload and on publishing failures.

```yaml
- uses: projectcapsule/github-actions/task-ko-publish@main
  id: image
  with:
    taskfile-target: image:publish
    registry: ghcr.io
    registry-username: ${{ github.actor }}
    registry-password: ${{ secrets.GITHUB_TOKEN }}
    repository: projectcapsule/example
    version: ${{ github.ref_name }}
    sign-image: 'true'
    sbom-mode: ko
    sbom-name: example
```

For example, the publishing target can authenticate and retain ko's SBOMs:

```yaml
version: '3'
tasks:
  image:publish:
    cmds:
      - printf '%s' "$REGISTRY_PASSWORD" | ko login "$REGISTRY" --username "$REGISTRY_USERNAME" --password-stdin >&2
      - KO_DOCKER_REPO="$REGISTRY/$REPOSITORY" ko build ./cmd --bare --tags="$VERSION" --sbom-dir="$SBOM_DIR"
```

The artifact is named `sbom-<sbom-name>`; its files keep their original names and
formats. `main-path` and `sbom-repository` are required only in the default
`cyclonedx` mode and are ignored in `ko` mode. Native SBOM publication remains
ko's responsibility; do not disable it in the caller's build configuration.
Both modes keep the same `image` and `digest` outputs for provenance steps.

## Migration from Make

Replace the action path `make-ko-publish` with `task-ko-publish`, replace the input
`makefile-target` with `taskfile-target`, and convert the publishing target to a
Taskfile. The action no longer invokes Make or accepts the old input. Registry,
version, signing, SBOM inputs, and outputs retain their existing meanings. Callers
pinned to an older action commit keep that commit's behavior until they upgrade.

Originally adapted from the Apache-2.0-licensed
[peak-scale/github-actions](https://github.com/peak-scale/github-actions) ko action.

## GitHub build provenance

After publishing, call [`attest-oci`](../attest-oci/README.md) in the same job with
this action's `image` and `digest` outputs to record GitHub build provenance and
push its attestation to the OCI registry. Grant the job `attestations: write` and
`id-token: write`, plus registry push permissions. The attestation step performs
its own isolated registry login. Existing signing and SBOM behavior is unchanged.

For releases targeting SLSA Build Level 3, use the central
[isolated reusable release workflows](../release-builder/README.md). They isolate
caller build steps from the job holding publishing and provenance credentials.
