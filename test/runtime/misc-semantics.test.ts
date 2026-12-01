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

test('process.env keeps strings: what is set is made one, a property defined must be a plain data one; child processes get them', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { execFileSync } = require('child_process');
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
        console.log(JSON.stringify(o));`,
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
  });
});

test('buffer.isUtf8 and transcode, an odd hex digit, path.matchesGlob, fileURLToPath of a host or an encoded slash, and crypto.generateKeyPair, as Node has them', async () => {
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
        o.transcode = [
          buffer.transcode(Buffer.from('héllo'), 'utf8', 'latin1').toString('hex'),
          buffer.transcode(Buffer.from('héllo'), 'utf8', 'ucs2').toString('hex'),
          buffer.transcode(Buffer.from('h\\u00e9', 'latin1'), 'latin1', 'utf8').toString('hex'),
          buffer.transcode(Buffer.from('€'), 'utf8', 'latin1').toString('hex'),
          buffer.transcode(Buffer.from('€'), 'utf8', 'ascii').toString('hex'),
          code(() => buffer.transcode(Buffer.from('a'), 'utf8', 'hex')),
        ];
        const b = Buffer.alloc(4);
        o.hex = [b.write('abc', 'hex'), b.toString('hex'), Buffer.from('abc', 'hex').length];
        o.glob = [path.matchesGlob('/a/b/c.js', '/a/**/*.js'), path.matchesGlob('a/b.ts', '*.ts'), path.matchesGlob('x.js', '*.{js,ts}'), path.matchesGlob('a/b', 'a/?'), path.matchesGlob('.hidden', '*'), path.matchesGlob('src/a.js', 'src/*.js')];
        o.fileURL = [url.fileURLToPath('file://localhost/a%20b'), code(() => url.fileURLToPath('file:///a%2Fb')), code(() => url.fileURLToPath('file://example.com/a'))];
        o.keyPairSync = code(() => typeof crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey);
        crypto.generateKeyPair('ec', { namedCurve: 'P-256' }, (err) => {
          o.keyPair = err ? err.code : 'made';
          console.log(JSON.stringify(o));
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    isUtf8: [true, false, false, false, true, false, false],
    transcode: ['68e96c6c6f', '6800e9006c006c006f00', '68c3a9', '3f', '3f', 'U_ILLEGAL_ARGUMENT_ERROR'],
    hex: [1, 'ab000000', 1],
    glob: [true, false, true, true, false, true],
    fileURL: ['/a b', 'ERR_INVALID_FILE_URL_PATH', 'ERR_INVALID_FILE_URL_HOST'],
    // Node makes the keys; the runtime has no key generator, and says so.
    keyPairSync: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
    keyPair: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
  });
});
