import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import YAML from 'yaml';

for (const kind of ['ko', 'helm']) {
  const source = fs.readFileSync(new URL(`../.github/workflows/release-${kind}.yml`, import.meta.url), 'utf8');
  const workflow = YAML.parse(source);
  test(`${kind} build job has no signing or registry authority and checks out the triggering commit`, () => {
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(workflow.jobs.build.permissions, { contents: 'read' });
    assert.equal(workflow.jobs.build['runs-on'], 'ubuntu-24.04');
    assert.match(workflow.jobs.build.if, /github.event_name == 'push'/);
    assert.match(workflow.jobs.build.if, /refs\/tags\/v/);
    const checkout = workflow.jobs.build.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with.ref, '${{ github.sha }}');
    assert.equal(checkout.with['persist-credentials'], false);
    const build = YAML.stringify(workflow.jobs.build);
    assert.doesNotMatch(build, /secrets\.|github\.token|REGISTRY_PASSWORD|ACTIONS_ID_TOKEN_REQUEST|cosign|attest@|release-builder@/);
    assert.equal(workflow.jobs.build.outputs['artifact-id'], '${{ steps.upload.outputs.artifact-id }}');
    for (const step of workflow.jobs.build.steps) {
      if (step.uses?.startsWith('actions/setup-go@')) assert.equal(step.with.cache, false);
    }
  });
  test(`${kind} signing job runs fresh trusted code and consumes only this run's immutable artifact`, () => {
    const publish = workflow.jobs.publish;
    assert.equal(publish.needs, 'build');
    assert.equal(publish['runs-on'], 'ubuntu-24.04');
    assert.deepEqual(publish.permissions, { contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' });
    const download = publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(download.with['artifact-ids'], '${{ needs.build.outputs.artifact-id }}');
    assert.equal(download.with.path, '${{ runner.temp }}/release-payload');
    assert.ok(!download.with['run-id'] && !download.with.repository && !download.with.name);
    for (const step of publish.steps) {
      assert.ok(!step.uses?.startsWith('actions/checkout@'));
      assert.ok(!step.uses?.startsWith('actions/cache@'));
      assert.ok(!step.uses?.startsWith('./'));
      if (step.run) assert.doesNotMatch(step.run, /task\s|release-payload|inputs\.|needs\.|npm\s/);
      if (step.uses?.startsWith('actions/setup-go@')) assert.equal(step.with.cache, false);
    }
    const release = publish.steps.at(-1);
    assert.match(release.uses, /^projectcapsule\/github-actions\/release-builder@[a-f0-9]{40}$/);
    assert.equal(release.with['builder-inputs'], '${{ toJSON(inputs) }}');
    assert.equal(release.with.kind, kind);
    assert.equal(release.with['registry-password'], "${{ secrets.registry-password || (startsWith(inputs.image, 'ghcr.io/') && github.token) || '' }}");
    assert.equal(release.with['payload-directory'], download.with.path);
    assert.ok(!release['continue-on-error']);
  });
}

test('trusted publisher supplies a complete generated SLSA predicate and always cleans signing credentials', () => {
  const action = YAML.parse(fs.readFileSync(new URL('../release-builder/action.yaml', import.meta.url), 'utf8'));
  assert.ok(!action.inputs.predicate && !action.inputs.digest);
  const attest = action.runs.steps.find(step => step.id === 'attest');
  assert.equal(attest.with['predicate-type'], 'https://slsa.dev/provenance/v1');
  assert.equal(attest.with['predicate-path'], '${{ steps.provenance.outputs.predicate-path }}');
  assert.equal(attest.with['subject-digest'], '${{ steps.publish.outputs.digest }}');
  assert.equal(attest.with['push-to-registry'], 'true');
  assert.match(action.runs.steps.at(-1).if, /^always\(\)/);
});


test('reusable workflows pin every executable action to an immutable commit', () => {
  for (const kind of ['ko', 'helm']) {
    const workflow = YAML.parse(fs.readFileSync(new URL(`../.github/workflows/release-${kind}.yml`, import.meta.url), 'utf8'));
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
    }
  }
});
