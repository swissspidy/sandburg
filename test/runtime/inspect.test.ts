/**
 * util.inspect and util.format, and so what console prints, against Node 24: fixtures/inspect/print.cjs
 * runs as is under Node, and what it is expected to print here is what Node 24 printed for it
 * (`node test/runtime/fixtures/inspect/print.cjs`). Its one promise is pending: the runtime cannot
 * read a promise's state (builtins/inspect.ts). Async generator functions are left out: the runtime's
 * transform lowers them to functions, which print as [Function: name].
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

const STDOUT: [string, string[]][] = [
  ['error with stack', ['Error: boom', '    at handler (/app/server.js:10:5)']],
  ['error in object', ['{', '  err: Error: boom', '      at handler (/app/server.js:10:5)', '}']],
  ['error with props, to stderr', []],
  ['error without stack', ['[RangeError: r]']],
  ['error cause', ['Error: outer', '    at y (/app/b.js:2:2) {', '  [cause]: Error: boom', '      at handler (/app/server.js:10:5)', '}']],
  ['aggregate error', ['AggregateError: many', '    at z (/app/c.js:3:3) {', '  [errors]: [', '    Error: boom', '        at handler (/app/server.js:10:5),', '    TypeError: bad', '        at x (/app/a.js:1:1) {', "      code: 'E_BAD'", '    }', '  ]', '}']],
  ['error subclass', ['CustomError: c', '    at w (/app/d.js:4:4)']],
  ['map and set', ["Map(1) { 'k' => 1 } Set(1) { 1 }"]],
  ['nested map and set', ["Map(2) { 'k' => 1, { o: 1 } => [ 1, 2 ] } Set(3) { 1, 'two', { three: 3 } }"]],
  ['empty and weak collections', ['Map(0) {} Set(0) {} WeakMap { <items unknown> } WeakSet { <items unknown> }']],
  ['pending promise', ['Promise { <pending> }']],
  ['symbol, bigint, -0', ['Symbol(s) 10n -0 0 NaN Infinity']],
  ['%s', ['{ a: 1 }|str|42|10n|null|undefined|Symbol(q)|[ 1, [Array] ]']],
  ['%s of an error, a class, toString, a date', ['TypeError: bad', '    at x (/app/a.js:1:1) {', "  code: 'E_BAD'", "}|User { name: 'x' }|TS|1970-01-01T00:00:00.000Z"]],
  ['%i %d %f', ['id=42 12 3n NaN|42 1.5 7n NaN|1.5 NaN']],
  ['%j %o %O', ['{"a":[1]} [Circular]|{', '  a: [ 1, 2, [length]: 2 ],', "  f: [Function: f] { [length]: 0, [name]: 'f' }", '}|{ a: { b: { c: [Object] } } }']],
  ['%c %% and the rest', ['styled text 100% %x y and %d']],
  ['extra arguments', ['a b { c: 1 }']],
  ['object first', ['{ a: 1 } x 2']],
  ['strings in containers', ["[ 'a', \"it's\", 'say \"hi\"', `both ' and \"`, 'nl\\nx' ]"]],
  ['typed arrays', ['Uint8Array(1) [ 1 ] Float64Array(2) [ 1.5, -0 ] BigInt64Array(1) [ 1n ] Uint8Array(0) []']],
  ['class instances', ["User { name: 'x' } Admin { name: 'x', level: 2 } Tagged [T2] {}"]],
  ['null prototype', ['[Object: null prototype] {} [Object: null prototype] { x: 1 }']],
  ['arrays', ["[ '1', '2', '3' ] [ 1, <1 empty item>, 3, <7 empty items>, 5 ] [ <3 empty items> ] [ 1, 2, extra: 'x' ]"]],
  ['long arrays', ['[', '   0,  1,  2,  3,  4,  5,  6,  7,  8,  9, 10, 11,', '  12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,', '  24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,', '  36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47,', '  48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,', '  60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,', '  72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83,', '  84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95,', '  96, 97, 98, 99,', '  ... 20 more items', ']']],
  ['grouped arrays', ['[', '    0,  37,  74, 111,  148,  185,', '  222, 259, 296, 333,  370,  407,', '  444, 481, 518, 555,  592,  629,', '  666, 703, 740, 777,  814,  851,', '  888, 925, 962, 999, 1036, 1073', '] [', "  'apple',      'banana',", "  'cherry',     'date',", "  'elderberry', 'fig',", "  'grape',      'honeydew',", "  'kiwi',       'lemon',", "  'mango',      'nectarine'", ']']],
  ['depth', ['{ a: { b: { c: [Object] } } } [ [ [ [Array] ] ] ]']],
  ['line breaking', ['{', "  alpha: 'aaaaaaaaaaaaaaaa',", "  beta: 'bbbbbbbbbbbbbbbbbbbb',", "  gamma: 'cccccccccccccccccc',", '  delta: [ 1, 2, 3 ],', '  epsilon: { x: 1 }', '}']],
  ['many keys', ['{', '  key0: 0,', '  key1: 1,', '  key2: 2,', '  key3: 3,', '  key4: 4,', '  key5: 5,', '  key6: 6,', '  key7: 7,', '  key8: 8,', '  key9: 9,', '  key10: 10,', '  key11: 11,', '  key12: 12,', '  key13: 13,', '  key14: 14,', '  key15: 15,', '  key16: 16,', '  key17: 17,', '  key18: 18,', '  key19: 19,', '  key20: 20,', '  key21: 21,', '  key22: 22,', '  key23: 23,', '  key24: 24,', '  key25: 25,', '  key26: 26,', '  key27: 27,', '  key28: 28,', '  key29: 29', '}']],
  ['nested', ['{', '  users: [', "    { id: 1, name: 'a', tags: [Array] },", "    { id: 2, name: 'b', tags: [] }", '  ]', '}']],
  ['circular', ['<ref *1> {', '  a: 1,', '  self: [Circular *1],', '  list: [ [Circular *1], { inner: [Circular *1] } ]', '}']],
  ['getters and symbols', ["{ g: [Getter], s: [Setter], gs: [Getter/Setter] } { regular: 'r', Symbol(k): 1 } Symbol(k)"]],
  ['own toStringTag', ["{ a: 1, Symbol(Symbol.toStringTag): 'Tagged' }"]],
  ['inspect.custom', ['CUSTOM<2> { nested: CUSTOM<1> }']],
  ['functions and classes', ['[Function: f] [Function (anonymous)] [AsyncFunction: af] [GeneratorFunction: g] [class A] [class B extends Array] [Function: named] { prop: 1 }']],
  ['date and regexp', ['1970-01-01T00:00:00.000Z /ab+c/gi Invalid Date']],
  ['boxed primitives', ["[Number: 3] [String: 'ab'] [Boolean: false] [BigInt: 5n] [Symbol: Symbol(b)]"]],
  ['buffers', ['<Buffer 01 02 ff> <Buffer 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 07 ... 10 more bytes>']],
  ['ArrayBuffer and DataView', ['ArrayBuffer { [Uint8Contents]: <01 02 03>, [byteLength]: 3 } DataView {', '  [byteLength]: 4,', '  [byteOffset]: 0,', '  [buffer]: ArrayBuffer { [Uint8Contents]: <00 00 00 00>, [byteLength]: 4 }', '}']],
  ['URL', ['URL {', "  href: 'http://a.com/x?y=1#h',", "  origin: 'http://a.com',", "  protocol: 'http:',", "  username: '',", "  password: '',", "  host: 'a.com',", "  hostname: 'a.com',", "  port: '',", "  pathname: '/x',", "  search: '?y=1',", "  searchParams: URLSearchParams { 'y' => '1' },", "  hash: '#h'", "} URLSearchParams { 'a' => '1', 'b' => '2' }"]],
  ['long strings', ['{', "  s: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'", '} {', "  s: 'line one is quite long indeed\\n' +", "    'line two is also quite long, really it is\\n' +", "    'end'", '}']],
  ['quoted keys', ["{ 'a-b': 1, '1x': 2, valid_key: 3, '': 4 }"]],
  ['arguments', ["[Arguments] { '0': 1, '1': 2 }"]],
  ['sparse', ['[ <5 empty items>, 1, <194 empty items> ]']],
  ['inspect options', ['{ shown: 1, [hidden]: 2 }', '{ a: [Object] }', '{', '  a: [', '    1,', '    2', '  ]', '}', '{', '  a: 1,', "  b: 'two'", '}', '{ a: 2, b: 1 }', '{ g: [Getter: 1], s: [Setter], gs: [Getter/Setter: 2] }', "{ n: \u001b[33m1\u001b[39m, s: \u001b[32m'x'\u001b[39m }", '1_234_567.891', "[ 1, 2, ... 1 more item ] 'abc'... 3 more characters", '{ a: { b: [ 1 ] } }']],
  ['console.dir skips inspect.custom', ['{', '  Symbol(nodejs.util.inspect.custom): [Function: [nodejs.util.inspect.custom]]', '}']],
  ['console.assert', []],
  ['a Symbol.toStringTag getter that throws', ['{ t: ThrowingTag {}, n: 1 }']],
];

const STDERR = ['TypeError: bad', '    at x (/app/a.js:1:1) {', "  code: 'E_BAD'", '}', 'Assertion failed: expected this { a: 1 }', 'Assertion failed { a: 1 }', 'Assertion failed Symbol(s)', 'Assertion failed'];

test('console and util.inspect print values as Node does: errors with their stack, collections, typed arrays, class names, format specifiers, line breaking', async () => {
  const out = await h.run({ 'print.cjs': readFileSync(new URL('./fixtures/inspect/print.cjs', import.meta.url), 'utf8') }, '/app/print.cjs');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  assert.equal(out.stdout, STDOUT.map(([label, lines]) => [`== ${label}`, ...lines].join('\n')).join('\n') + '\n');
  assert.equal(out.stderr, STDERR.join('\n') + '\n');
});

// Node reads a proxy's target without its traps and a Map's size without its getter; here they run,
// and what they throw is printed in their place. What an [inspect.custom] throws goes on, as in Node.
test("inspect does not throw for what a value's traps or getters throw, and stops at a stack overflow as Node does", async () => {
  const out = await h.run(
    {
      'main.js': `
        const util = require('util');
        class ThrowingMap extends Map { get size() { throw new Error('no size'); } }
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const trap = new Proxy({ a: 1 }, { get() { throw new Error('trap'); } });
        console.log(new ThrowingMap([[1, 2]]));
        console.log({ proxy, trap, after: 1 });
        let deep = {};
        for (let i = 0; i < 100000; i++) deep = { deep };
        console.log(util.inspect(deep, { depth: Infinity }).includes('[Object: Inspection interrupted prematurely. Maximum call stack size exceeded.]'));
        try {
          util.inspect({ x: { [util.inspect.custom]() { throw new Error('from custom'); } } });
        } catch (e) {
          console.log('custom threw', e.message);
        }
        // An error whose name getter throws, thrown by a trap, is not taken for a stack overflow.
        const unnamed = new Error('no name');
        Object.defineProperty(unnamed, 'name', { get() { throw new Error('name'); } });
        console.log(util.inspect(new Proxy({}, { get() { throw unnamed; } })));
      `,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  assert.deepEqual(out.stdout.trimEnd().split('\n'), ['ThrowingMap(1) [Map] { 1 => 2 }', '{ proxy: <Revoked Proxy>, trap: <Inspection threw (trap)>, after: 1 }', 'true', 'custom threw from custom', '<Inspection threw (no name)>']);
});

// What Node 24 prints for these (as fixtures/inspect/print.cjs, run under Node).
test('inspect prints odd typed arrays, errors, proxies and long Buffers as Node does, and console.dir indents once', async () => {
  const out = await h.run(
    {
      'main.js': `
        const util = require('util');
        console.log(util.inspect(Object.setPrototypeOf(new Uint8Array(2), null)));
        const named = new Error('boom');
        named.name = 42;
        named.stack = 'Error: boom\\n    at x (/app/a.js:1:1)';
        console.log(util.inspect(named));
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        console.log(util.format('%s|', proxy));
        const unnamed = Buffer.from([1, 2]);
        Object.defineProperty(unnamed, 'constructor', { value: undefined });
        console.log(util.inspect(unnamed));
        const long = Buffer.alloc(60, 7);
        console.log(long.inspect() === util.inspect(long));
        // Past every byte the engine would list (Node lists none of them).
        const big = Buffer.alloc(2 ** 25);
        big[Symbol('s')] = 1;
        console.log(util.inspect(big).slice(-40));
        console.log(util.inspect(new Uint8Array(2 ** 25)).split('\\n').slice(-2).join('|'));
        console.group('g');
        console.dir({ get a() { console.groupEnd(); return 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'; }, b: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, { getters: true });
      `,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  assert.equal(
    out.stdout,
    [
      '[Uint8Array(2): null prototype] [ 0, 0 ]',
      'Error: boom',
      '    at x (/app/a.js:1:1)',
      '<Revoked Proxy>|',
      '<Buffer 01 02>',
      'true',
      '0 ... 33554382 more bytes, Symbol(s): 1>',
      '  ... 33554332 more items|]',
      'g',
      '{',
      "  a: [Getter: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],",
      "  b: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'",
      '}',
      '',
    ].join('\n'),
  );
});
