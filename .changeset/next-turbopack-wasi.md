---
"sandburg": minor
---

Experimental: a Next.js app that depends on `@swissspidy/next-turbopack-wasi` (Turbopack built for WebAssembly, one version per Next.js release, such as `16.5.0-sandburg.1` for Next.js 16.5.0) now runs `next dev` with Turbopack instead of webpack. Other Next.js apps still run webpack with SWC's WebAssembly build. A Turbopack run is slower than a webpack one for now.
