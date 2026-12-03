import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { ociFixture } from './fixtures/release.mjs';
import { publish } from '../release-builder/publish.mjs';

const root = path.resolve(import.meta.dirname, '..');
const crane = process.env.CRANE || path.join(root, 'bin/crane');
const registry = process.env.REGISTRY_BIN || path.join(root, 'bin/registry');

async function fixture(t, kind) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release registry '));
  const server = spawn(registry, ['-port', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = once(server, 'close');
  t.after(async () => { server.kill(); await closed; fs.rmSync(directory, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Registry did not start')), 10000);
    let logs = '';
    server.on('error', error => { clearTimeout(timer); reject(error); });
    server.once('close', () => { clearTimeout(timer); reject(new Error('Registry exited before startup: ' + logs)); });
    server.stderr.on('data', chunk => {
      logs += chunk;
      const match = logs.match(/serving on port (\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  const bin = path.join(directory, 'bin'); fs.mkdirSync(bin);
  fs.symlinkSync(crane, path.join(bin, 'crane'));
  // Attaching/signing is exercised at its command boundary; this test has no
  // GitHub OIDC token and never makes a request to a public registry or Sigstore.
  fs.writeFileSync(path.join(bin, 'cosign'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (kind === 'helm') {
    const realHelm = spawnSync('which', ['helm'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'helm'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'push') args.push('--plain-http');
const result = require('child_process').spawnSync(${JSON.stringify(realHelm)}, args, {stdio:'inherit'});
process.exit(result.status ?? 1);
`, { mode: 0o755 });
  }
  const payload = path.join(directory, 'payload'); fs.mkdirSync(payload);
  const image = `localhost:${port}/team/${kind === 'helm' ? 'charts/' : ''}example`;
  const inputs = kind === 'ko'
    ? { component: 'example', image, platforms: 'linux/amd64,linux/arm64', 'taskfile-target': 'image:export', 'sign-image': false }
    : { 'chart-name': 'example', 'chart-path': 'charts/example', image, 'update-dependencies': false, 'sign-image': false };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RELEASE_KIND: kind, BUILDER_INPUTS: JSON.stringify(inputs),
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.2.3', GITHUB_SHA: 'a'.repeat(40), GITHUB_REPOSITORY: 'team/source',
    PAYLOAD_DIRECTORY: payload, RUNNER_TEMP: directory, REGISTRY_USERNAME: 'fixture', REGISTRY_PASSWORD: 'fixture',
    GITHUB_OUTPUT: path.join(directory, 'outputs') };
  return { directory, payload, image, env };
}

test('real crane preserves the verified multi-platform OCI digest and publishes version and latest tags', async t => {
  const f = await fixture(t, 'ko'); const layout = ociFixture(f.payload);
  const result = await publish(f.env);
  assert.equal(result.digest, layout.root.digest);
  for (const tag of ['1.2.3', 'latest']) {
    const actual = spawnSync(crane, ['digest', `${f.image}:${tag}`], { env: { ...f.env, DOCKER_CONFIG: result.credentials }, encoding: 'utf8' });
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(actual.stdout.trim(), layout.root.digest);
  }
  const manifest = spawnSync(crane, ['manifest', `${f.image}@${result.digest}`], { encoding: 'utf8' });
  assert.equal(JSON.parse(manifest.stdout).manifests.length, 2);
  for (const desc of [layout.root, ...layout.images]) {
    const attached = spawnSync(crane, ['manifest', `${f.image}:sha256-${desc.digest.slice(7)}.sbom`], { encoding: 'utf8' });
    assert.equal(attached.status, 0, attached.stderr);
    const layer = JSON.parse(attached.stdout).layers[0];
    assert.equal(layer.mediaType, 'application/spdx+json');
    const contents = spawnSync(crane, ['blob', `${f.image}@${layer.digest}`], { encoding: 'utf8' });
    assert.equal(contents.status, 0, contents.stderr);
    assert.equal(JSON.parse(contents.stdout).packages[0].name, desc.digest);
  }
});

test('real Helm packaging and registry push are verified before a chart digest is exposed for attestation', async t => {
  const f = await fixture(t, 'helm');
  const chart = path.join(f.directory, 'charts/example'); fs.mkdirSync(chart, { recursive: true });
  fs.writeFileSync(path.join(chart, 'Chart.yaml'), 'apiVersion: v2\nname: example\nversion: 0.0.0\n');
  const packaged = spawnSync('helm', ['package', chart, '--version', '1.2.3', '--app-version', '1.2.3', '--destination', f.directory], { encoding: 'utf8' });
  assert.equal(packaged.status, 0, packaged.stderr);
  fs.renameSync(path.join(f.directory, 'example-1.2.3.tgz'), path.join(f.payload, 'chart.tgz'));
  const result = await publish(f.env);
  const actual = spawnSync(crane, ['digest', `${f.image}:1.2.3`], { encoding: 'utf8' });
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stdout.trim(), result.digest);
});
