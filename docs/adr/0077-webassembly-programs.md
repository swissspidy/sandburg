# ADR 0077: WebAssembly programs in child_process

- Status: Accepted
- Date: 2026-12-04

## Context

Every program the runtime runs is a Node program; anything else exits with 127 (ADR 0012 gave
`node:wasi` to the napi-rs bindings that Node programs load). Next.js 16.5's Go routes (`route.go`)
need two more programs: the `go` tool that Turbopack runs to build a route, and the route itself,
which Next.js starts with `child_process.spawn(executable)` and talks to over HTTP on
`127.0.0.1:<port>`. Both can be WebAssembly (`GOOS=wasip1`). The spike in
[the Turbopack research note](../research/turbopack-wasm/README.md#go-routes-routego) showed that a
`wasip1` Go server serves through `net.FileListener` on a listening socket the host provides, and that
the runtime's `node:wasi`, `worker_threads` and `Atomics.wait` are enough to host one.

## Decision

**`child_process` runs a WebAssembly program through a launcher that is the child's Node program**
(`src/node-runtime/wasi-program.ts`).

- `spawn(file, args)` (not `shell: true`) with a path, absolute or relative to the cwd, to a file that
  starts with WebAssembly's magic bytes runs `wasiLauncher` as the child's `[eval]` program, with the
  file and the arguments as its `process.argv`. The child is a child process like any other: its stdio,
  exit code, signals and `kill()` need nothing new. A name looked up on `PATH` is not recognised.
- The launcher runs the program in a worker thread under the runtime's `node:wasi`, with the file
  system at `/` and `PWD` set to the cwd (Go resolves relative paths with it). The worker blocks in the
  program, so the calls that wait are synchronous requests to the launcher's thread, answered through
  shared memory: stdin, a socket, and `poll_oneoff` on them. Stdout and stderr are written as they come,
  not a line at a time as `node:wasi`'s print does.
- **Stdin is the parent's pipe.** A WebAssembly child spawned with `stdio[0]: 'pipe'` reads what the
  parent writes until the parent ends (or destroys) it (`ThreadInit.process.stdinPipe`, `{ type: 'stdin' }`
  messages). A synchronous child's stdin is its `input`, as a Node child's is. Next.js stops a Go route by closing its stdin. A Node child's stdin stays empty, as before:
  a program that reads its stdin to the end would wait for a parent that never ends it.
  Stdin reads as non-blocking to a program that looks at its flags (`fd_fdstat_get`), and a read
  with nothing to give returns `EAGAIN`. Go does that: its `os.Stdin` then polls stdin and runs other
  goroutines in the meantime. On wasm everything runs on one thread, so a blocking read would stop
  the whole program. A Go route reads its stdin to the end in a goroutine while it serves. A program
  that just reads stdin (Rust's) blocks, as on a pipe.
- **A listening socket, for a program that can accept connections.** When the program imports
  WASI's `sock_accept` (the launcher looks in its import section), or with `SANDBURG_WASI_LISTEN=1`,
  the launcher listens on a free port with
  `http.createServer` and gives the program a listening socket (`SANDBURG_LISTEN_FD`,
  `SANDBURG_LISTEN_PORT`). Sockets' fds start at 2^30, far above the files the program opens: WASI
  hands out the lowest free fd, so a socket at fd 4 would have taken the first file's. It starts out non-blocking, as wasmtime's preopened sockets do, because Go
  polls only an fd whose flags say so; a program that blocks in `accept` clears the flag. The runtime's
  HTTP is message-level (a local `http.request` is handed to the `http.Server`; a `net` server gets no
  requests from the page), so each request reaches the program as one connection carrying HTTP/1.1
  bytes, with `Connection: close`, and its reply is parsed when the program closes the connection.
  Go links only the imports a program reaches, so a Go route (net/http) gets a socket, and a tool such
  as Turbopack's Go parser does not: it registers no server that a run could take for the app's.
  `SANDBURG_WASI_LISTEN=0` turns the socket off. (Next.js starts a Go route with the app's
  environment, which has no reason to set the variable.)
- The launcher is source text (`` `(${wasiLauncher})(require)` ``): it must not use this module's scope
  or the bundle's `Buffer`, and loads modules through its parameter.

## Consequences

- A WebAssembly program built for `wasip1` runs from `spawn`/`execFile` with its path. A shell command
  (`shell: true`, an npm script) does not recognise one yet, and `spawnSync` takes the same plan but is
  not tested.
- Requests are buffered, not streamed, in both directions, and each request is a new connection: no
  keep-alive, WebSockets or streaming responses through the socket yet.
- `wasi.test.ts` runs a small Rust program (`test/runtime/fixtures/wasi-program`, 91 KB, rebuilt with
  its `build.sh`) through each path.
- `node:wasi` takes `stdin`, `stdout` and `stderr` as Node does. A program's 0, 1 and 2 can be
  descriptors the parent opened, such as a file that captures its output. Go's WebAssembly build
  (`@swissspidy/go-wasi`) uses this for `go list`.
- Next.js Go routes run in an app that lists `@swissspidy/go-wasi` (framework.ts). Turbopack runs
  that package's `go` (`TURBOPACK_GO`) through `child_process` (the host exec in
  `@swissspidy/next-turbopack-wasi` 16.5.0-sandburg.6 and later; earlier builds can't run it), and
  the route it builds is a wasip1 program that the launcher serves. A source patch lets Next.js accept
  a wasip1/wasm route, where it checks for the host's platform. Only Turbopack builds Go routes, so an
  app that runs `next dev --webpack` is still turned away. The first build of a route takes about
  25 s in the browser; after that, a request takes milliseconds.
