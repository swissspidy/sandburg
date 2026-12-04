---
"sandburg": patch
---

A warm run of a Next.js app on Turbopack ends about 0.3 s sooner when it left Turbopack's cache unchanged. Sandburg used to wait 250 ms for the cache to settle, then read and hash all of it (36 MB on the fixture app), only to find it unchanged. It now asks the runtime whether the run changed anything there, as it already did for other caches.
