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

test('timers: a delay past 2^31 - 1 ms (Infinity too) is 1 ms, with a TimeoutOverflowWarning, for setTimeout, setInterval and timers/promises', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fired = [];
        const warnings = [];
        process.on('warning', (w) => warnings.push(w.name + ': ' + w.message));
        const done = () => {
          if (fired.length < 5) return;
          console.log(JSON.stringify({ fired: fired.sort(), warnings: warnings.sort() }));
        };
        setTimeout(() => (fired.push('big'), done()), 2 ** 31);
        setTimeout(() => (fired.push('infinity'), done()), Infinity);
        const iv = setInterval(() => (clearInterval(iv), fired.push('interval'), done()), 2 ** 40);
        setTimeout(() => (fired.push('nan'), done()), NaN);
        require('timers/promises').setTimeout(2 ** 31, 'promise').then((v) => (fired.push(v), done()));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  const tail = '\nTimeout duration was set to 1.';
  assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').pop()!), {
    fired: ['big', 'infinity', 'interval', 'nan', 'promise'],
    warnings: [
      `TimeoutOverflowWarning: 1099511627776 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: 2147483648 does not fit into a 32-bit signed integer.${tail}`,
      `TimeoutOverflowWarning: 2147483648 does not fit into a 32-bit signed integer.${tail}`,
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
        const b = Buffer.alloc(4);
        o.hex = [b.write('abc', 'hex'), b.toString('hex'), Buffer.from('abc', 'hex').length];
        o.glob = [['/a/b/c.js', '/a/**/*.js'], ['a/b.ts', '*.ts'], ['x.js', '*.{js,ts}'], ['.hidden', '*'], ['./a.js', './*.js'], ['a/./b', 'a/*/b'], ['a/', 'a/*'], ['a/', 'a/**'], ['a2', 'a{1..3}'], ['ab', '+(a|b)'], ['ab', '@(ab)'], ['abcabc', '*(abc)'], ['a{b', 'a{b'], ['a\\\\b', 'a\\\\b'], ['a/b', 'a\\\\b']].map(([p, g]) => path.matchesGlob(p, g));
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
    hex: [1, 'ab000000', 1],
    glob: [true, false, true, false, true, false, false, true, true, true, true, true, true, false, true],
    fileURL: ['/a b', 'ERR_INVALID_FILE_URL_PATH', 'ERR_INVALID_FILE_URL_HOST'],
    keyGen: ['undefined', 'undefined'],
  });
});
