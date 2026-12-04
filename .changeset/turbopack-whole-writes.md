---
'sandburg': patch
---

Turbopack's WebAssembly build writes each output file in one call instead of 8 KiB at a time (`@swissspidy/next-turbopack-wasi`'s next build): a warm run of the fixture app is ~0.5 s faster, on par with webpack.
