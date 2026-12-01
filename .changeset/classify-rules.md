---
'sandburg': patch
---

Failures are classified more accurately, and classifying one no longer stalls the host on an app's long output:

- A missing `esbuild-wasm` (the build the runtime installs in place of esbuild's binary) is `runtime-unsupported` (`signature:esbuild-wasm`), not `imports undeclared package "esbuild-wasm"`.
- An alias that did not resolve (`@/components/ui/button`, `$lib/stores`, `~/utils`) is never reported as an undeclared package such as `"@/components"`.
- A request to a `.net` host that answers `501 Not Implemented` is no longer taken for a stubbed `net` module, and `JSON.parse`'s `Unexpected token '<', "<!doctype "… is not valid JSON` is no longer a compile error.
- Only a stack through a script the sandbox serves counts as the project's own: one through a CDN's (jsDelivr, unpkg, esm.sh) does not make the failure `app-error-before-ready`.
- `missing-app-template` names the path of SvelteKit's own `… does not exist` line, the closest one above the request that failed, not another tool's line elsewhere in the output.
- The patterns that took seconds on long error texts and stacks now take linear time, and the source check reads a `tsconfig.json` with an unclosed `/*` in one pass: a large one made the check run out of its time budget and report nothing.
