---
"sandburg": patch
---

A Next.js app on Turbopack (`@swissspidy/next-turbopack-wasi`) keeps Turbopack's persistent cache between runs, with its own dev cache: a run waits for Turbopack to commit the cache before it stores it, and the next run starts from it (the fixture app's warm run: 6 s instead of 16 s). Turbopack's file system calls are answered on the main thread (`NEXT_TURBOPACK_WASI_FS=main`). This needs a build of the package with the cache (`16.5.0-sandburg.2` or later).
