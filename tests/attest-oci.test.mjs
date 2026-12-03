import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import YAML from 'yaml';

const actionRoot = path.resolve(import.meta.dirname, '../attest-oci');
const action = YAML.parse(fs.readFileSync(path.join(actionRoot, 'action.yaml'), 'utf8'));
const digest = `sha256:${'b'.repeat(64)}`;

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'attest oci '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
  const callerConfig = path.join(directory, 'caller-docker'); fs.mkdirSync(callerConfig);
  const callerCredentials = '{"auths":{"unrelated.example":{"auth":"existing"}}}\n';
  fs.writeFileSync(path.join(callerConfig, 'config.json'), callerCredentials);
  fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const password = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({args, password, config:process.env.DOCKER_CONFIG}) + '\\n');
fs.writeFileSync(path.join(process.env.DOCKER_CONFIG, 'config.json'), JSON.stringify({auths:{[args[1]]:{auth:Buffer.from(args[3] + ':' + password).toString('base64')}}}));
if (process.env.FAIL_LOGIN === 'true') process.exit(37);
console.log('Login Succeeded');
`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: directory,
    DOCKER_CONFIG: callerConfig, IMAGE: `ghcr.io/projectcapsule/example@${digest}`, DIGEST: digest,
    REGISTRY_USERNAME: 'publisher', REGISTRY_PASSWORD: 'dummy $(touch unexpected) token with spaces',
    GITHUB_OUTPUT: path.join(directory, 'outputs'), CALL_LOG: path.join(directory, 'calls.jsonl'), ACTION_PATH: actionRoot };
  const run = overrides => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', action.runs.steps[0].run], {
    cwd: directory, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  const outputs = () => Object.fromEntries(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n').map(line => line.split('=')));
  const calls = () => fs.existsSync(env.CALL_LOG) ? fs.readFileSync(env.CALL_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const assertCallerUnchanged = () => assert.equal(fs.readFileSync(path.join(callerConfig, 'config.json'), 'utf8'), callerCredentials);
  return { directory, env, run, outputs, calls, assertCallerUnchanged };
}

for (const [image, subject] of [
  [`ghcr.io/projectcapsule/example@${digest}`, 'ghcr.io/projectcapsule/example'],
  ['ghcr.io/projectcapsule/charts/example:1.2.3_build', 'ghcr.io/projectcapsule/charts/example'],
  [`localhost:5000/team/example:release@${digest}`, 'localhost:5000/team/example'],
  ['registry.example/team/example', 'registry.example/team/example'],
]) {
  test(`attests the published digest using a bare subject for ${image}`, t => {
    const f = fixture(t);
    const result = f.run({ IMAGE: image });
    assert.equal(result.status, 0, result.stderr);
    const outputs = f.outputs();
    assert.equal(outputs['subject-name'], subject);
    const [login] = f.calls();
    assert.deepEqual(login.args, ['login', subject.split('/')[0], '--username', 'publisher', '--password-stdin']);
    assert.equal(login.password, f.env.REGISTRY_PASSWORD);
    assert.equal(login.config, outputs['docker-config']);
    assert.equal(path.dirname(login.config), f.directory);
    assert.ok(fs.existsSync(path.join(login.config, 'config.json')));
    assert.doesNotMatch(result.stdout + result.stderr, /dummy \$\(touch/);
    assert.equal(fs.existsSync(path.join(f.directory, 'unexpected')), false);
    f.assertCallerUnchanged();
  });
}

for (const overrides of [
  { DIGEST: 'sha256:bad' }, { DIGEST: `sha256:${'B'.repeat(64)}` },
  { IMAGE: `ghcr.io/projectcapsule/example@sha256:${'a'.repeat(64)}` },
  { IMAGE: `ghcr.io/projectcapsule/example@extra@${digest}` },
  { IMAGE: 'oci://ghcr.io/team/example:1.2.3' }, { IMAGE: 'ghcr.io/Team/example:1.2.3' },
  { IMAGE: 'ghcr.io/team/example:$(touch unexpected)' }, { IMAGE: 'ghcr.io/team/example:' },
  { IMAGE: 'ghcr.io/team/example\nsubject-name=injected' }, { IMAGE: 'example' },
  { IMAGE: 'ghcr.io/team/../example' }, { REGISTRY_USERNAME: '' }, { REGISTRY_PASSWORD: '' },
]) {
  test(`rejects invalid input before authentication: ${JSON.stringify(overrides)}`, t => {
    const f = fixture(t); const result = f.run(overrides);
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(f.env.GITHUB_OUTPUT), false);
    assert.deepEqual(f.calls(), []);
    assert.equal(fs.readdirSync(f.directory).some(name => name.startsWith('attest-oci.')), false);
    f.assertCallerUnchanged();
  });
}

test('failed login removes partial credentials and emits no subject outputs', t => {
  const f = fixture(t); const result = f.run({ FAIL_LOGIN: 'true' });
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(f.env.GITHUB_OUTPUT), false);
  assert.equal(fs.existsSync(f.calls()[0].config), false);
  f.assertCallerUnchanged();
});

for (const failAttestation of [false, true]) {
  test(`registry credentials are isolated and removed after attestation ${failAttestation ? 'failure' : 'success'}`, t => {
    const f = fixture(t); const prepared = f.run();
    assert.equal(prepared.status, 0, prepared.stderr);
    const outputs = f.outputs();
    const attest = action.runs.steps.find(step => step.id === 'attest');
    const expressions = {
      '${{ steps.prepare.outputs.subject-name }}': outputs['subject-name'],
      '${{ steps.prepare.outputs.docker-config }}': outputs['docker-config'],
      '${{ inputs.digest }}': f.env.DIGEST,
      '${{ inputs.github-token }}': 'dummy-github-token',
    };
    const resolve = value => expressions[value] ?? value;
    const inputs = Object.fromEntries(Object.entries(attest.with).map(([key, value]) => [key, resolve(value)]));
    assert.equal(inputs['subject-name'], 'ghcr.io/projectcapsule/example');
    assert.equal(inputs['subject-digest'], digest);
    assert.equal(inputs['push-to-registry'], 'true');
    assert.equal(inputs['create-storage-record'], 'false');
    // Simulate the official action at its boundary: it must receive the isolated
    // Docker credentials, and a failure must not skip the actual cleanup shell.
    const dockerConfig = resolve(attest.env.DOCKER_CONFIG);
    const registryConfig = JSON.parse(fs.readFileSync(path.join(dockerConfig, 'config.json'), 'utf8'));
    assert.equal(Buffer.from(registryConfig.auths['ghcr.io'].auth, 'base64').toString(), `publisher:${f.env.REGISTRY_PASSWORD}`);
    const bundle = path.join(f.directory, 'attestation.json');
    if (!failAttestation) fs.writeFileSync(bundle, '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}');
    const cleanup = action.runs.steps.at(-1);
    assert.match(cleanup.if, /^always\(\)/);
    const cleaned = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', cleanup.run], {
      env: { ...f.env, DOCKER_CONFIG: dockerConfig }, encoding: 'utf8',
    });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.equal(fs.existsSync(dockerConfig), false);
    assert.equal(fs.existsSync(bundle), !failAttestation);
    f.assertCallerUnchanged();
  });
}
