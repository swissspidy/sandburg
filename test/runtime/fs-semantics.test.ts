/**
 * The file system's semantics where they differed from Node's: rename and cp's checks, fs.watch's
 * timing and scope, and the paths and descriptors the kernel refuses. Each expected value is what
 * Node prints for the program on Linux.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

const CODE = `const code = (fn) => { try { const r = fn(); return r === undefined ? 'ok' : r; } catch (e) { return e.code + (e.syscall ? '/' + e.syscall : ''); } };`;

test('fs: rename refuses a directory into itself, over a non-empty directory and across kinds, and loses nothing', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        ${CODE}
        fs.mkdirSync('/app/src/sub', { recursive: true });
        fs.writeFileSync('/app/src/sub/a', 'a');
        fs.mkdirSync('/app/full');
        fs.writeFileSync('/app/full/b', 'b');
        fs.writeFileSync('/app/file', 'f');
        fs.mkdirSync('/app/empty');
        const o = {};
        o.intoSelf = code(() => fs.renameSync('/app/src', '/app/src/sub/deeper'));
        o.kept = fs.readdirSync('/app/src', { recursive: true });
        o.ontoNonEmpty = code(() => fs.renameSync('/app/src', '/app/full'));
        o.full = fs.readdirSync('/app/full');
        o.dirOntoFile = code(() => fs.renameSync('/app/src', '/app/file'));
        o.fileOntoDir = code(() => fs.renameSync('/app/file', '/app/full'));
        o.ontoEmpty = code(() => fs.renameSync('/app/src', '/app/empty'));
        o.moved = [fs.readdirSync('/app/empty', { recursive: true }), fs.existsSync('/app/src')];
        console.log(JSON.stringify(o));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    intoSelf: 'EINVAL/rename',
    kept: ['sub', 'sub/a'],
    ontoNonEmpty: 'ENOTEMPTY/rename',
    full: ['b'],
    dirOntoFile: 'ENOTDIR/rename',
    fileOntoDir: 'EISDIR/rename',
    ontoEmpty: 'ok',
    moved: [['sub', 'sub/a'], false],
  });
});

test('fs: cpSync, fs.cp and fs.promises.cp take filter, force and errorOnExist, and refuse a copy into itself or a file over a directory', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        ${CODE}
        fs.mkdirSync('/app/src/sub', { recursive: true });
        fs.writeFileSync('/app/src/a.js', 'a');
        fs.writeFileSync('/app/src/b.map', 'b');
        fs.writeFileSync('/app/src/sub/c.js', 'c');
        const o = {};
        const filtered = [];
        fs.cpSync('/app/src', '/app/out', { recursive: true, filter: (s, d) => (filtered.push(s + ' ' + d), !s.endsWith('.map')) });
        o.filter = [fs.readdirSync('/app/out', { recursive: true }).sort(), filtered.length];
        o.errorOnExist = code(() => fs.cpSync('/app/src/a.js', '/app/out/a.js', { force: false, errorOnExist: true }));
        fs.writeFileSync('/app/out/a.js', 'keep');
        fs.cpSync('/app/src/a.js', '/app/out/a.js', { force: false });
        o.noForce = fs.readFileSync('/app/out/a.js', 'utf8');
        fs.cpSync('/app/src/a.js', '/app/out/a.js');
        o.force = fs.readFileSync('/app/out/a.js', 'utf8');
        o.intoSelf = code(() => fs.cpSync('/app/src', '/app/src/sub/x', { recursive: true }));
        o.same = code(() => fs.cpSync('/app/src', '/app/src', { recursive: true }));
        o.fileToDir = code(() => fs.cpSync('/app/src/a.js', '/app/out'));
        o.dirToFile = code(() => fs.cpSync('/app/src', '/app/src/a.js', { recursive: true }));
        o.notRecursive = code(() => fs.cpSync('/app/src', '/app/o2'));
        o.intoSelfLeft = fs.existsSync('/app/src/sub/x');
        fs.promises.cp('/app/src', '/app/p', { recursive: true, filter: async (s) => !s.endsWith('.js') }).then(() => {
          o.promises = fs.readdirSync('/app/p', { recursive: true }).sort();
          fs.cp('/app/src', '/app/src/sub/y', { recursive: true }, (e) => {
            o.callback = e.code;
            console.log(JSON.stringify(o));
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    filter: [['a.js', 'sub', 'sub/c.js'], 5],
    errorOnExist: 'ERR_FS_CP_EEXIST/cp',
    noForce: 'keep',
    force: 'a',
    intoSelf: 'ERR_FS_CP_EINVAL',
    same: 'ERR_FS_CP_EINVAL',
    fileToDir: 'ERR_FS_CP_NON_DIR_TO_DIR',
    dirToFile: 'ERR_FS_CP_DIR_TO_NON_DIR',
    notRecursive: 'ERR_FS_EISDIR',
    intoSelfLeft: false,
    promises: ['b.map', 'sub'],
    callback: 'ERR_FS_CP_EINVAL',
  });
});

test("fs.watch: events come after the write, as I/O callbacks, one per write; a directory's watch sees only its own entries unless recursive", async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        fs.mkdirSync('/app/w/deep', { recursive: true });
        fs.mkdirSync('/app/t');
        fs.writeFileSync('/app/w/top.txt', '0');
        fs.writeFileSync('/app/w/big', '');
        const order = [];
        const seen = [];
        const deep = [];
        let thrown = null;
        let caught = null;
        const done = () => {
          if (!caught || !seen.includes('change:top.txt') || !deep.includes('change:top.txt')) return;
          for (const x of [w, r, t]) x.close();
          console.log(JSON.stringify({ order: order.slice(0, 3), seen, deep, thrown, caught }));
        };
        const w = fs.watch('/app/w', (event, name) => (order.push('event'), seen.push(event + ':' + name), done()));
        const r = fs.watch('/app/w', { recursive: true }, (event, name) => (deep.push(event + ':' + name), done()));
        // What a listener throws is thrown outside the write that made the change: uncaught, not writeFileSync's.
        const t = fs.watch('/app/t', () => {
          throw new Error('from the listener');
        });
        process.on('uncaughtException', (e) => ((caught = e.message), done()));
        fs.writeFileSync('/app/w/deep/nested.txt', '1');
        const fd = fs.openSync('/app/w/big', 'a');
        fs.writeSync(fd, Buffer.alloc(65536));
        fs.writeSync(fd, Buffer.alloc(65536));
        fs.closeSync(fd);
        order.push('before');
        try {
          fs.writeFileSync('/app/t/x', '2');
          fs.writeFileSync('/app/w/top.txt', '2');
        } catch (e) {
          thrown = e.message;
        }
        order.push('after');`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    order: ['before', 'after', 'event'],
    seen: ['change:big', 'change:big', 'change:top.txt'],
    deep: ['rename:deep/nested.txt', 'change:big', 'change:big', 'change:top.txt'],
    thrown: null,
    caught: 'from the listener',
  });
});

test('fs.watchFile: the listener is called after the write, not in it', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        fs.writeFileSync('/app/f', '1');
        const order = [];
        fs.watchFile('/app/f', { interval: 20 }, (curr, prev) => {
          order.push('changed ' + prev.size + ' ' + curr.size);
          fs.unwatchFile('/app/f');
          console.log(JSON.stringify(order));
        });
        setTimeout(() => {
          order.push('before');
          fs.writeFileSync('/app/f', '22');
          fs.writeFileSync('/app/f', '333');
          order.push('after');
        }, 50);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), ['before', 'after', 'changed 1 3']);
});

test('fs: an empty path, a trailing slash after a file and a .. after a missing directory fail; descriptors close once and are read from their position; chmod and utimes need the file', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        ${CODE}
        fs.writeFileSync('/app/f.txt', 'hi');
        const o = {};
        o.existsEmpty = fs.existsSync('');
        o.statEmpty = code(() => fs.statSync(''));
        o.readEmpty = code(() => fs.readFileSync(''));
        o.trailingSlash = code(() => fs.readFileSync('/app/f.txt/', 'utf8'));
        o.statTrailingSlash = code(() => fs.statSync('/app/f.txt/'));
        o.existsTrailingSlash = fs.existsSync('/app/f.txt/');
        o.dirTrailingSlash = code(() => fs.readdirSync('/app/').includes('f.txt'));
        o.dotdotMissing = code(() => fs.readFileSync('/app/nope/../f.txt', 'utf8'));
        o.dotdotFile = code(() => fs.readFileSync('/app/f.txt/../f.txt', 'utf8'));
        fs.mkdirSync('/app/sub');
        o.dotdot = code(() => fs.readFileSync('/app/sub/../f.txt', 'utf8'));
        const fd = fs.openSync('/app/f.txt', 'r');
        fs.readSync(fd, Buffer.alloc(1));
        o.readFd = [fs.readFileSync(fd, 'utf8'), fs.readFileSync(fd, 'utf8')];
        fs.closeSync(fd);
        o.closeTwice = code(() => fs.closeSync(fd));
        o.chmodMissing = code(() => fs.chmodSync('/app/nope', 0o755));
        o.utimesMissing = code(() => fs.utimesSync('/app/nope', 1, 1));
        o.chmod = code(() => fs.chmodSync('/app/f.txt', 0o755));
        fs.promises.open('/app/f.txt').then(async (handle) => {
          await handle.close();
          await handle[Symbol.asyncDispose]();
          o.handleFd = handle.fd;
          console.log(JSON.stringify(o));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    existsEmpty: false,
    statEmpty: 'ENOENT/stat',
    readEmpty: 'ENOENT/open',
    trailingSlash: 'ENOTDIR/open',
    statTrailingSlash: 'ENOTDIR/stat',
    existsTrailingSlash: false,
    dirTrailingSlash: true,
    dotdotMissing: 'ENOENT/open',
    dotdotFile: 'ENOTDIR/open',
    dotdot: 'hi',
    readFd: ['i', ''],
    closeTwice: 'EBADF/close',
    chmodMissing: 'ENOENT/chmod',
    utimesMissing: 'ENOENT/utime',
    chmod: 'ok',
    handleFd: -1,
  });
});
