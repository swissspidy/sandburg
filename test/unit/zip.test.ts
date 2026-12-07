import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readZip, stripCommonRoot } from '../../src/zip.ts';
import { loadProject } from '../../src/project.ts';
import { tempDir } from './temp-dir.ts';

/**
 * Builds a zip in memory (stored or deflated entries), as zip tools write them: by default with
 * UTF-8 names flagged as such (bit 11); `names` writes them unflagged, in that encoding, as Info-ZIP
 * (UTF-8) and old Windows tools (a legacy code page) do, with `extra` as each one's extra field.
 */
function makeZip(files: Record<string, string | Buffer>, deflate = true, { names, extra }: { names?: 'utf8' | 'latin1'; extra?: (name: Buffer) => Buffer } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const packed = deflate ? deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, names ?? 'utf8');
    const extraBuf = extra?.(nameBuf) ?? Buffer.alloc(0);
    const flags = names ? 0 : 0x800;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(extraBuf.length, 30);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf, extraBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

test('reads stored and deflated entries', () => {
  for (const deflate of [true, false]) {
    const entries = readZip(makeZip({ 'a.txt': 'hello', 'dir/b.bin': Buffer.from([0, 1, 2, 255]) }, deflate));
    assert.deepEqual(entries.map((e) => [e.path, e.data.toString('hex')]), [['a.txt', Buffer.from('hello').toString('hex')], ['dir/b.bin', '000102ff']]);
  }
});

test('strips a single top-level folder (GitHub-style zips)', () => {
  const entries = stripCommonRoot(readZip(makeZip({ 'app-main/package.json': '{}', 'app-main/src/x.ts': '' })));
  assert.deepEqual(entries.map((e) => e.path), ['package.json', 'src/x.ts']);
  const flat = stripCommonRoot(readZip(makeZip({ 'package.json': '{}', 'src/x.ts': '' })));
  assert.deepEqual(flat.map((e) => e.path), ['package.json', 'src/x.ts']);
});

test('rejects non-zips and bombs', () => {
  assert.throws(() => readZip(Buffer.from('not a zip at all, definitely not')), /not a zip/);
  const bomb = makeZip({ 'big.txt': Buffer.alloc(300 * 1024 * 1024) });
  assert.throws(() => readZip(bomb), /256 MB/);
});

test('a zip is a project: junk skipped, traversal rejected', async () => {
  const dir = tempDir('sandburg-zip-');
  try {
    const good = join(dir, 'app.zip');
    await writeFile(
      good,
      makeZip({
        'app/package.json': JSON.stringify({ name: 'zipped', devDependencies: { vite: '^6' } }),
        'app/index.html': '<div id="root"></div>',
        'app/node_modules/react/index.js': 'x',
        'app/dist/index.js': 'built',
        'app/src/build/x.js': 'source',
        'app/src/node_modules/y/index.js': 'x',
        'app/checks.spec.ts': 'export default {}',
        '__MACOSX/app/._index.html': 'junk',
      }),
    );
    // Like real macOS zips: a __MACOSX/ sibling must not stop the app/ root from being stripped.
    const project = await loadProject(good);
    assert.equal(project.name, 'zipped');
    assert.equal(project.framework, 'vite');
    // Build output is left out at the root only; node_modules at any depth.
    assert.deepEqual(Object.keys(project.files).sort(), ['index.html', 'package.json', 'src/build/x.js']);

    const evil = join(dir, 'evil.zip');
    await writeFile(evil, makeZip({ '../outside.txt': 'x' }));
    await assert.rejects(loadProject(evil), /escapes project root/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('names: UTF-8 without the flag (Info-ZIP), the Unicode Path field, Latin-1 otherwise', () => {
  // Linux's `zip -r` writes UTF-8 names without bit 11.
  assert.deepEqual(readZip(makeZip({ 'src/Ünïcode.ts': '' }, true, { names: 'utf8' })).map((e) => e.path), ['src/Ünïcode.ts']);
  // Bytes that are not UTF-8 are a legacy code page's.
  assert.deepEqual(readZip(makeZip({ 'café.txt': '' }, true, { names: 'latin1' })).map((e) => e.path), ['café.txt']);
  // The Info-ZIP Unicode Path extra field (0x7075) names the entry when its CRC matches the name it stands for.
  const unicodePath = (path: string, crc?: number) => (name: Buffer) => {
    const utf8 = Buffer.from(path);
    const field = Buffer.alloc(9);
    field.writeUInt16LE(0x7075, 0);
    field.writeUInt16LE(5 + utf8.length, 2);
    field.writeUInt8(1, 4);
    field.writeUInt32LE(crc ?? crc32(name), 5);
    return Buffer.concat([field, utf8]);
  };
  assert.deepEqual(readZip(makeZip({ 'caf?.txt': '' }, true, { names: 'latin1', extra: unicodePath('café.txt') })).map((e) => e.path), ['café.txt']);
  assert.deepEqual(readZip(makeZip({ 'caf?.txt': '' }, true, { names: 'latin1', extra: unicodePath('café.txt', 1) })).map((e) => e.path), ['caf?.txt']);
});

test("backslash separators (PowerShell 5.1's Compress-Archive) are folders, and still cannot escape", () => {
  const entries = stripCommonRoot(readZip(makeZip({ 'myapp\\': '', 'myapp\\package.json': '{}', 'myapp\\src\\main.ts': '' })));
  assert.deepEqual(entries.map((e) => e.path), ['package.json', 'src/main.ts']);
  assert.throws(() => readZip(makeZip({ 'app/a/b.js': '1', 'app\\a\\b.js': '2' })), /two entries for app\/a\/b\.js/);
  // Other spellings of one path are duplicates too, and an entry is stored under its plain spelling.
  for (const twin of ['app/./a/b.js', 'app//a/b.js', './app/a/b.js']) assert.throws(() => readZip(makeZip({ 'app/a/b.js': '1', [twin]: '2' })), /two entries for app\/a\/b\.js/, twin);
  assert.deepEqual(readZip(makeZip({ 'app/./a//b.js': '1' })).map((e) => e.path), ['app/a/b.js']);
  for (const evil of ['..\\..\\evil.txt', 'app\\..\\..\\evil.txt', '\\evil.txt']) assert.throws(() => readZip(makeZip({ [evil]: 'x' })), /escapes project root/, evil);
});

test('a zip from Linux, Windows or macOS loads with its names, without its root folder or its junk', async () => {
  const dir = tempDir('sandburg-zip-');
  try {
    const pkg = JSON.stringify({ name: 'zipped', devDependencies: { vite: '^6' } });
    const cases: [string, Buffer][] = [
      ['linux', makeZip({ 'app/package.json': pkg, 'app/src/Ünïcode.ts': '' }, true, { names: 'utf8' })],
      ['windows', makeZip({ 'app\\package.json': pkg, 'app\\src\\Ünïcode.ts': '' })],
      // A stray .DS_Store beside the app's folder, and a Thumbs.db in it.
      ['macos', makeZip({ '.DS_Store': 'x', 'app/package.json': pkg, 'app/src/Ünïcode.ts': '', 'app/src/Thumbs.db': 'x', '__MACOSX/app/._package.json': 'x' })],
    ];
    for (const [name, zip] of cases) {
      await writeFile(join(dir, `${name}.zip`), zip);
      const project = await loadProject(join(dir, `${name}.zip`));
      assert.deepEqual(Object.keys(project.files).sort(), ['package.json', 'src/Ünïcode.ts'], name);
      assert.equal(project.framework, 'vite', name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('handles EOCD signature in archive comment, skips dot entries, and rejects truncated buffers cleanly', () => {
  // Archive comment containing the EOCD magic bytes PK\x05\x06 must not hide the real EOCD record.
  const base = makeZip({ 'a.txt': 'ok' }, false);
  const fakeSig = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const withComment = Buffer.concat([base, fakeSig]);
  withComment.writeUInt16LE(fakeSig.length, base.length - 2);
  assert.deepEqual(readZip(withComment).map((e) => [e.path, e.data.toString()]), [['a.txt', 'ok']]);

  // A `.` or `./.` entry normalizes to empty and is skipped rather than producing an empty key.
  assert.deepEqual(readZip(makeZip({ '.': '', 'a.txt': 'ok' }, false)).map((e) => e.path), ['a.txt']);

  // Truncated central directory or local data throws a corrupt-zip error instead of RangeError.
  const truncatedCd = Buffer.from(base);
  truncatedCd.writeUInt32LE(truncatedCd.length - 10, truncatedCd.length - 6); // cdOffset near end
  assert.throws(() => readZip(truncatedCd), /corrupt zip/);

  const truncatedData = Buffer.from(base);
  const cdOffset = truncatedData.readUInt32LE(truncatedData.length - 6);
  truncatedData.writeUInt32LE(999_999, cdOffset + 20); // compressedSize past EOF
  assert.throws(() => readZip(truncatedData), /corrupt zip/);
});
