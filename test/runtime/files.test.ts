import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { CHANNEL_OPEN, hostAsked, INSTALL_KEY, RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

const install = {
  files: {
    'node_modules/bundled/package.json': JSON.stringify({ name: 'bundled', main: 'index.js' }),
    'node_modules/bundled/index.js': `module.exports = 'from the bundle';`,
    'node_modules/single/package.json': JSON.stringify({ name: 'single', main: 'index.js' }),
    'node_modules/single/index.js': `module.exports = 'asked for on its own';`,
  },
  bundled: ['node_modules/bundled/package.json', 'node_modules/bundled/index.js'],
};

// A program and its thread each load a package the preload bundle has and one it lacks; the
// second is required once the file channel is open (the harness holds it until the program asks).
const program = {
  'main.js': `
    ${CHANNEL_OPEN}
    const { Worker } = require('worker_threads');
    console.log('main:', require('bundled'));
    channelOpen().then(() => {
      console.log('main:', require('single'));
      const w = new Worker('/app/thread.js');
      w.on('message', (m) => console.log('thread:', m));
    });`,
  'thread.js': `
    const { parentPort } = require('worker_threads');
    parentPort.postMessage(require('bundled') + ', ' + require('single'));`,
};

/** What the program prints. */
const programPrints = 'main: from the bundle\nmain: asked for on its own\nthread: from the bundle, asked for on its own\n';

/** Both runtimes have told the host what they read of the bundle, and the program has printed it all (the thread does not exit: see threads.ts). */
const bothReported = ({ asked, stdout }: { asked: string[]; stdout: string }) => asked.filter((a) => a.includes('/read?')).length >= 2 && stdout === programPrints;

test('installed files: the preload bundle, shared with threads, and single files over the file channel', async () => {
  const out = await h.runInstalled(program, install, '/app/main.js', { holdChannel: true, until: bothReported });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, programPrints);
  const nm = `/__sandburg/nm/${INSTALL_KEY}`;
  // The thread reads the bundled package in its parent's shared memory, and asks for the rest
  // through its parent's channel; nothing installed is asked for over HTTP but the bundle. Each
  // runtime tells the host which of the bundle's files it read (see noteRead).
  const read = `ws ${nm}/read?files=${encodeURIComponent('f/node_modules/bundled/package.json\nt/node_modules/bundled/index.js')}`;
  assert.deepEqual(h.asked.filter((a) => a.includes('/nm/')).sort(), [
    `ws ${nm}/f/node_modules/single/package.json?ahead=1`,
    `ws ${nm}/f/node_modules/single/package.json?ahead=1`,
    read,
    read,
    `ws ${nm}/t/node_modules/single/index.js?ahead=1`,
    `ws ${nm}/t/node_modules/single/index.js?ahead=1`,
  ]);
  assert.equal(h.asked.filter((a) => a.startsWith('http /__sandburg/preload/')).length, 1);
});

test('installed files: what a runtime read before its file channel opened is told to the host once it is open', async () => {
  // The read is reported 500 ms after it (noteRead); the channel opens only after that, when the
  // program asks for it. Before, such a report was dropped: a run whose channel opened late (a
  // loaded machine) left out of its install's next bundle the files it read first.
  const main = { 'main.js': `${CHANNEL_OPEN}\nconsole.log(require('bundled'));\nsetInterval(() => {}, 1000);\nsetTimeout(channelOpen, 700);` };
  const out = await h.runInstalled(main, install, '/app/main.js', { holdChannel: true, until: ({ asked, stdout }) => asked.some((a) => a.includes('/read?')) && stdout === 'from the bundle\n' });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'from the bundle\n');
  assert.deepEqual(h.asked.filter((a) => a.startsWith('ws ')), [`ws /__sandburg/nm/${INSTALL_KEY}/read?files=${encodeURIComponent('f/node_modules/bundled/package.json\nt/node_modules/bundled/index.js')}`]);
});

test('installed files: a file channel that fails before it opens is tried again, and what was read is told over it', async () => {
  // Its connection closes before the host answers. Before, the helper dropped the run's first reports
  // and the run went on over HTTP without a channel: the test above failed so on a loaded Windows runner.
  const main = { 'main.js': `${CHANNEL_OPEN}\nconsole.log(require('bundled'));\nsetInterval(() => {}, 1000);\nsetTimeout(channelOpen, 700);` };
  const out = await h.runInstalled(main, install, '/app/main.js', { holdChannel: true, dropChannels: 2, until: ({ asked, stdout }) => asked.some((a) => a.includes('/read?')) && stdout === 'from the bundle\n' });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'from the bundle\n');
  assert.deepEqual(h.asked.filter((a) => a.includes('/read?')), [`ws /__sandburg/nm/${INSTALL_KEY}/read?files=${encodeURIComponent('f/node_modules/bundled/package.json\nt/node_modules/bundled/index.js')}`]);
});

test('installed files: what was read is told over HTTP when the file channel never opens', async () => {
  const main = { 'main.js': `console.log(require('bundled'));\nsetInterval(() => {}, 1000);` };
  const out = await h.runInstalled(main, install, '/app/main.js', { dropChannels: Infinity, until: ({ asked, stdout }) => asked.some((a) => a.includes('/read?')) && stdout === 'from the bundle\n' });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'from the bundle\n');
  assert.deepEqual(h.asked.filter((a) => a.includes('/read?')), [`http /__sandburg/nm/${INSTALL_KEY}/read?files=${encodeURIComponent('f/node_modules/bundled/package.json\nt/node_modules/bundled/index.js')}`]);
});

test('installed files: raw files read one after another come with the files after them in their directory', async () => {
  const icons = {
    files: {
      'node_modules/icons/package.json': JSON.stringify({ name: 'icons' }),
      'node_modules/icons/esm/a.js': 'A',
      'node_modules/icons/esm/a.js.map': 'A-map',
      'node_modules/icons/esm/b.js': 'B',
      'node_modules/icons/esm/c.js': 'C',
      'node_modules/icons/esm/d.js': 'D',
    },
    bundled: [],
  };
  // Read out of order once the channel is open, as a bundler does: c.js comes with d.js; a.js with
  // a.js.map and b.js, up to c.js (the runtime has it); each file is read once, and its use told.
  // The program stays (an interval) until the host has heard of the three files' use.
  const main = {
    'main.js': `
      ${CHANNEL_OPEN}
      const fs = require('fs');
      setInterval(() => {}, 1000);
      channelOpen().then(() => {
        const read = (f) => fs.readFileSync('/app/node_modules/icons/esm/' + f, 'utf8');
        console.log(['c.js', 'a.js', 'd.js', 'b.js', 'a.js.map'].map(read).join(' '));
      });`,
  };
  // The uses are told as the files are read, before the program prints them: the run ends on both.
  const printed = 'C A D B A-map\n';
  const out = await h.runInstalled(main, icons, '/app/main.js', { holdChannel: true, until: ({ asked, stdout }) => asked.filter((a) => a.includes('used=1')).length >= 3 && stdout === printed });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, printed);
  const nm = `/__sandburg/nm/${INSTALL_KEY}/f/node_modules/icons/esm`;
  assert.deepEqual(h.asked.filter((a) => a.includes('/icons/esm/')).sort(), [
    `ws ${nm}/a.js.map?used=1`,
    `ws ${nm}/a.js?ahead=1&until=c.js`,
    `ws ${nm}/b.js?used=1`,
    `ws ${nm}/c.js?ahead=1`,
    `ws ${nm}/d.js?used=1`,
  ]);
});

test('installed files: modules pushed with a transformed file are loaded without asking, and their use told', async () => {
  const tool = {
    files: {
      'node_modules/tool/package.json': JSON.stringify({ name: 'tool', main: 'index.js' }),
      'node_modules/tool/index.js': `module.exports = 'tool ' + require('./a.js');`,
      'node_modules/tool/a.js': `module.exports = 'a ' + require('./b.js');`,
      'node_modules/tool/b.js': `module.exports = 'b';`,
    },
    bundled: [],
    pushes: { 'node_modules/tool/index.js': ['node_modules/tool/a.js', 'node_modules/tool/b.js'] },
  };
  const main = { 'main.js': `${CHANNEL_OPEN}\nsetInterval(() => {}, 1000);\nchannelOpen().then(() => console.log(require('tool')));` };
  const printed = 'tool a b\n';
  const out = await h.runInstalled(main, tool, '/app/main.js', { holdChannel: true, until: ({ asked, stdout }) => asked.filter((a) => a.includes('used=1')).length >= 2 && stdout === printed });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, printed);
  const nm = `/__sandburg/nm/${INSTALL_KEY}/t/node_modules/tool`;
  assert.deepEqual(h.asked.filter((a) => a.includes('/t/')).sort(), [`ws ${nm}/a.js?used=1`, `ws ${nm}/b.js?used=1`, `ws ${nm}/index.js?ahead=1`]);
});

// next dev writes its server's chunks, then requires them once it has compiled the client: the
// runtime has them compiled as they are written (compile-ahead.ts), and uses that compile only for
// the file as it was written.
// It requires them once the file channel is open and, with `ahead`, once the host was asked to
// compile the two files as written (a compile still going is waited for: compiledAhead).
const writesChunks = (ahead: boolean) => ({
  'main.js': `
    ${CHANNEL_OPEN}
    ${hostAsked(h.port)}
    const fs = require('fs');
    const dir = '/app/.next/dev/server';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dir + '/chunk.js', 'module.exports = async () => "written";');
    fs.writeFileSync(dir + '/other.js', 'module.exports = async () => "first";');
    channelOpen().then(() => ${ahead ? `hostAsked('http POST /__sandburg/compile?path=' + dir + '/', 2)` : 'undefined'}).then(() => {
      // The host is asked for this file now: what it was asked before came first.
      require('single');
      fs.writeFileSync(dir + '/other.js', 'module.exports = async () => "changed";');
      Promise.all([require(dir + '/chunk.js')(), require(dir + '/other.js')()]).then((r) => {
        console.log(r.join(' '));
        process.exit(0);
      });
    });`,
});

test('installed files: CommonJS files written under the directories named are compiled as they are written, and only used as written', async () => {
  // A compile ahead goes over HTTP (compile-ahead.ts); one when a file is required, over the file channel.
  const compiles = (file: string) =>
    h.asked.flatMap((a, i) => (a === `http POST /__sandburg/compile?path=/app/.next/dev/server/${file}` || (a.startsWith('ws /__sandburg/compile?') && a.includes(`path=${encodeURIComponent(`/app/.next/dev/server/${file}`)}`)) ? [i] : []));
  const marker = () => h.asked.findIndex((a) => a.includes('node_modules/single/'));
  let out = await h.runInstalled(writesChunks(true), install, '/app/main.js', { compileAhead: ['.next/dev/server'] });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'written changed\n');
  assert.equal(compiles('chunk.js').length, 1);
  assert.ok(compiles('chunk.js')[0] < marker(), h.asked.join('\n'));
  // other.js as first written, then again once it changed (the first compile is not used).
  assert.equal(compiles('other.js').length, 2);
  assert.ok(compiles('other.js')[0] < marker() && compiles('other.js')[1] > marker(), h.asked.join('\n'));
  // Without: compiled when required.
  out = await h.runInstalled(writesChunks(false), install, '/app/main.js');
  assert.equal(out.stdout, 'written changed\n');
  assert.ok(compiles('chunk.js')[0] > marker(), h.asked.join('\n'));
});

test('installed files: a CommonJS file required as soon as written does not wait for a compile helper that has not started', async () => {
  // As next dev's Pages Router does: its chunks are written and required in one go. A worker the
  // runtime starts does not start while the runtime blocks, so waiting for it would wait it out.
  const main = {
    'main.js': `
      const fs = require('fs');
      fs.mkdirSync('/app/.next/server', { recursive: true });
      fs.writeFileSync('/app/.next/server/page.js', 'module.exports = async () => "now";');
      const t0 = Date.now();
      require('/app/.next/server/page.js')().then((v) => {
        console.log(v, Date.now() - t0 < 5000);
        process.exit(0);
      });`,
  };
  const out = await h.runInstalled(main, install, '/app/main.js', { compileAhead: ['.next/server'] });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'now true\n');
});

test('installed files: a request for an installed file the host fails (503) is made again, not taken for a missing file', async () => {
  // A busy host's failed answer made a thread's require('@napi-rs/wasm-runtime') fail with MODULE_NOT_FOUND.
  const main = { 'main.js': `console.log(require('single'));` };
  const out = await h.runInstalled(main, install, '/app/main.js', { failOnce: ['node_modules/single/package.json'] });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'asked for on its own\n');
  const asked = h.asked.filter((a) => a.includes('node_modules/single/package.json'));
  assert.ok(asked.length >= 2, asked.join('\n'));
});

test('installed files: a preload bundle the page downloaded is not requested again', async () => {
  const out = await h.runInstalled(program, install, '/app/main.js', { prefetch: true, holdChannel: true, until: bothReported });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, programPrints);
  // One request for the bundle: the page's.
  assert.deepEqual(h.asked.filter((a) => a.startsWith('http /__sandburg/preload/')).map((a) => a.endsWith('?by=page')), [true]);
  assert.deepEqual(h.asked.filter((a) => a.startsWith('http /__sandburg/nm/')), []);
});

test('installed files: a file downloaded on the side is downloaded once when the program reads it as it starts', async () => {
  // A large file the preload bundle only names (a WebAssembly binary), read by the program before it
  // yields to the event loop once: the runtime's file helper, started while the runtime waited for
  // its init, downloads it, and the read waits for that download instead of making its own.
  const big = {
    files: { ...install.files, 'node_modules/big/big.wasm': 'w'.repeat(200_000) },
    bundled: install.bundled,
    side: ['node_modules/big/big.wasm'],
  };
  // Running past the runtime's report of what it read (batched for 500 ms).
  const main = { 'main.js': `console.log(require('fs').readFileSync('/app/node_modules/big/big.wasm', 'utf8').length + ' ' + require('bundled')); setTimeout(() => {}, 2000);` };
  // The read is reported (the helper's download is not one, see unmarkRead in adapters/node/index.ts).
  const reported = ({ asked }: { asked: string[] }) => asked.some((a) => a.includes('/read?') && a.includes(encodeURIComponent('f/node_modules/big/big.wasm')));
  const out = await h.runInstalled(main, big, '/app/main.js', { prefetch: true, prepare: 300, until: reported });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, '200000 from the bundle\n');
  // By the helper (?side=1).
  assert.deepEqual(h.asked.filter((a) => a.includes('big.wasm') && !a.includes('/read?')), [`http /__sandburg/nm/${INSTALL_KEY}/f/node_modules/big/big.wasm?side=1`]);
  assert.ok(reported(h));
});

test('installed files: a WebAssembly binary downloaded on the side is compiled there, and new WebAssembly.Module of its bytes is that module', async () => {
  // A valid module with a custom section for padding (bytes under 0x80: the harness serves text).
  const wasm = (pad: string) => '\0asm\x01\0\0\0' + '\0' + String.fromCharCode(100) + '\x01x' + pad.repeat(98);
  const big = {
    files: { ...install.files, 'node_modules/big/big.wasm': wasm('p'), 'node_modules/big/other.wasm': wasm('q'), 'node_modules/big/same.wasm': wasm('r') },
    bundled: [...install.bundled, 'node_modules/big/other.wasm'],
    side: ['node_modules/big/big.wasm', 'node_modules/big/same.wasm'],
  };
  const main = {
    'main.js': `const fs = require('fs');
// The program reads the bundle first (Next.js has loaded hundreds of files by then), which names the binary.
const bundled = require('bundled');
(async () => {
  // What Next.js waits for before it loads its bindings (SOURCE_PATCHES).
  await globalThis[Symbol.for('sandburg.wasmCompiled')]();
  const bytes = fs.readFileSync('/app/node_modules/big/big.wasm');
  const a = new WebAssembly.Module(bytes);
  const b = new WebAssembly.Module(new Uint8Array(bytes));
  // The same length, other bytes: compiled here.
  const c = new WebAssembly.Module(fs.readFileSync('/app/node_modules/big/other.wasm'));
  // Another binary on the side, of the same length: its own module.
  const same = fs.readFileSync('/app/node_modules/big/same.wasm');
  const d = new WebAssembly.Module(same);
  const sections = (m) => new TextDecoder().decode(WebAssembly.Module.customSections(m, 'x')[0]).slice(0, 1);
  // A byte the program changed in its copy, past the header: compiled here, of what it was given.
  const changed = new Uint8Array(bytes);
  changed[changed.length - 50] = 'z'.charCodeAt(0);
  const e = new WebAssembly.Module(changed);
  // Compile options (builtins, importedStringConstants) go to the native constructor: not the side's module.
  const withOptions = new WebAssembly.Module(bytes, { builtins: [] });
  let called = 'no error';
  try { WebAssembly.Module(bytes); } catch (e) { called = e.constructor.name; }
  console.log(a === b && a !== withOptions && withOptions instanceof WebAssembly.Module, a !== c, a !== d && sections(d) === 'r' && d === new WebAssembly.Module(same), a !== e, a instanceof WebAssembly.Module, WebAssembly.Module.customSections(a, 'x').length, called, bundled);
})();`,
  };
  const out = await h.runInstalled(main, big, '/app/main.js', { prefetch: true, prepare: 300 });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, 'true true true true true 1 TypeError from the bundle\n');
});

test("installed files: a loader gets the module of an installed binary compiled on the side without reading it, and only while it is as installed", async () => {
  const wasm = (pad: string) => '\0asm\x01\0\0\0' + '\0' + String.fromCharCode(100) + '\x01x' + pad.repeat(98);
  const big = {
    files: { ...install.files, 'node_modules/big/big.wasm': wasm('p'), 'node_modules/big/other.wasm': wasm('q'), 'node_modules/big/same.wasm': wasm('r') },
    bundled: [...install.bundled, 'node_modules/big/other.wasm'],
    side: ['node_modules/big/big.wasm', 'node_modules/big/same.wasm'],
  };
  const main = {
    'main.js': `const fs = require('fs');
const bundled = require('bundled');
(async () => {
  await globalThis[Symbol.for('sandburg.wasmCompiled')]();
  // What Turbopack's loader asks first (SOURCE_PATCHES).
  const compiled = globalThis[Symbol.for('sandburg.compiledWasm')];
  const sections = (m) => new TextDecoder().decode(WebAssembly.Module.customSections(m, 'x')[0]).slice(0, 1);
  // Not compiled on the side, not a path, not absolute, not normal: read as usual.
  const none = [compiled('/app/node_modules/big/other.wasm'), compiled(42), compiled('node_modules/big/big.wasm'), compiled('/app/node_modules/big/../big/big.wasm')];
  const a = compiled('/app/node_modules/big/big.wasm');
  // A binary the program wrote is not the installed one.
  fs.writeFileSync('/app/node_modules/big/same.wasm', fs.readFileSync('/app/node_modules/big/other.wasm'));
  const written = compiled('/app/node_modules/big/same.wasm');
  // big.wasm is not read here: the hook alone reports it read.
  console.log(a instanceof WebAssembly.Module && sections(a), none.every((m) => m === undefined), written, sections(new WebAssembly.Module(fs.readFileSync('/app/node_modules/big/same.wasm'))), bundled);
  setTimeout(() => {}, 2000);
})();`,
  };
  // Reported as read all the same: the next run's preload bundle names it, for the page to compile it.
  const printed = 'p true undefined q from the bundle\n';
  const reported = ({ asked }: { asked: string[] }) => asked.some((a) => a.includes('/read?') && a.includes(encodeURIComponent('f/node_modules/big/big.wasm')));
  const out = await h.runInstalled(main, big, '/app/main.js', { prefetch: true, prepare: 300, until: (state) => state.stdout === printed && reported(state) });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, printed);
  assert.ok(reported(h));
  // Nothing downloaded big.wasm again for a read.
  assert.deepEqual(h.asked.filter((a) => a.includes('big.wasm') && !a.includes('/read?') && !a.includes('?side=1')), []);
});

for (const delay of [300, 1000]) {
  test(`installed files: a file downloaded on the side is downloaded once when the file helper starts ${delay} ms late`, async () => {
    // As on a loaded machine: the helper, prepared before init, spins before it handles a message, so
    // it has not started by the program's first read; the runtime takes the file itself, and the
    // helper, once it starts, does not download it again. The program runs on past the helper's start.
    const big = {
      files: { ...install.files, 'node_modules/big/big.wasm': 'w'.repeat(200_000) },
      bundled: install.bundled,
      side: ['node_modules/big/big.wasm'],
    };
    const main = { 'main.js': `console.log(require('fs').readFileSync('/app/node_modules/big/big.wasm', 'utf8').length + ' ' + require('bundled')); setTimeout(() => process.exit(0), ${delay + 1000});` };
    const out = await h.runInstalled(main, big, '/app/main.js', { prefetch: true, prepare: 300, helperDelay: delay });
    assert.equal(out.fatal, null);
    assert.equal(out.stdout, '200000 from the bundle\n');
    // Once: by the runtime, or by the helper (?side=1) if it started before the read gave up on it.
    const downloads = h.asked.filter((a) => a.includes('big.wasm') && !a.includes('/read?'));
    assert.equal(downloads.length, 1, downloads.join('\n'));
    assert.match(downloads[0], new RegExp(`^http /__sandburg/nm/${INSTALL_KEY}/f/node_modules/big/big\\.wasm(\\?side=1)?$`));
  });
}

test('threads: a napi-rs WebAssembly thread (wasi-worker.mjs) boots no spare runtimes; another thread does', async () => {
  // Each thread loads worker_threads, as napi-rs' wasi-worker.mjs does. emnapi's threads ask the
  // thread that loaded the build to spawn more, so spares of their own are never taken.
  // A thread says it is up only once the host answered a request it made after loading
  // worker_threads: the spares it started, if any, were asked for before that request was made.
  const thread = `
    const { parentPort } = require('worker_threads');
    require('http').get('http://fetch.localhost:${h.port}/__test/count?key=thread-up', (res) => {
      res.resume();
      res.on('end', () => parentPort.postMessage('up'));
    });`;
  const warm = await h.page.evaluate(() => Math.min(8, Math.max(2, navigator.hardwareConcurrency || 4)));
  const started = (asked: string[]) => asked.filter((a) => a === 'http /__sandburg/node-spare.js').length;
  // The run ends once the thread is up and the host was asked for the spares the run is to start
  // at least: `least` of them (more are counted as they come, and fail the comparison below).
  const spares = async (entry: string, least: number) => {
    const files = { ...install.files, [`node_modules/${entry}`]: thread };
    const main = {
      'main.js': `
        ${CHANNEL_OPEN}
        const { Worker } = require('worker_threads');
        setInterval(() => {}, 1000);
        channelOpen().then(() => {
          const w = new Worker('/app/node_modules/${entry}');
          w.on('message', (m) => console.log(m));
        });`,
    };
    const out = await h.runInstalled(main, { files, bundled: [] }, '/app/main.js', { until: ({ asked, stdout }) => stdout === 'up\n' && started(asked) >= least });
    assert.equal(out.fatal, null);
    assert.equal(out.stdout, 'up\n');
    return started(h.asked);
  };
  // The program's spares and the one that replaces the thread's (warm + 1) are the same in both runs.
  const other = await spares('@demo/tool/worker.mjs', 2 * warm + 1);
  const wasi = await spares('@demo/tool-wasm32-wasi/wasi-worker.mjs', warm + 1);
  assert.equal(other - wasi, warm, `spares started: ${other} with another thread, ${wasi} with a WebAssembly thread`);
});

test("the runtime's compiles go over the file channel once it is open, with their errors", async () => {
  // An ES module over ~131 KB (Chromium sends it in fragments; under COMPILE_POST_MAX) and a TypeScript file that does not parse.
  const main = {
    'main.js': `
      ${CHANNEL_OPEN}
      channelOpen().then(() => {
        console.log(require('./big.mjs').size);
        try {
          require('./bad.ts');
        } catch (e) {
          console.log(e.code, /Expected/.test(e.message));
        }
        process.exit(0);
      });`,
    'big.mjs': `export const size = ${JSON.stringify('x'.repeat(200_000))}.length;\n`,
    'bad.ts': 'const = 1;\n',
  };
  const out = await h.runInstalled(main, { files: {}, bundled: [] }, '/app/main.js');
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, '200000\nERR_COMPILE true\n');
  // Not main.js' own compile (its channelOpen is an async function): it starts while the channel opens, over either.
  const compiles = h.asked.filter((a) => a.includes('/__sandburg/compile') && !/[?&]path=(\/|%2F)app(\/|%2F)main\.js(&|$)/.test(a));
  assert.deepEqual(compiles.map((a) => a.split('?')[0]), ['ws /__sandburg/compile', 'ws /__sandburg/compile']);
});

test('installed files over the channel\'s bound are asked for over HTTP at once', async () => {
  const big = 'x'.repeat((1 << 20) + 1);
  const install = {
    files: {
      'node_modules/big/package.json': JSON.stringify({ name: 'big' }),
      'node_modules/big/blob.bin': big,
      'node_modules/big/small.bin': 'small',
    },
    bundled: [],
  };
  const main = {
    'main.js': `
      ${CHANNEL_OPEN}
      const fs = require('fs');
      channelOpen().then(() => {
        console.log(fs.readFileSync('/app/node_modules/big/blob.bin', 'utf8').length + ' ' + fs.readFileSync('/app/node_modules/big/small.bin', 'utf8'));
        process.exit(0);
      });`,
  };
  const out = await h.runInstalled(main, install, '/app/main.js');
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, `${big.length} small\n`);
  const nm = `/__sandburg/nm/${INSTALL_KEY}/f/node_modules/big`;
  // Not over the channel first (whose answer would be "too large", status 0), then over HTTP.
  assert.deepEqual(h.asked.filter((a) => a.includes(`${nm}/blob.bin`)), [`http ${nm}/blob.bin`]);
  assert.ok(h.asked.some((a) => a.startsWith(`ws ${nm}/small.bin`)));
});

test('installed files: the bundle files a runtime read are told in reports that fit a frame of the file channel', async () => {
  // 100 files with long paths (~800 characters each): reports of 100 files were one 80 KB frame,
  // over the channel's MAX_FRAME, and the host closed the channel (later files came over HTTP).
  const dir = `node_modules/long/${Array.from({ length: 4 }, (_, i) => String(i).repeat(200)).join('/')}`;
  const names = Array.from({ length: 100 }, (_, i) => `${dir}/f${i}.js`);
  const files: Record<string, string> = { 'node_modules/single/package.json': install.files['node_modules/single/package.json'], 'node_modules/single/index.js': install.files['node_modules/single/index.js'] };
  for (const [i, name] of names.entries()) files[name] = `module.exports = ${i};`;
  // Once the channel is open, the program reads the files; once the host has their first report (a
  // frame over the bound would have closed the channel instead), it requires a file the bundle
  // lacks, and stays (an interval) until the host has the reports of all 100.
  const main = {
    'main.js': `
      ${CHANNEL_OPEN}
      ${hostAsked(h.port)}
      setInterval(() => {}, 1000);
      channelOpen().then(() => {
        let sum = 0;
        for (let i = 0; i < 100; i++) sum += require('/app/${dir}/f' + i + '.js');
        console.log(sum);
        return hostAsked('/read?files=');
      }).then(() => console.log(require('single')));`,
  };
  const printed = '4950\nasked for on its own\n';
  const reports = (asked: string[]) => asked.filter((a) => a.startsWith(`ws /__sandburg/nm/${INSTALL_KEY}/read?files=`)).flatMap((a) => decodeURIComponent(a.slice(a.indexOf('=') + 1)).split('\n'));
  const out = await h.runInstalled(main, { files, bundled: names }, '/app/main.js', { until: ({ asked, stdout }) => stdout === printed && reports(asked).length >= names.length });
  assert.equal(out.fatal, null);
  assert.equal(out.stdout, printed);
  assert.deepEqual(reports(h.asked).sort(), names.map((n) => `t/${n}`).sort());
  assert.deepEqual(h.asked.filter((a) => a.startsWith('http /__sandburg/nm/')), []);
});
