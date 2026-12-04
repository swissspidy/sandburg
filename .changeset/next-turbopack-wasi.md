---
"sandburg": minor
---

Experimental: Next.js apps now run `next dev` with Turbopack, as Next.js 16 does, without any change to the app. Sandburg installs `@swissspidy/next-turbopack-wasi` inside `next`. That package is Turbopack built for WebAssembly, one version per Next.js release, such as `16.5.0-sandburg.3` for Next.js 16.5.0, and Sandburg picks the newest build for the installed `next`. An app whose `next` has no build (only 16.5.0 has one so far), or whose dev script passes `--webpack`, runs webpack with SWC's WebAssembly build, as before. So does an app installed in the page (`installIn: 'browser'`). An app may also list the package itself. A Turbopack run is slower than a webpack one for now, by about 2 s on a warm run of the fixture app.
