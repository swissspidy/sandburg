# sandburg-next-turbopack-wasi

Next.js's napi bindings, Turbopack and SWC in one module, built for WebAssembly
(`wasm32-wasip1-threads`). `next dev` can then run Turbopack where its native bindings cannot load:
in [Sandburg](https://github.com/swissspidy/sandburg)'s in-browser Node.js runtime, or in any Node.js 24.

Each version is built from one Next.js release and only works with that release. Version
`16.5.0-sandburg.1` is Next.js 16.5.0's first build. The `sandburg` field of `package.json` names the
release and the vercel/next.js commit it was built from.

## Use

```sh
npm install next@16.5.0 sandburg-next-turbopack-wasi@16.5.0-sandburg.1
__INTERNAL_CUSTOM_TURBOPACK_BINDINGS=sandburg-next-turbopack-wasi TURBO_TASKS_AVAILABLE_PARALLELISM=4 NEXT_TEST_WASM= next dev --turbopack
```

`next.config.ts` needs these settings:

```ts
export default {
  // Run Turbopack's webpack loaders in worker threads. The WebAssembly build cannot start child
  // processes, and Next.js picks them on Node.js 24.13.1 and later.
  experimental: { turbopackPluginRuntimeStrategy: 'forceWorkerThreads', turbopackFileSystemCacheForDev: false },
  // Look for file changes every 300 ms. On WASI, file watching polls, every 30 s by default.
  watchOptions: { pollIntervalMs: 300 },
};
```

- `TURBO_TASKS_AVAILABLE_PARALLELISM` sets how many threads Turbopack uses. WASI cannot report the
  number of cores, so without it Turbopack uses one thread.
- The persistent cache must stay off. Each thread has its own file descriptors, and the cache opens
  a file on one thread and writes to it on another.
- `NEXT_TURBOPACK_WASI_DEBUG=1` logs the module's compile time, its startup and each new thread.

## How it is built

`build.sh <next.js version> <output directory>` builds the module from vercel/next.js at that release,
with `patches/v<version>.patch`. The build uses the checkout's nightly Rust with panics set to unwind,
so a Turbopack task that panics reports an error instead of ending the dev server. It then writes the
package. The [Next.js Turbopack WASI workflow](../../.github/workflows/next-turbopack-wasi.yml) runs the
build, tests the package with `smoke.mjs`, and publishes it.

The patch fixes three things the WebAssembly build needs:

- It claims pthread key 0 at startup. Otherwise loading the module hangs.
- `temp_dir()` falls back to `TMPDIR` or `/tmp` on WASI, where Rust's version panics.
- It starts Turbopack's Tokio runtime on WASI too.

The research note
[`docs/research/turbopack-wasm`](../../docs/research/turbopack-wasm/README.md) explains each one.

## License

MIT, as Next.js is. `LICENSE` is Next.js's license.
