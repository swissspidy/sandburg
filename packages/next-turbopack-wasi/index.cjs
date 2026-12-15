'use strict';
/**
 * Next.js's napi bindings (Turbopack and SWC) built for wasm32-wasip1-threads, loaded as napi bindings.
 * `next dev` loads them in place of its native bindings with
 * __INTERNAL_CUSTOM_TURBOPACK_BINDINGS=<this package>; README.md has the rest.
 */
const fs = require('node:fs');
const path = require('node:path');
const { WASI } = require('node:wasi');
const { Worker } = require('node:worker_threads');
const { getDefaultContext, instantiateNapiModuleSync, createOnMessage } = require('@napi-rs/wasm-runtime');
const { INITIAL_PAGES, MAXIMUM_PAGES, debug, overwriteImports, wasiOptions } = require('./shared.cjs');
const { createChannel, serveAsync, sharedWasi, wakeful } = require('./wasi-fs.cjs');
const loaderWorker = require('./loader-worker.cjs');

if (loaderWorker.isLoaderWorker()) {
  debug('loader worker proxy');
  module.exports = loaderWorker.connectLoaderWorker();
  return;
}

// WASI cannot tell Turbopack how many cores there are (std::thread::available_parallelism), so it
// would run on one thread: tell it, through the environment its threads read.
process.env.TURBO_TASKS_AVAILABLE_PARALLELISM ||= String(Math.max(2, Math.min(require('node:os').availableParallelism(), 8)));

const started = performance.now();
const wasmPath = process.env.NEXT_TURBOPACK_WASI_PATH || path.join(__dirname, 'next-napi-bindings.wasm');
const module_ = new WebAssembly.Module(fs.readFileSync(wasmPath));
debug(`compiled ${wasmPath} in ${(performance.now() - started).toFixed(0)} ms`);
const memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: MAXIMUM_PAGES, shared: true });

/** Threads must not keep the process alive: Turbopack's live as long as it does. */
function unref(worker) {
  for (const s of Object.getOwnPropertySymbols(worker)) {
    const name = String(s);
    if (name.includes('kPublicPort') || name.includes('kHandle')) worker[s].ref = () => {};
  }
  worker.unref();
  return worker;
}

// Every thread's file descriptors are one table (wasi-fs.cjs): on a thread of its own, or on this one.
const channel = createChannel();
let wasi;
if (process.env.NEXT_TURBOPACK_WASI_FS === 'main') {
  wasi = wakeful(new WASI(wasiOptions()));
  serveAsync(wasi, channel);
} else {
  unref(new Worker(path.join(__dirname, 'wasi-fs-server.mjs'), { env: process.env, workerData: { memory, channel } }));
  wasi = sharedWasi(wakeful(new WASI(wasiOptions())), channel);
}

const { napiModule } = instantiateNapiModuleSync(module_, {
  context: getDefaultContext(),
  asyncWorkPoolSize: Number(process.env.NAPI_RS_ASYNC_WORK_POOL_SIZE ?? process.env.UV_THREADPOOL_SIZE) || 4,
  // A reused worker never ran the next thread it was handed: a thread of Tokio's blocking pool then
  // never started, and a request waited ~300 s on it. A new worker per thread costs ~30-60 ms.
  reuseWorker: false,
  wasi,
  onCreateWorker() {
    debug('new thread');
    const worker = new Worker(path.join(__dirname, 'wasi-worker.mjs'), { env: process.env, workerData: { channel } });
    worker.onmessage = ({ data }) => createOnMessage(fs)(data);
    return unref(worker);
  },
  overwriteImports: overwriteImports(module_, memory),
  beforeInit({ instance }) {
    // napi-rs's registrations of the exported functions and classes.
    for (const name of Object.keys(instance.exports)) if (name.startsWith('__napi_register__')) instance.exports[name]();
  },
});
// Go's commands run through the host (host-exec.cjs). Builds before the hook do not export it.
const hostExec = require('./host-exec.cjs');
napiModule.exports.wasiSetExec?.(hostExec.exec, hostExec.cancel);
loaderWorker.serveLoaderWorkers(napiModule.exports, debug);
debug(`ready in ${(performance.now() - started).toFixed(0)} ms`);
module.exports = napiModule.exports;
