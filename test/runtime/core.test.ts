import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { RuntimeHarness } from './harness.ts';
import { bundleNodeRuntime } from '../../src/node-runtime/bundle.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

test('a Node program: fs, path, crypto, zlib, events, process', async () => {
  const out = await h.run(
    {
      'lib/greet.js': `module.exports = (n) => 'hello ' + n;`,
      'data.json': JSON.stringify({ n: 42 }),
      'main.js': `
        const fs = require('node:fs'); const path = require('path'); const crypto = require('crypto');
        const zlib = require('zlib'); const { EventEmitter, once } = require('events'); const os = require('os');
        const greet = require('./lib/greet'); const data = require('./data.json');
        fs.mkdirSync('/tmp/a/b', { recursive: true }); fs.writeFileSync('/tmp/a/b/f.txt', 'content');
        console.log(JSON.stringify({
          greet: greet('node'), n: data.n, read: fs.readFileSync('/tmp/a/b/f.txt', 'utf8'),
          list: fs.readdirSync('/tmp/a', { recursive: true }), exists: fs.existsSync('/nope'),
          rel: path.relative('/a/b/c', '/a/d'), sha: crypto.createHash('sha256').update('abc').digest('hex'),
          gz: zlib.gunzipSync(zlib.gzipSync('zip me')).toString(), node: process.version, platform: os.platform(),
          dirname: __dirname, main: require.main === module, resolved: require.resolve('./lib/greet'),
          u8: [Buffer.from('abcabc').indexOf(new Uint8Array([99, 97])), Buffer.from('ab').equals(new Uint8Array([97, 98]))],
          slices: (() => { const b = Buffer.from([0x63, 0x61, 0x66, 0xe9]); const w = Buffer.alloc(4); w.latin1Write('caf\u00e9', 0, 4);
            return [b.latin1Slice(0, 4), b.asciiSlice(0, 3), b.hexSlice(1, 3), b.base64Slice(0, 4), w.equals(b)]; })(),
          ts: process.features.typescript,
        }));
        const e = new EventEmitter(); once(e, 'x').then(([v]) => console.log('event', v)); e.emit('x', 7);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  const result = JSON.parse(out.stdout.split('\n')[0]);
  assert.deepEqual(result, {
    greet: 'hello node', n: 42, read: 'content', list: ['b', 'b/f.txt'], exists: false, rel: '../../d',
    sha: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', gz: 'zip me', node: 'v24.15.0', platform: 'linux',
    dirname: '/app', main: true, resolved: '/app/lib/greet.js', u8: [2, true], ts: 'strip',
    slices: ['caf\u00e9', 'caf', '6166', 'Y2Fm6Q==', true],
  });
  assert.match(out.stdout, /event 7/);
});

test('http server with AsyncLocalStorage across awaits, concurrent requests', async () => {
  const out = await h.run(
    {
      'server.js': `
        const http = require('http'); const { AsyncLocalStorage } = require('async_hooks');
        const als = new AsyncLocalStorage();
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        async function handler(req, res) {
          await sleep(Math.random() * 20);
          const [a] = await Promise.all([ (async () => { await sleep(5); return als.getStore().id; })() ]);
          res.setHeader('content-type', 'application/json');
          res.write('{"id":' + JSON.stringify(als.getStore().id) + ',');
          await sleep(5);
          res.end('"inner":' + JSON.stringify(a) + '}');
        }
        http.createServer((req, res) => als.run({ id: req.url }, () => handler(req, res))).listen(3000, () => console.log('up'));`,
    },
    '/app/server.js',
    [{ url: '/one' }, { url: '/two' }, { url: '/three' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.deepEqual(out.responses.map((r) => [r.status, JSON.parse(r.body)]), [
    [200, { id: '/one', inner: '/one' }],
    [200, { id: '/two', inner: '/two' }],
    [200, { id: '/three', inner: '/three' }],
  ]);
  assert.ok(out.responses.every((r) => r.chunks === 2), 'responses stream chunk by chunk');
});

test('http: a response that ends in the task that started it comes in one message; others stream', async () => {
  const big = 'x'.repeat((1 << 20) + 10);
  const out = await h.run(
    {
      'server.js': `
        const http = require('http');
        http.createServer((req, res) => {
          if (req.url === '/whole') return res.end('all at once');
          if (req.url === '/pieces') { res.write('a'); res.write('b'); return res.end('c'); }
          if (req.url === '/empty') { res.statusCode = 204; return res.end(); }
          if (req.url === '/big') return res.end(${JSON.stringify(big)});
          if (req.url === '/later') { res.write('first,'); return setTimeout(() => res.end('then'), 20); }
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.flushHeaders();
          setTimeout(() => res.end('after headers'), 20);
        }).listen(3000);`,
    },
    '/app/server.js',
    [{ url: '/whole' }, { url: '/pieces' }, { url: '/empty' }, { url: '/big' }, { url: '/later' }, { url: '/headers-first' }, { url: '/whole', method: 'HEAD' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.deepEqual(out.responses.map((r) => [r.status, r.body.length > 100 ? r.body.length : r.body]), [
    [200, 'all at once'],
    [200, 'abc'],
    [204, ''],
    [200, big.length],
    [200, 'first,then'],
    [200, 'after headers'],
    [200, ''],
  ]);
  // Whole: /whole, /pieces (three writes in one task), /empty and HEAD. A body over 1 MB, and responses
  // still going at the end of the task, stream.
  assert.deepEqual(out.whole.sort((a, b) => a - b), [0, 1, 2, 6]);
  assert.equal(out.responses[4].chunks, 2);
});

test('http: whole responses of a server in a child process come up in one message too', async () => {
  const out = await h.run(
    {
      'server.js': `require('http').createServer((req, res) => res.end('from the child: ' + req.url)).listen(3000);`,
      'parent.js': `require('child_process').fork('/app/server.js');`,
    },
    '/app/parent.js',
    [{ url: '/a' }, { url: '/b' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.deepEqual(out.responses.map((r) => r.body), ['from the child: /a', 'from the child: /b']);
  assert.deepEqual(out.whole.sort((a, b) => a - b), [0, 1]);
});

test('http listen: port 0, a taken port and reusePort as in Node; BroadcastChannel ref/unref', async () => {
  const out = await h.run(
    {
      'main.js': `
        const http = require('http');
        const listen = (options) => new Promise((resolve) => {
          const s = http.createServer();
          s.once('error', (e) => resolve({ error: e.code }));
          s.listen(options, () => resolve({ port: s.address().port, server: s }));
        });
        (async () => {
          const app = await listen({ port: 3000 });
          const any = await listen({ port: 0 });
          const taken = await listen({ port: 3000 });
          const reuse = await listen({ port: 0, reusePort: true });
          const channel = new BroadcastChannel('x');
          console.log(JSON.stringify({
            app: app.port, any: any.port !== 3000 && any.port >= 1024, taken: taken.error, reuse: reuse.error,
            unref: channel.unref() === channel && channel.ref() === channel,
          }));
          channel.close();
          app.server.close();
          any.server.close();
        })();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.deepEqual(JSON.parse(out.stdout.split('\n')[0]), { app: 3000, any: true, taken: 'EADDRINUSE', reuse: 'ENOTSUP', unref: true });
});

test('ESM and TypeScript files load like in Node 24', async () => {
  const out = await h.run(
    {
      'package.json': JSON.stringify({ type: 'commonjs' }),
      'esm.mjs': `export const x = 1; export default function hi() { return 'hi from esm ' + import.meta.url; }`,
      'util.ts': `export function add(a: number, b: number): number { return a + b; }`,
      'main.js': `const m = require('./esm.mjs'); const { add } = require('./util.ts'); console.log(m.default(), m.x, add(2, 3));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.equal(out.stdout.trim(), 'hi from esm file:///app/esm.mjs 1 5');
});

test('a .js file is an ES module by its syntax only where package.json has no "type"', async () => {
  const out = await h.run(
    {
      'typeless/esm.js': `export const where = 'typeless';`,
      'cjs/package.json': JSON.stringify({ type: 'commonjs' }),
      'cjs/lib.js': `module.exports = async () => { await null; return 'commonjs'; };`,
      'main.js': `const { where } = require('./typeless/esm.js'); require('./cjs/lib.js')().then((w) => console.log(where, w));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.equal(out.stdout.trim(), 'typeless commonjs');
});

test('errors: missing modules, process.exit', async () => {
  const out = await h.run({ 'main.js': `try { require('nope'); } catch (e) { console.log(e.code); } process.exit(3);` }, '/app/main.js');
  assert.equal(out.stdout.trim(), 'MODULE_NOT_FOUND');
  assert.equal(out.exit, 3);
});

test('top-level await: modules evaluate after the dependencies they await, and rejections are fatal', async () => {
  const out = await h.run(
    {
      'package.json': JSON.stringify({ type: 'module' }),
      'db.js': `
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        await wait(50);
        export const db = { ready: true, rows: [1, 2, 3] };
        console.log('db ready');`,
      'repo.js': `
        import { db } from './db.js';
        // Runs only after db.js has finished its top-level await.
        export const count = db.rows.length;
        console.log('repo', db.ready);`,
      'main.js': `
        import { count } from './repo.js';
        const extra = await Promise.resolve(10);
        console.log('main', count + extra);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['db ready', 'repo true', 'main 13']);

  // import() from CommonJS (as a tool loads a config file) resolves once the module has evaluated.
  const dynamic = await h.run(
    {
      'config.mjs': `await new Promise((r) => setTimeout(r, 50));\nexport default { name: 'app' };`,
      'main.cjs': `import('./config.mjs').then((m) => console.log('config', JSON.stringify(m.default), typeof m.then));`,
    },
    '/app/main.cjs',
  );
  assert.equal(dynamic.fatal, null, dynamic.fatal ?? dynamic.stderr);
  assert.equal(dynamic.stdout.trim(), 'config {"name":"app"} undefined', dynamic.stderr);

  const failed = await h.run({ 'main.mjs': `await Promise.reject(new Error('cannot connect to the database'));` }, '/app/main.mjs');
  assert.match(failed.fatal ?? '', /cannot connect to the database/);
});

/** A WebSocket server written against the raw upgrade socket, as `ws` does it. */
const RAW_WS_SERVER = `
  const http = require('http');
  const crypto = require('crypto');
  const server = http.createServer((req, res) => res.end('plain http'));
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/chat') { socket.end('HTTP/1.1 404 Not Found\\r\\n\\r\\n'); return; }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\nSec-WebSocket-Protocol: chat.v1\\r\\n\\r\\n');
    const frame = (op, payload, fin = true) => Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, payload.length]), payload]);
    socket.write(frame(0x9, Buffer.from('are you there')));           // ping: the client must pong
    socket.write(frame(0x1, Buffer.from('hel'), false));               // a fragmented text message
    socket.write(frame(0x0, Buffer.from('lo')));
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 6) {
        const op = buf[0] & 0x0f, len = buf[1] & 0x7f, masked = (buf[1] & 0x80) !== 0;
        if (!masked) throw new Error('client frames must be masked');
        const mask = buf.subarray(2, 6), data = Buffer.from(buf.subarray(6, 6 + len)).map((b, i) => b ^ mask[i % 4]);
        buf = buf.subarray(6 + len);
        if (op === 0xa) socket.write(frame(0x1, Buffer.from('pong: ' + data.toString())));
        else if (op === 0x1) socket.write(frame(0x1, Buffer.from('echo: ' + data.toString())));
        else if (op === 0x2) socket.write(frame(0x2, Buffer.from(data.reverse())));
        else if (op === 0x8) { socket.write(frame(0x8, data)); socket.end(); }
      }
    });
  });
  server.listen(3000);
`;

test('WebSockets: upgrade, subprotocol, ping/pong, fragments, text, close', async () => {
  const out = await h.runWebSocket({ 'main.js': RAW_WS_SERVER }, '/app/main.js', '/chat', ['chat.v1'], ['hi', 'CLOSE']);
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.events, [
    ['open', 'chat.v1'],
    // The server wrote "hello" before it could have received the pong.
    ['message', 'hello'],
    ['message', 'pong: are you there'],
    ['message', 'echo: hi'],
    ['closed', 1000, 'bye', true],
  ]);
});

test('WebSockets: a path the server rejects, and a server without upgrade handling', async () => {
  const rejected = await h.runWebSocket({ 'main.js': RAW_WS_SERVER }, '/app/main.js', '/nope', [], []);
  assert.deepEqual(rejected.events, [['reject', 404, '']]);
  const plain = await h.runWebSocket({ 'main.js': `require('http').createServer((q, s) => s.end()).listen(3000);` }, '/app/main.js', '/', [], []);
  assert.deepEqual(plain.events, [['reject', 404, 'the server does not accept WebSocket connections']]);
});

test("a program started with node options resolves with their --conditions (react-router dev's)", async () => {
  const files = {
    'node_modules/cond/package.json': JSON.stringify({ name: 'cond', exports: { development: './dev.js', default: './prod.js' } }),
    'node_modules/cond/dev.js': "module.exports = 'development';",
    'node_modules/cond/prod.js': "module.exports = 'production';",
    'main.js': `console.log(require('cond'), JSON.stringify(process.execArgv));
      // A worker thread has its parent's node options, as in Node.
      const w = new (require('worker_threads').Worker)("require('worker_threads').parentPort.postMessage(require('cond'))", { eval: true });
      w.on('message', (m) => { console.log('thread', m); w.terminate(); });`,
  };
  const out = await h.run(files, '/app/main.js', [], ['--conditions=development']);
  assert.equal(out.fatal, null);
  assert.equal(out.stdout.trim(), 'development ["--conditions=development"]\nthread development');
  assert.equal((await h.run(files, '/app/main.js')).stdout.trim(), 'production []\nthread production');
});

test('the program a dev script starts directly takes --conditions and --require from NODE_OPTIONS, as a child process does', async () => {
  const files = {
    'node_modules/cond/package.json': JSON.stringify({ name: 'cond', exports: { development: './dev.js', default: './prod.js' } }),
    'node_modules/cond/dev.js': "module.exports = 'development';",
    'node_modules/cond/prod.js': "module.exports = 'production';",
    'setup.js': 'globalThis.setUp = (globalThis.setUp ?? 0) + 1;',
    'main.js': "console.log(require('cond'), globalThis.setUp, JSON.stringify(process.execArgv));",
  };
  const out = await h.run(files, '/app/main.js', [], undefined, { env: { NODE_OPTIONS: '--conditions=development -r ./setup.js' } });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout.trim(), 'development 1 []');
});

test("node's --require and --import load every --require first, as in Node; node --run in a child runs the package's script, without its pre and post ones", async () => {
  const files = {
    'r.cjs': "console.log('req');",
    // An --import's evaluation ends before the entry runs.
    'i.mjs': "await new Promise((r) => setTimeout(r, 10)); globalThis.ready = true; console.log('imp');",
    'main.js': `console.log('main', globalThis.ready);
      const cp = require('child_process');
      cp.exec('node --run hello -- one "two words"', (err, stdout) => {
        console.log(stdout.trim(), err && err.code);
        console.log(cp.execSync('node --run hello -- sync', { encoding: 'utf8' }).trim());
        // An empty first argument is one too.
        console.log(cp.spawnSync('node', ['--run', 'hello', '--', '', 'tail'], { encoding: 'utf8' }).stdout.trim());
        console.log(cp.execSync('node --run hello -- "" tail', { encoding: 'utf8' }).trim());
        process.exit(0);
      });`,
    'echo.js': "console.log('hello ' + JSON.stringify(process.argv.slice(2)));",
    'package.json': JSON.stringify({ scripts: { prehello: 'echo pre', hello: 'node echo.js', posthello: 'echo post' } }),
  };
  const out = await h.run(files, '/app/main.js', [], ['--import', './i.mjs', '-r', './r.cjs']);
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), 'req\nimp\nmain true\nhello ["one","two words"] null\nhello ["sync"]\nhello ["","tail"]\nhello ["","tail"]');
});

test("a bare --require from NODE_OPTIONS resolves from the project's node_modules, as from Node's cwd", async () => {
  const files = {
    'node_modules/setup-pkg/package.json': JSON.stringify({ name: 'setup-pkg', main: 'index.js' }),
    'node_modules/setup-pkg/index.js': "globalThis.setUp = 'pkg';",
    'main.js': 'console.log(globalThis.setUp);',
  };
  const out = await h.run(files, '/app/main.js', [], undefined, { env: { NODE_OPTIONS: '-r setup-pkg' } });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), 'pkg');
});

test('worker_threads: workerData, messages, a shared file system, SharedArrayBuffer + Atomics, exit codes', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Worker } = require('worker_threads');
        const fs = require('fs');
        const shared = new Int32Array(new SharedArrayBuffer(8));
        const w = new Worker(require('path').join(__dirname, 'child.js'), { workerData: { greeting: 'hi', shared } });
        fs.writeFileSync('/app/after-spawn.txt', 'written by the parent after the spawn');
        w.on('online', () => console.log('online'));
        w.on('message', (m) => {
          if (m.type === 'ready') { w.postMessage({ type: 'go' }); return; }
          console.log('from child:', JSON.stringify(m));
          console.log('child wrote:', fs.readFileSync('/app/from-child.txt', 'utf8'));
          console.log('atomics:', Atomics.load(shared, 0));
        });
        w.on('exit', (code) => console.log('exit', code));
        const e = new Worker('throw new Error("boom in thread")', { eval: true });
        e.on('error', (err) => console.log('error event:', err.message));
        e.on('exit', (code) => console.log('eval exit', code));`,
      'child.js': `
        const { parentPort, workerData, isMainThread, threadId } = require('worker_threads');
        const fs = require('fs');
        parentPort.postMessage({ type: 'ready' });
        parentPort.on('message', () => {
          Atomics.add(workerData.shared, 0, 42);
          fs.writeFileSync('/app/from-child.txt', 'written by the thread');
          parentPort.postMessage({ greeting: workerData.greeting, isMainThread, threadId: threadId > 0, read: fs.readFileSync('/app/after-spawn.txt', 'utf8') });
          setTimeout(() => process.exit(7), 20);
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.ok(lines.includes('online'), out.stdout);
  assert.ok(lines.includes('from child: {"greeting":"hi","isMainThread":false,"threadId":true,"read":"written by the parent after the spawn"}'), out.stdout);
  assert.ok(lines.includes('child wrote: written by the thread'), out.stdout);
  assert.ok(lines.includes('atomics: 42'), out.stdout);
  assert.ok(lines.includes('exit 7'), out.stdout);
  assert.ok(lines.includes('error event: boom in thread'), out.stdout);
  assert.ok(lines.includes('eval exit 1'), out.stdout);
});

test('child_process: node children with stdio, exit codes, --conditions, fork() IPC and exec()', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { spawn, fork, exec } = require('child_process');
        const fs = require('fs');
        fs.writeFileSync('/app/from-parent.txt', 'shared');
        const c = spawn(process.execPath, ['--conditions=custom', 'child.js', 'one', 'two'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GREETING: 'hello' } });
        let text = '';
        c.stdout.on('data', (d) => (text += d));
        c.on('exit', (code) => {
          console.log('child exit', code);
          console.log('child said', JSON.stringify(text.trim()));
          const f = fork('./ipc.js');
          f.on('message', (m) => {
            console.log('from fork', m.pong);
            f.disconnect();
          });
          f.on('exit', (code) => {
            console.log('fork exit', code);
            exec('node -e "console.log(6 * 7)"', (err, stdout) => {
              console.log('exec', err, stdout.trim());
              exec('git status', (err) => {
                console.log('git', err.code);
                process.exit(0);
              });
            });
          });
          f.send({ ping: 1 });
        });`,
      'child.js': `
        const fs = require('fs');
        console.log(JSON.stringify({ argv: process.argv.slice(2), env: process.env.GREETING, execArgv: process.execArgv, pkg: require('pkg'), read: fs.readFileSync('/app/from-parent.txt', 'utf8') }));
        process.exitCode = 3;
        setTimeout(() => process.exit(), 10);`,
      'ipc.js': `
        process.on('message', (m) => process.send({ pong: m.ping + 1 }));
        process.on('disconnect', () => process.exit(5));`,
      'node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', exports: { custom: './custom.js', default: './default.js' } }),
      'node_modules/pkg/custom.js': `module.exports = 'custom';`,
      'node_modules/pkg/default.js': `module.exports = 'default';`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.ok(lines.includes('child exit 3'), out.stdout + out.stderr);
  assert.ok(lines.includes(`child said ${JSON.stringify(JSON.stringify({ argv: ['one', 'two'], env: 'hello', execArgv: ['--conditions=custom'], pkg: 'custom', read: 'shared' }))}`), out.stdout);
  assert.ok(lines.includes('from fork 2'), out.stdout);
  assert.ok(lines.includes('fork exit 5'), out.stdout);
  assert.ok(lines.includes('exec null 42'), out.stdout);
  assert.ok(lines.includes('git 127'), out.stdout);
});

test('child_process: servers in a child process are reachable', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn(process.execPath, ['server.js'], { stdio: 'inherit' });`,
      'server.js': `require('http').createServer((req, res) => res.end('from the child: ' + req.url)).listen(4000, () => console.log('child listening'));`,
    },
    '/app/main.js',
    [{ url: '/hello' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stdout, /child listening/);
  assert.deepEqual(out.responses[0], { status: 200, body: 'from the child: /hello', chunks: 1 });
});

test('child_process and worker_threads: a program given as text (node -e/-p/-v, stdin, eval) runs as [eval] of its cwd and leaves no file behind', async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const fs = require('fs');
        const { once } = require('events');
        const { Worker } = require('worker_threads');
        const show = "console.log(JSON.stringify({ local: require('./lib/local'), resolved: require.resolve('./lib/local'), pkg: require('pkg'), filename: module.filename, argv: process.argv.slice(1) }))";
        (async () => {
          const out = {};
          const e = cp.spawn(process.execPath, ['-e', show, 'one'], { stdio: ['ignore', 'pipe', 'inherit'] });
          let text = '';
          e.stdout.on('data', (d) => (text += d));
          await once(e, 'exit');
          out.e = JSON.parse(text);
          out.stdin = JSON.parse(cp.execSync('node -', { input: show, encoding: 'utf8' }));
          out.cwd = cp.execSync('node -e "console.log(require(\\'./local\\'))"', { cwd: 'lib', encoding: 'utf8' });
          out.p = cp.execSync('node -p "require(\\'./lib/local\\')"', { encoding: 'utf8' });
          out.v = cp.execSync('node -v', { encoding: 'utf8' }) === process.version + '\\n';
          const thrown = cp.spawn(process.execPath, ['-e', 'throw new Error("boom")'], { stdio: 'ignore' });
          [out.thrown] = await once(thrown, 'exit');
          const killed = cp.spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
          await once(killed.stdout, 'data');
          const exited = once(killed, 'exit');
          killed.kill();
          out.killed = (await exited)[1];
          const w = new Worker("require('worker_threads').parentPort.postMessage([require('./lib/local'), module.filename, process.argv.slice(1)])", { eval: true });
          [out.worker] = await once(w, 'message');
          await w.terminate();
          // Its stack frames name it (V8 drops a sourceURL with a space: '[worker eval]' is escaped).
          const failing = new Worker("throw new Error('boom')", { eval: true });
          const [error] = await once(failing, 'error');
          out.workerFrame = error.stack.split('\\n').some((line) => line.includes('/app/[worker%20eval]:1:'));
          // A worker that never starts (workerData that cannot be cloned) leaves its text behind neither.
          try {
            new Worker("require('worker_threads').parentPort.postMessage(1)", { eval: true, workerData: () => {} });
          } catch (e) {
            out.uncloneable = e.name;
          }
          out.app = fs.readdirSync('/app');
          out.lib = fs.readdirSync('/app/lib');
          out.kept = fs.existsSync('/app/.sandburg') ? fs.readdirSync('/app/.sandburg') : [];
          console.log(JSON.stringify(out));
        })();`,
      'lib/local.js': `module.exports = 'local';`,
      'node_modules/pkg/index.js': `module.exports = 'pkg';`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const shown = (filename: string, argv: string[]) => ({ local: 'local', resolved: '/app/lib/local.js', pkg: 'pkg', filename, argv });
  assert.deepEqual(JSON.parse(out.stdout), {
    e: shown('/app/[eval]', ['one']),
    stdin: shown('/app/[stdin]', ['-']),
    cwd: 'local\n',
    p: 'local\n',
    v: true,
    thrown: 1,
    killed: 'SIGTERM',
    worker: ['local', '/app/[worker eval]', ['[worker eval]']],
    workerFrame: true,
    uncloneable: 'DataCloneError',
    // Sandburg's own directory (hidden from the project's file tree), and nothing left in it.
    app: ['.sandburg', 'lib', 'main.js', 'node_modules'],
    lib: ['local.js'],
    kept: [],
  });
});

test('http: requests to localhost and local sockets reach virtual servers, also in threads', async () => {
  const out = await h.run(
    {
      'main.js': `
        const http = require('http');
        const { Worker } = require('worker_threads');
        const get = (opts) => new Promise((resolve, reject) => {
          http.get(opts, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve(res.statusCode + ' ' + body));
          }).on('error', reject);
        });
        http.createServer((req, res) => res.end('own ' + req.url + ' ' + req.headers.host)).listen(4100, async () => {
          console.log(await get('http://localhost:4100/a'));
          const w = new Worker(require('path').join(__dirname, 'thread.js'));
          w.on('message', async (address) => {
            console.log(await get({ socketPath: address, path: '/b', headers: { 'x-test': '1' } }));
            process.exit(0);
          });
        });`,
      'thread.js': `
        const http = require('http');
        const server = http.createServer((req, res) => res.end('thread ' + req.url + ' ' + req.headers['x-test']));
        server.listen('\\0test.sock', () => require('worker_threads').parentPort.postMessage(server.address()));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.ok(lines.includes('200 own /a localhost:4100'), out.stdout + out.stderr);
  assert.ok(lines.includes('200 thread /b 1'), out.stdout + out.stderr);
});

test('net: local servers and sockets, also between a thread and its parent', async () => {
  const out = await h.run(
    {
      'main.js': `
        const net = require('net');
        const { Worker } = require('worker_threads');
        const echo = (tag) => (socket) => socket.on('data', (d) => socket.write(tag + ':' + d)).on('end', () => socket.end());
        const talk = (target, text) => new Promise((resolve, reject) => {
          let got = '';
          const c = net.createConnection(target, () => c.end(text));
          c.on('data', (d) => (got += d)).on('end', () => resolve(got)).on('error', reject);
        });
        net.createServer(echo('parent')).listen('/tmp/parent.sock', async () => {
          console.log(await talk(4200, 'x').catch((e) => e.code));
          net.createServer(echo('local')).listen(4200, async () => {
            console.log(await talk({ port: 4200, host: '127.0.0.1' }, 'hi'));
            const w = new Worker(require('path').join(__dirname, 'thread.js'));
            w.on('message', async (m) => {
              if (m.fromThread) return console.log('thread got', m.fromThread);
              console.log(await talk(m.path, 'down'));
              process.exit(0);
            });
          });
        });`,
      'thread.js': `
        const net = require('net');
        const { parentPort } = require('worker_threads');
        const c = net.connect('/tmp/parent.sock', () => c.end('up'));
        let got = '';
        c.on('data', (d) => (got += d)).on('end', () => {
          parentPort.postMessage({ fromThread: got });
          net.createServer((s) => s.on('data', (d) => s.end('thread:' + d))).listen('\\0thread.sock', () => parentPort.postMessage({ path: '\\0thread.sock' }));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.deepEqual(lines, ['ECONNREFUSED', 'local:hi', 'thread got parent:up', 'thread:down'], out.stdout + out.stderr);
});

test('Request and Response keep Cookie, Referer and Set-Cookie headers, as in Node', async () => {
  const out = await h.run(
    {
      'main.js': `
        const req = new Request('http://localhost/x', { method: 'POST', headers: { cookie: 'a=1', referer: 'http://localhost/page', origin: 'http://localhost' }, body: 'hi' });
        const res = new Response('ok', { headers: [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['content-type', 'text/plain']] });
        const copy = req.clone();
        console.log(JSON.stringify({
          cookie: req.headers.get('cookie'), referer: req.headers.get('referer'), origin: req.headers.get('origin'),
          cloned: copy.headers.get('cookie'), setCookie: res.headers.getSetCookie(), fromRequest: new Request(req).headers.get('cookie'),
          json: Response.json({ a: 1 }).headers.get('content-type'), isRequest: req instanceof Request,
        }));
        copy.text().then((t) => console.log('body', t));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const [json, body] = out.stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(json), { cookie: 'a=1', referer: 'http://localhost/page', origin: 'http://localhost', cloned: 'a=1', setCookie: ['a=1', 'b=2'], fromRequest: 'a=1', json: 'application/json', isRequest: true });
  assert.equal(body, 'body hi');
});

// A parent's first messages to a new worker wait until the parent's thread has handled the worker's
// start, so spares a program starts as it runs are not ready while it blocks (they were not, 200-500 ms
// into a Vite start). The page has the runtime start them as a run mounts, before its init message.
const blockedAtOnce = {
  'main.js': `
    const { Worker } = require('worker_threads');
    const shared = new Int32Array(new SharedArrayBuffer(8));
    new Worker('const s = require("worker_threads").workerData; Atomics.store(s, 0, 42); Atomics.notify(s, 0);', { eval: true, workerData: shared });
    const r = Atomics.wait(shared, 0, 0, 2000);
    console.log(r === 'timed-out' ? 'timed out' : 'started', Atomics.load(shared, 0));
    process.exit(0);`,
};

test('worker_threads: a thread started as the program starts, which then blocks, runs on a spare started before init', async () => {
  const out = await h.run(blockedAtOnce, '/app/main.js', [], undefined, { spares: 500 });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'started 42\n');
});

test('worker_threads: spares whose script does not load are not used; threads get new runtimes', async () => {
  h.noSpareScript = true;
  try {
    const out = await h.run(
      {
        'main.js': `
          const { Worker } = require('worker_threads');
          setTimeout(() => {
            const w = new Worker("require('worker_threads').parentPort.postMessage('hi')", { eval: true });
            w.on('message', (m) => { console.log(m); process.exit(0); });
          }, 500);`,
      },
      '/app/main.js',
      [],
      undefined,
      { spares: 300 },
    );
    assert.equal(out.fatal, null, out.fatal ?? out.stderr);
    assert.equal(out.stdout, 'hi\n');
  } finally {
    h.noSpareScript = false;
  }
});

test('worker_threads: a thread started while its parent is blocked runs (WebAssembly threads do this)', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Worker } = require('worker_threads');
        const shared = new Int32Array(new SharedArrayBuffer(8));
        setTimeout(() => {
          // A browser cannot start a worker while its parent blocks; the thread comes from runtimes booted in advance,
          // and reads its files from the parent's snapshot while the parent does not answer.
          new Worker('const s = require("worker_threads").workerData; Atomics.store(s, 0, 42); Atomics.notify(s, 0);', { eval: true, workerData: shared });
          console.log('wait', Atomics.wait(shared, 0, 0, 10000), Atomics.load(shared, 0));
          process.exit(0);
        }, 1500);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), 'wait ok 42');
});

test('child_process: shell commands, npm scripts and package binaries run as Node programs', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { spawn, exec } = require('child_process');
        const c = spawn('npm run build --prefix server -- --fast && echo "done $GREETING" || echo failed', { shell: true, env: { ...process.env, GREETING: 'hi' } });
        let text = '';
        c.stdout.on('data', (d) => (text += d));
        c.on('exit', (code) => {
          console.log(JSON.stringify(text.trim().split('\\n')), code);
          exec('cd server && PORT=4001 greet one "two words"; missing-tool', (err, stdout, stderr) => {
            console.log(JSON.stringify(stdout.trim().split('\\n')), err && err.code, /missing-tool: not found/.test(stderr));
            process.exit(0);
          });
        });`,
      'server/package.json': JSON.stringify({ name: 'server', scripts: { prebuild: 'echo pre', build: 'greet built' } }),
      'server/node_modules/.sandburg-bins.json': JSON.stringify({ greet: 'node_modules/greeter/bin.js' }),
      'server/node_modules/greeter/bin.js': `console.log('greet ' + process.argv.slice(2).join('|') + ' port=' + (process.env.PORT ?? '-') + ' cwd=' + process.cwd());`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.equal(lines[0], `${JSON.stringify(['pre', 'greet built|--fast port=- cwd=/app/server', 'done hi'])} 0`, out.stdout + out.stderr);
  assert.equal(lines[1], `${JSON.stringify(['greet one|two words port=4001 cwd=/app/server'])} 127 true`, out.stdout + out.stderr);
});

test('child_process: a program reaches a server another child process runs (a dev proxy and its API)', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn('node api.js & node web.js', { shell: true, stdio: 'inherit' });`,
      'api.js': `require('http').createServer((req, res) => res.end('api ' + req.method + ' ' + req.url)).listen(4200, () => console.log('api up'));`,
      'web.js': `
        const http = require('http');
        const ask = (port) => new Promise((resolve) => {
          http.get('http://localhost:' + port + '/items', (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve(body));
          }).on('error', (e) => resolve(e.code));
        });
        // The shell starts both at once: the API may not listen yet (as a dev proxy, ask again).
        const api = async () => {
          for (let i = 0; i < 200; i++) {
            const answer = await ask(4200);
            if (answer !== 'ECONNREFUSED') return answer;
            await new Promise((r) => setTimeout(r, 50));
          }
          return 'ECONNREFUSED';
        };
        (async () => console.log(await api(), await ask(4299)))();`,
    },
    '/app/main.js',
    // The API's server stays up: the run ends with the answers.
    [],
    undefined,
    { until: ({ stdout }) => / ECONNREFUSED|api GET \/items \S+/.test(stdout) },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stdout, /api GET \/items ECONNREFUSED/, out.stdout + out.stderr);
});

// Without a response the run has no backstop: the test's timeout ends it.
test('child_process: a request in flight to a child process fails when the child crashes, instead of hanging', { timeout: 30_000 }, async () => {
  const out = await h.run(
    {
      // As concurrently starts a dev script's servers.
      'main.js': `require('child_process').spawn('node server.js', { shell: true, stdio: 'inherit' });`,
      'server.js': `require('http').createServer(() => setImmediate(() => { throw new Error('the child crashed'); })).listen(4310, () => console.log('child listening'));`,
    },
    '/app/main.js',
    [{ url: '/' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stderr, /the child crashed/);
  assert.deepEqual(out.responses[0], { status: 0, body: 'socket hang up', chunks: 1 });
});

test('child_process: a child process\'s port is refused once its server closes or the child crashes', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn('node closes.js & node crashes.js & node web.js', { shell: true, stdio: 'inherit' });`,
      // Closes its server after its first answer, and so exits.
      'closes.js': `const server = require('http').createServer((req, res) => { res.end('bye'); server.close(); }).listen(4320);`,
      'crashes.js': `require('http').createServer(() => setImmediate(() => { throw new Error('the child crashed'); })).listen(4321);`,
      'web.js': `
        const http = require('http');
        const ask = (port) => new Promise((resolve) => {
          http.get('http://localhost:' + port + '/', (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve(body));
          }).on('error', (e) => resolve(e.code));
        });
        // The first answer from the server, once it listens; then the answers until the port is refused
        // (the child may still be ending: its answer is an error too).
        const answers = async (port) => {
          let first = 'ECONNREFUSED';
          for (let i = 0; i < 200 && first === 'ECONNREFUSED'; i++) {
            first = await ask(port);
            if (first === 'ECONNREFUSED') await new Promise((r) => setTimeout(r, 50));
          }
          let last = first;
          for (let i = 0; i < 200 && last !== 'ECONNREFUSED'; i++) {
            last = await ask(port);
            if (last !== 'ECONNREFUSED') await new Promise((r) => setTimeout(r, 20));
          }
          return first + ' ' + last;
        };
        (async () => console.log('closed: ' + (await answers(4320)) + ', crashed: ' + (await answers(4321))))();`,
    },
    '/app/main.js',
    [],
    undefined,
    { until: ({ stdout }) => /crashed: \S+ \S+/.test(stdout) },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stdout, /closed: bye ECONNREFUSED, crashed: ECONNRESET ECONNREFUSED/, out.stdout + out.stderr);
});

test('child_process: a response cut short by a crashing child aborts the client\'s stream (for await and pipeline reject)', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn('node server.js 4330 & node server.js 4331 & node web.js', { shell: true, stdio: 'inherit' });`,
      // Answers /ready; on any other path, sends its headers and a first chunk, then crashes.
      'server.js': `require('http').createServer((req, res) => {
        if (req.url === '/ready') return res.end('ready');
        res.writeHead(200);
        res.write('partial');
        setImmediate(() => { throw new Error('the child crashed'); });
      }).listen(Number(process.argv[2]));`,
      'web.js': `
        const http = require('http');
        const { pipeline, Writable } = require('stream');
        const get = (port, path) => new Promise((resolve, reject) => http.get('http://localhost:' + port + path, resolve).on('error', reject));
        const up = async (port) => {
          for (let i = 0; i < 200; i++) {
            try { return await get(port, '/ready'); } catch { await new Promise((r) => setTimeout(r, 50)); }
          }
        };
        (async () => {
          await up(4330);
          const res = await get(4330, '/stream');
          const events = [];
          res.on('aborted', () => events.push('aborted'));
          res.on('close', () => events.push('close'));
          let body = '';
          let error;
          try {
            for await (const chunk of res) body += chunk;
          } catch (e) {
            error = e.code + ' ' + e.message;
          }
          await new Promise((r) => setImmediate(r));
          console.log('for await: ' + body + ', ' + error + ', ' + events.join(' ') + ', aborted=' + res.aborted);
          await up(4331);
          pipeline(await get(4331, '/stream'), new Writable({ write: (c, e, cb) => cb() }), (e) => console.log('pipeline: ' + (e ? e.code + ' ' + e.message : 'ok')));
        })();`,
    },
    '/app/main.js',
    [],
    undefined,
    { until: ({ stdout }) => /pipeline: /.test(stdout) },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stdout, /for await: partial, ECONNRESET aborted, aborted close, aborted=true/, out.stdout + out.stderr);
  assert.match(out.stdout, /pipeline: ECONNRESET aborted/, out.stdout + out.stderr);
});

test('child_process: a server closed in the tick it listens is never announced', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn(process.execPath, ['server.js'], { stdio: 'inherit' });`,
      'server.js': `
        const http = require('http');
        http.createServer().listen(4340).close();
        http.createServer((req, res) => res.end('the other server')).listen(4341);`,
    },
    '/app/main.js',
    [{ url: '/' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.listening, [4341]);
  assert.deepEqual(out.responses[0], { status: 200, body: 'the other server', chunks: 1 });
});

test('child_process: a request that reaches a child just after its server closed is refused (ECONNREFUSED)', async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').spawn('node server.js & node web.js', { shell: true, stdio: 'inherit' });`,
      // A request to 4351 closes the server on 4350; the child stays up.
      'server.js': `
        const http = require('http');
        const target = http.createServer((req, res) => res.end('target')).listen(4350);
        http.createServer((req, res) => { target.close(); res.end('closed'); }).listen(4351);
        setInterval(() => {}, 1000);`,
      'web.js': `
        const http = require('http');
        const ask = (port) => new Promise((resolve) => {
          http.get('http://localhost:' + port + '/', (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve(body));
          }).on('error', (e) => resolve(e.code));
        });
        (async () => {
          for (let i = 0; i < 200 && (await ask(4350)) !== 'target'; i++) await new Promise((r) => setTimeout(r, 50));
          // Both go to the child before it can tell its parent that 4350 closed: the second finds no server.
          console.log('answers: ' + (await Promise.all([ask(4351), ask(4350)])).join(' '));
        })();`,
    },
    '/app/main.js',
    [],
    undefined,
    { until: ({ stdout }) => /answers: \S+ \S+/.test(stdout) },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.match(out.stdout, /answers: closed ECONNREFUSED/, out.stdout + out.stderr);
});

test('worker_threads: a blocked thread takes replies with receiveMessageOnPort (a synchronous call to the main thread)', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Worker, MessageChannel } = require('worker_threads');
        const { port1, port2 } = new MessageChannel();
        const signal = new Int32Array(new SharedArrayBuffer(4));
        port1.on('message', (url) => {
          // Answered asynchronously, as Angular resolves a Sass import on its main thread.
          setTimeout(() => {
            port1.postMessage(url.startsWith('@') ? '/app/node_modules/' + url + '/_index.scss' : null);
            Atomics.store(signal, 0, 1);
            Atomics.notify(signal, 0);
          }, 10);
        });
        const w = new Worker(__dirname + '/thread.js', { workerData: { port: port2, signal }, transferList: [port2] });
        w.on('message', (m) => { console.log(JSON.stringify(m)); process.exit(0); });`,
      'thread.js': `
        const { workerData, parentPort, receiveMessageOnPort } = require('worker_threads');
        const { port, signal } = workerData;
        const ask = (url) => {
          Atomics.store(signal, 0, 0);
          port.postMessage(url);
          Atomics.wait(signal, 0, 0);
          return receiveMessageOnPort(port)?.message;
        };
        parentPort.postMessage([ask('@angular/material'), ask('./local'), receiveMessageOnPort(port)]);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), JSON.stringify(['/app/node_modules/@angular/material/_index.scss', null, null]), out.stderr);
});

test('child_process: a shell script ends with its foreground command, not with a background one that ends first', async () => {
  const out = await h.run(
    {
      'main.js': `
        const c = require('child_process').spawn('node seed.js & node server.js', { shell: true, stdio: 'inherit' });
        c.on('exit', (code) => console.log('script exited', code));`,
      'seed.js': `console.log('seeded');\nrequire('fs').writeFileSync('/app/seeded', '');`,
      // Ends after the background command (however long that takes to start), and 300 ms after it has
      // written its file, so that the background command has ended by then (a shell that ends with it
      // prints "script exited 0" first), with a code of its own. A slow machine can only hide the bug.
      'server.js': `const end = setInterval(() => require('fs').existsSync('/app/seeded') && (clearInterval(end), setTimeout(() => (console.log('server done'), process.exit(3)), 300)), 20);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['seeded', 'server done', 'script exited 3']);
});

test('worker_threads: receiveMessageOnPort keeps working after more traffic than its mailbox holds', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Worker, MessageChannel } = require('worker_threads');
        const { port1, port2 } = new MessageChannel();
        const signal = new Int32Array(new SharedArrayBuffer(4));
        const big = 'x'.repeat(40 * 1024);
        port1.on('message', (n) => setTimeout(() => {
          port1.postMessage({ n, big });
          Atomics.store(signal, 0, 1);
          Atomics.notify(signal, 0);
        }, 1));
        const w = new Worker(__dirname + '/thread.js', { workerData: { port: port2, signal }, transferList: [port2] });
        w.on('message', (m) => { console.log(m); process.exit(0); });`,
      'thread.js': `
        const { workerData, parentPort, receiveMessageOnPort } = require('worker_threads');
        const { port, signal } = workerData;
        let ok = 0;
        for (let n = 0; n < 40; n++) {
          Atomics.store(signal, 0, 0);
          port.postMessage(n);
          Atomics.wait(signal, 0, 0);
          const reply = receiveMessageOnPort(port)?.message;
          if (reply && reply.n === n && reply.big.length === 40 * 1024) ok++;
        }
        parentPort.postMessage('replies ' + ok);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), 'replies 40', out.stderr);
});

test('zlib: gzip, deflate and raw deflate streams (native) interoperate with the synchronous functions', async () => {
  const out = await h.run(
    {
      'main.js': `
        const zlib = require('zlib');
        const { pipeline, Readable, Writable } = require('stream');
        const data = Buffer.from('sandburg '.repeat(2 * 1024 * 1024));
        const through = (stream, input) => new Promise((resolve, reject) => {
          const chunks = [];
          pipeline(Readable.from([input.subarray(0, 1000), input.subarray(1000)]), stream, new Writable({ write(c, e, cb) { chunks.push(c); cb(); } }), (err) => (err ? reject(err) : resolve(Buffer.concat(chunks))));
        });
        (async () => {
          const t = performance.now();
          const gz = await through(zlib.createGzip(), data);
          const ms = performance.now() - t;
          const results = [
            zlib.gunzipSync(gz).equals(data),
            (await through(zlib.createGunzip(), zlib.gzipSync(data))).equals(data),
            zlib.inflateSync(await through(zlib.createDeflate(), data)).equals(data),
            zlib.inflateRawSync(await through(zlib.createDeflateRaw(), data)).equals(data),
            await new Promise((r) => zlib.gunzip(gz, (e, b) => r(!e && b.equals(data)))),
            await through(zlib.createGunzip(), Buffer.from('not gzip at all')).then(() => 'no error', (e) => e.code),
          ];
          console.log(JSON.stringify(results), gz.length < data.length / 100, ms < 2000);
        })();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), `${JSON.stringify([true, true, true, true, true, 'Z_DATA_ERROR'])} true true`, out.stderr);
});

test('zlib: a flushed compressing stream emits what was written so far (compression middleware)', async () => {
  const out = await h.run(
    {
      'main.js': `
        const zlib = require('zlib');
        const results = [];
        const check = (make, inflate) => new Promise((resolve) => {
          const z = make();
          const chunks = [];
          z.on('data', (c) => chunks.push(c));
          z.write('event: tick\\ndata: 1\\n\\n');
          z.flush(() => {
            const sofar = inflate(Buffer.concat(chunks)).toString();
            z.end();
            resolve(sofar);
          });
        });
        (async () => {
          const opts = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
          results.push(await check(() => zlib.createDeflateRaw(), (b) => zlib.inflateRawSync(b, opts)));
          // After gzip's 10-byte header, raw deflate.
          results.push(await check(() => zlib.createGzip(), (b) => zlib.inflateRawSync(b.subarray(10), opts)));
          console.log(JSON.stringify(results));
        })();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout.trim(), JSON.stringify(['event: tick\ndata: 1\n\n', 'event: tick\ndata: 1\n\n']), out.stderr);
});

test('Buffer: UTF-8 conversions of long strings (native) match Node', async () => {
  const out = await h.run(
    {
      'main.js': `
        const s = 'héllo wörld 😀 '.repeat(20);
        const b = Buffer.from(s);
        const w = Buffer.alloc(10); const written = w.write('😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀');
        const at = Buffer.alloc(300, 0x2e); const n = at.write(s, 5, 20, 'utf8');
        const bad = Buffer.concat([Buffer.from('x'.repeat(80)), Buffer.from([0xff, 0xfe, 0xc3])]);
        console.log(JSON.stringify([
          b.length, Buffer.byteLength(s), b.toString() === s, b.toString('utf8', 1, 3), b.toString(undefined, 0, 1000).length,
          written, w.subarray(0, written).toString(), n, at.subarray(0, 26).toString(),
          bad.toString().endsWith('\\ufffd\\ufffd\\ufffd'), Buffer.from('\\ufeff' + 'a'.repeat(70)).toString().charCodeAt(0),
        ]));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // The values real Node 22 gives.
  assert.deepEqual(JSON.parse(out.stdout), [380, 380, true, 'é', 300, 8, '😀😀', 20, '.....héllo wörld 😀 h.', true, 0xfeff]);
});

test('Buffer: UTF-8 of strings over 32 KB (encodeInto) matches Node', async () => {
  // ASCII; text whose UTF-8 is longer than its length and an eighth (CJK); a surrogate pair where the
  // first pass stops; lone surrogates; non-ASCII only at the end.
  const strings = [
    'a'.repeat(40_000),
    '变量 = 函数(参数);\n'.repeat(4000),
    'x'.repeat(36_863) + '😀'.repeat(3000),
    'y'.repeat(40_000) + '\ud800' + 'z' + '\udc00',
    'q'.repeat(50_000) + 'é',
  ];
  const digest = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
  const program = `
    const { createHash } = require('crypto');
    const strings = ${JSON.stringify(strings)};
    console.log(JSON.stringify(strings.map((s) => { const b = Buffer.from(s); return [b.length, Buffer.byteLength(s), createHash('sha256').update(b).digest('hex'), b.toString() === s.toWellFormed()]; })));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null, r.fatal ?? r.stderr);
  assert.deepEqual(
    JSON.parse(r.stdout),
    strings.map((s) => [Buffer.from(s).length, Buffer.byteLength(s), digest(Buffer.from(s)), true]),
  );
});

test('Buffer: base64 and base64url of long buffers (native) match Node', async () => {
  const bytes = Buffer.from(Array.from({ length: 1001 }, (_, i) => (i * 37) & 255));
  const out = await h.run(
    {
      'main.js': `
        const b = Buffer.from(Array.from({ length: 1001 }, (_, i) => (i * 37) & 255));
        console.log(JSON.stringify([b.toString('base64'), b.toString('base64url'), b.toString('BASE64', 3, 700), b.toString('base64', 900, 2000), b.toString('base64', 500, 10)]));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('base64', 3, 700), bytes.toString('base64', 900, 2000), '']);
});

test('fs: streamed and positional writes grow a file in place, as in Node', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const fd = fs.openSync('/tmp/f.bin', 'w');
        fs.writeSync(fd, 'abcdef');
        fs.writeSync(fd, Buffer.from('XY'), 0, 2, 1); // an explicit position leaves the file position alone
        fs.writeSync(fd, 'gh');
        fs.closeSync(fd);
        const small = fs.readFileSync('/tmp/f.bin', 'utf8');
        const chunk = Buffer.alloc(64 * 1024, 7);
        const t = performance.now();
        const ws = fs.createWriteStream('/tmp/big.bin');
        for (let i = 0; i < 640; i++) ws.write(chunk);
        ws.end(() => {
          const big = fs.readFileSync('/tmp/big.bin');
          fs.appendFileSync('/tmp/big.bin', 'end');
          console.log(JSON.stringify([small, big.length, big.every((b) => b === 7), fs.statSync('/tmp/big.bin').size, performance.now() - t < 3000]));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), ['aXYdefgh', 640 * 64 * 1024, true, 640 * 64 * 1024 + 3, true]);
});

test('Buffer: UTF-8 lengths and UTF-16 writes of long strings, as in Node', async () => {
  const strings = ['a'.repeat(100), 'é'.repeat(70) + 'x', '€'.repeat(80), '😀'.repeat(40), 'x'.repeat(70) + '\ud800' + 'y', 'z'.repeat(70) + '\udc00\ud83d'];
  const program = `
    const strings = ${JSON.stringify(strings)};
    const out = strings.map((s) => {
      const b = Buffer.alloc(s.length * 2 + 3);
      return [Buffer.byteLength(s), Buffer.byteLength(s, 'utf8'), Buffer.from(s, 'utf16le').toString('hex'), b.write(s, 1, 'ucs2'), b.toString('hex'), Buffer.alloc(41).write(s, 'utf16le'), Buffer.alloc(200).write(s, 0, 33, 'utf-16le')];
    });
    console.log(JSON.stringify(out));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null);
  const expected = strings.map((s) => {
    const b = Buffer.alloc(s.length * 2 + 3);
    return [Buffer.byteLength(s), Buffer.byteLength(s, 'utf8'), Buffer.from(s, 'utf16le').toString('hex'), b.write(s, 1, 'ucs2'), b.toString('hex'), Buffer.alloc(41).write(s, 'utf16le'), Buffer.alloc(200).write(s, 0, 33, 'utf-16le')];
  });
  assert.deepEqual(JSON.parse(r.stdout), expected);
});

test('crypto: SHA hashes of chunked input, as in Node', async () => {
  const program = `
    const crypto = require('crypto');
    const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 256));
    const out = [];
    for (const alg of ['sha1', 'sha256', 'sha512', 'md5']) {
      for (const sizes of [[0], [1], [63], [64], [65], [1000], [3, 61, 64, 1, 200, 671], [500, 500]]) {
        const h = crypto.createHash(alg);
        let at = 0;
        for (const n of sizes) { h.update(data.subarray(at, at + n)); at += n; }
        out.push(h.digest('hex'));
      }
      out.push(crypto.createHash(alg).update('é'.repeat(100)).update('x', 'utf8').update('ff00', 'hex').digest('base64'));
      out.push(crypto.createHash(alg).update(new Uint16Array([1, 2, 3])).digest('hex'));
    }
    console.log(JSON.stringify(out));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null);
  const { createHash } = await import('node:crypto');
  const data = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 7) % 256));
  const expected: string[] = [];
  for (const alg of ['sha1', 'sha256', 'sha512', 'md5']) {
    for (const sizes of [[0], [1], [63], [64], [65], [1000], [3, 61, 64, 1, 200, 671], [500, 500]]) {
      const hash = createHash(alg);
      let at = 0;
      for (const n of sizes) {
        hash.update(data.subarray(at, at + n));
        at += n;
      }
      expected.push(hash.digest('hex'));
    }
    expected.push(createHash(alg).update('é'.repeat(100)).update('x', 'utf8').update('ff00', 'hex').digest('base64'));
    expected.push(createHash(alg).update(new Uint16Array([1, 2, 3])).digest('hex'));
  }
  assert.deepEqual(JSON.parse(r.stdout), expected);
});

test('crypto: the runtime’s own hashes and HMACs give what Node gives', async () => {
  // Each algorithm and alias, around block and padding boundaries, chunked, copied, as a stream, as
  // HMACs with short and long keys, in each output encoding; the errors and names Node gives.
  const scenario = `
    const algs = ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'SHA256', 'RSA-SHA1', 'sha-512'];
    const data = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 31 + (i >> 8)) & 255));
    const out = [];
    for (const alg of algs) {
      for (const n of [0, 1, 55, 56, 63, 64, 111, 112, 119, 127, 128, 129, 1000, 3000]) out.push(crypto.createHash(alg).update(data.subarray(0, n)).digest('hex'));
      const h = crypto.createHash(alg).update(data.subarray(0, 100));
      const c = h.copy();
      out.push(h.update('tail').digest('base64'), c.digest('base64url'));
      for (const key of ['', 'k', 'x'.repeat(64), 'y'.repeat(129), Buffer.from([1, 2, 3]), new Uint8Array([4, 5, 6]).buffer, new DataView(new Uint8Array([7, 8]).buffer)]) out.push(crypto.createHmac(alg, key).update(data.subarray(0, 200)).update('é', 'utf8').digest('hex'));
      out.push(crypto.createHash(alg).update('😀 '.repeat(50)).digest('latin1'), crypto.createHash(alg).update('616263', 'hex').digest('nope').length);
      out.push(crypto.hash ? crypto.hash(alg, 'abc') : null);
    }
    const errors = [];
    const h = crypto.createHash('sha1'); h.digest();
    for (const f of [() => h.digest(), () => h.update('a'), () => h.copy(), () => crypto.createHash('sha1').update(5), () => crypto.createHash('nope')]) {
      try { f(); errors.push(null); } catch (e) { errors.push([e.code ?? null, e.message]); }
    }
    const m = crypto.createHmac('sha256', 'k'); m.update('x');
    errors.push(m.digest('hex').length, JSON.stringify(m.digest('hex')));
    try { m.update('y'); } catch (e) { errors.push(e.code); }
    out.push(errors);`;
  const r = await h.run(
    {
      'main.js': `
        const crypto = require('crypto');
        ${scenario}
        const stream = crypto.createHash('sha256');
        stream.setEncoding('hex');
        let piped = '';
        stream.on('data', (d) => (piped += d));
        stream.on('end', () => console.log(JSON.stringify([out, piped])));
        require('stream').Readable.from([Buffer.from('ab'), Buffer.from('c')]).pipe(stream);`,
    },
    '/app/main.js',
  );
  assert.equal(r.fatal, null, r.fatal ?? r.stderr);
  const crypto = await import('node:crypto');
  const out: unknown[] = [];
  new Function('crypto', 'Buffer', 'out', scenario.replace('const out = [];', ''))(crypto, Buffer, out);
  assert.deepEqual(JSON.parse(r.stdout), [out, crypto.createHash('sha256').update('abc').digest('hex')]);
});

test('crypto: a 16 MB input hashes as in Node', async () => {
  const r = await h.run(
    {
      'main.js': `
        const crypto = require('crypto');
        const big = Buffer.alloc(16 << 20, 7);
        console.log(JSON.stringify(['sha1', 'sha256', 'md5'].map((a) => crypto.createHash(a).update(big).digest('hex'))));`,
    },
    '/app/main.js',
  );
  assert.equal(r.fatal, null, r.fatal ?? r.stderr);
  const big = Buffer.alloc(16 << 20, 7);
  assert.deepEqual(JSON.parse(r.stdout), ['sha1', 'sha256', 'md5'].map((a) => createHash(a).update(big).digest('hex')));
});

test('zlib: its library loads when a member it has is first used, not as zlib is required', async () => {
  const r = await h.run(
    {
      'main.js': `
        const loaded = () => Object.keys(globalThis[Symbol.for('sandburg.libs')] ?? {}).includes('zlib');
        const zlib = require('zlib');
        const { createGzip, constants, Z_SYNC_FLUSH } = zlib;
        const keys = Object.keys(zlib);
        const steps = [loaded(), typeof createGzip, constants.Z_SYNC_FLUSH, Z_SYNC_FLUSH, keys.includes('gzipSync') && keys.includes('Z_BEST_SPEED')];
        zlib.gzip('abc', (e, gz) => {
          steps.push(!e && gz[0] === 0x1f, loaded());
          const sync = zlib.gunzipSync(gz).toString();
          steps.push(sync, loaded(), typeof zlib.Gzip, Object.getOwnPropertyDescriptor(zlib, 'gunzipSync').value === zlib.gunzipSync);
          zlib.inflateSync = () => 'mine';
          steps.push(zlib.inflateSync());
          console.log(JSON.stringify(steps));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(r.fatal, null, r.fatal ?? r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [false, 'function', 2, 2, true, true, false, 'abc', true, 'function', true, 'mine']);
});

test('crypto, zlib and wasi load as their own scripts, with the runtime’s Buffer and streams', async () => {
  const runtime = await bundleNodeRuntime();
  assert.ok(!/node_modules\/(@noble\/curves|browserify-cipher|public-encrypt|browserify-zlib|@napi-rs\/wasm-runtime)\//.test(runtime), 'the runtime script leaves them out');
  const out = await h.run(
    {
      'main.js': `
        const libs = globalThis[Symbol.for('sandburg.libs')];
        const before = Object.keys(libs ?? {});
        const crypto = require('node:crypto'); const stream = require('stream'); const { WASI } = require('node:wasi'); const zlib = require('zlib');
        const hash = crypto.createHash('sha1');
        const digest = hash.update('abc').digest();
        const hmac = crypto.createHmac('sha256', 'k').update('m').digest('base64url');
        const bytes = crypto.randomBytes(8);
        // Hashes, HMACs and random bytes are the runtime's own: node:crypto's library loads with its other members.
        const hashed = Object.keys(globalThis[Symbol.for('sandburg.libs')] ?? {}).includes('crypto');
        const pbkdf2 = crypto.pbkdf2Sync('p', 's', 1, 8, 'sha256').toString('hex');
        const wasi = new WASI({ version: 'preview1' });
        const gz = Buffer.isBuffer(zlib.gzipSync('z')) && zlib.gunzipSync(zlib.gzipSync('z')).toString();
        console.log(JSON.stringify({
          before, hashed, pbkdf2, after: Object.keys(globalThis[Symbol.for('sandburg.libs')]).sort(),
          isBuffer: Buffer.isBuffer(digest) && Buffer.isBuffer(bytes), hex: digest.toString('hex'), hmac,
          stream: crypto.createHash('md5') instanceof stream.Transform, wasi: typeof wasi.wasiImport.fd_write,
          same: require('crypto') === crypto, gz,
        }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.deepEqual(JSON.parse(out.stdout.split('\n')[0]), {
    before: [], hashed: false, pbkdf2: '372cc9815244c4a2', after: ['crypto', 'wasi', 'zlib'], isBuffer: true, hex: 'a9993e364706816aba3e25717850c26c9cd0d89d',
    hmac: 'tgCQ4wUil661oICInOL8S8qVfnVvrrTffTGADKHncew', stream: true, wasi: 'function', same: true, gz: 'z',
  });
});

test('stream: Readable.fromWeb of a stream that errors ends in an error event, without an unhandled rejection', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Readable } = require('stream');
        process.on('unhandledRejection', (e) => console.log('unhandled', e && e.message));
        const web = new ReadableStream({ pull(c) { c.error(new Error('broken')); } });
        Readable.fromWeb(web).on('error', (e) => console.log('error', e.message)).resume();
        setTimeout(() => console.log('done'), 50);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? '');
  assert.equal(out.stdout, 'error broken\ndone\n');
});

// node:crypto's library's public-key parts share one copy of bn.js and readable-stream 2 in the
// library's script (bundle-dedupe.ts): their results are Node's.
test('crypto: ripemd160, ECDH, Diffie-Hellman, RSA sign and encrypt, as in Node', async () => {
  const nodeCrypto = await import('node:crypto');
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const ecA = '1'.repeat(64);
  const ecB = '2'.repeat(64);
  const dh = nodeCrypto.getDiffieHellman('modp2');
  const [prime, generator] = [dh.getPrime('hex'), dh.getGenerator('hex')];
  const program = `
    const crypto = require('crypto');
    const a = crypto.createECDH('secp256k1'); a.setPrivateKey(${JSON.stringify(ecA)}, 'hex');
    const b = crypto.createECDH('secp256k1'); b.setPrivateKey(${JSON.stringify(ecB)}, 'hex');
    const d1 = crypto.createDiffieHellman(${JSON.stringify(prime)}, 'hex', ${JSON.stringify(generator)}, 'hex'); d1.setPrivateKey('05', 'hex'); d1.generateKeys();
    const d2 = crypto.createDiffieHellman(${JSON.stringify(prime)}, 'hex', ${JSON.stringify(generator)}, 'hex'); d2.setPrivateKey('07', 'hex'); d2.generateKeys();
    const publicKey = ${JSON.stringify(publicKey)}, privateKey = ${JSON.stringify(privateKey)};
    const signature = crypto.createSign('RSA-SHA256').update('signed').sign(privateKey, 'hex');
    console.log(JSON.stringify({
      ripemd160: crypto.createHash('ripemd160').update('abc').digest('hex'),
      ecdh: a.computeSecret(b.getPublicKey()).toString('hex'), ecdhPublic: a.getPublicKey('hex'),
      dh: d1.computeSecret(d2.getPublicKey()).toString('hex'), dhAgree: d1.computeSecret(d2.getPublicKey()).equals(d2.computeSecret(d1.getPublicKey())),
      signature, verified: crypto.createVerify('RSA-SHA256').update('signed').verify(publicKey, signature, 'hex'),
      encrypted: crypto.publicEncrypt(publicKey, Buffer.from('secret')).toString('base64'),
    }));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null, r.fatal ?? '');
  const got = JSON.parse(r.stdout) as Record<string, unknown>;
  const ea = nodeCrypto.createECDH('secp256k1');
  ea.setPrivateKey(ecA, 'hex');
  const eb = nodeCrypto.createECDH('secp256k1');
  eb.setPrivateKey(ecB, 'hex');
  const n1 = nodeCrypto.createDiffieHellman(prime, 'hex', generator, 'hex');
  n1.setPrivateKey(Buffer.from('05', 'hex'));
  n1.generateKeys();
  const n2 = nodeCrypto.createDiffieHellman(prime, 'hex', generator, 'hex');
  n2.setPrivateKey(Buffer.from('07', 'hex'));
  n2.generateKeys();
  assert.deepEqual(
    { ...got, encrypted: nodeCrypto.privateDecrypt(privateKey, Buffer.from(got.encrypted as string, 'base64')).toString() },
    {
      ripemd160: nodeCrypto.createHash('ripemd160').update('abc').digest('hex'),
      ecdh: ea.computeSecret(eb.getPublicKey()).toString('hex'),
      ecdhPublic: ea.getPublicKey('hex'),
      dh: n1.computeSecret(n2.getPublicKey()).toString('hex'),
      dhAgree: true,
      signature: nodeCrypto.createSign('RSA-SHA256').update('signed').sign(privateKey, 'hex'),
      verified: true,
      encrypted: 'secret',
    },
  );
});

// ECDSA and ECDH are @noble/curves' (builtins/curves.ts). They were elliptic's, whose RFC 6979 nonce
// was not RFC 6979's when it had a leading zero byte (GHSA-848j-6mx2-7j84): on P-521, about one
// signature in 250 (valid, but signed with another nonce than the same message's elsewhere, which
// can give the key away). Every signature here is RFC 6979's, its HMAC on the digest's hash whatever the
// curve's (as RFC 6979's own P-521 vectors below), and Node verifies it; Node's nonces are random.
test('crypto: ECDSA signatures are RFC 6979\'s on any digest and Node verifies each; ECDH on each curve, its formats and errors, and Ed25519\'s equation without the cofactor, as in Node', { timeout: 120_000 }, async () => {
  const nodeCrypto = await import('node:crypto');
  const { p256, p384, p521 } = await import('@noble/curves/nist.js');
  const { secp256k1 } = await import('@noble/curves/secp256k1.js');
  const { ecdsa } = await import('@noble/curves/abstract/weierstrass.js');
  const { sha256, sha512 } = await import('@noble/hashes/sha2.js');
  // RFC 6979 on each curve with each digest's hash (noble's own p256 … p521 take the curve's).
  const reference = Object.fromEntries(Object.entries({ prime256v1: p256, secp256k1, secp384r1: p384, secp521r1: p521 }).map(([c, curve]) => [c, { sha256: ecdsa(curve.Point, sha256), sha512: ecdsa(curve.Point, sha512) }]));
  const signing = (['prime256v1', 'secp256k1', 'secp384r1', 'secp521r1'] as const).map((namedCurve) => {
    const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    return { namedCurve, publicKey, privateKey, count: namedCurve === 'secp521r1' ? 1000 : 300 };
  });
  // RFC 6979's own vectors (A.2.7: P-521, "sample", SHA-1 to SHA-512), independent of noble: the key, as a JWK, and each r || s.
  const rfcBytes = (h: string) => Buffer.from(h.padStart(132, '0'), 'hex');
  const rfcJwk = {
    kty: 'EC', crv: 'P-521',
    d: rfcBytes('0fad06daa62ba3b25d2fb40133da757205de67f5bb0018fee8c86e1b68c7e75caa896eb32f1f47c70855836a6d16fcc1466f6d8fbec67db89ec0c08b0e996b83538').toString('base64url'),
    x: rfcBytes('1894550d0785932e00eaa23b694f213f8c3121f86dc97a04e5a7167db4e5bcd371123d46e45db6b5d5370a7f20fb633155d38ffa16d2bd761dcac474b9a2f5023a4').toString('base64url'),
    y: rfcBytes('0493101c962cd4d2fddf782285e64584139c2f91b47f87ff82354d6630f746a28a0db25741b5b34a828008b22acc23f924faafbd4d33f81ea66956dfeaa2bfdfcf5').toString('base64url'),
  };
  const rfcSignatures = {
    sha1: Buffer.concat([rfcBytes('0343b6ec45728975ea5cba6659bbb6062a5ff89eea58be3c80b619f322c87910fe092f7d45bb0f8eee01ed3f20babec079d202ae677b243ab40b5431d497c55d75d'), rfcBytes('0e7b0e675a9b24413d448b8cc119d2bf7b2d2df032741c096634d6d65d0dbe3d5694625fb9e8104d3b842c1b0e2d0b98bea19341e8676aef66ae4eba3d5475d5d16')]).toString('hex'),
    sha224: Buffer.concat([rfcBytes('1776331cfcdf927d666e032e00cf776187bc9fdd8e69d0dabb4109ffe1b5e2a30715f4cc923a4a5e94d2503e9acfed92857b7f31d7152e0f8c00c15ff3d87e2ed2e'), rfcBytes('050cb5265417fe2320bbb5a122b8e1a32bd699089851128e360e620a30c7e17ba41a666af126ce100e5799b153b60528d5300d08489ca9178fb610a2006c254b41f')]).toString('hex'),
    sha256: Buffer.concat([rfcBytes('1511bb4d675114fe266fc4372b87682baecc01d3cc62cf2303c92b3526012659d16876e25c7c1e57648f23b73564d67f61c6f14d527d54972810421e7d87589e1a7'), rfcBytes('04a171143a83163d6df460aaf61522695f207a58b95c0644d87e52aa1a347916e4f7a72930b1bc06dbe22ce3f58264afd23704cbb63b29b931f7de6c9d949a7ecfc')]).toString('hex'),
    sha384: Buffer.concat([rfcBytes('1ea842a0e17d2de4f92c15315c63ddf72685c18195c2bb95e572b9c5136ca4b4b576ad712a52be9730627d16054ba40cc0b8d3ff035b12ae75168397f5d50c67451'), rfcBytes('1f21a3cee066e1961025fb048bd5fe2b7924d0cd797babe0a83b66f1e35eeaf5fde143fa85dc394a7dee766523393784484bdf3e00114a1c857cde1aa203db65d61')]).toString('hex'),
    sha512: Buffer.concat([rfcBytes('0c328fafcbd79dd77850370c46325d987cb525569fb63c5d3bc53950e6d4c5f174e25a1ee9017b5d450606add152b534931d7d4e8455cc91f9b15bf05ec36e377fa'), rfcBytes('0617cce7cf5064806c467f678d3b4080d6f1cc50af26ca209417308281b68af282623eaa63e5b5c0723d8b8c37ff0777b1a20f8ccb1dccc43997f1ee0e44da4a67a')]).toString('hex'),
  };
  // An Ed25519 signature whose R is off by the point of order 2 (A = B, R = B + T, S = 1 + k): it holds
  // with the cofactor cleared (noble's verify), not without it (OpenSSL's), so Node refuses it.
  const { ed25519 } = await import('@noble/curves/ed25519.js');
  const { Point } = ed25519;
  const le = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).reverse().toString('hex') || '0'}`);
  const edA = Point.BASE.toBytes();
  const edR = Point.BASE.add(Point.fromAffine({ x: 0n, y: Point.Fp.ORDER - 1n })).toBytes();
  const edS = (1n + (le(nodeCrypto.createHash('sha512').update(edR).update(edA).digest()) % Point.Fn.ORDER)) % Point.Fn.ORDER;
  const edSig = Buffer.concat([edR, Buffer.from(edS.toString(16).padStart(64, '0'), 'hex').reverse()]).toString('hex');
  const edJwk = { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(edA).toString('base64url') };
  const curves = ['prime192v1', 'secp224r1', 'prime256v1', 'secp256k1', 'secp384r1', 'secp521r1'];
  const peers = curves.map((c) => {
    const e = nodeCrypto.createECDH(c);
    e.generateKeys();
    return e;
  });
  const program = `
    const crypto = require('crypto');
    const signing = ${JSON.stringify(signing)};
    const signatures = signing.map(({ privateKey, count }) => Array.from({ length: count }, (_, i) => [
      crypto.sign('sha256', Buffer.from('message ' + i), privateKey).toString('base64'),
      crypto.sign('sha512', Buffer.from('message ' + i), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64'),
    ]));
    const verified = signing.map(({ publicKey, privateKey }) => crypto.verify('sha256', Buffer.from('m'), publicKey, crypto.sign('sha256', Buffer.from('m'), privateKey)));
    const ecdh = ${JSON.stringify(curves)}.map((c, i) => {
      const e = crypto.createECDH(c);
      e.setPrivateKey(Buffer.alloc(1, 7));
      const peer = Buffer.from(${JSON.stringify(peers.map((p) => p.getPublicKey('hex')))}[i], 'hex');
      return {
        secret: e.computeSecret(peer, null, 'hex'),
        fromCompressed: e.computeSecret(crypto.ECDH.convertKey(peer, c, null, null, 'compressed')).toString('hex'),
        fromHybrid: e.computeSecret(crypto.ECDH.convertKey(peer, c, null, 'hex', 'hybrid'), 'hex', 'hex'),
        public: e.getPublicKey('hex'), compressed: e.getPublicKey('hex', 'compressed'), hybrid: e.getPublicKey('hex', 'hybrid'), private: e.getPrivateKey('hex'),
      };
    });
    const error = (f) => { try { f(); return null; } catch (e) { return [e.code, e.message]; } };
    const e = crypto.createECDH('prime256v1');
    const errors = {
      curve: error(() => crypto.createECDH('nope')),
      noKeys: error(() => e.getPublicKey()),
      badPrivate: error(() => e.setPrivateKey(Buffer.alloc(32))),
      offCurve: error(() => e.generateKeys() && e.computeSecret(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]))),
      format: error(() => e.getPublicKey(null, 'odd')),
      notAPoint: error(() => e.setPublicKey(Buffer.from([4]))),
      convertNotAPoint: error(() => crypto.ECDH.convertKey(Buffer.from([4]), 'prime256v1')),
      inherited: error(() => crypto.createECDH('toString')),
      noPair: error(() => crypto.createECDH('prime256v1').computeSecret(Buffer.from([4]))),
    };
    // A public key that is not the private key's is refused until a private key is set again.
    const f = crypto.createECDH('prime256v1'); f.generateKeys();
    const g = crypto.createECDH('prime256v1'); g.generateKeys();
    f.setPublicKey(g.getPublicKey());
    errors.mismatched = error(() => f.computeSecret(g.getPublicKey()));
    f.setPrivateKey(f.getPrivateKey());
    const ecdhApi = {
      restored: f.computeSecret(g.getPublicKey()).equals(g.computeSecret(f.getPublicKey())),
      callable: crypto.ECDH('prime256v1') instanceof crypto.ECDH && crypto.createECDH('secp256k1') instanceof crypto.ECDH,
      subclass: (() => { class Session extends crypto.ECDH { marker() { return 'm'; } } const s = new Session('prime256v1'); return s instanceof Session && s.marker() + s.generateKeys().length; })(),
      copied: (() => { const k = g.getPublicKey(); k.fill(0); return g.getPublicKey()[0]; })(),
      noFormat: [g.getPublicKey('hex', ''), g.getPublicKey('hex', null)].every((k) => k === g.getPublicKey('hex')),
    };
    const ed25519Small = crypto.verify(null, Buffer.alloc(0), crypto.createPublicKey({ key: ${JSON.stringify(edJwk)}, format: 'jwk' }), Buffer.from(${JSON.stringify(edSig)}, 'hex'));
    const rfcKey = crypto.createPrivateKey({ key: ${JSON.stringify(rfcJwk)}, format: 'jwk' });
    const rfc6979 = Object.fromEntries(${JSON.stringify(Object.keys(rfcSignatures))}.map((h) => [h, [
      crypto.sign(h, Buffer.from('sample'), { key: rfcKey, dsaEncoding: 'ieee-p1363' }).toString('hex'),
      crypto.verify(h, Buffer.from('sample'), crypto.createPublicKey(rfcKey), crypto.sign(h, Buffer.from('sample'), rfcKey)),
    ]]));
    console.log(JSON.stringify({ signatures, verified, ecdh, errors, ecdhApi, ed25519Small, rfc6979 }));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null, r.fatal ?? '');
  const got = JSON.parse(r.stdout) as { signatures: [string, string][][]; verified: boolean[]; ecdh: Record<string, string>[]; errors: Record<string, unknown>; ecdhApi: unknown; ed25519Small: boolean; rfc6979: Record<string, [string, boolean]> };
  assert.deepEqual(got.rfc6979, Object.fromEntries(Object.entries(rfcSignatures).map(([h, sig]) => [h, [sig, true]])), "RFC 6979's A.2.7 signatures");
  assert.equal(nodeCrypto.verify(null, Buffer.alloc(0), nodeCrypto.createPublicKey({ key: edJwk, format: 'jwk' }), Buffer.from(edSig, 'hex')), false, 'Node refuses the signature');
  assert.equal(got.ed25519Small, false);
  assert.deepEqual(got.ecdhApi, { restored: true, callable: true, subclass: 'm65', copied: 4, noFormat: true });
  signing.forEach(({ namedCurve, publicKey, privateKey }, c) => {
    const d = Buffer.from(nodeCrypto.createPrivateKey(privateKey).export({ format: 'jwk' }).d!, 'base64url');
    const rfc6979 = (alg: 'sha256' | 'sha512', i: number, format: 'der' | 'compact') =>
      Buffer.from(reference[namedCurve][alg].sign(nodeCrypto.createHash(alg).update(`message ${i}`).digest(), d, { prehash: false, lowS: false, format })).toString('base64');
    const bad = got.signatures[c].flatMap(([der, p1363], i) => [
      ...(der === rfc6979('sha256', i, 'der') && nodeCrypto.verify('sha256', Buffer.from(`message ${i}`), publicKey, Buffer.from(der, 'base64')) ? [] : [`${i} (DER)`]),
      ...(p1363 === rfc6979('sha512', i, 'compact') && nodeCrypto.verify('sha512', Buffer.from(`message ${i}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(p1363, 'base64')) ? [] : [`${i} (P1363)`]),
    ]);
    assert.deepEqual(bad, [], `${namedCurve}: signatures that are not RFC 6979's, or Node does not verify`);
  });
  assert.deepEqual(got.verified, [true, true, true, true]);
  assert.deepEqual(got.ecdh, curves.map((c, i) => {
    const e = nodeCrypto.createECDH(c);
    e.setPrivateKey(Buffer.alloc(1, 7));
    const secret = e.computeSecret(peers[i].getPublicKey(), null, 'hex');
    return { secret, fromCompressed: secret, fromHybrid: secret, public: e.getPublicKey('hex'), compressed: e.getPublicKey('hex', 'compressed'), hybrid: e.getPublicKey('hex', 'hybrid'), private: e.getPrivateKey('hex') };
  }));
  assert.deepEqual(got.errors, {
    curve: ['ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name'],
    noKeys: ['ERR_CRYPTO_OPERATION_FAILED', 'Failed to get ECDH public key'],
    badPrivate: ['ERR_CRYPTO_INVALID_KEYTYPE', 'Private key is not valid for specified curve.'],
    offCurve: ['ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY', 'Public key is not valid for specified curve'],
    format: ['ERR_CRYPTO_ECDH_INVALID_FORMAT', 'Invalid ECDH format: odd'],
    notAPoint: ['ERR_CRYPTO_OPERATION_FAILED', 'Failed to convert Buffer to EC_POINT'],
    convertNotAPoint: ['ERR_CRYPTO_OPERATION_FAILED', 'Failed to convert Buffer to EC_POINT'],
    inherited: ['ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name'],
    noPair: ['ERR_CRYPTO_INVALID_KEYPAIR', 'Invalid key pair'],
    mismatched: ['ERR_CRYPTO_INVALID_KEYPAIR', 'Invalid key pair'],
  });
});

// url.parse(…, true) and url.format use node:querystring's rules, not qs's (url-querystring.cjs).
test('url: a parsed query and a formatted one, as in Node', async () => {
  const inputs = ['/p?a[b]=1&c=2&c=3&d', `/p?${Array.from({ length: 25 }, (_, i) => `k=${i}`).join('&')}`, '/p?x=%20y+z&e=&=f', 'http://u:p@h.test:81/a/b?q=1#h'];
  const formats = [{ pathname: '/p', query: { c: ['1', '2'], x: 'y z', 'a[b]': '1' } }, { protocol: 'https', host: 'h.test', query: {} }];
  const program = `
    const url = require('url');
    console.log(JSON.stringify({ parsed: ${JSON.stringify(inputs)}.map((s) => url.parse(s, true).query), formatted: ${JSON.stringify(formats)}.map((o) => url.format(o)) }));`;
  const r = await h.run({ 'main.js': program }, '/app/main.js');
  assert.equal(r.fatal, null, r.fatal ?? '');
  const nodeUrl = await import('node:url');
  assert.deepEqual(JSON.parse(r.stdout), {
    parsed: inputs.map((s) => ({ ...nodeUrl.parse(s, true).query })),
    formatted: formats.map((o) => nodeUrl.format(o)),
  });
});

test('require.main of a program given as text (node -e/-p, stdin, a worker\'s eval) is undefined, as in Node; a file\'s is its module', async () => {
  const out = await h.run({ 'main.js': `const cp = require('child_process');
const { once } = require('events');
const { Worker } = require('worker_threads');
const probe = 'JSON.stringify([require.main === module, typeof require.main, module.id])';
(async () => {
  const out = { file: [require.main === module, module.id] };
  out.e = JSON.parse(cp.execSync(\`node -e "console.log(\${probe})"\`, { encoding: 'utf8' }));
  out.p = JSON.parse(cp.execSync(\`node -p "\${probe}"\`, { encoding: 'utf8' }));
  out.stdin = JSON.parse(cp.execSync('node -', { input: \`console.log(\${probe})\`, encoding: 'utf8' }));
  const w = new Worker(\`require('worker_threads').parentPort.postMessage(\${probe})\`, { eval: true });
  [out.worker] = await once(w, 'message');
  out.worker = JSON.parse(out.worker);
  await w.terminate();
  console.log(JSON.stringify(out));
})();` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Expected: what Node 24 prints for main.js.
  assert.deepEqual(JSON.parse(out.stdout), {"file":[true,"."],"e":[false,"undefined","[eval]"],"p":[false,"undefined","[eval]"],"stdin":[false,"undefined","[stdin]"],"worker":[false,"undefined","[worker eval]"]});
});
