---
"sandburg": patch
---

A request for an installed file that the host fails (status 0 or 5xx, not 404) is made once more over HTTP, and is an EIO error if that fails too, instead of a missing file: a busy host made a WebAssembly thread's `require('@napi-rs/wasm-runtime')` fail with MODULE_NOT_FOUND.
