---
"sandburg": patch
---

Fix bugs and performance issues in the Node adapter's installer, compiler, resolver, and caches:

- Harden tar archive parsing against negative sizes, malformed PAX lengths, and out-of-bounds slices; handle packages named `constructor` and `Object.prototype` dist-tag names in browser resolution; apply `SOURCE_PATCHES` once after all parts unpack in multi-part browser installs; parallelize lockfile packument lookups.
- Preserve public export names when renaming inline exported declarations of reserved CommonJS names in `esm-names.ts`, and enter the rename pass for standalone `__sandburg_*` wrapper collisions in `compile.ts`.
- Always pass `--git` disabled in `sideInstall`, reuse `settle()` for atomic placement, add a `package.json` `bin` fallback in `writeBinIndex()` when Windows npm writes non-symlink shims, and mark `linkBins` entries as seen only when their target exists.
- Cache combined `FileIndex` promises and support `Installer.remembered()` for combined installs (enabling `pushAhead` on cold monorepo/fullstack runs), parallelize preload bundle builds with bounded concurrency, and delete old preload bundles only after the new bundle is renamed into place.
- Fix `compile-worker` double-`onerror` pool eviction and rejected-promise caching, `TrimmedPackuments` worker crash/exit accounting, `git-spec` percent-encoding `URIError`, `git-packages` per-commit budget isolation and `.sandburg/git.json` preservation, `dev-cache` `.bin` invalidation, quote-aware `expandScript`, `matchProxy` regex safety, `devScript` shell quoting, and `node.isWarm()` for static and multi-part projects.
