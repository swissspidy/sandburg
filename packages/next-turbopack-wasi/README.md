# @swissspidy/next-turbopack-wasi

Next.js's napi bindings, Turbopack and SWC in one module, built for WebAssembly
(`wasm32-wasip1-threads`). `next dev` can then run Turbopack where its native bindings cannot load:
in [Sandburg](https://github.com/swissspidy/sandburg)'s in-browser Node.js runtime, or in any Node.js 24.

Each version is built from one Next.js release and only works with that release. Version
`16.5.0-sandburg.2` is Next.js 16.5.0's second build, the first with Turbopack's persistent cache
(`16.5.0-sandburg.1` had it off). The `sandburg` field of `package.json` names the
release and the vercel/next.js commit it was built from. The dist-tag `latest` points at the newest build
of the newest patched release. A build of an older release gets `next-<version>` (for example
`next-16.4.2`) instead, so `latest` never moves back.

## Use

Sandburg installs the newest build for an app's `next` by itself, inside `next`'s own
`node_modules`, and runs Turbopack unless the dev script (or a script it runs) passes `--webpack`. The
app does not need to list this package. It runs webpack, with SWC's WebAssembly build, when there is no
build for the app's Next.js release, when the build cannot be installed (offline, say), and for
installs in the page (`installIn: 'browser'`). Elsewhere:

```sh
npm install next@16.5.1 @swissspidy/next-turbopack-wasi@16.5.1-sandburg.1
__INTERNAL_CUSTOM_TURBOPACK_BINDINGS=@swissspidy/next-turbopack-wasi NEXT_TEST_WASM= npm exec -- next dev --turbopack
```

To test a local or unreleased build instead of the published npm package, build and pack the output
directory from the repository root
(`packages/next-turbopack-wasi/build.sh 16.5.1 out && npm pack ./out`, see [How it is built](#how-it-is-built)). Or download the
`next-turbopack-wasi` artifact of a [workflow run](../../.github/workflows/next-turbopack-wasi.yml) on
`main`, including one started by hand on `main`: a run on any other ref, such as a pull request's,
builds code that may not be reviewed. Then, in your app's directory, install the tarball by its path in
place of the version above: `npm install /path/to/swissspidy-next-turbopack-wasi-16.5.1-sandburg.1.tgz`.

`next.config` needs no changes. The build changes two defaults:

- **Webpack loaders run in worker threads.** `childProcesses`, Next.js's default plugin runtime, means
  worker threads here, because a WebAssembly build cannot start processes. Loader workers load this
  package too, so the loader detects them and proxies their task-channel calls back to the host
  instance over a `BroadcastChannel` ([`loader-worker.cjs`](loader-worker.cjs)) instead of
  instantiating a second module.
- **File changes are polled every 300 ms.** WASI has no file system events, and notify's default
  polling interval is 30 s. A `watchOptions.pollIntervalMs` in `next.config` overrides this.
- **Installed packages are not watched.** A poll reads every watched directory and each of its
  entries, and Turbopack watches each directory it reads: hundreds under `node_modules`, which made
  a poll most of a core's work. Restart `next dev` after changing what is installed.

Each WebAssembly thread has a WASI instance of its own, and so its own file descriptors, but
Turbopack (Tokio's file system, the persistent cache) opens a file on one thread and uses it on
another. So the loader runs every thread's file descriptor calls on one WASI instance, in a thread of
its own that the others call synchronously ([`wasi-fs.cjs`](wasi-fs.cjs)).
`NEXT_TURBOPACK_WASI_FS=main` puts that instance on the main thread instead, which answers the other
threads from its event loop: for runtimes where a thread's file system calls are answered by its main
thread, as in Sandburg's, which could not answer them while it waited on a file server.
Each thread calls in a slot of its own, so the server answers every waiting call in one pass instead
of one thread's at a time, and the main thread looks for the next call for half a millisecond before
it waits on its event loop: a warm start makes about 14,000 of these calls, and its first request was
answered in 0.6 s instead of 1.9 s.

On WASI, mio has no waker, so a Tokio worker parked in the I/O driver sleeps in `poll_oneoff` until
its next timer even when a task is scheduled for it. The persistent cache sets a timer minutes away,
and requests waited for it. The loader caps the driver's sleep at 2 ms. With no timer at all, mio
polls with no subscriptions, which WASI refuses, and the driver retried at once, spinning a core; that
sleeps 2 ms too.

The loader sets `TURBO_TASKS_AVAILABLE_PARALLELISM` to the number of cores, capped at 2, unless
it is already set. WASI cannot report the number of cores, so without it Turbopack would use one
thread; more than two WebAssembly threads slow builds down due to thread startup and lock contention.

Go route handlers (Next.js 16.5's `route.go`, with `experimental.goRoutes`) work too. A WebAssembly
module cannot start processes, but Turbopack runs Go (`go env`, `go list`, `go build`) and the
programs it builds. The loader gives the module a function that runs a command with
`child_process` ([`host-exec.cjs`](host-exec.cjs)), and Turbopack runs every command through it.
A command that writes more than 256 MiB to stdout or to stderr is stopped and fails: its output is
copied into the module's memory, which WebAssembly caps at 4 GiB.
`go` is the first one on `PATH`, as natively. WASI also cannot set a file's mode, so the
module asks the loader to make each executable it writes executable (`env.sandburg_set_executable`).
A route built for WASI (`GOOS=wasip1`) cannot open a socket either, so it serves on the
listening socket its host passes as file descriptor `SANDBURG_LISTEN_FD`, on port
`SANDBURG_LISTEN_PORT`, when they are set.

`NEXT_TURBOPACK_WASI_DEBUG=1` logs the module's compile time, its startup, and each new thread.

## How it is built

`build.sh <next.js version> <output directory>` builds the module from vercel/next.js at that release,
with `patches/v<version>.patch`, and stops unless the release's tag names the commit in
`patches/v<version>.commit`. The build uses the checkout's nightly Rust with panics set to unwind,
so a Turbopack task that panics reports an error instead of ending the dev server. It then writes the
package. The [Next.js Turbopack WASI workflow](../../.github/workflows/next-turbopack-wasi.yml) runs the
build and tests the package with `smoke.mjs`. A change to what goes into the package (a patch, the
loader, the build scripts) that lands on `main` also stages the package on npm, as the next build of
the newest patched release, and so does a run started by hand with `publish` set. A maintainer then
approves the stage (under Staged Packages on npmjs.com, or with `npm stage approve <id>`) before the
version is public. Sandburg's E2E test runs the newest published build of its fixture's release, so
a new build needs no change there.

A new Next.js release gets its patch from `port.sh <next.js version>`, which applies the newest patch
to that release and writes `patches/v<version>.patch` and `.commit`, or prints what does not apply.
Each week, the [update workflow](../../.github/workflows/next-turbopack-wasi-update.yml) runs it for
the newest release that is a week old or more, and opens a pull request with the result, or an issue
when the patch has to be ported by hand. Once that release's first build is public, it opens another
that moves Sandburg's Next.js fixtures to the release.

The patch fixes three things the WebAssembly build needs, and sets the defaults above:

- It claims pthread key 0 at startup. Otherwise loading the module hangs.
- `temp_dir()` falls back to `TMPDIR` or `/tmp` on WASI, where Rust's version panics.
- It starts Turbopack's Tokio runtime on WASI too.

It also writes each output file in one call. `io::copy` writes 8 KiB at a time, and on WASI each
write is a call to the host: a warm start that builds its first page wrote ~2,300 times, and now ~100,
and its first request was answered ~0.35 s sooner.

The research note
[`docs/research/turbopack-wasm`](../../docs/research/turbopack-wasm/README.md) explains each one.

## License

MIT, as Next.js is. `LICENSE` is Next.js's license.
