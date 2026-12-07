/**
 * Built-ins where the runtime differed from Node: timers past the longest delay, process.env's
 * strings, and smaller buffer, path, url and crypto functions. Each expected value is what Node
 * prints for the program.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

test('timers: a delay past 2^31 - 1 ms (Infinity too) is 1 ms, with a TimeoutOverflowWarning (one an interval), for setTimeout, setInterval and timers/promises; NaN and a negative delay warn once', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fired = [];
        const warnings = [];
        process.on('warning', (w) => warnings.push(w.name + ': ' + w.message));
        const done = () => {
          if (fired.length < 6) return;
          console.log(JSON.stringify({ fired: fired.sort(), warnings: warnings.sort() }));
        };
        setTimeout(() => (fired.push('big'), done()), 2 ** 31);
        setTimeout(() => (fired.push('infinity'), done()), Infinity);
        const iv = setInterval(() => (clearInterval(iv), fired.push('interval'), done()), 2 ** 40);
        setTimeout(() => (fired.push('nan'), done()), NaN);
        require('timers/promises').setTimeout(2 ** 31, 'promise').then((v) => (fired.push(v), done()));
        (async () => {
          let n = 0;
          for await (const v of require('timers/promises').setInterval(2 ** 32, 'promiseInterval')) if (++n === 3) break;
          fired.push('promiseInterval');
          done();
        })();
        // Once a process: these warn no more.
        setTimeout(() => {}, -5);
        setTimeout(() => {}, 'abc');
        setTimeout(() => {});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  const tail = '\nTimeout duration was set to 1.';
  assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').pop()!), {
    fired: ['big', 'infinity', 'interval', 'nan', 'promise', 'promiseInterval'],
    warnings: [
      `TimeoutNaNWarning: NaN is not a number.${tail}`,
      `TimeoutNegativeWarning: -5 is a negative number.${tail}`,
      `TimeoutOverflowWarning: 1099511627776 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: 2147483648 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: 2147483648 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: 4294967296 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: Infinity does not fit into a 32-bit signed integer.${tail}`,
    ],
  });
});

test('process.env keeps strings: what is set is made one, a property defined must be a plain data one; an object assigned is kept as it is; it clones, and child processes and threads get it', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { execFileSync } = require('child_process');
        const { Worker } = require('worker_threads');
        const code = (fn) => { try { return fn(); } catch (e) { return e.code || e.name; } };
        const o = {};
        process.env.N = 1;
        o.number = [process.env.N, typeof process.env.N];
        process.env.U = undefined;
        o.undefined = [process.env.U, 'U' in process.env];
        process.env.O = { a: 1 };
        o.object = process.env.O;
        process.env.B = true;
        o.bool = process.env.B;
        o.define = code(() => (Object.defineProperty(process.env, 'D', { value: 2, writable: true, enumerable: true, configurable: true }), process.env.D));
        o.defineBad = code(() => Object.defineProperty(process.env, 'D2', { value: 2 }));
        delete process.env.N;
        o.deleted = 'N' in process.env;
        o.child = execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.B + typeof process.env.D)'], { encoding: 'utf8' });
        o.childEnv = execFileSync(process.execPath, ['-e', 'process.stdout.write(typeof process.env.M + process.env.M)'], { encoding: 'utf8', env: { M: 7 } });
        o.childSets = execFileSync(process.execPath, ['-e', 'process.env.X = 5; process.stdout.write(typeof process.env.X)'], { encoding: 'utf8' });
        const cloned = structuredClone(process.env);
        o.clone = [cloned.B, typeof cloned.D, Object.getPrototypeOf(cloned) === Object.prototype];
        o.cloneNested = structuredClone({ list: [process.env] }).list[0].B;
        const env = process.env;
        const mine = { A: 'a' };
        process.env = mine;
        process.env.Y = 2;
        o.assigned = [process.env === mine, typeof process.env.Y];
        process.env = undefined;
        o.assignedUndefined = String(process.env);
        process.env = env;
        const w = new Worker('const { parentPort, workerData } = require("worker_threads"); parentPort.postMessage([workerData.e.B, process.env.B]); parentPort.postMessage(process.env);', { eval: true, workerData: { e: process.env } });
        const got = [];
        w.on('message', (m) => {
          got.push(m);
          if (got.length < 2) return;
          o.worker = [...got[0], got[1].B];
          w.postMessage(process.env);
          w.terminate().then(() => console.log(JSON.stringify(o)));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    number: ['1', 'string'],
    undefined: ['undefined', true],
    object: '[object Object]',
    bool: 'true',
    define: '2',
    defineBad: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY',
    deleted: false,
    child: 'truestring',
    childEnv: 'string7',
    childSets: 'string',
    clone: ['true', 'string', true],
    cloneNested: 'true',
    assigned: [true, 'number'],
    assignedUndefined: 'undefined',
    worker: ['true', 'true', 'true'],
  });
});

test('process.env clones as a plain object wherever a value is cloned or posted: in a cycle, an array property, a class instance, a Map; through a MessagePort, a BroadcastChannel and the IPC of a child process; other values as they were (getters read once, their errors kept)', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { Worker, MessageChannel, BroadcastChannel } = require('worker_threads');
        const { fork } = require('child_process');
        const code = (fn) => { try { return fn(); } catch (e) { return e.code ?? e.message; } };
        if (process.argv[2] === 'child') {
          process.on('message', (v) => (process.send(v.B), process.disconnect()));
        } else {
        process.env.B = 'true';
        const o = {};
        const x = { env: process.env };
        x.self = x;
        const cx = structuredClone(x);
        o.cycle = [cx.self === cx, cx.env.B];
        const a = [1];
        a.env = process.env;
        o.arrayProp = structuredClone(a).env.B;
        class Job { constructor() { this.env = process.env; } }
        const j = structuredClone(new Job());
        o.instance = [j.env.B, j instanceof Job];
        const [[mk, mv]] = structuredClone(new Map([[process.env, [process.env]]]));
        o.map = [mk.B, mv[0] === mk];
        let reads = 0;
        o.getterThrows = code(() => structuredClone({ get g() { throw new Error(String(++reads)); }, env: process.env }));
        let gets = 0;
        o.getterReads = [structuredClone({ get n() { return ++gets; } }).n, gets];
        o.uncloneable = (() => { try { structuredClone({ env: process.env, f() {} }); } catch (e) { return e.name; } })();
        const fs = require('fs');
        const evals = () => fs.readdirSync(__dirname + '/.sandburg').filter((f) => f.startsWith('eval-')).length;
        fs.mkdirSync(__dirname + '/.sandburg', { recursive: true });
        const before = evals();
        o.evalThrows = code(() => new Worker('1', { eval: true, workerData: { get g() { throw new Error('boom'); } } }));
        o.evalLeft = evals() - before;
        const { port1, port2 } = new MessageChannel();
        const bc = new BroadcastChannel('env');
        const bc2 = new BroadcastChannel('env');
        let n = 0;
        const w = new Worker('const { parentPort, workerData } = require("worker_threads"); parentPort.postMessage(workerData.n);', { eval: true, workerData: { get n() { return ++n; } } });
        const c = fork(__filename, ['child']);
        const seen = () => {
          if (!o.port || !o.broadcast || !o.ipc || !o.workerData) return;
          port1.close();
          bc.close();
          bc2.close();
          w.terminate().then(() => console.log(JSON.stringify(o)));
        };
        port2.on('message', (v) => ((o.port = v.e.B), seen()));
        port1.postMessage({ e: process.env });
        bc2.onmessage = (e) => ((o.broadcast = e.data.B), seen());
        bc.postMessage(process.env);
        c.on('message', (v) => ((o.ipc = v), seen()));
        c.send(process.env);
        w.on('message', (v) => ((o.workerData = [v, n]), seen()));
        }`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    cycle: [true, 'true'],
    arrayProp: 'true',
    instance: ['true', false],
    map: ['true', true],
    getterThrows: '1',
    getterReads: [1, 1],
    uncloneable: 'DataCloneError',
    evalThrows: 'boom',
    evalLeft: 0,
    port: 'true',
    broadcast: 'true',
    ipc: 'true',
    workerData: [1, 1],
  });
});

test('buffer.isUtf8 and transcode, an odd hex digit, path.matchesGlob, fileURLToPath of a host or an encoded slash, as Node has them; no crypto.generateKeyPair', async () => {
  const out = await h.run(
    {
      'main.js': `
        const buffer = require('buffer');
        const path = require('path');
        const url = require('url');
        const crypto = require('crypto');
        const code = (fn) => { try { return fn(); } catch (e) { return e.code; } };
        const o = {};
        o.isUtf8 = [Buffer.from('héllo'), [0xff, 0xfe], [0xc3], [0xed, 0xa0, 0x80], [], [0xf4, 0x90, 0x80, 0x80], [0xc0, 0x80]].map((b) => buffer.isUtf8(Buffer.from(b)));
        const shared = new SharedArrayBuffer(3);
        new Uint8Array(shared).set([0x61, 0xc3, 0xa9]);
        o.isUtf8Kinds = [buffer.isUtf8(new Uint8Array(shared)), buffer.isUtf8(shared), buffer.isUtf8(new Uint8Array([0x61]).buffer), buffer.isUtf8(new Uint16Array([0x6161])), code(() => buffer.isUtf8('abc')), code(() => buffer.isUtf8(new DataView(new ArrayBuffer(1))))];
        const hex = (src, from, to) => code(() => buffer.transcode(Buffer.from(src), from, to).toString('hex'));
        o.transcode = [
          hex('héllo', 'utf8', 'latin1'),
          hex('héllo', 'utf8', 'ucs2'),
          hex([0x68, 0xe9], 'latin1', 'utf8'),
          hex('€', 'utf8', 'latin1'),
          hex('€', 'utf8', 'ascii'),
          hex('a', 'utf8', 'hex'),
          hex([0x61, 0xe9], 'ascii', 'utf8'),
          hex([0x61, 0xe9], 'ascii', 'latin1'),
          hex([0xe9], 'ascii', 'ucs2'),
          hex([0x00, 0xd8], 'ucs2', 'utf8'),
          hex([0x00, 0xd8], 'ucs2', 'latin1'),
          hex([0x61, 0x00, 0x62], 'ucs2', 'utf8'),
          hex([0x61, 0xff], 'utf8', 'latin1'),
          hex([0x61, 0xff], 'utf8', 'ucs2'),
          hex([0x61, 0xff], 'utf8', 'utf8'),
          hex('😀', 'utf8', 'latin1'),
          hex('a', 'UTF8', 'Latin1'),
          code(() => buffer.transcode('abc', 'utf8', 'latin1')),
          code(() => buffer.transcode(new Uint16Array([0x61]), 'utf8', 'latin1')),
          Buffer.isBuffer(buffer.transcode(new Uint8Array([0x61]), 'utf8', 'latin1')),
        ];
        // A byte order mark is kept where the target has it, and left out where it has not (as other unseen characters).
        o.transcodeBom = [[[0xef, 0xbb, 0xbf, 0x61], 'utf8'], [[0x61, 0xe2, 0x80, 0x8b, 0x62], 'utf8'], [[0xff, 0xfe, 0x61, 0], 'ucs2'], [[0x61, 0xc2, 0xad], 'utf8']].map(([b, from]) => ['utf8', 'ucs2', 'latin1', 'ascii'].map((to) => hex(b, from, to)));
        const b = Buffer.alloc(4);
        o.hex = [b.write('abc', 'hex'), b.toString('hex'), Buffer.from('abc', 'hex').length];
        o.glob = [['/a/b/c.js', '/a/**/*.js'], ['a/b.ts', '*.ts'], ['x.js', '*.{js,ts}'], ['.hidden', '*'], ['./a.js', './*.js'], ['a/./b', 'a/*/b'], ['a/', 'a/*'], ['a/', 'a/**'], ['a2', 'a{1..3}'], ['ab', '+(a|b)'], ['ab', '@(ab)'], ['abcabc', '*(abc)'], ['a{b', 'a{b'], ['a\\\\b', 'a\\\\b'], ['a/b', 'a\\\\b'], ['src/./index.js', 'src/*.js'], ['foo.js', '!(foo).js'], ['5', '[[:digit:]]'], ['a', '[z-a]'], ['x', '@([)]']].map(([p, g]) => path.matchesGlob(p, g));
        o.fileURL = [url.fileURLToPath('file://localhost/a%20b'), code(() => url.fileURLToPath('file:///a%2Fb')), code(() => url.fileURLToPath('file://example.com/a'))];
        // Node has them; the runtime has no key generator, and leaves them out: node-forge (selfsigned's HTTPS
        // certificates) then makes keys in JavaScript.
        o.keyGen = [typeof crypto.generateKeyPairSync, typeof crypto.generateKeyPair];
        console.log(JSON.stringify(o));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    isUtf8: [true, false, false, false, true, false, false],
    isUtf8Kinds: [true, true, true, true, 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_TYPE'],
    transcode: [
      '68e96c6c6f', '6800e9006c006c006f00', '68c3a9', '3f', '3f', 'U_ILLEGAL_ARGUMENT_ERROR', '61efbfbd', '613f', 'e900', 'U_INVALID_CHAR_FOUND', '3f', '61', '613f',
      'U_INVALID_CHAR_FOUND', '61efbfbd', '3f', '61', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_TYPE', true,
    ],
    transcodeBom: [
      ['efbbbf61', 'fffe6100', '61', '61'],
      ['61e2808b62', '61000b206200', '6162', '6162'],
      ['efbbbf61', 'fffe6100', '61', '61'],
      ['61c2ad', '6100ad00', '61ad', '61'],
    ],
    hex: [1, 'ab000000', 1],
    glob: [true, false, true, false, true, false, false, true, true, true, true, true, true, false, true, true, false, true, false, false],
    fileURL: ['/a b', 'ERR_INVALID_FILE_URL_PATH', 'ERR_INVALID_FILE_URL_HOST'],
    keyGen: ['undefined', 'undefined'],
  });
});

test('node-runtime core: Request/Response Content-Type, AsyncLocalStorage bind/disable, Buffer SAB/NaN, MessagePort, stream/util/url/crypto/zlib/events, loader, and child_process -p', async () => {
  const out = await h.run(
    {
      'node_modules/tied/package.json': JSON.stringify({
        name: 'tied',
        exports: { './*': './a.js', './*.js': './b.js' },
      }),
      'node_modules/tied/a.js': 'module.exports = "a";\n',
      'node_modules/tied/b.js': 'module.exports = "b";\n',
      'node_modules/slash/package.json': JSON.stringify({
        name: 'slash',
        exports: { '.': './root.js', './': './dir.js' },
      }),
      'node_modules/slash/root.js': 'module.exports = "root";\n',
      'node_modules/slash/dir.js': 'module.exports = "dir";\n',
      'hash#1%.mjs': 'export const u = import.meta.url;\n',
      'main.js': `
        const assert = require('assert');
        const fs = require('fs');
        const util = require('util');
        const url = require('url');
        const crypto = require('crypto');
        const zlib = require('zlib');
        const stream = require('stream');
        const EventEmitter = require('events');
        const { AsyncLocalStorage } = require('async_hooks');
        const { MessageChannel, receiveMessageOnPort } = require('worker_threads');
        const { execFileSync, spawn } = require('child_process');

        (async () => {
          // 1. Request/Response preserve auto-generated Content-Type
          const fd = new FormData();
          fd.append('a', '1');
          const req = new Request('http://example.com', { method: 'POST', body: fd });
          assert.ok(/^multipart\\/form-data; boundary=/.test(req.headers.get('content-type') || ''));
          const res = new Response('hello');
          assert.match(res.headers.get('content-type') || '', /^text\\/plain/);

          // 2. AsyncLocalStorage.bind outside store + disable()/run()
          const als = new AsyncLocalStorage();
          const boundOutside = AsyncLocalStorage.bind(() => als.getStore());
          assert.equal(als.run('outer', () => boundOutside()), undefined);
          als.run('first', () => {
            als.disable();
            assert.equal(als.getStore(), undefined);
          });
          assert.equal(als.run('second', () => als.getStore()), 'second');

          // 3. Buffer SharedArrayBuffer UTF-8 decode, NaN slice bounds, negative write offset
          const sab = new SharedArrayBuffer(128);
          const sabView = new Uint8Array(sab);
          sabView.set(Buffer.from('x'.repeat(80)));
          const sabBuf = Buffer.from(sab, 0, 80);
          assert.equal(sabBuf.toString('utf8'), 'x'.repeat(80));
          assert.equal(sabBuf.toString('utf8', NaN, NaN), '');
          assert.equal(sabBuf.toString('utf8', NaN), 'x'.repeat(80));
          assert.equal(sabBuf.toString('base64', 0, NaN), '');
          assert.throws(() => Buffer.alloc(100).write('a'.repeat(80), -1));
          assert.throws(() => Buffer.alloc(100).write('a'.repeat(80), 0, -1, 'utf16le'), { code: 'ERR_OUT_OF_RANGE' });

          // 4. MessagePort transfer GAP + hasRef + once after receiveMessageOnPort + normal/once dedupe + inherited options & abort replacement
          const { port1, port2 } = new MessageChannel();
          assert.equal(port1.hasRef(), false);
          port1.ref();
          assert.equal(port1.hasRef(), true);
          port1.unref();
          assert.equal(port1.hasRef(), false);
          const extra = new MessageChannel();
          port1.postMessage({ ok: 1 }, [extra.port1]);
          assert.equal(receiveMessageOnPort(port2), undefined);
          port2.start();
          const gotTransferred = await new Promise((r) => port2.addEventListener('message', (e) => r(e.ports.length), { once: true }));
          assert.equal(gotTransferred, 1);
          const p3 = new MessageChannel();
          p3.port1.postMessage('sync-read');
          p3.port1.postMessage('event-read');
          assert.deepEqual(receiveMessageOnPort(p3.port2), { message: 'sync-read' });
          p3.port2.start();
          const onceVal = await new Promise((r) => p3.port2.addEventListener('message', (e) => r(e.data), { once: true }));
          assert.equal(onceVal, 'event-read');
          const p4 = new MessageChannel();
          let dedupeHits = 0;
          const dupFn = () => { dedupeHits++; };
          p4.port2.addEventListener('message', dupFn);
          p4.port2.addEventListener('message', dupFn, { once: true });
          p4.port2.start();
          p4.port1.postMessage('ping');
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(dedupeHits, 1);
          // Replacing listener from an earlier abort handler on an inherited options object.
          const p5 = new MessageChannel();
          const ac5 = new AbortController();
          const got5 = [];
          const fn5 = (e) => got5.push(e.data);
          ac5.signal.addEventListener('abort', () => { p5.port2.addEventListener('message', fn5); });
          p5.port2.addEventListener('message', fn5, Object.create({ signal: ac5.signal }));
          ac5.abort();
          p5.port2.start();
          p5.port1.postMessage('after-abort');
          await new Promise((r) => setTimeout(r, 20));
          assert.deepEqual(got5, ['after-abort']);
          // Callable options with capture: true register and remove cleanly; closing a port releases its signal abort listener.
          const p6 = new MessageChannel();
          let fnOptHits = 0;
          const fnOptListener = () => { fnOptHits++; };
          const callableOpts = Object.assign(() => {}, { capture: true });
          p6.port2.addEventListener('message', fnOptListener, callableOpts);
          p6.port2.removeEventListener('message', fnOptListener, callableOpts);
          p6.port2.start();
          p6.port1.postMessage('removed');
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(fnOptHits, 0);
          const ac6 = new AbortController();
          let abortRemoved = 0;
          const origRemove = ac6.signal.removeEventListener.bind(ac6.signal);
          ac6.signal.removeEventListener = (...a) => {
            if (a[0] === 'abort') abortRemoved++;
            origRemove(...a);
            throw new Error('cleanup throw');
          };
          const dispatchHits = [];
          p6.port2.addEventListener('message', () => {
            dispatchHits.push('first');
            p6.port2.close();
          });
          p6.port2.addEventListener('message', (e) => { dispatchHits.push('second:' + e.data); }, { signal: ac6.signal });
          let closeFired = false;
          p6.port2.once('close', () => { closeFired = true; });
          p6.port1.postMessage('during-close');
          await new Promise((r) => setTimeout(r, 30));
          assert.deepEqual(dispatchHits, ['first', 'second:during-close']);
          assert.equal(abortRemoved, 1);
          assert.equal(closeFired, true);
          port1.close(); port2.close(); extra.port2.close(); p3.port1.close(); p3.port2.close(); p4.port1.close(); p4.port2.close(); p5.port1.close(); p5.port2.close(); p6.port1.close();

          // 5. util, url, crypto, zlib, events, stream
          await util.aborted(AbortSignal.abort());
          assert.equal(util.types.isAnyArrayBuffer(new SharedArrayBuffer(4)), true);
          assert.equal(url.domainToUnicode('xn--mnchen-3ya.de'), 'münchen.de');
          assert.equal(url.domainToASCII('bad host!'), '');
          assert.equal(url.domainToASCII('[::1]'), '[::1]');
          assert.equal(url.domainToASCII('%65xample.com'), 'example.com');
          assert.equal(url.domainToASCII('example.com:80'), '');
          assert.equal(new crypto.Hash('sha256').update('hi').digest('hex'), crypto.createHash('sha256').update('hi').digest('hex'));
          assert.equal(new crypto.Hmac('sha256', 'k').update('hi').digest('hex'), crypto.createHmac('sha256', 'k').update('hi').digest('hex'));
          assert.equal(zlib.crc32(new Uint16Array([0x6261])), zlib.crc32('ab'));

          const ee = new EventEmitter({ captureRejections: true });
          let errCount = 0;
          ee.on('error', () => { errCount++; });
          ee.emit('error', new Error('boom'));
          assert.equal(errCount, 1);
          // Explicit 'error' emit still routes async rejection to captureRejectionSymbol.
          const eeCap = new EventEmitter({ captureRejections: true });
          const captured = new Promise((r) => { eeCap[EventEmitter.captureRejectionSymbol] = (e) => r(e.message); });
          eeCap.on('error', async () => { throw new Error('async-err'); });
          eeCap.emit('error', new Error('trigger'));
          assert.equal(await captured, 'async-err');

          // Writable.toWeb abort on idle writable (including deferred _destroy error) does not emit an unhandled 'error'.
          const idleWritable = new stream.Writable({ write(_c, _e, cb) { cb(); } });
          await stream.Writable.toWeb(idleWritable).abort(new Error('cancel-idle'));
          assert.equal(idleWritable.destroyed, true);
          const deferredWritable = new stream.Writable({
            write(_c, _e, cb) { cb(); },
            destroy(err, cb) { setTimeout(() => cb(err), 10); },
          });
          await stream.Writable.toWeb(deferredWritable).abort(new Error('cancel-deferred'));
          assert.equal(deferredWritable.destroyed, true);

          // stream.Readable.fromWeb objectMode & zero-length chunk
          const objWeb = new ReadableStream({
            start(c) { c.enqueue({ a: 1 }); c.close(); },
          });
          const objNode = stream.Readable.fromWeb(objWeb, { objectMode: true });
          const objs = [];
          for await (const x of objNode) objs.push(x);
          assert.deepEqual(objs, [{ a: 1 }]);

          // stream.duplexPair destroy settles pending write
          const [d1, d2] = stream.duplexPair();
          const wrote = new Promise((r) => d1.write('hello', () => r('done')));
          d2.destroy();
          assert.equal(await wrote, 'done');

          // 6. loader exports tie-breaking, trailing slash, percent-encoded import.meta.url, pkgCache invalidation
          assert.equal(require('tied/foo.js'), 'b');
          assert.equal(require('slash/'), 'dir');
          const hashMod = await import('./hash#1%.mjs');
          assert.equal(url.fileURLToPath(hashMod.u), '/app/hash#1%.mjs');
          fs.mkdirSync('/app/dynpkg', { recursive: true });
          fs.writeFileSync('/app/dynpkg/package.json', JSON.stringify({ main: 'v1.js' }));
          fs.writeFileSync('/app/dynpkg/v1.js', 'module.exports = 1;\\n');
          fs.writeFileSync('/app/dynpkg/v2.js', 'module.exports = 2;\\n');
          assert.equal(require('/app/dynpkg'), 1);
          fs.writeFileSync('/app/dynpkg/package.json', JSON.stringify({ main: 'v2.js' }));
          assert.equal(require('/app/dynpkg'), 2);

          // 7. child_process: node -p multi-statement & already-aborted signal
          assert.equal(execFileSync(process.execPath, ['-p', 'const x = 1; x + 2'], { encoding: 'utf8' }).trim(), '3');
          const abortedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { signal: AbortSignal.abort() });
          const sig = await new Promise((r) => abortedChild.once('exit', (_c, s) => r(s)));
          assert.equal(sig, 'SIGTERM');

          console.log('ALL_OK');
        })().catch((e) => { console.error(e); process.exit(1); });
      `,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stderr, '');
  assert.equal(out.stdout.trim(), 'ALL_OK');
});
