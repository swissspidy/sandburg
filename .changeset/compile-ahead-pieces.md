---
"sandburg": patch
---

The runtime now compiles a file ahead once its writes stop, when the program writes it in small pieces, instead of once for each piece. A WebAssembly program's writes from its threads arrive one at a time. Turbopack's WebAssembly build writes its chunks 8 KB at a time, so a run made 846 requests to the host and now makes 139.
