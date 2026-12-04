---
"sandburg": patch
---

A Next.js app on Turbopack no longer starts Sandburg's webpack seed run beside it, and its run no longer waits for webpack's cache files, which Turbopack never writes.
