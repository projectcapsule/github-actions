import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { ociFixture, chartArchive } from './fixtures/release.mjs';
import YAML from 'yaml';
import { releasePlan, verifyOCI, verifyPayload, verifyChart } from '../release-builder/verify.mjs';
import { publish } from '../release-builder/publish.mjs';
import { completePredicate } from '../release-builder/provenance.mjs';

const action = YAML.parse(fs.readFileSync(new URL('../release-builder/action.yaml', import.meta.url), 'utf8'));


function fixture(t, kind = 'ko') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'trusted release '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const payload = path.join(directory, 'payload'); fs.mkdirSync(payload);
  const inputs = kind === 'ko'
    ? { component: 'example', image: 'ghcr.io/team/example', platforms: 'linux/amd64,linux/arm64', 'taskfile-target': 'image:export', 'go-version-file': 'go.mod', 'registry-username': '', 'sign-image': true }
    : { 'chart-name': 'example', 'chart-path': 'charts/example', image: 'ghcr.io/team/charts/example', 'update-dependencies': false, 'registry-username': '', 'sign-image': true };
  const env = { ...process.env, RELEASE_KIND: kind, BUILDER_INPUTS: JSON.stringify(inputs), GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/tags/v1.2.3', GITHUB_SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'team/source', GITHUB_SERVER_URL: 'https://github.com',
    RUNNER_TEMP: directory, PAYLOAD_DIRECTORY: payload, REGISTRY_USERNAME: 'publisher', REGISTRY_PASSWORD: 'dummy $(touch unexpected) token',
    GITHUB_OUTPUT: path.join(directory, 'outputs'), CALL_LOG: path.join(directory, 'calls.jsonl') };
  return { directory, payload, env, inputs };
}

function stubTools(f, digest) {
  const bin = path.join(f.directory, 'bin'); fs.mkdirSync(bin);
  for (const tool of ['crane', 'cosign', 'helm']) fs.writeFileSync(path.join(bin, tool), `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const tool = path.basename(process.argv[1]);
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({tool,args,cwd:process.cwd(),config:process.env.DOCKER_CONFIG}) + '\\n');
if (process.env.FAIL_COMMAND === tool + ':' + args[0]) process.exit(37);
if (tool === 'crane' && args[0] === 'push') {
  if (process.env.FAIL_COMMAND === 'sbom-upload' && args[2].endsWith('.sbom')) process.exit(37);
  const digest = JSON.parse(fs.readFileSync(path.join(args[1], 'index.json'))).manifests[0].digest;
  console.log(args[2].replace(/:[^/]+$/, '') + '@' + digest);
}
if (tool === 'crane' && args[0] === 'digest') console.log(process.env.BAD_REMOTE_DIGEST || process.env.TEST_DIGEST);
if (tool === 'helm' && args[0] === 'push') console.error('Digest: ' + process.env.TEST_DIGEST);
`, { mode: 0o755 });
  f.env.PATH = `${bin}:${process.env.PATH}`;
  f.env.TEST_DIGEST = digest;
  return () => fs.existsSync(f.env.CALL_LOG) ? fs.readFileSync(f.env.CALL_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [];
}


test('validates every OCI blob, requested platform and native SBOM before publication', async t => {
  const f = fixture(t); const layout = ociFixture(f.payload);
  const verified = await verifyPayload(f.payload, releasePlan(f.env));
  assert.equal(verified.digest, layout.root.digest);
  assert.equal(verified.sboms.length, 3);
});

for (const mutation of ['blob', 'symlink', 'platform', 'external-url', 'missing-sbom', 'unrelated-sbom', 'script']) {
  test(`rejects ${mutation} from an untrusted build before registry tools run`, async t => {
    const f = fixture(t); const layout = ociFixture(f.payload); const calls = stubTools(f, layout.root.digest);
    if (mutation === 'blob') fs.appendFileSync(path.join(layout.layout, 'blobs/sha256', layout.root.digest.slice(7)), 'tampered');
    if (mutation === 'symlink') { fs.unlinkSync(path.join(layout.layout, 'index.json')); fs.symlinkSync('/etc/passwd', path.join(layout.layout, 'index.json')); }
    if (mutation === 'platform') { f.inputs.platforms = 'linux/amd64'; f.env.BUILDER_INPUTS = JSON.stringify(f.inputs); }
    if (mutation === 'external-url') { const index = JSON.parse(fs.readFileSync(path.join(layout.layout, 'index.json'))); index.manifests[0].urls = ['https://attacker.example/blob']; fs.writeFileSync(path.join(layout.layout, 'index.json'), JSON.stringify(index)); }
    if (mutation === 'missing-sbom') fs.unlinkSync(path.join(f.payload, 'sbom/image-0.spdx.json'));
    if (mutation === 'unrelated-sbom') fs.writeFileSync(path.join(f.payload, 'sbom/image-0.spdx.json'), JSON.stringify({ spdxVersion: 'SPDX-2.3', packages: [{ name: `sha256:${'e'.repeat(64)}`, primaryPackagePurpose: 'CONTAINER' }] }));
    if (mutation === 'script') fs.writeFileSync(path.join(f.payload, 'publish.sh'), 'touch unexpected');
    await assert.rejects(publish(f.env));
    assert.equal(calls().length, 0);
    assert.equal(fs.existsSync(f.env.GITHUB_OUTPUT), false);
    assert.equal(fs.readdirSync(f.directory).some(name => name.startsWith('release-credentials-')), false);
  });
}

test('publishes the validated multi-platform index, latest tag and each native SBOM, then signs by digest', async t => {
  const f = fixture(t); const layout = ociFixture(f.payload); const calls = stubTools(f, layout.root.digest);
  const result = await publish(f.env);
  assert.equal(result.digest, layout.root.digest);
  assert.deepEqual(calls()[0].args, ['push', path.join(f.payload, 'image'), 'ghcr.io/team/example:1.2.3']);
  assert.deepEqual(calls().find(call => call.args[0] === 'tag').args, ['tag', `ghcr.io/team/example@${layout.root.digest}`, 'latest']);
  assert.equal(calls().filter(call => call.tool === 'crane' && call.args[0] === 'push' && call.args[2].endsWith('.sbom')).length, 3);
  assert.equal(calls().at(-1).args.at(-1), `ghcr.io/team/example@${layout.root.digest}`);
  assert.ok(calls().every(call => call.cwd === fs.realpathSync(result.credentials) && call.config === result.credentials));
  const config = JSON.parse(fs.readFileSync(path.join(result.credentials, 'config.json')));
  assert.equal(Buffer.from(config.auths['ghcr.io'].auth, 'base64').toString(), `publisher:${f.env.REGISTRY_PASSWORD}`);
  assert.equal(fs.existsSync(path.join(f.directory, 'unexpected')), false);
  const cleanup = action.runs.steps.at(-1);
  assert.match(cleanup.if, /^always\(\)/);
  const cleaned = spawnSync('bash', ['-e', '-c', cleanup.run], { env: { ...f.env, DOCKER_CONFIG: result.credentials } });
  assert.equal(cleaned.status, 0);
  assert.equal(fs.existsSync(result.credentials), false);
});

for (const failure of ['crane:push', 'crane:tag', 'sbom-upload', 'cosign:sign', 'remote-digest']) {
  test(`publishing failure ${failure} cleans credentials and produces no attestation subject`, async t => {
    const f = fixture(t); const layout = ociFixture(f.payload); stubTools(f, layout.root.digest);
    if (failure === 'remote-digest') f.env.BAD_REMOTE_DIGEST = `sha256:${'c'.repeat(64)}`;
    else f.env.FAIL_COMMAND = failure;
    await assert.rejects(publish(f.env));
    assert.equal(fs.existsSync(f.env.GITHUB_OUTPUT), false);
    assert.equal(fs.readdirSync(f.directory).some(name => name.startsWith('release-credentials-')), false);
  });
}

test('publishes a packaged Helm chart without extracting or rebuilding it', async t => {
  const f = fixture(t, 'helm'); fs.writeFileSync(path.join(f.payload, 'chart.tgz'), chartArchive());
  const digest = `sha256:${'d'.repeat(64)}`; const calls = stubTools(f, digest);
  const result = await publish(f.env);
  assert.equal(result.digest, digest);
  assert.deepEqual(calls()[0].args, ['push', path.join(f.payload, 'chart.tgz'), 'oci://ghcr.io/team/charts']);
  assert.equal(calls().at(-1).args.at(-1), `ghcr.io/team/charts/example@${digest}`);
});

for (const [label, archive] of [
  ['wrong name', chartArchive('other')], ['wrong version', chartArchive('example', '2.0.0')],
  ['traversal', chartArchive('example', '1.2.3', [{ name: 'example/../../publish.sh' }])],
  ['symlink', chartArchive('example', '1.2.3', [{ name: 'example/link', type: '2' }])],
  ['duplicate metadata', chartArchive('example', '1.2.3', [{ name: 'example/Chart.yaml', content: 'name: replaced' }])],
  ['aliased metadata', chartArchive('example', '1.2.3', [{ name: 'example//Chart.yaml', content: 'name: replaced' }])],
]) {
  test(`rejects chart ${label} before authentication or upload`, async t => {
    const f = fixture(t, 'helm'); fs.writeFileSync(path.join(f.payload, 'chart.tgz'), archive); const calls = stubTools(f, `sha256:${'d'.repeat(64)}`);
    await assert.rejects(publish(f.env)); assert.equal(calls().length, 0);
  });
}

for (const overrides of [
  { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/main' }, { GITHUB_REF: 'refs/tags/v1;touch bad' },
  { GITHUB_SHA: 'not-a-commit' }, { RELEASE_KIND: 'shell' },
]) test(`rejects an untrusted release context: ${JSON.stringify(overrides)}`, t => {
  const f = fixture(t); assert.throws(() => releasePlan({ ...f.env, ...overrides }));
});

function predicate(f) {
  return { params: { buildDefinition: { externalParameters: { workflow: { repository: 'https://github.com/team/source', ref: f.env.GITHUB_REF } }, resolvedDependencies: [{ uri: 'git+https://github.com/team/source@' + f.env.GITHUB_REF, digest: { gitCommit: f.env.GITHUB_SHA } }] }, runDetails: { builder: { id: 'https://github.com/projectcapsule/github-actions/.github/workflows/release-ko.yml@' + 'f'.repeat(40) } } } };
}
test('provenance records every structured input and derives source and signer identity from verified claims', t => {
  const f = fixture(t); const completed = completePredicate(predicate(f), f.env);
  assert.deepEqual(completed.buildDefinition.externalParameters.inputs, f.inputs);
  assert.equal(completed.buildDefinition.externalParameters.release.version, '1.2.3');
  assert.equal(completed.buildDefinition.resolvedDependencies[0].digest.gitCommit, f.env.GITHUB_SHA);
  const forged = predicate(f); forged.params.runDetails.builder.id = 'https://github.com/team/source/.github/workflows/forged.yml@main';
  assert.throws(() => completePredicate(forged, f.env), /central release workflow/);
  const wrongSource = predicate(f); wrongSource.params.buildDefinition.resolvedDependencies[0].digest.gitCommit = '0'.repeat(40);
  assert.throws(() => completePredicate(wrongSource, f.env), /triggering source/);
});
