import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

const indexType = 'application/vnd.oci.image.index.v1+json';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const configType = 'application/vnd.oci.image.config.v1+json';

export function ociFixture(directory) {
  const layout = path.join(directory, 'image');
  fs.mkdirSync(path.join(layout, 'blobs/sha256'), { recursive: true });
  const blob = (object, mediaType) => {
    const bytes = Buffer.from(JSON.stringify(object));
    const hex = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(layout, 'blobs/sha256', hex), bytes);
    return { mediaType, digest: `sha256:${hex}`, size: bytes.length };
  };
  const images = ['amd64', 'arm64'].map(architecture => {
    const config = blob({ architecture, os: 'linux', config: { Entrypoint: ['/untrusted-do-not-execute'] } }, configType);
    return { ...blob({ schemaVersion: 2, mediaType: manifestType, config, layers: [] }, manifestType), platform: { architecture, os: 'linux' } };
  });
  const root = blob({ schemaVersion: 2, mediaType: indexType, manifests: images }, indexType);
  fs.writeFileSync(path.join(layout, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
  fs.writeFileSync(path.join(layout, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [root] }));
  fs.mkdirSync(path.join(directory, 'sbom'));
  for (const [i, desc] of [root, ...images].entries()) {
    fs.writeFileSync(path.join(directory, 'sbom', `image-${i}.spdx.json`), JSON.stringify({ spdxVersion: 'SPDX-2.3', packages: [{ name: desc.digest, primaryPackagePurpose: 'CONTAINER' }] }));
  }
  return { root, images, blob, layout };
}

export function chartArchive(name = 'example', version = '1.2.3', extra = []) {
  const members = [{ name: `${name}/Chart.yaml`, content: `apiVersion: v2\nname: ${name}\nversion: ${version}\nappVersion: "${version}"\n` }, ...extra];
  const chunks = [];
  for (const member of members) {
    const bytes = Buffer.from(member.content || '');
    const header = Buffer.alloc(512);
    header.write(member.name, 0, 100);
    header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136); header.fill(32, 148, 156);
    header.write(member.type || '0', 156); header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

