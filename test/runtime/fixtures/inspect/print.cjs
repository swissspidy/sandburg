// console.log, console.error and util.inspect of a table of values: each case prints "== <label>"
// and then its output. Stacks are set by hand, so that they print the same everywhere.
const util = require('util');

const e = new Error('boom');
e.stack = 'Error: boom\n    at handler (/app/server.js:10:5)';
const err2 = new TypeError('bad');
err2.code = 'E_BAD';
err2.stack = 'TypeError: bad\n    at x (/app/a.js:1:1)';
const noStack = new RangeError('r');
noStack.stack = undefined;
const cause = new Error('outer', { cause: e });
cause.stack = 'Error: outer\n    at y (/app/b.js:2:2)';
const agg = new AggregateError([e, err2], 'many');
agg.stack = 'AggregateError: many\n    at z (/app/c.js:3:3)';
class User {
  constructor() {
    this.name = 'x';
  }
}
class Admin extends User {
  constructor() {
    super();
    this.level = 2;
  }
}
class CustomError extends Error {
  constructor(m) {
    super(m);
    this.name = 'CustomError';
  }
}
const ce = new CustomError('c');
ce.stack = 'CustomError: c\n    at w (/app/d.js:4:4)';
const circ = { a: 1 };
circ.self = circ;
circ.list = [circ, { inner: circ }];
const holes = [1];
holes[2] = 3;
holes[10] = 5;
const arrProps = [1, 2];
arrProps.extra = 'x';
const nullProto = Object.create(null);
nullProto.x = 1;
const getters = { get g() { return 1; }, set s(v) {}, get gs() { return 2; }, set gs(v) {} };
const sym = Symbol('k');
const custom = { [util.inspect.custom](depth) { return `CUSTOM<${depth}>`; } };
const hidden = Object.defineProperty({ shown: 1 }, 'hidden', { value: 2, enumerable: false });
class Tagged { get [Symbol.toStringTag]() { return 'T2'; } }
const date = new Date(0);

const cases = {
  'error with stack': () => console.log(e),
  'error in object': () => console.log({ err: e }),
  'error with props, to stderr': () => console.error(err2),
  'error without stack': () => console.log(noStack),
  'error cause': () => console.log(cause),
  'aggregate error': () => console.log(agg),
  'error subclass': () => console.log(ce),
  'map and set': () => console.log(new Map([['k', 1]]), new Set([1])),
  'nested map and set': () => console.log(new Map([['k', 1], [{ o: 1 }, [1, 2]]]), new Set([1, 'two', { three: 3 }])),
  'empty and weak collections': () => console.log(new Map(), new Set(), new WeakMap(), new WeakSet()),
  'pending promise': () => console.log(new Promise(() => {})),
  'symbol, bigint, -0': () => console.log(Symbol('s'), 10n, -0, 0, NaN, Infinity),
  '%s': () => console.log('%s|%s|%s|%s|%s|%s|%s|%s', { a: 1 }, 'str', 42, 10n, null, undefined, Symbol('q'), [1, [2, [3]]]),
  '%s of an error, a class, toString, a date': () => console.log('%s|%s|%s|%s', err2, new User(), { toString() { return 'TS'; } }, date),
  '%i %d %f': () => console.log('id=%i %i %i %i|%d %d %d %d|%f %f', 42.9, '12px', 3n, 'x', '42', 1.5, 7n, {}, '1.5x', 'y'),
  '%j %o %O': () => console.log('%j %j|%o|%O', { a: [1] }, circ, { a: [1, 2], f() {} }, { a: { b: { c: { d: 1 } } } }),
  '%c %% and the rest': () => console.log('%cstyled%c text 100%% %x %s and %d', 'color: red', 'x', 'y'),
  'extra arguments': () => console.log('%s', 'a', 'b', { c: 1 }),
  'object first': () => console.log({ a: 1 }, 'x', 2),
  'strings in containers': () => console.log(['a', "it's", 'say "hi"', `both ' and "`, 'nl\nx']),
  'typed arrays': () => console.log(new Uint8Array([1]), new Float64Array([1.5, -0]), new BigInt64Array([1n]), new Uint8Array(0)),
  'class instances': () => console.log(new User(), new Admin(), new Tagged()),
  'null prototype': () => console.log(Object.create(null), nullProto),
  'arrays': () => console.log([1, 2, 3].map(String), holes, new Array(3), arrProps),
  'long arrays': () => console.log(Array.from({ length: 120 }, (_, i) => i)),
  'grouped arrays': () => console.log(Array.from({ length: 30 }, (_, i) => i * 37), ['apple', 'banana', 'cherry', 'date', 'elderberry', 'fig', 'grape', 'honeydew', 'kiwi', 'lemon', 'mango', 'nectarine']),
  'depth': () => console.log({ a: { b: { c: { d: { e: 1 } } } } }, [[[[1]]]]),
  'line breaking': () => console.log({ alpha: 'aaaaaaaaaaaaaaaa', beta: 'bbbbbbbbbbbbbbbbbbbb', gamma: 'cccccccccccccccccc', delta: [1, 2, 3], epsilon: { x: 1 } }),
  'many keys': () => console.log(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`key${i}`, i]))),
  'nested': () => console.log({ users: [{ id: 1, name: 'a', tags: ['x', 'y'] }, { id: 2, name: 'b', tags: [] }] }),
  'circular': () => console.log(circ),
  'getters and symbols': () => console.log(getters, { [sym]: 1, regular: 'r' }, sym),
  'own toStringTag': () => console.log({ [Symbol.toStringTag]: 'Tagged', a: 1 }),
  'inspect.custom': () => console.log(custom, { nested: custom }),
  'functions and classes': () => console.log(function f() {}, () => {}, async function af() {}, function* g() {}, class A {}, class B extends Array {}, Object.assign(function named() {}, { prop: 1 })),
  'date and regexp': () => console.log(date, /ab+c/gi, new Date(NaN)),
  'boxed primitives': () => console.log(new Number(3), new String('ab'), new Boolean(false), Object(5n), Object(Symbol('b'))),
  'buffers': () => console.log(Buffer.from([1, 2, 255]), Buffer.alloc(60, 7)),
  'ArrayBuffer and DataView': () => console.log(new Uint8Array([1, 2, 3]).buffer, new DataView(new ArrayBuffer(4))),
  'URL': () => console.log(new URL('http://a.com/x?y=1#h'), new URLSearchParams('a=1&b=2')),
  'long strings': () => console.log({ s: 'x'.repeat(100) }, { s: 'line one is quite long indeed\nline two is also quite long, really it is\nend' }),
  'quoted keys': () => console.log({ 'a-b': 1, '1x': 2, valid_key: 3, '': 4 }),
  'arguments': () => console.log((function () { return arguments; })(1, 2)),
  'sparse': () => console.log(Object.assign(new Array(200), { 5: 1 })),
  'inspect options': () => {
    console.log(util.inspect(hidden, { showHidden: true }));
    console.log(util.inspect({ a: { b: 1 } }, { depth: 0 }));
    console.log(util.inspect({ a: [1, 2] }, { compact: false }));
    console.log(util.inspect({ a: 1, b: 'two' }, { breakLength: 5 }));
    console.log(util.inspect({ b: 1, a: 2 }, { sorted: true }));
    console.log(util.inspect(getters, { getters: true }));
    console.log(util.inspect({ n: 1, s: 'x' }, { colors: true }));
    console.log(util.inspect(1234567.891, { numericSeparator: true }));
    console.log(util.inspect([1, 2, 3], { maxArrayLength: 2 }), util.inspect('abcdef', { maxStringLength: 3 }));
    console.log(util.formatWithOptions({ compact: true }, '%O', { a: { b: [1] } }));
  },
  'console.dir skips inspect.custom': () => console.dir(custom),
  'console.assert': () => {
    console.assert(false, 'expected %s', 'this', { a: 1 });
    console.assert(false, { a: 1 });
    console.assert(false, Symbol('s'));
    console.assert(false);
    console.assert(true, 'not printed');
  },
  'a Symbol.toStringTag getter that throws': () => console.log({ t: new (class ThrowingTag { get [Symbol.toStringTag]() { throw new Error('no tag'); } })(), n: 1 }),
};
for (const [label, run] of Object.entries(cases)) {
  console.log(`== ${label}`);
  run();
}
