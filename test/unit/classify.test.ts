import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, type ClassifyInput } from '../../src/classify.ts';
import type { CheckResult, PhaseRecord } from '../../src/types.ts';

const ok = (name: PhaseRecord['name']): PhaseRecord => ({ name, status: 'ok', durationMs: 1 });
const allOk = (['probe', 'load', 'mount', 'install', 'start', 'ready', 'checks'] as const).map(ok);

function input(over: Partial<ClassifyInput>): ClassifyInput {
  return { probe: { verdict: 'supported' }, phases: allOk, checks: [], pageErrors: [], infraError: null, declaredDependencies: ['react'], ...over };
}

function failedAt(name: PhaseRecord['name'], message: string, code?: string, status: 'failed' | 'timeout' = 'failed'): PhaseRecord[] {
  const idx = allOk.findIndex((p) => p.name === name);
  return [...allOk.slice(0, idx), { name, status, durationMs: 1, error: { name: 'Error', message, code } }];
}

const failedCheck: CheckResult = { id: 'functional:x', kind: 'functional', name: 'x', status: 'failed', blocking: true, durationMs: 1, message: 'expected 1' };

test('a clean run has no failure', () => {
  assert.equal(classify(input({})), null);
});

test('informational check failures do not create a failure', () => {
  assert.equal(classify(input({ checks: [{ ...failedCheck, kind: 'axe', blocking: false }] })), null);
});

test('timeouts win over everything else', () => {
  const f = classify(input({ phases: failedAt('ready', 'ready did not finish', 'UNSUPPORTED', 'timeout') }));
  assert.equal(f?.class, 'timeout');
  assert.equal(f?.rule, 'phase-deadline');
});

test('infra errors are infra', () => {
  const f = classify(input({ phases: failedAt('load', 'Target crashed'), infraError: { phase: 'load', message: 'Target crashed' } }));
  assert.equal(f?.class, 'infra');
});

test('probe verdict unsupported is runtime-unsupported', () => {
  const f = classify(input({ probe: { verdict: 'unsupported', reason: 'next' }, phases: [ok('probe')] }));
  assert.deepEqual([f?.class, f?.rule], ['runtime-unsupported', 'probe-unsupported']);
});

test('adapter error codes map directly', () => {
  assert.equal(classify(input({ phases: failedAt('install', 'file: deps', 'UNSUPPORTED') }))?.class, 'runtime-unsupported');
  assert.equal(classify(input({ phases: failedAt('mount', 'no index.html', 'APP') }))?.class, 'app-bug');
});

test('runtime signatures are runtime-unsupported', () => {
  const f = classify(input({
    phases: failedAt('ready', 'waiting for render'),
    pageErrors: [{ source: 'app', message: 'Failed to resolve module specifier "react". Relative references must start with either "/", "./", or "../".' }],
  }));
  assert.deepEqual([f?.class, f?.rule], ['runtime-unsupported', 'signature:bare-specifier']);
});

test('importing an undeclared package is an app bug', () => {
  const f = classify(input({
    phases: failedAt('ready', 'waiting for render'),
    pageErrors: [{ source: 'app', message: 'Failed to resolve module specifier "lodash/debounce".' }],
  }));
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'undeclared-import']);
});

test('errors thrown from project sources before render are app bugs', () => {
  const f = classify(input({
    phases: failedAt('ready', 'waiting for render'),
    pageErrors: [{ source: 'app', message: 'x is not defined', stack: 'ReferenceError: x is not defined\n    at App (http://r-1.sandburg.localhost:1/__virtual__/5173/src/App.tsx:3:9)' }],
  }));
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'app-error-before-ready']);
});

test('failed blocking checks on a healthy runtime are app bugs', () => {
  const f = classify(input({ checks: [failedCheck] }));
  assert.deepEqual([f?.class, f?.phase, f?.rule], ['app-bug', 'checks', 'blocking-check-failed']);
});

test('unexplained failures stay unknown', () => {
  const f = classify(input({ phases: failedAt('start', 'something odd') }));
  assert.deepEqual([f?.class, f?.rule], ['unknown', 'unmatched']);
});

test('a failing dispose never decides the classification', () => {
  const phases: PhaseRecord[] = [...allOk, { name: 'dispose', status: 'timeout', durationMs: 10_000, error: { name: 'PhaseTimeout', message: 'dispose did not finish' } }];
  assert.equal(classify(input({ phases })), null);
  assert.equal(classify(input({ phases, checks: [failedCheck] }))?.rule, 'blocking-check-failed');
});

test('a missing Node.js built-in is a runtime limitation', () => {
  const f = classify(input({ phases: failedAt('start', `"next dev" exited with code 1: Cannot find module 'dns/promises' from '/app/x.js'`) }));
  assert.deepEqual([f?.class, f?.rule], ['runtime-unsupported', 'signature:missing-builtin']);
  // A package the project never declared is the app's bug, wherever the import fails.
  const g = classify(input({ phases: failedAt('start', `Cannot find module 'left-pad' from '/x.js'`) }));
  assert.deepEqual([g?.class, g?.rule], ['app-bug', 'undeclared-import']);
});

test('compile errors in project sources are app bugs', () => {
  const f = classify(input({ phases: failedAt('ready', 'app threw before rendering: Module build failed (from ./node_modules/next/dist/build/webpack/loaders/next-swc-loader.js):') }));
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'compile-error']);
  const g = classify(input({ phases: failedAt('ready', 'waiting'), pageErrors: [{ source: 'app', message: 'Transform failed with 1 error:\n/src/App.tsx:3:15: ERROR: Unexpected ";"' }] }));
  assert.equal(g?.rule, 'compile-error');
});

test('a runtime download that came back broken is infra', () => {
  const f = classify(input({ phases: failedAt('mount', 'PHP.run() failed with exit code 255.\nUncaught Exception: Could not unzip file. Error code: 19. File size: 960 bytes.') }));
  assert.deepEqual([f?.class, f?.rule], ['infra', 'signature:download-failed']);
});

test('a runtime that cannot fetch its own code while booting is infra', () => {
  const f = classify(input({ phases: failedAt('mount', 'Failed to fetch dynamically imported module: https://cdn.example.org/runtime/index-BG9JLHps.js') }));
  assert.deepEqual([f?.class, f?.rule], ['infra', 'runtime-boot-fetch']);
  // The same text once the app is running is not infra.
  assert.notEqual(classify(input({ phases: failedAt('ready', 'Failed to fetch dynamically imported module: https://esm.sh/x') }))?.class, 'infra');
});

test('a dependency version that does not exist is an app bug', () => {
  const f = classify(input({ phases: failedAt('install', 'npm install failed (exit 1): npm error code ETARGET\nnpm error notarget No matching version found for canvas-confetti@^99.0.0.') }));
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'unresolvable-dependency']);
});

test('a render crash in a Next.js page (webpack-internal frames) is an app bug', () => {
  const f = classify(
    input({
      phases: failedAt('ready', "app threw before rendering: Cannot read properties of undefined (reading 'theme')"),
      pageErrors: [{ source: 'app', message: "Cannot read properties of undefined (reading 'theme')", stack: 'TypeError: x\n    at Home (webpack-internal:///(pages-dir-node)/./pages/index.tsx:16:28)\n    at renderWithHooks (file:///app/node_modules/react-dom/cjs/react-dom-server.edge.development.js:3626:20)' }],
    }),
  );
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'app-error-before-ready']);
});

test('a package that does not exist is an app bug; a missing tarball of a listed version is infra', () => {
  const missing = classify(input({ phases: failedAt('install', 'npm install failed (exit 1): npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/left-padd - Not found') }));
  assert.deepEqual([missing?.class, missing?.rule], ['app-bug', 'unresolvable-dependency']);
  const tarball = classify(input({ phases: failedAt('install', 'npm install failed (exit 1): npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/electron-to-chromium/-/electron-to-chromium-1.5.443.tgz - Not found') }));
  assert.equal(tarball?.class, 'infra');
});

test('a Node built-in the runtime lacks (even an underscored one) is a runtime limitation, not an undeclared import', () => {
  const f = classify(input({ phases: failedAt('start', `Error: Cannot find module '_http_client'`) }));
  assert.deepEqual([f?.class, f?.rule], ['runtime-unsupported', 'signature:missing-builtin']);
});

test('a project file Vite cannot compile is an app bug at its location; a dependency is not', () => {
  const stderr = (file: string) => [
    '[runtime:stderr] \x1b[31m5:30:33 PM [vite] Internal server error: /app/src/App.tsx: Unexpected token (2:15)\x1b[39m',
    '[runtime:stderr]   Plugin: vite:react-babel',
    `[runtime:stderr]   File: /app/${file}:2:15`,
    '[runtime:stderr]   1  |  export default function App() {',
  ];
  const f = classify(input({ phases: failedAt('ready', 'app did not render after a console error: 500'), runtimeOutput: stderr('src/App.tsx') }));
  assert.deepEqual([f?.class, f?.rule, f?.message], ['app-bug', 'compile-error', 'src/App.tsx:2:15: Unexpected token (2:15)']);
  const dep = classify(input({ phases: failedAt('ready', 'app did not render after a console error: 500'), runtimeOutput: stderr('node_modules/x/index.js') }));
  assert.notEqual(dep?.rule, 'compile-error');
  // Vite 5: the path starts the message, the location ends it.
  const inline = classify(input({ phases: failedAt('ready', '500'), runtimeOutput: ['[runtime:stderr] 6:21 PM [vite] Pre-transform error: /app/src/App.tsx: Unterminated JSX contents. (2:14)', '[runtime:stderr] '] }));
  assert.equal(inline?.message, 'src/App.tsx:2:14: Unterminated JSX contents. (2:14)');
  // Svelte: path and location first, "File:" below with its color codes.
  const svelte = classify(input({ phases: failedAt('ready', '500'), runtimeOutput: ['[runtime:stderr] [vite] Internal server error: /app/src/lib/Counter.svelte:10:2 Unterminated regular expression', '[runtime:stderr]   File: \x1b[36m/app/src/lib/Counter.svelte\x1b[39m:10:2'] }));
  assert.equal(svelte?.message, 'src/lib/Counter.svelte:10:2: Unterminated regular expression');
  // Vite 8 (oxc): the message on a coded line, the location in a code frame, "File:" without one.
  const oxc = classify(
    input({
      phases: failedAt('ready', '500'),
      runtimeOutput: [
        '[runtime:stderr] 10:18:10 AM [vite] Internal server error: Transform failed with 1 error:',
        '[runtime:stderr] ',
        "[runtime:stderr] [PARSE_ERROR] Unexpected token. Did you mean `{'}'}` or `&rbrace;`?",
        '[runtime:stderr]    \x1b[38;5;246m╭\x1b[0m\x1b[38;5;246m─\x1b[0m\x1b[38;5;246m[\x1b[0m app/src/App.tsx:3:1 \x1b[38;5;246m]\x1b[0m',
        '[runtime:stderr]  3 │ }',
        '[runtime:stderr]   Plugin: vite:oxc',
        '[runtime:stderr]   File: /app/src/App.tsx',
      ],
    }),
  );
  assert.equal(oxc?.message, "src/App.tsx:3:1: Unexpected token. Did you mean `{'}'}` or `&rbrace;`?");
  // The same from a full-stack dev script, each line behind its process's prefix.
  const prefixed = classify(
    input({
      phases: failedAt('ready', '500'),
      runtimeOutput: ['[client] [vite] Internal server error: Transform failed with 1 error:', '[client] [PARSE_ERROR] Unexpected token', '[client]    ╭─[ app/client/src/App.tsx:3:1 ]', '[client]   File: /app/client/src/App.tsx'],
    }),
  );
  assert.equal(prefixed?.message, 'client/src/App.tsx:3:1: Unexpected token');
});

test("a Vite 8 code frame's location is found whether its path is relative to / or to the dev server's folder", () => {
  // What Vite logs for a TSX syntax error in the runtime. rolldown's WebAssembly build up to 1.2.15 heads
  // the frame with a path relative to "/" ("app/src/App.tsx"); 1.2.16 with one relative to the dev
  // server's folder ("src/App.tsx"), as native builds do.
  const oxc = (framePath: string, file = '/app/src/App.tsx', prefix = '[runtime:stderr] ') =>
    classify(
      input({
        phases: failedAt('ready', 'app did not render after a console error: Failed to load resource: the server responded with a status of 500 (Internal Server Error)'),
        runtimeOutput: [
          `${prefix}7:12:10 PM [vite] Internal server error: Transform failed with 1 error:`,
          prefix,
          `${prefix}\x1b[31m[PARSE_ERROR] \x1b[0mUnexpected token. Did you mean \`{'}'}\` or \`&rbrace;\`?`,
          `${prefix}   \x1b[38;5;246m╭\x1b[0m\x1b[38;5;246m─\x1b[0m\x1b[38;5;246m[\x1b[0m ${framePath} \x1b[38;5;246m]\x1b[0m`,
          `${prefix}   │`,
          `${prefix} 3 │ }`,
          `${prefix}───╯`,
          prefix,
          `${prefix}  Plugin: vite:oxc`,
          `${prefix}  File: ${file}`,
        ],
      }),
    );
  const message = "Unexpected token. Did you mean `{'}'}` or `&rbrace;`?";
  // Relative to "/" (rolldown 1.2.15), to /app (1.2.16), and absolute.
  for (const framePath of ['app/src/App.tsx:3:1', 'src/App.tsx:3:1', '/app/src/App.tsx:3:1']) {
    const f = oxc(framePath);
    assert.deepEqual([f?.class, f?.rule, f?.message], ['app-bug', 'compile-error', `src/App.tsx:3:1: ${message}`], framePath);
  }
  // A dev server started in a folder of the project (a full-stack dev script): "File:" is relative to /app.
  for (const framePath of ['app/client/src/App.tsx:3:1', 'src/App.tsx:3:1']) {
    assert.equal(oxc(framePath, '/app/client/src/App.tsx', '[client] ')?.message, `client/src/App.tsx:3:1: ${message}`, framePath);
  }
  // A frame of another file does not lend its location to the file "File:" names.
  assert.equal(oxc('src/main.tsx:3:1')?.message, `src/App.tsx: ${message}`);
  // Without "File:", a frame alone names a file only when it is absolute under /app. A relative one has
  // no known origin ("/", /app, or a folder in it), so it names none, and one outside the project is not
  // the app's.
  const frameOnly = (framePath: string) =>
    classify(input({ phases: failedAt('ready', '500'), runtimeOutput: ['[vite] Internal server error: Transform failed with 1 error:', '[PARSE_ERROR] Unexpected token', `   ╭─[ ${framePath} ]`, ' 3 │ }'] }));
  // "app/routes/x.tsx" may be /app/app/routes/x.tsx (1.2.16, a project with an app/ folder), not /app/routes/x.tsx.
  for (const framePath of ['app/src/App.tsx:3:1', 'app/routes/x.tsx:3:1', 'src/App.tsx:3:1']) assert.notEqual(frameOnly(framePath)?.rule, 'compile-error', framePath);
  // With "File:", an app/ frame is matched to it either way: relative to /app (1.2.16) or to "/" (1.2.15).
  for (const framePath of ['app/routes/x.tsx:3:1', 'app/app/routes/x.tsx:3:1']) assert.equal(oxc(framePath, '/app/app/routes/x.tsx')?.message, `app/routes/x.tsx:3:1: ${message}`, framePath);
  // Source text in a code frame that reads like a report header does not end the scan for "File:".
  const quoted = classify(
    input({
      phases: failedAt('ready', '500'),
      runtimeOutput: [
        '[vite] Internal server error: Transform failed with 1 error:',
        '[PARSE_ERROR] Unexpected token',
        '   ╭─[ src/App.tsx:3:1 ]',
        ' 2 │ const msg = "Internal server error: retry";',
        ' 3 │ }',
        '  File: /app/src/App.tsx',
      ],
    }),
  );
  assert.equal(quoted?.message, 'src/App.tsx:3:1: Unexpected token');
  // Vite 6+ logs a pre-transform error with its environment ("[vite] (client) Pre-transform error"): one
  // without "File:" (a URL that does not load) does not take the next report's file and location.
  const twoReports = classify(
    input({
      phases: failedAt('ready', '500'),
      runtimeOutput: [
        '[runtime:stderr] 7:12:10 PM [vite] (client) Pre-transform error: Failed to load url /src/missing.ts (resolved id: /src/missing.ts) in /app/src/main.tsx. Does the file exist?',
        '[runtime:stderr] 7:12:10 PM [vite] (client) Pre-transform error: Transform failed with 1 error:',
        '[runtime:stderr] [PARSE_ERROR] Unexpected token',
        '[runtime:stderr]    ╭─[ src/Other.tsx:3:1 ]',
        ...Array.from({ length: 15 }, (_, n) => `[runtime:stderr] ${n + 1} │ x`),
        '[runtime:stderr]   File: /app/src/Other.tsx',
      ],
    }),
  );
  assert.equal(twoReports?.message, 'src/Other.tsx:3:1: Unexpected token');
  // "File:" is found past a long code frame, up to the next error's report.
  const long = (between: number, next = false) =>
    classify(
      input({
        phases: failedAt('ready', '500'),
        runtimeOutput: [
          '[client] [vite] Internal server error: Transform failed with 1 error:',
          '[client] [PARSE_ERROR] Unexpected token',
          '[client]    ╭─[ src/App.tsx:3:1 ]',
          ...Array.from({ length: between }, (_, n) => `[client] ${n + 1} │ x`),
          ...(next ? ['[client] [vite] Internal server error: Transform failed with 1 error:'] : []),
          '[client]   File: /app/client/src/App.tsx',
        ],
      }),
    );
  assert.equal(long(30)?.message, 'client/src/App.tsx:3:1: Unexpected token');
  // Not another error's "File:".
  assert.notEqual(long(2, true)?.message, 'client/src/App.tsx:3:1: Unexpected token');
  for (const framePath of ['../shared/x.ts:3:1', '../node_modules/x/index.js:3:1']) assert.notEqual(frameOnly(framePath)?.rule, 'compile-error', framePath);
  assert.equal(frameOnly('/app/src/App.tsx:3:1')?.message, 'src/App.tsx:3:1: Unexpected token');
  // An absolute path outside /app, or a virtual module's id, is not a project file.
  for (const framePath of ['/usr/lib/x.js:3:1', '\0virtual:foo:3:1', 'virtual:foo:3:1']) assert.notEqual(frameOnly(framePath)?.rule, 'compile-error', JSON.stringify(framePath));
  // The match is on whole path segments: "pp.tsx" is not App.tsx.
  assert.equal(oxc('pp.tsx:3:1')?.message, `src/App.tsx: ${message}`);
  // An absolute frame names one file exactly: /app/src/App.tsx is not /app/client/app/src/App.tsx.
  assert.equal(oxc('/app/src/App.tsx:3:1', '/app/client/app/src/App.tsx', '[client] ')?.message, `client/app/src/App.tsx: ${message}`);
});

test('ng serve waiting after a failed first build is an app bug at the error\'s location', () => {
  const stderr = [
    "[runtime:stderr] ✘ [ERROR] TS2339: Property 'remainingCount' does not exist on type 'TaskStore'. [plugin angular-compiler]",
    '[runtime:stderr] ',
    '[runtime:stderr]     /app/src/app/tasks/task-list.html:7:26:',
  ];
  const f = classify(input({ phases: [{ name: 'start', status: 'timeout', durationMs: 1, error: { name: 'PhaseTimeout', message: 'start did not finish' } }], runtimeOutput: stderr }));
  assert.deepEqual([f?.class, f?.rule, f?.message], ['app-bug', 'compile-error', "src/app/tasks/task-list.html:7:26: TS2339: Property 'remainingCount' does not exist on type 'TaskStore'."]);
});

test('an undeclared import that Vite reports while the page waits is an undeclared import, not a compile error', () => {
  const f = classify(
    input({
      phases: failedAt('ready', 'ready did not finish', undefined, 'timeout'),
      runtimeOutput: ['[runtime:stderr] \x1b[31m[vite] Internal server error: Failed to resolve import "lodash/debounce" from "src/App.tsx". Does the file exist?\x1b[39m', '[runtime:stderr]   File: /app/src/App.tsx:1:21'],
    }),
  );
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'undeclared-import']);
});

test('an install in the page: a missing package is the app\'s, a registry that fails to answer is not', () => {
  const missing = classify(input({ phases: failedAt('install', 'npm error 404 Not Found - GET https://registry.npmjs.org/nope - Not found', 'APP') }));
  assert.deepEqual([missing?.class, missing?.rule], ['app-bug', 'unresolvable-dependency']);
  const down = classify(input({ phases: failedAt('install', 'npm registry: react: HTTP 503', 'INTERNAL') }));
  assert.equal(down?.class, 'infra');
  const corrupt = classify(input({ phases: failedAt('install', 'npm registry: react@19.3.0: integrity check failed', 'INTERNAL') }));
  assert.equal(corrupt?.class, 'infra');
});

test('a WebAssembly trap on the dev server is the runtime, not the app', () => {
  const f = classify(input({
    phases: failedAt('ready', 'app did not render after a console error: 500'),
    runtimeOutput: ['[runtime:stdout] [client] 7:08:10 AM [vite] Internal server error: memory access out of bounds', '[runtime:stdout] [client]   Plugin: builtin:vite-json'],
  }));
  assert.deepEqual([f?.class, f?.rule], ['runtime-unsupported', 'signature:wasm-trap']);
});

test("a WebAssembly trap the dev server reported to the page (Vite's dependency optimizer, in Angular's dev server) is the runtime's", () => {
  const message = 'app threw before rendering: Error during dependency optimization:\n\nBuild failed with 1 error:\n\nError: memory access out of bounds';
  const f = classify(input({ phases: failedAt('ready', message), pageErrors: [{ source: 'app', message: message.slice('app threw before rendering: '.length) }] }));
  assert.deepEqual([f?.class, f?.rule, f?.message], ['runtime-unsupported', 'signature:wasm-trap', 'app threw before rendering: Error during dependency optimization: Build failed with 1 error: Error: memory access out of bounds']);
});

test("an error the app logged instead of throwing, from its own code, before it rendered: Angular's ErrorHandler, SolidStart", () => {
  const angular = classify(
    input({
      phases: failedAt('ready', "app did not render after a console error: ERROR TypeError: Cannot read properties of undefined (reading 'theme')"),
      pageErrors: [{ source: 'app', message: "ERROR TypeError: Cannot read properties of undefined (reading 'theme')\n    at <instance_members_initializer> (http://s-1.sandburg.localhost:39303/main.js:364:25)\n    at new _App (http://s-1.sandburg.localhost:39303/main.js:366:5)" }],
    }),
  );
  assert.deepEqual([angular?.class, angular?.rule], ['app-bug', 'app-error-before-ready']);
  const solid = classify(
    input({
      phases: failedAt('ready', 'app did not render after a console error: Failed to load resource: the server responded with a status of 500 (Internal Server Error)'),
      pageErrors: [{ source: 'app', message: "TypeError: Cannot read properties of undefined (reading 'theme')\n    at Promise.Home [as resolved] (/app/src/routes/index.tsx?pick=default&pick=$css&lang.tsx:36:28)" }],
    }),
  );
  assert.deepEqual([solid?.class, solid?.rule], ['app-bug', 'app-error-before-ready']);
  // A message without a stack is not one (an error page's 500).
  const plain = classify(input({ phases: failedAt('ready', 'app did not render after a console error: x'), pageErrors: [{ source: 'app', message: 'Failed to load resource: http://s-1.sandburg.localhost/main.js' }] }));
  assert.deepEqual([plain?.class, plain?.rule], ['unknown', 'unmatched']);
});

test("the dev server's report of a page it could not render on the server: Nuxt's request error, Astro's stack through the page", () => {
  const ready = failedAt('ready', 'app did not render after a console error: Failed to load resource: the server responded with a status of 500 (Server Error)');
  const nuxt = classify(
    input({
      phases: ready,
      runtimeOutput: ['[runtime:stdout] ● Rendering GET /', '[runtime:stdout] [request error] [GET] /', "[runtime:stdout]   ✖ TypeError (500): Cannot read properties of undefined (reading 'theme')", '[runtime:stdout]     at setup http://s-1.sandburg.localhost:39303/__sa…f461.mjs:22268:42'],
    }),
  );
  assert.deepEqual([nuxt?.class, nuxt?.rule, nuxt?.message], ['app-bug', 'server-render-error', "TypeError: Cannot read properties of undefined (reading 'theme')"]);
  const syntax = classify(input({ phases: ready, runtimeOutput: ['[runtime:stdout] [request error] [GET] /', '[runtime:stdout]   ✖ SyntaxError [VITE_ERROR] (500): Unexpected token (2:15)'] }));
  assert.deepEqual([syntax?.class, syntax?.rule, syntax?.message], ['app-bug', 'compile-error', 'SyntaxError: Unexpected token (2:15)']);
  const astro = classify(
    input({
      phases: ready,
      runtimeOutput: [
        "[runtime:stderr] 05:43:57 [ERROR] TypeError: Cannot read properties of undefined (reading 'theme')",
        '[runtime:stderr]     at eval (/app/src/pages/index.astro:30:28)',
        '[runtime:stderr]     at index (/app/node_modules/astro/dist/runtime/server/astro-component.js:27:14)',
      ],
    }),
  );
  assert.deepEqual([astro?.class, astro?.rule, astro?.message], ['app-bug', 'server-render-error', "TypeError: Cannot read properties of undefined (reading 'theme')"]);
  // A stack through dependencies only is not the app's.
  const deps = classify(input({ phases: ready, runtimeOutput: ['[runtime:stderr] [ERROR] TypeError: x', '[runtime:stderr]     at index (/app/node_modules/astro/dist/runtime/server/astro-component.js:27:14)'] }));
  assert.deepEqual([deps?.class, deps?.rule], ['unknown', 'unmatched']);
});

test("a WebAssembly trap in the app's own code in the page (sql.js) is the app's", () => {
  const f = classify(
    input({
      phases: failedAt('ready', 'app threw before rendering: RuntimeError: memory access out of bounds'),
      pageErrors: [{ source: 'app', message: 'RuntimeError: memory access out of bounds', stack: 'RuntimeError: memory access out of bounds\n    at wasm://wasm/0012:wasm-function[44]:0x1f0\n    at openDb (http://s-1.sandburg.localhost:39303/src/db.ts:12:7)' }],
    }),
  );
  assert.deepEqual([f?.class, f?.rule], ['app-bug', 'app-error-before-ready']);
});

test('a warning the app logged with a stack (React\'s missing key) is not an error the app threw', () => {
  const f = classify(
    input({
      phases: failedAt('ready', 'app did not render after a console error: Failed to load resource: the server responded with a status of 404 (Not Found) (http://s-1.sandburg.localhost:39303/__sw__/chunk.js)'),
      pageErrors: [{ source: 'app', message: 'Warning: Each child in a list should have a unique "key" prop.\n    at li\n    at List (http://s-1.sandburg.localhost:39303/src/List.tsx:4:3)' }],
    }),
  );
  assert.deepEqual([f?.class, f?.rule], ['unknown', 'unmatched']);
});

test('a console error that names a thrown error counts, however it is introduced; a warning with a component stack does not', () => {
  const ready = failedAt('ready', 'app did not render after a console error: x');
  const stack = '\n    at load (http://s-1.sandburg.localhost:39303/src/App.tsx:8:3)';
  const rule = (message: string) => classify(input({ phases: ready, pageErrors: [{ source: 'app', message: message + stack }] }))?.rule;
  for (const thrown of ['Uncaught (in promise) TypeError: x is not a function', '[nuxt] error caught during app initialization TypeError: x is undefined', "DOMException: Failed to execute 'querySelector'", 'ERROR TypeError: x', 'RangeError: Invalid time value']) {
    assert.equal(rule(thrown), 'app-error-before-ready', thrown);
  }
  for (const warning of ['Warning: Each child in a list should have a unique "key" prop.', 'Each child in a list should have a unique "key" prop.', 'Warning: a TypeError: in a warning is still a warning']) {
    assert.equal(rule(warning), 'unmatched', warning);
  }
  // A path segment named like an error, followed by a colon, is a path.
  for (const path of ['Loaded module src/components/Error: ok', 'Loaded module src\\components\\Error: ok', 'Rendered /app/src/routes/NotFoundException: done', 'Loaded src/AppError:12']) {
    assert.equal(rule(path), 'unmatched', path);
  }
  // A namespaced error is still one.
  assert.equal(rule('Prisma.PrismaClientKnownRequestError: x'), 'app-error-before-ready');
});

test("dependencies and generated code are not the project's: node_modules at any depth, .nuxt, .svelte-kit and the like", () => {
  const ready = failedAt('ready', 'app did not render after a console error: x');
  for (const frame of ['/app/packages/web/node_modules/some-lib/dist/index.js:10:5', '/app/.nuxt/dist/server/server.mjs:120:11', '/app/.svelte-kit/generated/root.js:3:1', '/app/.angular/cache/vite/deps/chunk.js:1:1']) {
    const f = classify(input({ phases: ready, pageErrors: [{ source: 'app', message: `TypeError: x\n    at run (${frame})` }] }));
    assert.deepEqual([f?.class, f?.rule], ['unknown', 'unmatched'], frame);
  }
});

test("only the dev server's report on the app's page, since the ready phase began, is a server render error", () => {
  const ready = failedAt('ready', 'app did not render after a console error: Failed to load resource: the server responded with a status of 500');
  // The app's API, not its page.
  const api = classify(input({ phases: ready, appPath: '/', runtimeOutput: ['[runtime:stdout] [request error] [GET] /api/items', '[runtime:stdout]   ✖ Error (500): db down'] }));
  assert.deepEqual([api?.class, api?.rule], ['unknown', 'unmatched']);
  // A page request with a query is the page.
  const page = classify(input({ phases: ready, appPath: '/', runtimeOutput: ['[runtime:stdout] [request error] [GET] /?x=1', '[runtime:stdout]   ✖ Error (500): db down'] }));
  assert.deepEqual([page?.class, page?.rule], ['app-bug', 'server-render-error']);
  // An error handled before the ready phase began (a seed script, a warm-up) is not the page's.
  const earlier = classify(
    input({ phases: ready, readyOutputFrom: 2, runtimeOutput: ['[runtime:stderr] [ERROR] TypeError: seed failed', '[runtime:stderr]     at seed (/app/server/seed.ts:4:1)', '[runtime:stdout] ready in 300 ms'] }),
  );
  assert.deepEqual([earlier?.class, earlier?.rule], ['unknown', 'unmatched']);
});

test('a project or checks file that did not load is the failure, even with no phase or check recorded', () => {
  const setupError = { rule: 'checks-load', class: 'unknown', message: 'SyntaxError: Unexpected end of input' } as const;
  assert.deepEqual(classify({ probe: null, phases: [], checks: [], pageErrors: [], infraError: null, declaredDependencies: [], setupError }), {
    class: 'unknown',
    phase: 'probe',
    rule: 'checks-load',
    message: 'SyntaxError: Unexpected end of input',
    evidence: [],
  });
});

test("what the source check found classifies a ready phase that timed out, and only that; it says so plainly", () => {
  const syntax = { rule: 'compile-error' as const, file: 'src/components/ConverterFeature.tsx', line: 3, column: 16, message: 'Unexpected ";"' };
  const undeclared = { rule: 'undeclared-import' as const, file: 'src/components/CounterFeature.tsx', line: 3, message: 'dayjs' };
  const timedOut = failedAt('ready', 'ready timed out after 240000 ms', undefined, 'timeout');
  const s = classify(input({ phases: timedOut, sourceFindings: [syntax] }));
  assert.deepEqual([s?.class, s?.phase, s?.rule, s?.message, s?.evidence[0]], ['app-bug', 'ready', 'compile-error', 'src/components/ConverterFeature.tsx:3:16: Unexpected ";"', 'ready timed out; the app read src/components/ConverterFeature.tsx, which does not parse: src/components/ConverterFeature.tsx:3:16: Unexpected ";"']);
  const u = classify(input({ phases: timedOut, sourceFindings: [undeclared] }));
  assert.deepEqual([u?.class, u?.rule, u?.message, u?.evidence[0]], ['app-bug', 'undeclared-import', 'imports undeclared package "dayjs" (src/components/CounterFeature.tsx:3)', 'ready timed out; the app read src/components/CounterFeature.tsx, which imports "dayjs", a package it neither declares nor has installed (src/components/CounterFeature.tsx:3)']);
  // Without findings, a timeout is one.
  assert.deepEqual([classify(input({ phases: timedOut, sourceFindings: [] }))?.rule], ['phase-deadline']);
  // A ready phase that failed on an error of its own is not relabelled: the app's error is the cause,
  // whatever file the app also read (a scanner's); what was found is only noted.
  for (const message of ['app threw before rendering: ReferenceError: window is not defined', 'app did not render: its page answered HTTP 500 (http://app.test/)', 'app did not render after a console error: Failed to load resource: the server responded with a status of 404 (Not Found)']) {
    const failed = classify(input({ phases: failedAt('ready', message), sourceFindings: [syntax] }));
    assert.deepEqual([failed?.class, failed?.rule, failed?.message], ['unknown', 'unmatched', message]);
    assert.equal(failed?.evidence.at(-1), 'the app also read src/components/ConverterFeature.tsx, which does not parse: src/components/ConverterFeature.tsx:3:16: Unexpected ";"');
  }
  // Better evidence wins: the app's own error with a stack through its files; another phase is not the check's.
  const threw = classify(input({ phases: failedAt('ready', 'app threw before rendering: x'), sourceFindings: [syntax], pageErrors: [{ source: 'app', message: 'TypeError: x\n    at run (http://s-1.sandburg.localhost:39303/src/App.tsx:8:3)' }] }));
  assert.deepEqual([threw?.class, threw?.rule], ['app-bug', 'app-error-before-ready']);
  const start = classify(input({ phases: failedAt('start', 'start timed out', undefined, 'timeout'), sourceFindings: [syntax] }));
  assert.deepEqual([start?.class, start?.rule], ['timeout', 'phase-deadline']);
  // Sandburg's own failure (a tab that crashed, an offline cache miss, a download that broke) is
  // classified as it is without the source check's findings, whether the phase timed out or failed.
  // Nor when Sandburg's side or the runtime says why the phase timed out: its own failure (a tab that
  // crashed, a download that broke, in its errors or the runtime's output), a built-in the runtime
  // lacks, a WebAssembly trap, a project the probe found unsupported. The timeout is classified as
  // it is without findings.
  const why: [string, Partial<ClassifyInput>][] = [
    ['an infra error', { infraError: { phase: 'ready', message: 'the tab crashed' } }],
    ['a broken download in the runtime errors', { runtimeErrors: ['npm registry: socket hang up'] }],
    ['a broken download in the runtime output', { runtimeOutput: ["[runtime:stderr] npm error 404 Not Found - GET https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz - Not found"] }],
    // As the runtime's output lines come: with their stream's prefix (a signature anchored at the line's start still counts).
    ['a registry failure in the runtime output', { runtimeOutput: ['[runtime:stderr] npm registry: react: HTTP 503'] }],
    ['a runtime signature', { runtimeErrors: ["Error: Cannot find module 'node:inspector'"] }],
    ['a WebAssembly trap in the runtime output', { runtimeOutput: ['[runtime:stderr] RuntimeError: memory access out of bounds'] }],
    ['an unsupported probe', { probe: { verdict: 'unsupported', reason: 'needs a native addon' } }],
  ];
  for (const [what, over] of why) {
    const without = classify(input({ phases: timedOut, ...over }));
    const withFindings = classify(input({ phases: timedOut, ...over, sourceFindings: [syntax] }));
    assert.notEqual(withFindings?.class, 'app-bug', what);
    assert.deepEqual([withFindings?.class, withFindings?.rule], [without?.class, without?.rule], what);
  }
});

test("a SvelteKit app without src/app.html is an app bug that says so, not an undeclared import of __SERVER__", () => {
  const runtimeOutput = [
    '[runtime:stderr] src/app.html does not exist',
    "[runtime:stderr] 5:31:11 PM [vite] (ssr) Error when evaluating SSR module /node_modules/@sveltejs/kit/src/runtime/server/index.js: Cannot find module '__SERVER__/internal.js' imported from '/app/node_modules/@sveltejs/kit/src/runtime/server/index.js'",
  ];
  const f = classify(input({ checks: [{ ...failedCheck, id: 'server-error', kind: 'console' }], runtimeOutput, declaredDependencies: ['@sveltejs/kit'] }));
  assert.deepEqual([f?.class, f?.rule, f?.message], ['app-bug', 'missing-app-template', 'src/app.html is missing: SvelteKit renders every page into it']);
  // A configured kit.files.appTemplate is named as SvelteKit prints it, whatever its extension, spaces included.
  for (const template of ['src/shell.htm', 'src/page templates/app.html', 'src/template']) {
    const h = classify(input({ checks: [failedCheck], runtimeOutput: [`[runtime:stderr] ${template} does not exist`, runtimeOutput[1]], declaredDependencies: ['@sveltejs/kit'] }));
    assert.deepEqual([h?.rule, h?.message], ['missing-app-template', `${template} is missing: SvelteKit renders every page into it`]);
  }
  // Without SvelteKit's own line, still never a package named "__SERVER__".
  const g = classify(input({ checks: [failedCheck], runtimeOutput: runtimeOutput.slice(1), declaredDependencies: ['@sveltejs/kit'] }));
  assert.notEqual(g?.rule, 'undeclared-import');
});

test("the app's own require of esbuild-wasm it does not declare is an undeclared import; esbuild's WebAssembly build failing is the runtime's", () => {
  // The runtime's shim reads esbuild-wasm from its path: "Cannot find module" is the app's require.
  const f = classify(input({ phases: failedAt('start', "Error: Cannot find module 'esbuild-wasm'\nRequire stack:\n- /app/scripts/build.js") }));
  assert.deepEqual([f?.class, f?.rule, f?.message], ['app-bug', 'undeclared-import', 'imports undeclared package "esbuild-wasm"']);
  const g = classify(input({ phases: failedAt('start', 'Error: esbuild.transformSync() is not available in the browser runtime (esbuild-wasm has no synchronous API there)') }));
  assert.deepEqual([g?.class, g?.rule], ['runtime-unsupported', 'signature:esbuild-wasm']);
});

test('an unresolved import of a package named with capitals is undeclared (a legacy package, a typo), not the runtime', () => {
  const f = (message: string) => classify(input({ phases: failedAt('ready', 'waiting for render'), pageErrors: [{ source: 'app', message }] }));
  for (const [message, pkg] of [
    ["Error: Cannot find module 'JSONStream'", 'JSONStream'],
    ['Failed to resolve module specifier "React". Relative references must start with either "/", "./", or "../".', 'React'],
    ['Failed to resolve import "@Tanstack/react-query" from "src/App.tsx". Does the file exist?', '@Tanstack/react-query'],
  ]) {
    assert.deepEqual([f(message)?.class, f(message)?.rule, f(message)?.message], ['app-bug', 'undeclared-import', `imports undeclared package "${pkg}"`], message);
  }
});

test('an alias that did not resolve ("@/…", "$lib", "~/…") is not an undeclared package', () => {
  for (const specifier of ['@/components/ui/button', '$lib/stores', '~/utils/format', 'virtual:pwa-register']) {
    const f = classify(input({
      phases: failedAt('ready', 'ready: the page did not render'),
      runtimeOutput: [`[runtime:stderr] 12:00:01 [vite] Pre-transform error: Failed to resolve import "${specifier}" from "src/App.tsx". Does the file exist?`],
    }));
    assert.notEqual(f?.rule, 'undeclared-import', `${specifier}: ${f?.message}`);
  }
  // A scoped package is one.
  const g = classify(input({ phases: failedAt('ready', 'x'), runtimeOutput: ['[vite] Pre-transform error: Failed to resolve import "@tanstack/react-query" from "src/App.tsx". Does the file exist?'] }));
  assert.equal(g?.message, 'imports undeclared package "@tanstack/react-query"');
});

test('a stubbed Node.js module is named as a module, not as part of a host', () => {
  const f = (message: string) => classify(input({ phases: failedAt('ready', 'ready: the page did not render'), pageErrors: [{ source: 'app', message }] }));
  assert.notEqual(f('Error: GET https://api.weather.net/v1/today: 501 Not Implemented')?.class, 'runtime-unsupported');
  assert.notEqual(f('Error: fetch http://net.example.org/x: not supported')?.class, 'runtime-unsupported');
  for (const message of ['Error: net.createServer is not supported', "Error: Module 'node:dgram' is not implemented", 'child_process.fork() not implemented', 'node:dns/promises is not implemented']) {
    assert.deepEqual([f(message)?.class, f(message)?.rule], ['runtime-unsupported', 'signature:stubbed-builtin'], message);
  }
});

test("JSON.parse's error for an HTML answer is not a compile error", () => {
  const f = (message: string) => classify(input({ phases: failedAt('ready', 'ready: the page did not render'), pageErrors: [{ source: 'app', message }] }));
  assert.notEqual(f(`SyntaxError: Unexpected token '<', "<!doctype "... is not valid JSON`)?.rule, 'compile-error');
  assert.notEqual(f('SyntaxError: Unexpected token < in JSON at position 0')?.rule, 'compile-error');
  assert.equal(f("SyntaxError: Unexpected token '<'")?.rule, 'compile-error');
  // A bundler's report of the project's .json file that does not parse is one.
  assert.equal(f('Module parse failed: Unexpected token } in JSON at position 12 while parsing near \'{"a": 1,}\'')?.rule, 'compile-error');
  assert.equal(f('[plugin:vite:json] Failed to parse JSON file. Unexpected token } in JSON at position 12')?.rule, 'compile-error');
});

test("a stack through a CDN's script is not the project's own; one the sandbox serves is", () => {
  const f = (stack: string) => classify(input({ phases: failedAt('ready', 'ready: the page did not render'), pageErrors: [{ source: 'app', message: 'TypeError: x is undefined', stack }] }))?.rule;
  for (const url of ['https://cdn.jsdelivr.net/npm/alpinejs@3.14.1/dist/cdn.min.js', 'https://unpkg.com/htmx.org@2.0.4/dist/htmx.js', 'https://esm.sh/v135/preact@10.19.3/es2022/preact.mjs']) {
    assert.notEqual(f(`TypeError: x is undefined\n    at r (${url}:5:1234)`), 'app-error-before-ready', url);
  }
  assert.equal(f('TypeError: x is undefined\n    at r (http://r-1-ref.sandburg.localhost:41234/src/main.js?t=1:5:12)'), 'app-error-before-ready');
  assert.notEqual(f('TypeError: x is undefined\n    at r (http://s-1.sandburg.localhost:39303/node_modules/.vite/deps/alpinejs.js:5:12)'), 'app-error-before-ready');
  // The runtime's own modules behind the sandbox's /__virtual__/<port>/ prefix are not the project's either.
  for (const path of ['@id/runtime.js', '@fs/app/node_modules/x/y.js', '@vite/client.js', '__sandburg/host.js']) {
    assert.notEqual(f(`TypeError: x is undefined\n    at r (http://r-1.sandburg.localhost:39303/__virtual__/5173/${path}:5:12)`), 'app-error-before-ready', path);
  }
  assert.equal(f('TypeError: x is undefined\n    at App (http://r-1.sandburg.localhost:39303/__virtual__/5173/src/App.tsx:3:9)'), 'app-error-before-ready');
});

test("SvelteKit's missing template is the path on the line closest above the failed request, not another tool's", () => {
  const server = "[runtime:stderr] 5:31:11 PM [vite] (ssr) Error when evaluating SSR module /node_modules/@sveltejs/kit/src/runtime/server/index.js: Cannot find module '__SERVER__/internal.js' imported from '/app/node_modules/@sveltejs/kit/src/runtime/server/index.js'";
  const f = (lines: string[]) => classify(input({ checks: [failedCheck], runtimeOutput: lines, declaredDependencies: ['@sveltejs/kit'] }));
  const g = f(['[runtime:stdout] [dotenv] .env.local does not exist', '[runtime:stderr] Error: src/app.html does not exist', '[runtime:stderr]     at load_template (/app/node_modules/@sveltejs/kit/src/core/config/index.js:82:9)', server, '[runtime:stderr] cache.json does not exist']);
  assert.deepEqual([g?.rule, g?.message], ['missing-app-template', 'src/app.html is missing: SvelteKit renders every page into it']);
  // A message, not a path, is no template.
  assert.notEqual(f(['[runtime:stderr] [vite] warning: the cache does not exist', server])?.rule, 'missing-app-template');
  assert.notEqual(f(['[runtime:stderr] cache does not exist', server])?.rule, 'missing-app-template');
});

test("classifying cannot stall the host: the app's long texts take linear time", () => {
  // Each took seconds before (a pattern backtracked over the rest of the text from each match): the
  // stubbed-built-in signature 8 s on 256 KB, the project-frame pattern 7 s on 100 stacks of 16 KB,
  // the broken-download signature 0.8 s on 64 KB (more than 10 s on 256 KB).
  const n = 256 * 1024;
  const long = (s: string, length = n) => s.repeat(Math.ceil(length / s.length)).slice(0, length);
  const cases: Partial<ClassifyInput>[] = [
    { phases: failedAt('ready', long('net ')) },
    { phases: failedAt('ready', 'x'), pageErrors: Array.from({ length: 100 }, () => ({ source: 'app' as const, message: 'TypeError: x', stack: long('http://a/', 16_384) })) },
    { phases: failedAt('ready', 'x'), pageErrors: Array.from({ length: 100 }, () => ({ source: 'app' as const, message: 'TypeError: x', stack: long('http://a.sandburg.localhost/', 16_384) })) },
    { phases: failedAt('ready', `404 Not Found - GET https://registry.npmjs.org/${long('/-/')}`) },
    { phases: failedAt('ready', long('esbuild ')) },
  ];
  for (const over of cases) {
    const started = performance.now();
    classify(input(over));
    const ms = performance.now() - started;
    assert.ok(ms < 2_000, `took ${ms.toFixed(0)} ms`);
  }
});
