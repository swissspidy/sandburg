# Spike: Turbopack on WebAssembly (wasm32-wasip1-threads)

Status: spike, 2026-12-03. The loader, the Next.js patch and the build are now the package
[`@swissspidy/next-turbopack-wasi`](../../../packages/next-turbopack-wasi/README.md). Since then, a Next.js
app that depends on it runs Turbopack in Sandburg (opt-in, `src/framework.ts`). With the package
installed from the registry, a warm run of the fixture below took 11–12 s with 116 requests,
where the spike took 26 s with 1,071 requests.

## Question

Sandburg runs Next.js 16 with webpack and SWC's WebAssembly build, because Turbopack has no
WebAssembly build (ADR 0019). Next.js 16 defaults to Turbopack, and Next.js 16.5's `route.go`
handlers require it. Can Turbopack run in Sandburg's browser runtime?

## Answer

Yes. Next.js 16.5.0's napi bindings (Turbopack and SWC in one module), built for
`wasm32-wasip1-threads` with a small patch, run `next dev` with Turbopack:

- **Under Node 24**, the `next-app-router` fixture passes its checks and an HMR edit (0.8 s, no
  reload). A cold start is as fast as webpack with SWC's WebAssembly build.
- **In Sandburg's browser runtime**, the same fixture passes its checks. No `webpack-internal:` URLs
  were served, and Turbopack compiles on demand (`○ Compiling / ...`).

It is not ready to replace the webpack path: a run takes 26 s, where webpack takes 4 s warm (see
[Gaps](#gaps)).

## What was already there

Vercel's CI already compiles `next-napi-bindings` for `wasm32-wasip1-threads` and runs the
turbo-tasks tests under Node (`test-next-napi-bindings-wasi` in `build_and_test.yml`,
vercel/next.js#96960). Their [notes](https://github.com/vercel/next.js/blob/v16.5.0/contributing/core/building-wasm.md)
listed what was missing: no artifact, no JS loader, contended `parking_lot` locks, no unwinding, and
no child-process pool. `next dev` also reads `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS`, a path to
bindings to load instead of the native ones, so no Next.js JS had to change.

## What it took

The build took 9 min 20 s on 4 cores and produced a 102 MB module ([`build.sh`](../../../packages/next-turbopack-wasi/build.sh)). These
are the problems found on the way, in order:

| # | Symptom | Cause | Fix |
|---|---|---|---|
| 1 | The module hangs at load, in `napi_register_module_v1` | Rust std's lazy thread-local keys treat key 0 as "unset". wasi-libc hands out 0 first, so std deletes it, and `__pthread_key_delete` never returns in this reactor module. | A constructor claims key 0 first ([patch](../../../packages/next-turbopack-wasi/patches/v16.5.0.patch), `lib.rs`) |
| 2 | Panic: `not supported by WASI yet` | `std::env::temp_dir()` panics on WASI, here while logging an internal error | `TMPDIR` or `/tmp` on WASI (`turbopack_ctx.rs`) |
| 3 | `unknown variant childProcesses` | The WASM build only has the worker-thread plugin runtime, and Next.js falls back to child processes on Node ≥ 24.13.1 | `experimental.turbopackPluginRuntimeStrategy: 'forceWorkerThreads'` ([`next.config.ts`](next.config.ts)) |
| 4 | Panic: `there is no reactor running` | The module init that builds Turbopack's Tokio runtime, and enters it, was `cfg`'d out for wasm32 | Run it on WASI too (`lib.rs`) |
| 5 | The first request waits ~300 s | Two parts. emnapi's reused workers never ran the next thread they were given, so `reuseWorker: false` in the loader. And the persistent cache's threads lose each other's files, below. The request waited for turbo-tasks' first snapshot (`FIRST_SNAPSHOT_WAIT`, 300 s). | `experimental.turbopackFileSystemCacheForDev: false` |
| 6 | Only one Tokio worker, no parallelism | `std::thread::available_parallelism()` is unsupported on WASI | `TURBO_TASKS_AVAILABLE_PARALLELISM=4` |
| 7 | No HMR | On WASI, notify's watcher is `PollWatcher`, which defaults to a 30 s interval | `watchOptions.pollIntervalMs: 300`. *Since then:* directories under `node_modules` are not watched, as each poll stats every entry of every watched directory (~12,000 WASI calls a second, a warm run's ready phase 3 s instead of 0.7 s) |
| 8 | `EBADF` in persistence and the file-I/O benchmark | Each thread has its own WASI instance, and so its own file-descriptor table. Tokio's `fs` and turbo-persistence open a file on one thread and use it on another. | *Since then:* one WASI instance answers every thread's descriptor calls ([`wasi-fs.cjs`](../../../packages/next-turbopack-wasi/wasi-fs.cjs)) |
| 9 | With the cache on, requests are never answered | mio has no waker on WASI: a Tokio worker parked in the I/O driver sleeps in `poll_oneoff` until its next timer, which the cache sets minutes away, and a task scheduled for it waits that long | *Since then:* the loader caps the driver's sleep at 2 ms |

The [loader](../../../packages/next-turbopack-wasi/index.cjs) is napi-rs's WASI template, plus three things:

- the `env.read_custom_section` import that turbo-tasks' link-time registries need, the same contract
  as Vercel's `scripts/wasi-test-host`;
- Turbopack's memory limits: 512 MiB initial, 4 GiB maximum, shared;
- `reuseWorker: false`.

It runs with emnapi 2.0.0-alpha.4, the version Turbopack links. It also runs with 2.0.0-beta.3, the
version `@napi-rs/wasm-runtime` 1.2.7 accepts, so it installs without peer-dependency errors.

In Sandburg ([`sandburg-spike.patch`](sandburg-spike.patch)), three things changed:

- An app that depends on `next-turbopack-wasi` gets
  `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS=next-turbopack-wasi` and an empty `NEXT_TEST_WASM`.
- The programmatic `next()` entry starts Turbopack instead of hardcoding `webpack: true`.
- The project file limit is raised from 5 MB, so the bindings could be shipped as a local `file:`
  package. A real version would install them from the registry instead.

## Measurements

Under Node 24 on the same machine (4 vCPU, idle): the fixture plus a TS route handler, an empty
`.next`, the median of 2 runs:

| | First API response | + first page | + 4 checks (incl. HMR) | Total | Server RSS |
|---|---|---|---|---|---|
| Native Turbopack | 0.9 s | 1.2 s | 1.9 s | **4.0 s** | 475 MB |
| **WASM Turbopack** | 2.5 s | 5.4 s | 2.6 s | **10.4 s** | 800 MB |
| webpack + SWC WebAssembly (Sandburg's engine) | 4.3 s | 3.4 s | 2.9 s | **10.5 s** | 805 MB |

In Sandburg (`sandburg run`, Chromium 153, OS sandbox off in this container), 2 runs each, after
one warm-up:

| | install | start | ready | checks | total | requests |
|---|---|---|---|---|---|---|
| webpack (today) | 0.2 s | 2.2 s | 0.3 s | 0.7 s | **4.0 s** | 47 |
| WASM Turbopack | 6.3–6.9 s | 3.0 s | 8.6–9.7 s | 5.6–6.1 s | **26.1–26.4 s** | 1,071 |

## Gaps

What stands between this and Turbopack as Sandburg's Next.js engine:

1. **Shared file descriptors.** Threads need one WASI fd table. One option is a single WASI
   instance that every thread calls into synchronously over shared memory, since a WASI call's
   pointers are into the shared memory anyway. With that, the persistent cache can come back,
   which removes most of `ready` from a warm run, as webpack's cache does today. *Since then:* that
   is the loader's file server, and the cache is on from `16.5.0-sandburg.2`. Sandburg keeps it
   between runs with the app's dev cache: on the fixture, a warm run takes 5.6–6.2 s (ready 0.6–0.9 s),
   against 15.8 s without it.
2. **Install.** The bindings would be an npm package, cached in the package store like any other,
   rather than a 98 MB project file that is installed again on every run. *Since then:* they are the
   package [`@swissspidy/next-turbopack-wasi`](../../../packages/next-turbopack-wasi/README.md), built and staged on npm by a workflow.
3. **Requests.** A Sandburg run makes 1,071 requests; the page alone makes 21 under native
   Turbopack. The rest is probably Turbopack reading `node_modules` through the runtime, which
   webpack's caches avoid. Not investigated.
4. **Robustness.** wasm is `panic = abort`, so a task that panics takes the whole dev server down,
   where native turbo-tasks catches it. Contended `parking_lot` locks panic according to Vercel's
   notes. Neither came up in this fixture. *Since then:* the package is built with panics that unwind:
   WebAssembly exception handling plus a standard library rebuilt with it (`-Zbuild-std`). This
   took the module from 102 MB to 146 MB (26 MB packed). The build still takes about 9 minutes.
5. **Shipping.** The bindings are version-locked to `next`. Each Next.js release needs a build of
   the patched bindings, until the fixes land upstream. Fixes 1, 2 and 4 belong in vercel/next.js.

## Go routes (`route.go`)

On WASM, Turbopack's Go support (`turbopack-go`) runs `go` through `std::process::Command`, which
WASI cannot do. It would need an `exec` hook to Node, and a Go toolchain in the runtime. The Go
compiler and linker do build for `wasip1` and work under `node:wasi`: a `net/http` handler compiled
in 0.8 s, linked in 0.7 s, and answered. The compiled route is a program Next.js expects to listen
on `127.0.0.1`, which a `wasip1` module cannot do. Go routes stay `runtime-unsupported` until
Turbopack runs in Sandburg for real. Separately: without `experimental.goRoutes`, a stray
`route.go` makes every route return 500 under native Turbopack, not only the Go route.

## Reproduce

1. Build the package with [`build.sh`](../../../packages/next-turbopack-wasi/build.sh) `16.5.0 <output directory>`. It needs pnpm and
   rustup. It clones vercel/next.js at v16.5.0, or uses a checkout passed as its third argument.
   The build now also turns panics into unwinding (gap 4).
2. Under Node, follow the package's [README](../../../packages/next-turbopack-wasi/README.md#use), or run
   [`smoke.mjs`](../../../packages/next-turbopack-wasi/smoke.mjs) `<output directory>`.
3. In Sandburg, apply [`sandburg-spike.patch`](sandburg-spike.patch), and give the app the package
   as a local dependency named `next-turbopack-wasi`.
