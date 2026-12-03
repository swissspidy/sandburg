import fs from 'node:fs';
import { createRequire } from 'node:module';
import { WASI } from 'node:wasi';
import { parentPort, threadId, Worker } from 'node:worker_threads';
const require = createRequire(import.meta.url);
const { instantiateNapiModuleSync, MessageHandler, getDefaultContext } = require('@napi-rs/wasm-runtime');
const { createReadCustomSection, wasiOptions } = require('./shared.cjs');

if (parentPort) parentPort.on('message', (data) => globalThis.onmessage({ data }));
Object.assign(globalThis, {
  self: globalThis, require, Worker,
  // napi-rs's worker template: emnapi loads worker scripts with importScripts where it has it.
  // oxlint-disable-next-line no-eval
  importScripts(f) { (0, eval)(fs.readFileSync(f, 'utf8') + '//# sourceURL=' + f); },
  postMessage(msg) { parentPort?.postMessage(msg); },
});

const handler = new MessageHandler({
  onLoad({ wasmModule, wasmMemory }) {
    const t = Date.now();
    if (process.env.NEXT_SWC_WASI_DEBUG) fs.writeSync(2, `[wasi-worker ${t % 1000000}] load\n`);
    try { return instantiateNapiModuleSync(wasmModule, {
      childThread: true,
      wasi: new WASI(wasiOptions()),
      context: getDefaultContext(),
      overwriteImports(importObject) {
        if (process.env.NEXT_SWC_WASI_DEBUG && importObject.wasi?.['thread-spawn']) {
      const spawn = importObject.wasi['thread-spawn'];
      importObject.wasi['thread-spawn'] = (arg) => { const r = spawn(arg); require('node:fs').writeSync(2, `[thread-spawn from worker ${require('node:worker_threads').threadId}] -> ${r}\n`); return r; };
    }
    importObject.env = {
          ...importObject.env, ...importObject.napi, ...importObject.emnapi, memory: wasmMemory,
          read_custom_section: createReadCustomSection(() => wasmModule, () => wasmMemory),
        };
      },
    }); } finally { if (process.env.NEXT_SWC_WASI_DEBUG) fs.writeSync(2, `[wasi-worker ${Date.now() % 1000000}] loaded in ${Date.now() - t} ms\n`); }
  },
});
globalThis.onmessage = (e) => {
  const t = e.data?.__emnapi__?.type;
  if (process.env.NEXT_SWC_WASI_DEBUG) fs.writeSync(2, `[wasi-worker ${Date.now() % 1000000} node#${threadId}] msg ${t}${t === 'start' ? ' tid=' + e.data.__emnapi__.payload.tid : ''}\n`);
  try { handler.handle(e); } finally { if (t === 'start' && process.env.NEXT_SWC_WASI_DEBUG) fs.writeSync(2, `[wasi-worker ${Date.now() % 1000000} node#${threadId}] thread returned\n`); }
};
