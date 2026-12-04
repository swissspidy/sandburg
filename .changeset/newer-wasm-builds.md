---
"sandburg": patch
---

A Next.js app installed before a newer Turbopack build (`@swissspidy/next-turbopack-wasi`) came out now gets it. After each run, Sandburg asks the registry for the newest build, in the background, and notes one newer than the app's install has in `.sandburg/wasm-builds.json`. The app's next run then makes a new install with it. That run is cold once, because Turbopack's cache belongs to its build. Until now, an install kept the build it was made with.
