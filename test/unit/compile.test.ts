import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileForRuntime, compileForRuntimeAsync, projectHasTopLevelAwait, projectHasTopLevelAwaitAsync, StringLru } from '../../src/adapters/node/compile.ts';
import { transformForRuntime } from '../../src/adapters/node/install.ts';
import { ESM_WRAPPER_PARAMS } from '../../src/adapters/node/esm-names.ts';
import './await-context-stub.ts'; // compiled code runs here

// A webpack dev chunk: modules as eval("<source>") literals, and code of its own around them.
const chunk = (body: string) => `"use strict";
exports.modules = {
  "./a.js": ((module) => { eval(${JSON.stringify(`module.exports = async function load() { return await Promise.resolve(${body}); };\n//# sourceURL=webpack-internal:///./a.js`)}); }),
  "./b.js": ((module) => { eval(${JSON.stringify('module.exports = 2;')}); }),
};
exports.run = async () => (await Promise.resolve(1));
`;

test('a webpack dev chunk: awaits rewritten to restore the async context inside its eval literals and around them', async () => {
  const out = compileForRuntime(chunk('1'), '/app/.next/server/chunk.js', 'cjs');
  const evals = [...out.matchAll(/\beval\(("(?:[^"\\\n]|\\.)*")\)/g)].map((m) => JSON.parse(m[1]) as string);
  assert.equal(evals.length, 2);
  const rewritten = /__sandburg_ac\.r\(__sbac, await __sandburg_ac\.s\(__sbac, /;
  assert.match(evals[0], rewritten);
  assert.match(evals[0], /\/\/# sourceURL=webpack-internal:\/\/\/\.\/a\.js$/); // kept last
  assert.equal(evals[1], 'module.exports = 2;'); // nothing to rewrite: as it was
  assert.match(out.replace(/\beval\(("(?:[^"\\\n]|\\.)*")\)/g, ''), rewritten); // the code around them too
  assert.doesNotMatch(out, /__sandburg_eval_/);
  const exports: Record<string, unknown> = {};
  new Function('exports', 'module', out)(exports, { exports });
  assert.equal(await (exports.run as () => Promise<number>)(), 1);
  const a: { exports?: () => Promise<number> } = {};
  (exports.modules as Record<string, (m: object) => void>)['./a.js'](a);
  assert.equal(await a.exports!(), 1);
});

test('an eval literal whose only dynamic code is import() is lowered too', () => {
  const src = `exports.m = ((module) => { eval(${JSON.stringify('module.exports = () => import("./x.js");\n//# sourceURL=webpack-internal:///./i.js')}); });`;
  const out = compileForRuntime(src, '/app/.next/server/chunk3.js', 'cjs');
  const inner = JSON.parse(/\beval\(("(?:[^"\\\n]|\\.)*")\)/.exec(out)![1]) as string;
  assert.doesNotMatch(inner, /\bimport\s*\(/);
  assert.match(inner, /Symbol\.for\("sandburg\.esm"\)/); // the interop patch, inside the literal and quoted with it
  assert.doesNotThrow(() => new Function('exports', out));
});

test('the same chunk written again with one module changed compiles that module again', () => {
  compileForRuntime(chunk('10'), '/app/.next/server/chunk2.js', 'cjs');
  const out = compileForRuntime(chunk('20'), '/app/.next/server/chunk2.js', 'cjs');
  assert.match(out, /Promise\.resolve\(20\)/);
});

test('an ES module with a hashbang (a bin script) compiles to code that runs', () => {
  const out = compileForRuntime('#!/usr/bin/env node\nimport process from "node:process";\nexport const x = process.argv.length;\n', '/app/node_modules/tool/bin/index.js', 'esm');
  assert.doesNotMatch(out, /#!/);
  assert.doesNotThrow(() => new Function('require', 'exports', 'module', out));
});

test('compiled in a browser (esbuild-wasm): the same output as on the host, and the same top-level await scan', async () => {
  const wasm = await import('esbuild-wasm');
  await wasm.initialize({});
  try {
    const transform = async (code: string, options: Parameters<typeof wasm.transform>[1]) => (await wasm.transform(code, options)).code;
    const samples: [string, string, 'esm' | 'cjs' | 'ts'][] = [
      ['import { a } from "./a.js";\nexport const b = async () => await a();\nconst require = 1;\n', '/app/x.mjs', 'esm'],
      ['const x: number = 1;\nexport default async function f() { for await (const y of []) {} return x; }\n', '/app/y.ts', 'ts'],
      [chunk('7'), '/app/.next/server/chunk4.js', 'cjs'],
    ];
    for (const [code, path, kind] of samples) {
      // The WebAssembly build first: eval literals are cached once lowered, and must be lowered by it.
      const inBrowser = await compileForRuntimeAsync(code, path, kind, {}, transform);
      assert.equal(inBrowser, compileForRuntime(code, path, kind), path);
    }
    const files = { 'a.ts': 'const x: number = await Promise.resolve(1);\nexport { x };\n', 'b.js': 'async function f() { await 1; }\n' };
    assert.equal(await projectHasTopLevelAwaitAsync(files, transform), projectHasTopLevelAwait(files));
    assert.equal(await projectHasTopLevelAwaitAsync({ 'b.js': files['b.js'] }, transform), false);
  } finally {
    await wasm.stop();
  }
});

/** Runs converted ES module code in its wrapper (as the runtime's loader does) and returns its exports. */
function runEsm(code: string, modules: Record<string, unknown> = {}): Record<string, unknown> {
  assert.ok(code.startsWith('/*sandburg:esm*/'), code.slice(0, 80));
  const module = { exports: {} as Record<string, unknown> };
  const require = (id: string) => {
    if (!(id in modules)) throw new Error(`no module ${id}`);
    return modules[id];
  };
  new Function(...ESM_WRAPPER_PARAMS, code)(module.exports, require, module, '/app/node_modules/p/lib/x.mjs', '/app/node_modules/p/lib', 'file:///app/node_modules/p/lib/x.mjs');
  return module.exports;
}

const createRequire = () => (id: string) => `required ${id}`;

test("an ES module's own require, __dirname and __filename: renamed by esbuild or kept apart from the wrapper's", async () => {
  const src = `import { createRequire } from 'node:module';
import dep from 'dep';
const require = createRequire(import.meta.url);
const __dirname = import.meta.dirname + '/own';
export const fromRequire = require('x');
export const dirs = [__dirname, import.meta.filename, dep];
export function inner(module) { return module + 1; }
`;
  for (const out of [compileForRuntime(src, '/app/node_modules/p/lib/x.mjs', 'esm'), await transformForRuntime(src, 'node_modules/p/lib/x.mjs', true)]) {
    assert.doesNotMatch(out, /__sandburg_esm_/, 'no acorn renaming was needed');
    const exports = runEsm(out, { 'node:module': { createRequire }, dep: 'dep' });
    assert.equal(exports.fromRequire, 'required x');
    assert.deepEqual(exports.dirs, ['/app/node_modules/p/lib/own', '/app/node_modules/p/lib/x.mjs', 'dep']);
    assert.equal((exports.inner as (n: number) => number)(1), 2);
  }
});

test('an ES module using __dirname without declaring it gets the wrapper’s, as before', async () => {
  const out = await transformForRuntime(`export const d = __dirname; export const f = __filename;`, 'node_modules/p/lib/x.mjs', true);
  assert.deepEqual({ ...runEsm(out) }, { d: '/app/node_modules/p/lib', f: '/app/node_modules/p/lib/x.mjs' });
});

test('a declaration esbuild leaves alone is renamed first', async () => {
  // esbuild's CommonJS output does not use `exports`, so it keeps a module's own top-level `exports`,
  // which would clash with the wrapper's parameter.
  const src = `let [exports] = [3];\nexport const value = exports + 1;\n`;
  for (const out of [compileForRuntime(src, '/app/src/x.mjs', 'esm'), await transformForRuntime(src, 'node_modules/p/x.mjs', true), compileForRuntime(src.replace('[exports]', '[exports]: number[]'), '/app/src/x.ts', 'ts')]) {
    assert.match(out, /__sandburg_esm_exports/);
    assert.equal(runEsm(out).value, 4);
  }
});

test('a later declarator, or a defaulted one, that declares a wrapper name is renamed first too', async () => {
  // The first declarator's `=` hides the rest from a check that stops at it.
  const src = `const a = 1, exports = 2;\nconst { b = 1, module } = { module: 3 };\nexport const value = a + exports + b + module;\n`;
  for (const out of [compileForRuntime(src, '/app/src/y.mjs', 'esm'), await transformForRuntime(src, 'node_modules/p/y.mjs', true)]) {
    assert.equal(runEsm(out).value, 7);
  }
});

test("a module declaring one of the wrapper's own names is renamed first too", async () => {
  const src = `let __sandburg_dirname = 'mine';\nexport const d = [__sandburg_dirname, __dirname, import.meta.dirname];\n`;
  for (const out of [compileForRuntime(src, '/app/src/w.mjs', 'esm'), await transformForRuntime(src, 'node_modules/p/w.mjs', true)]) {
    assert.deepEqual(runEsm(out).d, ['mine', '/app/node_modules/p/lib', '/app/node_modules/p/lib']);
  }
});

test('the host keeps its compiles up to a number of characters, least recently used out first', () => {
  const lru = new StringLru<string | null>(100);
  lru.set('a', 'x'.repeat(39));
  lru.set('b', 'x'.repeat(39));
  assert.equal(lru.length, 80);
  lru.get('a');
  lru.set('c', 'x'.repeat(39));
  assert.equal(lru.get('b'), undefined, 'the least recently used went');
  assert.equal(lru.get('a')?.length, 39);
  assert.equal(lru.size, 2);
  assert.ok(lru.length <= 100);
  lru.set('d', null);
  assert.equal(lru.get('d'), null, 'null is a value');
  lru.set('a', 'y');
  assert.equal(lru.length, 2 + 40 + 1, 'replacing a value counts the new one');
  lru.set('huge', 'x'.repeat(200));
  assert.equal(lru.get('huge'), undefined, 'a value larger than the bound is not kept');
  assert.equal(lru.size, 3);
});

test('inline exported declarations of reserved names preserve their export name, and standalone __sandburg_* declarations are renamed', async () => {
  const inlineExport = 'export const exports = 42;\nexport function require() { return 7; }\n';
  for (const out of [compileForRuntime(inlineExport, '/app/src/e.mjs', 'esm'), await transformForRuntime(inlineExport, 'node_modules/p/e.mjs', true)]) {
    const mod = runEsm(out);
    assert.equal(mod.exports, 42);
    assert.equal((mod.require as () => number)(), 7);
  }
  // Does not mention __dirname/require/exports — only __sandburg_dirname.
  const onlyWrapper = "let __sandburg_dirname = 'mine';\nexport const d = __sandburg_dirname;\n";
  for (const out of [compileForRuntime(onlyWrapper, '/app/src/w2.mjs', 'esm'), await transformForRuntime(onlyWrapper, 'node_modules/p/w2.mjs', true)]) {
    assert.equal(runEsm(out).d, 'mine');
  }
});
