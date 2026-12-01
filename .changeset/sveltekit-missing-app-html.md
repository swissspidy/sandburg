---
'sandburg': patch
---

A SvelteKit app without `src/app.html` fails with `src/app.html is missing: SvelteKit renders every page into it` (rule `missing-app-template`), instead of `imports undeclared package "__SERVER__"`. A specifier that starts with `_` is never reported as an undeclared package: npm package names cannot start with one, so it is an alias such as SvelteKit's `__SERVER__`.
