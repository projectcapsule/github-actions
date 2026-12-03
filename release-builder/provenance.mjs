import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSLSAProvenancePredicate } from '@actions/attest';
import { releasePlan } from './verify.mjs';

export function completePredicate(predicate, env) {
  const plan = releasePlan(env);
  const definition = predicate.params.buildDefinition;
  const source = definition.resolvedDependencies.find(dependency => dependency.digest?.gitCommit === env.GITHUB_SHA);
  if (!source || definition.externalParameters.workflow.repository !== `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` || definition.externalParameters.workflow.ref !== env.GITHUB_REF) throw new Error('OIDC provenance does not match the triggering source');
  const expectedWorkflow = `https://github.com/projectcapsule/github-actions/.github/workflows/release-${plan.kind === 'ko' ? 'ko' : 'helm'}.yml@`;
  if (!predicate.params.runDetails.builder.id.startsWith(expectedWorkflow)) throw new Error('Provenance must be generated inside the central release workflow');
  definition.buildType = 'https://github.com/projectcapsule/github-actions/blob/main/release-builder/README.md#build-type-v1';
  definition.externalParameters.inputs = plan.inputs;
  definition.externalParameters.release = { kind: plan.kind, version: plan.version, image: plan.image };
  return predicate.params;
}

export async function generate(env = process.env) {
  // The official library verifies GitHub's signed OIDC claims. All additional
  // parameters come from this reusable workflow, never from the build artifact.
  const predicate = completePredicate(await buildSLSAProvenancePredicate(), env);
  const filename = path.join(env.RUNNER_TEMP, 'release-provenance.json');
  fs.writeFileSync(filename, JSON.stringify(predicate, null, 2) + '\n');
  fs.appendFileSync(env.GITHUB_OUTPUT, `predicate-path=${filename}\n`);
  return filename;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  generate().catch(error => { console.error(error.message); process.exitCode = 1; });
}
