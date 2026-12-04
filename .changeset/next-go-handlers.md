---
"sandburg": minor
---

Experimental: Next.js Go route handlers (Next.js 16.5's `route.go` in the app directory, and `proxy.go` with `experimental.goRoutes`) run in an app that lists `@swissspidy/go-wasi`, Go's toolchain built for WebAssembly, in its devDependencies. Turbopack builds each handler with that toolchain into a WebAssembly program, which the runtime serves (ADR 0077). A Next.js app with a Go handler that does not list the package now fails before anything is installed, as `runtime-unsupported` with rule `probe-unsupported` naming the file. Before, the run installed and started, and the route answered 500.
