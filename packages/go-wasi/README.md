# @swissspidy/go-wasi

Go's toolchain built for WebAssembly (`wasip1`), with a `go` command that runs it under Node.js's WASI.
It is enough for Turbopack to build [Next.js's Go route handlers](https://nextjs.org/docs) (`route.go`)
where no native Go can run: in [Sandburg](https://github.com/swissspidy/sandburg)'s in-browser Node.js
runtime, or in any Node.js 24.

Each version is one Go release: `1.24.7-sandburg.1` is Go 1.24.7's first build. `go version` says
`go1.24.7 wasip1/wasm`.

## Use

```sh
npm install --save-dev @swissspidy/go-wasi
npx go version
npx go build -o program.wasm .
```

The `go` command (`go.cjs`) runs Go's own cmd/go, built for wasip1, for every command but `go build`:
`go env`, `go list`, `go mod`, `go version` and the rest work as natively, against this package's
`GOROOT`. A WebAssembly program cannot start processes, so cmd/go cannot run the compiler and the linker
that `go build` needs. The driver runs `go build` itself:

1. `go list -deps -json`, with the build's `-overlay`, `-tags`, `-mod` and `-trimpath`, lists the packages.
2. It compiles each package that is not in the standard library, in that order (`goroot/pkg/tool/wasip1_wasm/compile.wasm`),
   with its embedded files.
3. It links the program (`link.wasm`, beside it) against the standard library's packages. Those are
   compiled ahead for wasip1/wasm and shipped gzipped; a build unpacks the ones it uses into
   `$GOCACHE/go-wasi/<version>/`.

What it builds is a `wasip1/wasm` program, whatever `GOOS` and `GOARCH` say. It has no build cache: each
build compiles the program's own packages again, which takes a second or two for a small one. It
does not support cgo, assembly in the program's own packages, or `go build`'s other flags (it says so).
`go test`, `go run` and `go install` need to start processes and are not supported.

The tools are Go's, built from the release's sources. One change: wasip1 has no file locks, so cmd/go
is built with locks that do nothing ([`filelock_other.go`](filelock_other.go)). Run one `go` command
at a time on a `GOCACHE`.

## How it is built

`build.sh <output directory>` builds the package with the `go` on `PATH`:

- `cmd/go` (`bin/`), `cmd/compile` and `cmd/link` (`goroot/pkg/tool/wasip1_wasm/`, where Go keeps its tools)
  for wasip1, uncompressed: the npm tarball compresses them, and unpacking one on each run of a tool took
  longer than compiling it.
- The standard library's sources (no commands, tests or test data), `go.env` and `VERSION`, as cmd/go
  reads them.
- The standard library's packages compiled for wasip1/wasm, one gzipped archive each.

[`smoke.mjs`](smoke.mjs) tests a build under Node.js: `go env`, `go mod edit`, `go list` with an
overlay, and `go build` of a module (a package of its own, an embedded file, net/http) and of a lone
file with `GO111MODULE=off`, whose programs it runs under WASI. The
[Go WASI workflow](../../.github/workflows/go-wasi.yml) builds and tests the package. A change to what
goes into the package that lands on `main` stages the next build on npm, as does a run started by hand
with `publish` set. A maintainer then approves the stage before the version is public.

## License

Go's [BSD-3-Clause license](LICENSE), for the toolchain and the standard library. The driver and the
build scripts are under Sandburg's MIT license.
