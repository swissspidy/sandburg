---
'sandburg': patch
---

Turbopack's loader takes the module the page compiled of its 146 MB WebAssembly binary without reading the binary: a run's peak renderer memory is ~150 MB lower, and the loader's compile takes no time instead of ~120 ms.
