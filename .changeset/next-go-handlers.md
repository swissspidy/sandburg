---
"sandburg": patch
---

A Next.js app with a handler written in Go (Next.js 16.5's `route.go` in the app directory, or `proxy.go` with `experimental.goRoutes`) now fails before anything is installed, as `runtime-unsupported` with rule `probe-unsupported` naming the file. Those handlers need Turbopack and the Go toolchain, which the node runtime does not have; before, the run installed and started, and the route answered 500.
