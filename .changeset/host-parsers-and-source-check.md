---
"sandburg": patch
---

Fix host-side project parsing and source-check issues: eliminate quadratic/exponential backtracking in workspace glob matching, forward `.yarnrc.yml` and `bunfig.toml` to the source-check worker (fixing Yarn Berry and Bun strict-layout checks), merge multi-entry `tsconfig.json` `extends` arrays, preserve JSONC string literals containing trailing-comma sequences, fix YAML flow-key and single-quote comment edge cases, harden zip archive bounds and EOCD comment handling, and prevent `__proto__` file paths from mutating project file trees.
