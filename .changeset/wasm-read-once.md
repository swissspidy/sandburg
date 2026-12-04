---
'sandburg': patch
---

A WebAssembly binary downloaded on the side is copied once when the program reads it, not twice: Turbopack's 146 MB binary is read in ~75 ms instead of ~160 ms.
