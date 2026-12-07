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

test('fs: a recursive mkdir makes what a .. walks through; a file is not made at a path with a trailing slash; a descriptor follows its file when renamed; watch listeners keep their async context', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const { AsyncLocalStorage } = require('async_hooks');
        ${CODE}
        const o = {};
        o.mkdirDotdot = code(() => fs.mkdirSync('/app/d/m1/../m2', { recursive: true }));
        o.made = fs.readdirSync('/app/d').sort();
        o.mkdirDotdotNotRecursive = code(() => fs.mkdirSync('/app/d/x1/../x2'));
        o.mkdirDeep = code(() => fs.mkdirSync('/app/d/a/b/../../c/e', { recursive: true }));
        o.madeDeep = fs.readdirSync('/app/d', { recursive: true }).sort();
        fs.writeFileSync('/app/d/f', 'f');
        o.mkdirDotdotFile = code(() => fs.mkdirSync('/app/d/f/../g', { recursive: true }));
        o.writeSlash = code(() => fs.writeFileSync('/app/d/nf/', 'x'));
        o.appendSlash = code(() => fs.appendFileSync('/app/d/nf/', 'x'));
        o.openSlash = code(() => fs.openSync('/app/d/nf/', 'w'));
        o.slashMade = fs.existsSync('/app/d/nf');
        o.writeSlashDir = code(() => fs.writeFileSync('/app/d/c/', 'x'));
        const fd = fs.openSync('/app/d/old', 'w');
        fs.writeSync(fd, 'a');
        fs.renameSync('/app/d/old', '/app/d/new');
        fs.writeSync(fd, 'b');
        fs.closeSync(fd);
        o.fdAfterRename = [fs.existsSync('/app/d/old'), fs.readFileSync('/app/d/new', 'utf8')];
        const als = new AsyncLocalStorage();
        const contexts = [];
        let w;
        als.run('watch', () => {
          w = fs.watch('/app/d/c', () => {
            if (contexts.length) return;
            contexts.push(als.getStore());
            als.run('file', () => fs.watchFile('/app/d/c/z', () => {
              contexts.push(als.getStore());
              fs.unwatchFile('/app/d/c/z');
              w.close();
              o.contexts = contexts;
              console.log(JSON.stringify(o));
            }));
            setTimeout(() => fs.writeFileSync('/app/d/c/z', '2'), 20);
          });
        });
        fs.writeFileSync('/app/d/c/y', '1');`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    mkdirDotdot: '/app/d',
    made: ['m1', 'm2'],
    mkdirDotdotNotRecursive: 'ENOENT/mkdir',
    mkdirDeep: '/app/d/a',
    madeDeep: ['a', 'a/b', 'c', 'c/e', 'm1', 'm2'],
    mkdirDotdotFile: 'ENOTDIR/mkdir',
    writeSlash: 'EISDIR/open',
    appendSlash: 'EISDIR/open',
    openSlash: 'EISDIR/open',
    slashMade: false,
    writeSlashDir: 'EISDIR/open',
    fdAfterRename: [false, 'ab'],
    contexts: ['watch', 'file'],
  });
});

test("fs: chmod of a socket a server listens on succeeds, as Node's (Nuxt's vite-node socket)", async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const net = require('net');
        const server = net.createServer().listen('/app/s.sock', () => {
          let r = 'ok';
          try { fs.chmodSync('/app/s.sock', 0o600); } catch (e) { r = e.code; }
          server.close(() => console.log(r));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'ok\n');
});

test('fs: Buffer and URL paths with a trailing slash, rm force through a missing ..; cp of / into itself, force over COPYFILE_EXCL, a sync filter that returns a promise, async filters in their context; FileHandle.close twice; chmod of a socket listened on by a relative path', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const net = require('net');
        const { AsyncLocalStorage } = require('async_hooks');
        ${CODE}
        const o = {};
        fs.mkdirSync('/app/c/src/sub', { recursive: true });
        fs.writeFileSync('/app/c/src/a', 'a');
        fs.writeFileSync('/app/c/src/sub/b', 'b');
        o.bufferSlash = code(() => fs.writeFileSync(Buffer.from('/app/c/nb/'), 'x'));
        o.urlSlash = code(() => fs.writeFileSync(new URL('file:///app/c/nu/'), 'x'));
        o.slashMade = [fs.existsSync('/app/c/nb'), fs.existsSync('/app/c/nu')];
        o.rmForceDotdot = code(() => fs.rmSync('/app/c/nope/../missing', { force: true }));
        o.rmDotdot = code(() => fs.rmSync('/app/c/nope/../missing')).split('/')[0];
        let calls = 0;
        o.cpRoot = code(() => fs.cpSync('/', '/backup', { recursive: true, filter: () => calls++ < 20 }));
        o.rootCopied = fs.existsSync('/backup');
        fs.writeFileSync('/app/c/d', 'old');
        o.cpExcl = code(() => fs.cpSync('/app/c/src/a', '/app/c/d', { mode: fs.constants.COPYFILE_EXCL }));
        o.cpExclCopied = fs.readFileSync('/app/c/d', 'utf8');
        fs.writeFileSync('/app/c/d', 'old');
        o.cpExclNoForce = code(() => fs.cpSync('/app/c/src/a', '/app/c/d', { mode: fs.constants.COPYFILE_EXCL, force: false, errorOnExist: true }));
        o.syncFilterPromise = code(() => fs.cpSync('/app/c/src', '/app/c/o1', { recursive: true, filter: async () => false }));
        o.syncFilterCopied = fs.existsSync('/app/c/o1');
        (async () => {
          const als = new AsyncLocalStorage();
          const seen = [];
          const filter = async (src) => {
            await new Promise((r) => setTimeout(r, 1));
            seen.push(src.slice('/app/c/src'.length) + ':' + als.getStore());
            return als.getStore() === 'cp';
          };
          await Promise.all([
            als.run('cp', () => fs.promises.cp('/app/c/src', '/app/c/o2', { recursive: true, filter })),
            als.run('other', async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1)); }),
          ]);
          o.alsSeen = seen.sort();
          o.alsCopied = fs.readdirSync('/app/c/o2', { recursive: true }).sort();
          const fh = await fs.promises.open('/app/c/d');
          await fh.close();
          o.closeTwice = await fh.close().then(() => 'ok', (e) => e.code);
          const fh2 = await fs.promises.open('/app/c/d');
          o.closeConcurrent = await Promise.all([fh2.close(), fh2.close()]).then(() => 'ok', (e) => e.code);
          process.chdir('/app');
          const server = net.createServer().listen('rel.sock', () => {
            o.chmodSocket = code(() => fs.chmodSync('/app/rel.sock', 0o600));
            server.close(() => console.log(JSON.stringify(o)));
          });
        })();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    bufferSlash: 'EISDIR/open',
    urlSlash: 'EISDIR/open',
    slashMade: [false, false],
    rmForceDotdot: 'ok',
    rmDotdot: 'ENOENT',
    cpRoot: 'ERR_FS_CP_EINVAL',
    rootCopied: false,
    cpExcl: 'ok',
    cpExclCopied: 'a',
    cpExclNoForce: 'ERR_FS_CP_EEXIST/cp',
    syncFilterPromise: 'ERR_INVALID_RETURN_VALUE',
    syncFilterCopied: false,
    alsSeen: ['/a:cp', '/sub/b:cp', '/sub:cp', ':cp'],
    alsCopied: ['a', 'sub', 'sub/b'],
    closeTwice: 'ok',
    closeConcurrent: 'ok',
    chmodSocket: 'ok',
  });
});

test('fs: a socket listened on by a relative path is where it was when the server began to listen, whatever the working directory later', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const net = require('net');
        const http = require('http');
        ${CODE}
        fs.mkdirSync('/app/other');
        process.chdir('/app');
        const o = {};
        const server = net.createServer().listen('n.sock', () => {
          const web = http.createServer().listen('h.sock', () => {
            o.before = [code(() => fs.chmodSync('n.sock', 0o600)), code(() => fs.utimesSync('h.sock', 1, 1))];
            process.chdir('/app/other');
            o.relative = [code(() => fs.chmodSync('n.sock', 0o600)), code(() => fs.utimesSync('h.sock', 1, 1))];
            o.net = [code(() => fs.chmodSync('/app/n.sock', 0o600)), code(() => fs.chmodSync('/app/other/n.sock', 0o600))];
            o.http = [code(() => fs.utimesSync('/app/h.sock', 1, 1)), code(() => fs.utimesSync('/app/other/h.sock', 1, 1))];
            server.close(() => web.close(() => {
              o.closed = [code(() => fs.chmodSync('/app/n.sock', 0o600)), code(() => fs.chmodSync('/app/h.sock', 0o600))];
              console.log(JSON.stringify(o));
            }));
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    before: ['ok', 'ok'],
    relative: ['ENOENT/chmod', 'ENOENT/utime'],
    net: ['ok', 'ENOENT/chmod'],
    http: ['ok', 'ENOENT/utime'],
    closed: ['ENOENT/chmod', 'ENOENT/chmod'],
  });
});

test('builtins: fs glob/BigIntStats/FileHandle/writeSync/Dir/readv/streams, net half-close/IP/timeout, http writeHead/socketPath/URL, scrypt, zlib, hrtime/setInterval, readline', async () => {
  const out = await h.run(
    {
      'main.js': `
        const assert = require('assert');
        const fs = require('fs');
        const net = require('net');
        const http = require('http');
        const crypto = require('crypto');
        const zlib = require('zlib');
        const readline = require('readline');
        const timersPromises = require('timers/promises');
        const { PassThrough } = require('stream');

        (async () => {
          // 1. fs: BigIntStats precision, globSync ./ & unclosed {, writeSync options/-1/bigint, FileHandle async reject & stat({bigint}), Dir callbacks, readv/writev 3-arg, WriteStream('') async error, ReadStream autoClose:false, root readdir
          fs.writeFileSync('/app/a.ts', 'hello');
          const bstat = fs.statSync('/app/a.ts', { bigint: true });
          assert.equal(bstat.mtimeNs, bstat.mtimeMs * 1000000n);
          assert.deepEqual(fs.globSync('./*.ts', { cwd: '/app' }), ['a.ts']);
          assert.deepEqual(fs.globSync('{unclosed', { cwd: '/app' }), []);
          const fd = fs.openSync('/app/rw.bin', 'w+');
          assert.equal(fs.writeSync(fd, Buffer.from('abcdef'), { offset: 1, length: 3, position: -1 }), 3);
          assert.equal(fs.writeSync(fd, Buffer.from('XY'), 0, 2, 1n), 2);
          assert.equal(fs.readFileSync('/app/rw.bin', 'utf8'), 'bXY');
          const [wvBytes, wvBufs] = await new Promise((r, j) => fs.writev(fd, [Buffer.from('12'), Buffer.from('34')], 0, (e, n, b) => (e ? j(e) : r([n, b]))));
          assert.equal(wvBytes, 4);
          assert.equal(wvBufs.length, 2);
          const rbufs = [Buffer.alloc(2), Buffer.alloc(2)];
          const [rvBytes, rvBufs] = await new Promise((r, j) => fs.readv(fd, rbufs, 0, (e, n, b) => (e ? j(e) : r([n, b]))));
          assert.equal(rvBytes, 4);
          assert.equal(Buffer.concat(rvBufs).toString(), '1234');
          fs.closeSync(fd);
          const fh = await fs.promises.open('/app/a.ts', 'r');
          assert.equal(typeof (await fh.stat({ bigint: true })).size, 'bigint');
          await fh.close();
          await assert.rejects(fh.readFile());
          const dir = fs.opendirSync('/app');
          const firstEntry = await new Promise((r, j) => dir.read((e, d) => (e ? j(e) : r(d))));
          assert.ok(firstEntry);
          await new Promise((r, j) => dir.close((e) => (e ? j(e) : r())));
          const wsErr = await new Promise((r) => fs.createWriteStream('').once('error', (e) => r(e.code)));
          assert.equal(wsErr, 'ENOENT');
          const rsEmptyErr = await new Promise((r) => fs.createReadStream('').once('error', (e) => r(e.code)));
          assert.equal(rsEmptyErr, 'ENOENT');
          const rs = fs.createReadStream('/app/a.ts', { autoClose: false });
          let rsFd = null;
          await new Promise((r) => { rs.once('open', (f) => { rsFd = f; }); rs.on('data', () => {}); rs.once('end', r); });
          rs.destroy();
          assert.ok(fs.fstatSync(rsFd).isFile());
          // Explicit close() releases the fd even when autoClose is false.
          rs.close();
          assert.throws(() => fs.fstatSync(rsFd), { code: 'EBADF' });
          // ReadStream constructed with a relative Buffer path reads from the opened file even after chdir.
          const origCwd = process.cwd();
          process.chdir('/app');
          const relRs = fs.createReadStream(Buffer.from('a.ts'));
          process.chdir('/');
          let relData = '';
          await new Promise((r, j) => { relRs.on('data', (c) => { relData += c.toString(); }); relRs.once('end', r); relRs.once('error', j); });
          process.chdir(origCwd);
          assert.equal(relData, 'hello');
          const rootDirents = fs.readdirSync('/', { withFileTypes: true });
          assert.ok(rootDirents.every((d) => !d.parentPath.includes('//')));

          // 2. net: IPv4 leading zeros, IPv6 zone ID, clean half-close preserves unread data, explicit destroy notifies open peer
          assert.equal(net.isIPv4('01.2.3.4'), false);
          assert.equal(net.isIPv4('127.0.0.1'), true);
          assert.equal(net.isIPv6('fe80::1%eth0'), true);
          assert.equal(net.isIPv6('fe80::1%1'), true);
          assert.equal(net.isIPv6('fe80::1%'), false);
          assert.equal(net.isIPv6('fe80::1%eth0%extra'), false);
          const netSrv = net.createServer({ allowHalfOpen: true }, (sock) => {
            assert.equal(sock.pending, false);
            let got = '';
            sock.on('data', (c) => { got += c.toString(); });
            sock.on('end', () => { sock.end('echo:' + got); });
          });
          await new Promise((r) => netSrv.listen(0, r));
          const netPort = netSrv.address().port;
          // Cross-protocol collision: HTTP server on netSrv's port gets EADDRINUSE.
          const clash = await new Promise((r) => http.createServer().once('error', (e) => r(e.code)).listen(netPort));
          assert.equal(clash, 'EADDRINUSE');
          const reply = await new Promise((r, j) => {
            const c = net.connect(netPort, () => { c.write('hi'); c.end(); });
            let out = '';
            c.on('data', (d) => { out += d.toString(); });
            c.on('end', () => r(out));
            c.on('error', j);
          });
          assert.equal(reply, 'echo:hi');
          await new Promise((r) => netSrv.close(r));
          // Explicit destroy() after end() notifies an allowHalfOpen server that hasn't ended yet.
          let serverSawClose = null;
          const halfSrv = net.createServer({ allowHalfOpen: true }, (sock) => {
            serverSawClose = new Promise((r) => sock.once('close', () => r(true)));
          });
          await new Promise((r) => halfSrv.listen(0, r));
          const halfClient = net.connect(halfSrv.address().port, () => {
            halfClient.end();
            halfClient.destroy();
          });
          await new Promise((r) => halfClient.once('close', r));
          assert.equal(await serverSawClose, true);
          await new Promise((r) => halfSrv.close(r));

          // 3. http: writeHead headersSent & array override, socketPath ECONNREFUSED, request(url, opts) preserves non-overridden components
          const srv = http.createServer((req, res) => {
            res.setHeader('x-test', 'old');
            res.writeHead(201, ['x-test', 'new', 'set-cookie', 'a=1', 'set-cookie', 'b=2']);
            assert.equal(res.headersSent, true);
            assert.throws(() => res.setHeader('x-late', '1'), { code: 'ERR_HTTP_HEADERS_SENT' });
            res.end(req.url);
          });
          await new Promise((r) => srv.listen(0, r));
          const httpPort = srv.address().port;
          const resInfo = await new Promise((r, j) => {
            http.get('http://127.0.0.1:9999/ignored', { port: httpPort, path: '/overridden' }, (res) => {
              let body = '';
              res.on('data', (d) => { body += d.toString(); });
              res.on('end', () => r({ status: res.statusCode, x: res.headers['x-test'], cookies: res.headers['set-cookie'], body }));
            }).on('error', j);
          });
          assert.deepEqual(resInfo, { status: 201, x: 'new', cookies: ['a=1', 'b=2'], body: '/overridden' });
          // Hostname-only override preserves the URL's existing port.
          const hostOnly = await new Promise((r, j) => {
            http.get('http://example.invalid:' + httpPort + '/kept-port', { hostname: '127.0.0.1' }, (res) => {
              let body = '';
              res.on('data', (d) => { body += d.toString(); });
              res.on('end', () => r(body));
            }).on('error', j);
          });
          assert.equal(hostOnly, '/kept-port');
          const sockErr = await new Promise((r) => http.get({ socketPath: '/tmp/no-such-socket.sock' }).once('error', (e) => r(e.code)));
          assert.equal(sockErr, 'ECONNREFUSED');
          await new Promise((r) => srv.close(r));

          // 4. scrypt N > 2**30 rejected, zlib bytesWritten & Z_DATA_ERROR & large backpressure & maxOutputLength, hrtime.bigint, timers/promises setInterval signal, readline
          assert.throws(() => crypto.scryptSync('p', 's', 16, { N: 2 ** 31, r: 1, p: 1, maxmem: 1e15 }), { code: 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' });
          const gz = zlib.createGzip();
          const gzChunks = [];
          await new Promise((r, j) => { gz.on('data', (c) => gzChunks.push(c)); gz.once('end', r); gz.once('error', j); gz.end('hello world'); });
          assert.equal(gz.bytesWritten, 11);
          const gzBuf = Buffer.concat(gzChunks);
          const maxOutErr = await new Promise((r) => zlib.gunzip(gzBuf, { maxOutputLength: 5 }, (e) => r(e && e.code)));
          assert.equal(maxOutErr, 'ERR_BUFFER_TOO_LARGE');
          // Large incompressible payload (> highWaterMark) must not deadlock when readable side pauses inner.
          const bigIn = crypto.randomBytes(96 * 1024);
          const bigGz = zlib.createGzip();
          const bigChunks = [];
          bigGz.end(bigIn);
          await new Promise((r, j) => {
            bigGz.on('data', (c) => bigChunks.push(c));
            bigGz.once('end', r);
            bigGz.once('error', j);
          });
          const roundTrip = await new Promise((r, j) => zlib.gunzip(Buffer.concat(bigChunks), (e, b) => (e ? j(e) : r(b))));
          assert.equal(roundTrip.length, bigIn.length);
          assert.equal(Buffer.compare(roundTrip, bigIn), 0);
          const badErr = await new Promise((r) => zlib.gunzip(Buffer.from('not gzip'), (e) => r(e && e.code)));
          assert.equal(badErr, 'Z_DATA_ERROR');
          // TypedArray dictionary normalizes to Buffer; raw deflate/inflate round-trips with dictionary; stream factory ignores convenience-only maxOutputLength; params() does not throw; immediate destroy does not fail.
          const dictBytes = new Uint8Array(Buffer.from('hello world'));
          const rawDictComp = await new Promise((r, j) => zlib.deflateRaw('hello worldhello world', { dictionary: dictBytes }, (e, b) => (e ? j(e) : r(b))));
          const rawDictOut = await new Promise((r, j) => zlib.inflateRaw(rawDictComp, { dictionary: dictBytes }, (e, b) => (e ? j(e) : r(b))));
          assert.equal(rawDictOut.toString(), 'hello worldhello world');
          const rawDictInfo = await new Promise((r, j) => zlib.inflateRaw(rawDictComp, { dictionary: dictBytes, info: true }, (e, b) => (e ? j(e) : r(b))));
          assert.equal(rawDictInfo.buffer.toString(), 'hello worldhello world');
          const rawStream = zlib.createInflateRaw({ dictionary: dictBytes });
          const rawStreamChunks = [];
          await new Promise((r, j) => { rawStream.on('data', (c) => rawStreamChunks.push(c)); rawStream.once('end', r); rawStream.once('error', j); rawStream.end(rawDictComp); });
          assert.equal(Buffer.concat(rawStreamChunks).toString(), 'hello worldhello world');
          const paramGz = zlib.createGzip({ level: 1 });
          paramGz.resume();
          const sameParamErr = await new Promise((r) => paramGz.params(1, 0, (e) => r(e ?? null)));
          assert.equal(sameParamErr, null);
          const diffParamErr = await new Promise((r) => paramGz.params(9, 0, (e) => r(e)));
          assert.ok(diffParamErr instanceof Error);
          paramGz.destroy();
          const streamMaxOut = zlib.createGunzip({ maxOutputLength: 5 });
          const streamMaxChunks = [];
          await new Promise((r, j) => { streamMaxOut.on('data', (c) => streamMaxChunks.push(c)); streamMaxOut.once('end', r); streamMaxOut.once('error', j); streamMaxOut.end(gzBuf); });
          assert.equal(Buffer.concat(streamMaxChunks).toString(), 'hello world');
          const fastDestroy = zlib.createGunzip();
          fastDestroy.write(Buffer.from('not gzip'));
          fastDestroy.destroy();
          const t1 = process.hrtime.bigint();
          const t2 = process.hrtime.bigint();
          assert.ok(t2 >= t1);
          const ac = new AbortController();
          ac.abort('stop');
          await assert.rejects(async () => { for await (const _ of timersPromises.setInterval(10, 'x', { signal: ac.signal })) {} }, { code: 'ABORT_ERR' });
          const inp = new PassThrough();
          const rl = readline.createInterface({ input: inp });
          const lines = [];
          rl.on('line', (l) => lines.push(l));
          rl.write('a\\r');
          rl.write('');
          rl.write('\\n');
          rl.write('\\n');
          rl.write(Buffer.from([0xc3]));
          rl.write(Buffer.from([0xa9, 0x0a]));
          rl.write(new Uint8Array([104, 105, 10]));
          rl.close();
          assert.deepEqual(lines, ['a', '', 'é', 'hi']);

          console.log('BUILTINS_OK');
        })().catch((e) => { console.error(e); process.exit(1); });
      `,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stderr, '');
  assert.equal(out.stdout.trim(), 'BUILTINS_OK');
});
