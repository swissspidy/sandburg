/**
 * An install lends its lockfile to later installs (Installer.startFromClosest) only when nothing a
 * project chose is in it. An alias puts another package at a name (`"ms": "npm:is-number@2.1.0"`):
 * lent, a later project wanting ms would keep is-number there, since its version satisfies ms's range.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Installer } from '../../src/adapters/node/install.ts';
import type { Project } from '../../src/types.ts';
import { tempDir } from './temp-dir.ts';

/** A gzipped tar of a package's files under `package/`, as the registry serves one. */
function tarball(files: Record<string, string>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`package/${path}`, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.fill(' ', 148, 156);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** A registry serving `packages` (name → version → manifest fields) with real tarballs. */
async function registry(packages: Record<string, Record<string, object>>): Promise<{ url: string; close(): Promise<void> }> {
  const tgz = new Map<string, Buffer>();
  for (const [name, versions] of Object.entries(packages)) {
    for (const [version, fields] of Object.entries(versions)) tgz.set(`/${name}/-/${name}-${version}.tgz`, tarball({ 'package.json': JSON.stringify({ name, version, ...fields }), 'index.js': `module.exports = ${JSON.stringify(name)};` }));
  }
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    const file = tgz.get(url);
    if (file) return void res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.length }).end(file);
    const name = decodeURIComponent(url.slice(1));
    const versions = packages[name];
    if (!versions) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const doc = {
      name,
      'dist-tags': { latest: Object.keys(versions).at(-1) },
      versions: Object.fromEntries(
        Object.entries(versions).map(([v, m]) => {
          const path = `/${name}/-/${name}-${v}.tgz`;
          return [v, { name, version: v, ...m, dist: { tarball: `${base}${path}`, integrity: `sha512-${createHash('sha512').update(tgz.get(path)!).digest('base64')}` } }];
        }),
      ),
      time: Object.fromEntries(Object.keys(versions).map((v) => [v, '2026-01-01T00:00:00.000Z'])),
    };
    const body = JSON.stringify(doc);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'public, max-age=0' }).end(body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, close: () => new Promise<void>((done) => (server.close(() => done()), server.closeAllConnections())) };
}

const project = (name: string, dependencies: Record<string, string>) => {
  const pkg = { name, dependencies };
  return { files: { 'package.json': JSON.stringify(pkg) }, packageJson: pkg } as unknown as Project;
};

test("an install whose tree has an alias does not lend its lockfile: a later project's ms is ms", async () => {
  const reg = await registry({
    'is-number': { '2.1.0': {} },
    ms: { '2.1.3': {} },
    debug: { '4.3.4': {} },
    'humanize-ms': { '1.2.1': { dependencies: { ms: '^2.0.0' } } },
  });
  const env = { npm_config_registry: process.env.npm_config_registry, npm_config_cache: process.env.npm_config_cache };
  try {
    const root = tempDir('sandburg-lend-alias-');
    process.env.npm_config_registry = reg.url;
    process.env.npm_config_cache = join(root, 'npm-cache');
    const installer = new Installer(join(root, 'installs'));
    const lines: string[] = [];
    const a = await installer.install(project('a', { ms: 'npm:is-number@2.1.0', debug: '4.3.4' }), {}, (l) => lines.push(l));
    assert.equal(JSON.parse(readFileSync(join(a.dir, 'node_modules/ms/package.json'), 'utf8')).name, 'is-number');
    assert.doesNotMatch(readFileSync(join(a.dir, '.sandburg-complete'), 'utf8'), /\blends\b/);
    const b = await installer.install(project('b', { 'humanize-ms': '1.2.1', debug: '4.3.4' }), {}, (l) => lines.push(l));
    assert.ok(!lines.some((l) => l.includes(a.key)), lines.join('\n'));
    assert.equal(JSON.parse(readFileSync(join(b.dir, 'node_modules/ms/package.json'), 'utf8')).name, 'ms');
    // Resolved without an alias: lent.
    assert.match(readFileSync(join(b.dir, '.sandburg-complete'), 'utf8'), / lends\n$/);
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await reg.close();
  }
});
