import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import semver from 'semver';
import YAML from 'yaml';

const indexes = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);
const manifests = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(message); };

export function releasePlan(env) {
  if (env.GITHUB_EVENT_NAME !== 'push' || !/^refs\/tags\/v[^/]+$/.test(env.GITHUB_REF || '')) fail('Releases require a version tag push');
  const version = env.GITHUB_REF.slice('refs/tags/v'.length);
  if (!semver.valid(version) || semver.valid(version) !== version) fail('Release tag must contain a canonical SemVer version');
  if (!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '')) fail('Expected the triggering source commit');
  const inputs = JSON.parse(env.BUILDER_INPUTS);
  const kind = env.RELEASE_KIND;
  if (!['ko', 'helm'].includes(kind)) fail('Unknown release kind');
  const component = kind === 'ko' ? inputs.component : inputs['chart-name'];
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(component || '')) fail('Invalid component or chart name');
  if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/.test(inputs.image || '')) fail('Expected a lowercase registry/repository image without a tag');
  if (kind === 'helm' && inputs.image.split('/').at(-1) !== component) fail('Chart image must end in the chart name');
  if (kind === 'ko') {
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./:-]*$/.test(inputs['taskfile-target'] || '')) fail('Expected a single Task target');
    if (!/^linux\/(amd64|arm64)(,linux\/(amd64|arm64))*$/.test(inputs.platforms || '')) fail('Supported platforms are linux/amd64 and linux/arm64');
  } else if (!/^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/?$/.test(inputs['chart-path'] || '')) fail('Chart path must be relative without traversal');
  if (typeof inputs['sign-image'] !== 'boolean') fail('sign-image must be a boolean');
  return { kind, component, image: inputs.image, registry: inputs.image.split('/')[0], version, tag: version.replaceAll('+', '_'), inputs };
}

function regular(filename, limit = 4 * 1024 ** 3) {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail(`Expected a bounded regular file: ${filename}`);
  return stat;
}
function jsonFile(filename) {
  regular(filename, 16 * 1024 ** 2);
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}
function tree(directory, prefix = '') {
  if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink()) fail('Expected a real directory');
  const result = [];
  for (const name of fs.readdirSync(directory)) {
    const filename = path.join(directory, name);
    const stat = fs.lstatSync(filename);
    if (stat.isDirectory()) result.push(...tree(filename, prefix + name + '/'));
    else { regular(filename); result.push(prefix + name); }
    if (result.length > 10000) fail('Too many artifact files');
  }
  return result;
}
async function fileDigest(filename) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return `sha256:${hash.digest('hex')}`;
}

export async function verifyOCI(directory, platforms) {
  const files = tree(directory);
  if (files.some(file => !/^(oci-layout|index\.json|blobs\/sha256\/[a-f0-9]{64})$/.test(file))) fail('Unexpected OCI layout file');
  if (jsonFile(path.join(directory, 'oci-layout')).imageLayoutVersion !== '1.0.0') fail('Unsupported OCI layout');
  const layout = jsonFile(path.join(directory, 'index.json'));
  if (layout.schemaVersion !== 2 || layout.manifests?.length !== 1) fail('Expected exactly one exported image or multi-platform index');
  const seen = new Map();
  const imageDigests = new Set();
  const actualPlatforms = new Set();
  async function descriptor(desc, depth = 0) {
    if (depth > 16 || seen.size > 4096) fail('OCI graph exceeds limits');
    if (!/^sha256:[a-f0-9]{64}$/.test(desc.digest || '') || !Number.isSafeInteger(desc.size) || desc.size < 0 || desc.urls || desc.data) fail('Invalid OCI descriptor or external content');
    const filename = path.join(directory, 'blobs/sha256', desc.digest.slice(7));
    const stat = regular(filename);
    if (stat.size !== desc.size) fail('OCI blob size mismatch');
    if (seen.has(desc.digest)) {
      if (seen.get(desc.digest) !== desc.mediaType) fail('Conflicting OCI descriptor types');
      return;
    }
    if (await fileDigest(filename) !== desc.digest) fail('OCI blob digest mismatch');
    seen.set(desc.digest, desc.mediaType);
    if (indexes.has(desc.mediaType)) {
      imageDigests.add(desc.digest);
      const index = jsonFile(filename);
      if (index.schemaVersion !== 2 || !index.manifests?.length) fail('Empty or invalid OCI index');
      for (const child of index.manifests) await descriptor(child, depth + 1);
    } else if (manifests.has(desc.mediaType)) {
      imageDigests.add(desc.digest);
      const manifest = jsonFile(filename);
      if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers)) fail('Invalid OCI manifest');
      await descriptor(manifest.config, depth + 1);
      const config = jsonFile(path.join(directory, 'blobs/sha256', manifest.config.digest.slice(7)));
      actualPlatforms.add(`${config.os}/${config.architecture}`);
      for (const layer of manifest.layers) await descriptor(layer, depth + 1);
    } else if (!['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json', 'application/vnd.oci.image.layer.v1.tar', 'application/vnd.oci.image.layer.v1.tar+gzip', 'application/vnd.oci.image.layer.v1.tar+zstd', 'application/vnd.docker.image.rootfs.diff.tar.gzip'].includes(desc.mediaType)) fail('Unsupported OCI media type');
  }
  if (!indexes.has(layout.manifests[0].mediaType) && !manifests.has(layout.manifests[0].mediaType)) fail('OCI root must be an image or index');
  await descriptor(layout.manifests[0]);
  if (JSON.stringify([...actualPlatforms].sort()) !== JSON.stringify([...new Set(platforms.split(','))].sort())) fail('Exported platforms do not match requested platforms');
  return { digest: layout.manifests[0].digest, imageDigests };
}

export function verifySBOMs(directory, imageDigests) {
  const files = tree(directory);
  if (!files.length || files.some(file => !/^[a-zA-Z0-9._-]+\.spdx\.json$/.test(file))) fail('Expected native ko SPDX JSON files');
  const covered = new Set();
  const sboms = files.map(file => {
    const filename = path.join(directory, file);
    const doc = jsonFile(filename);
    const subject = doc.packages?.[0];
    if (!/^SPDX-2\./.test(doc.spdxVersion || '') || subject?.primaryPackagePurpose !== 'CONTAINER' || !imageDigests.has(subject.name) || covered.has(subject.name)) fail('SBOM subject must identify one unique exported image or index');
    covered.add(subject.name);
    return { filename, digest: subject.name };
  });
  if ([...imageDigests].some(digest => !covered.has(digest))) fail('Missing SBOM for an exported image or index');
  return sboms;
}

export function verifyChart(filename, name, version) {
  regular(filename, 64 * 1024 ** 2);
  const tar = gunzipSync(fs.readFileSync(filename), { maxOutputLength: 128 * 1024 ** 2 });
  let metadata;
  const names = new Set();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (tar.subarray(offset).some(byte => byte !== 0)) fail('Unexpected data after chart tar terminator');
      break;
    }
    const field = (start, length) => header.subarray(start, start + length).toString().replace(/\0.*$/s, '');
    if (field(257, 6) !== 'ustar' || !/^[0-7]+$/.test(field(148, 8).trim()) || !/^[0-7]+$/.test(field(124, 12).trim())) fail('Unsupported chart tar header');
    const storedChecksum = parseInt(field(148, 8).trim(), 8);
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (storedChecksum !== checksum) fail('Invalid chart tar checksum');
    const entry = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    const type = field(156, 1);
    const size = parseInt(field(124, 12).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) fail('Invalid chart tar size');
    if (!['', '0', '5'].includes(type) || !entry.startsWith(`${name}/`) || entry.replace(/\/$/, '').split('/').some(part => ['', '.', '..'].includes(part)) || /[\\\r\n]/.test(entry) || names.has(entry)) fail('Unsafe chart tar member');
    names.add(entry);
    if (entry === `${name}/Chart.yaml`) {
      if (size > 1024 * 1024 || type === '5') fail('Invalid chart metadata');
      metadata = YAML.parse(tar.subarray(offset + 512, offset + 512 + size).toString());
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!metadata || metadata.name !== name || metadata.version !== version || String(metadata.appVersion) !== version) fail('Packaged chart name, version or appVersion does not match release');
  return metadata;
}

export async function verifyPayload(directory, plan) {
  const entries = fs.readdirSync(directory).sort();
  tree(directory);
  if (plan.kind === 'helm') {
    if (JSON.stringify(entries) !== '["chart.tgz"]') fail('Expected only the packaged chart');
    verifyChart(path.join(directory, 'chart.tgz'), plan.component, plan.version);
    return {};
  }
  if (JSON.stringify(entries) !== '["image","sbom"]') fail('Expected only OCI layout and SBOM directories');
  const result = await verifyOCI(path.join(directory, 'image'), plan.inputs.platforms);
  return { ...result, sboms: verifySBOMs(path.join(directory, 'sbom'), result.imageDigests) };
}
