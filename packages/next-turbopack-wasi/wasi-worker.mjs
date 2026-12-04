// A WebAssembly thread of the bindings (index.cjs's onCreateWorker): napi-rs's WASI worker template for Node.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { WASI } from 'node:wasi';
import { parentPort, Worker, workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const { instantiateNapiModuleSync, MessageHandler, getDefaultContext } = require('@napi-rs/wasm-runtime');
const { debug, overwriteImports, wasiOptions } = require('./shared.cjs');
const { sharedWasi, wakeful } = require('./wasi-fs.cjs');

Object.assign(globalThis, {
  self: globalThis,
  require,
  Worker,
  // emnapi loads its worker scripts with importScripts where there is one.
  // oxlint-disable-next-line no-eval
  importScripts: (file) => (0, eval)(`${fs.readFileSync(file, 'utf8')}\n//# sourceURL=${file}`),
  postMessage: (message) => parentPort?.postMessage(message),
});

const handler = new MessageHandler({
  onLoad: ({ wasmModule, wasmMemory }) =>
    instantiateNapiModuleSync(wasmModule, {
      childThread: true,
      wasi: sharedWasi(wakeful(new WASI(wasiOptions())), workerData.channel),
      context: getDefaultContext(),
      overwriteImports: overwriteImports(wasmModule, wasmMemory),
    }),
});

// Set before the first message can arrive (no top-level await above).
globalThis.onmessage = (event) => {
  if (event.data?.__emnapi__?.type === 'start') debug('thread starts', event.data.__emnapi__.payload.tid);
  handler.handle(event);
};
parentPort?.on('message', (data) => globalThis.onmessage({ data }));
