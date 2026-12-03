/* Loads next-napi-bindings built for wasm32-wasip1-threads (Turbopack + SWC) as napi bindings. */
const fs = require('node:fs');
const path = require('node:path');
const { WASI } = require('node:wasi');
const { Worker } = require('node:worker_threads');
const { getDefaultContext, instantiateNapiModuleSync, createOnMessage } = require('@napi-rs/wasm-runtime');
const { INITIAL_PAGES, MAXIMUM_PAGES, createReadCustomSection, wasiOptions } = require('./shared.cjs');

const dbg = (...a) => process.env.NEXT_SWC_WASI_DEBUG && fs.writeSync(2, `[next-swc wasi ${Date.now() % 1000000}] ${a.join(' ')}\n`);
const wasmPath = process.env.NEXT_SWC_WASI_PATH || path.join(__dirname, 'next-swc.wasm');
const t0 = performance.now();
const module_ = new WebAssembly.Module(fs.readFileSync(wasmPath));
if (process.env.NEXT_SWC_WASI_DEBUG) console.error(`[next-swc wasi] compiled ${wasmPath} in ${(performance.now() - t0).toFixed(0)} ms`);
const memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAXIMUM_PAGES, shared: true });

const { napiModule } = instantiateNapiModuleSync(module_, {
  context: getDefaultContext(),
  asyncWorkPoolSize: Number(process.env.NAPI_RS_ASYNC_WORK_POOL_SIZE ?? process.env.UV_THREADPOOL_SIZE) || 4,
  // Reused workers never ran the next thread they were handed: a blocking-pool thread then never
  // started and Tokio waited ~300 s on it. A fresh Worker per thread costs ~30-60 ms.
  reuseWorker: false,
  wasi: new WASI(wasiOptions()),
  onCreateWorker() {
    dbg("onCreateWorker");
    const worker = new Worker(path.join(__dirname, 'wasi-worker.mjs'), { env: process.env });
    worker.onmessage = ({ data }) => createOnMessage(fs)(data);
    for (const s of Object.getOwnPropertySymbols(worker)) {
      const d = String(s);
      if (d.includes('kPublicPort') || d.includes('kHandle')) worker[s].ref = () => {};
    }
    worker.unref();
    return worker;
  },
  overwriteImports(importObject) {
    dbg("overwriteImports");
    if (process.env.NEXT_SWC_WASI_DEBUG && importObject.wasi?.['thread-spawn']) {
      const spawn = importObject.wasi['thread-spawn'];
      importObject.wasi['thread-spawn'] = (arg) => { const r = spawn(arg); require('node:fs').writeSync(2, `[thread-spawn from main ${require('node:worker_threads').threadId}] -> ${r}\n`); return r; };
    }
    importObject.env = {
      ...importObject.env, ...importObject.napi, ...importObject.emnapi, memory,
      read_custom_section: ((f) => (...a) => { const r = f(...a); dbg("read_custom_section ->", r); return r; })(createReadCustomSection(() => module_, () => memory)),
    };
    return importObject;
  },
  beforeInit({ instance }) {
    dbg("beforeInit");
    for (const name of Object.keys(instance.exports)) if (name.startsWith("__napi_register__")) { dbg("call", name); instance.exports[name](); }
    dbg("registered all");
  },
});
if (process.env.NEXT_SWC_WASI_DEBUG) console.error(`[next-swc wasi] ready in ${(performance.now() - t0).toFixed(0)} ms`);
module.exports = napiModule.exports;
