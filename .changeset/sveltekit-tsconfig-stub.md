---
'sandburg': patch
---

A SvelteKit app whose `tsconfig.json` extends `./.svelte-kit/tsconfig.json` starts when a Vite plugin before `sveltekit()` loads a TypeScript module in `configureServer` (#202). An install here runs no `prepare` script, so `svelte-kit sync` has not written the file, and Vite 8 fails on a missing `extends` target: the run starts with an empty `.svelte-kit/tsconfig.json`, which `sveltekit()` then overwrites with the full config.
