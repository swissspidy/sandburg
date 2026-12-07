---
"sandburg": patch
---

Fix page-checks assertions (`deepEqual`, missing-element `.not` polling, `toHaveAttribute` options, mid-navigation retries, disabled `editable`, invalid selector fast-fail, middle click and modifier release, per-document `userEvent` caching, unhandled timeout rejections, abortable reloads, load listener cleanup, and bounded result sanitization), host `appRendered`/`inputSafe` edge cases, and Turbopack/Go WASI helper safety (`host-exec`, unsigned Wasm pointers, `go.cjs` cleanup/flags/globbing).
