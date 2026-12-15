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

/**
 * Default TURBO_TASKS_AVAILABLE_PARALLELISM, capped at 2. WASI cannot report the number of cores,
 * and on wasm32-wasip1-threads more task threads add worker instantiation cost and contend on the
 * single allocator lock and shared file server, making builds slower.
 */
exports.defaultParallelism = (cores = require('node:os').availableParallelism()) =>
  Math.max(1, Math.min(Math.trunc(cores) || 1, 2));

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
    const name = decoder.decode(new Uint8Array(memory.buffer, namePtr >>> 0, nameLength >>> 0).slice());
    const sections = WebAssembly.Module.customSections(module, name);
    if (sections.length === 0) return 0;
    const section = new Uint8Array(sections[0]);
    if (targetLength >>> 0 >= section.byteLength) new Uint8Array(memory.buffer, targetPtr >>> 0, section.byteLength).set(section);
    return section.byteLength;
  };
}

/**
 * `env.sandburg_set_executable(path, pathLength)`: WASI cannot set a file's mode, so Turbopack (the
 * patch's turbo-tasks-fs/src/disk.rs) asks the host to make an executable it wrote executable: a Go
 * route's, which Next.js starts. Returns 0, or an errno (EIO, 29) when it could not.
 */
function setExecutable(memory) {
  const decoder = new TextDecoder();
  return (pathPtr, pathLength) => {
    const fs = require('node:fs');
    const file = decoder.decode(new Uint8Array(memory.buffer, pathPtr >>> 0, pathLength >>> 0).slice());
    try {
      fs.chmodSync(file, fs.statSync(file).mode | 0o111);
      return 0;
    } catch {
      return 29;
    }
  };
}

/** The imports emnapi's instantiation leaves to the host: one `env` with napi's, the memory, read_custom_section and sandburg_set_executable. */
exports.overwriteImports = (module, memory) => (importObject) => {
  importObject.env = {
    ...importObject.env,
    ...importObject.napi,
    ...importObject.emnapi,
    memory,
    read_custom_section: readCustomSection(module, memory),
    sandburg_set_executable: setExecutable(memory),
  };
  return importObject;
};
