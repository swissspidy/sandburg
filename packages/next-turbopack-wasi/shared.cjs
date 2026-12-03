'use strict';
// Shared by the main thread (index.cjs) and every WebAssembly thread (wasi-worker.mjs).
const path = require('node:path');

const PAGE = 65536;
/** next-napi-bindings links with --initial-memory=512 MiB and --max-memory=4 GiB (next.js/.cargo/config.toml). */
exports.INITIAL_PAGES = 536870912 / PAGE;
exports.MAXIMUM_PAGES = 4294967296 / PAGE;

exports.debug = (...args) => {
  if (process.env.NEXT_TURBOPACK_WASI_DEBUG) require('node:fs').writeSync(2, `[next-turbopack-wasi ${require('node:worker_threads').threadId}] ${args.join(' ')}\n`);
};

/** The whole file system, as the native bindings see it. */
exports.wasiOptions = () => {
  const root = path.parse(process.cwd()).root;
  return { version: 'preview1', env: process.env, preopens: { [root]: root } };
};

/**
 * `env.read_custom_section(name, nameLength, target, targetLength)`: turbo-tasks' link-time
 * registries are custom sections of the module, which it reads at startup (the contract of
 * next.js/scripts/wasi-test-host). Returns the section's length, copying it when it fits; 0 when there
 * is none.
 */
function readCustomSection(module, memory) {
  const decoder = new TextDecoder();
  return (namePtr, nameLength, targetPtr, targetLength) => {
    const name = decoder.decode(new Uint8Array(memory.buffer, namePtr, nameLength).slice());
    const sections = WebAssembly.Module.customSections(module, name);
    if (sections.length === 0) return 0;
    const section = new Uint8Array(sections[0]);
    if (targetLength >= section.byteLength) new Uint8Array(memory.buffer, targetPtr, section.byteLength).set(section);
    return section.byteLength;
  };
}

/** The imports emnapi's instantiation leaves to the host: one `env` with napi's, the memory and read_custom_section. */
exports.overwriteImports = (module, memory) => (importObject) => {
  importObject.env = { ...importObject.env, ...importObject.napi, ...importObject.emnapi, memory, read_custom_section: readCustomSection(module, memory) };
  return importObject;
};
