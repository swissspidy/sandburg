---
"sandburg": patch
---

A Next.js app on Turbopack (one that depends on `@swissspidy/next-turbopack-wasi`) no longer starts Sandburg's webpack seed run beside it, and its run no longer waits for webpack's cache files, which Turbopack never writes.
