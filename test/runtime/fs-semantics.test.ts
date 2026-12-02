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
