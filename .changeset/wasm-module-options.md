---
"sandburg": patch
---

`new WebAssembly.Module(bytes, options)` passes its compile options (`builtins`, `importedStringConstants`) to the native constructor again once a WebAssembly binary is compiled on the side, and the page's downloads of such binaries are released once read.
