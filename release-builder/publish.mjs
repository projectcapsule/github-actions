import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { releasePlan, verifyPayload } from './verify.mjs';
import { pathToFileURL } from 'node:url';

function sbomLayout(sbom, directory) {
  fs.mkdirSync(path.join(directory, 'blobs/sha256'), { recursive: true });
  const blob = (bytes, mediaType) => {
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(directory, 'blobs/sha256', digest.slice(7)), bytes);
    return { mediaType, digest, size: bytes.length };
  };
  const layer = blob(fs.readFileSync(sbom.filename), 'application/spdx+json');
  const config = blob(Buffer.from(JSON.stringify({ architecture: '', os: '', rootfs: { type: 'layers', diff_ids: [layer.digest] }, config: {} })), 'application/vnd.oci.image.config.v1+json');
  const manifest = blob(Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config, layers: [layer] })), 'application/vnd.oci.image.manifest.v1+json');
  fs.writeFileSync(path.join(directory, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
  fs.writeFileSync(path.join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [manifest] }));
  return manifest.digest;
}

export async function publish(env = process.env) {
  const plan = releasePlan(env);
  const payload = path.resolve(env.PAYLOAD_DIRECTORY);
  const verified = await verifyPayload(payload, plan);
  if (!env.REGISTRY_USERNAME || !env.REGISTRY_PASSWORD) throw new Error('Registry credentials are required');
  const credentials = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'release-credentials-'));
  const commandEnv = { ...env, DOCKER_CONFIG: credentials, HELM_REGISTRY_CONFIG: path.join(credentials, 'config.json') };
  // No helper programs or configuration are loaded from the downloaded payload.
  // Write Docker-compatible credentials directly to avoid credential helper discovery.
  fs.writeFileSync(path.join(credentials, 'config.json'), JSON.stringify({ auths: {
    [plan.registry]: { auth: Buffer.from(`${env.REGISTRY_USERNAME}:${env.REGISTRY_PASSWORD}`).toString('base64') },
  } }), { mode: 0o600 });
  delete commandEnv.REGISTRY_PASSWORD;
  const run = (tool, args) => {
    const result = spawnSync(tool, args, { cwd: credentials, env: commandEnv, encoding: 'utf8', maxBuffer: 8 * 1024 ** 2 });
    if (result.error || result.status !== 0) throw new Error(`${tool} failed: ${result.error?.message || result.stderr}`);
    return result.stdout + (tool === 'helm' ? result.stderr : '');
  };
  try {
    let digest;
    if (plan.kind === 'ko') {
      const pushed = run('crane', ['push', path.join(payload, 'image'), `${plan.image}:${plan.tag}`]).trim();
      digest = verified.digest;
      if (pushed !== `${plan.image}@${digest}`) throw new Error('Registry upload did not preserve the validated OCI digest');
      run('crane', ['tag', `${plan.image}@${digest}`, 'latest']);
      // Preserve ko's native sha256-<image-digest>.sbom attachment format using
      // the supported OCI client; no deprecated cosign attach command is needed.
      for (const sbom of verified.sboms) {
        const directory = path.join(credentials, 'sbom-' + sbom.digest.slice(7));
        const sbomDigest = sbomLayout(sbom, directory);
        const pushedSBOM = run('crane', ['push', directory, `${plan.image}:sha256-${sbom.digest.slice(7)}.sbom`]).trim();
        if (pushedSBOM !== `${plan.image}@${sbomDigest}`) throw new Error('SBOM upload did not preserve the validated digest');
      }
    } else {
      const log = run('helm', ['push', path.join(payload, 'chart.tgz'), `oci://${plan.image.slice(0, plan.image.lastIndexOf('/'))}`]);
      const digests = [...log.matchAll(/^Digest: (sha256:[a-f0-9]{64})\r?$/gm)];
      if (digests.length !== 1) throw new Error('Expected one published Helm digest');
      digest = digests[0][1];
    }
    if (run('crane', ['digest', `${plan.image}@${digest}`]).trim() !== digest) throw new Error('Published digest could not be confirmed');
    if (plan.inputs['sign-image']) run('cosign', ['sign', '--yes', '-a', `repo=${env.GITHUB_REPOSITORY}`, '-a', `ref=${env.GITHUB_SHA}`, `${plan.image}@${digest}`]);
    fs.appendFileSync(env.GITHUB_OUTPUT, `image=${plan.image}@${digest}\ndigest=${digest}\ndocker-config=${credentials}\n`);
    return { plan, digest, credentials };
  } catch (error) {
    fs.rmSync(credentials, { recursive: true, force: true });
    throw error;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publish().catch(error => { console.error(error.message); process.exitCode = 1; });
}
