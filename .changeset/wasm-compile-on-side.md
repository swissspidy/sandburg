---
"sandburg": patch
---

A large WebAssembly binary that a program loads synchronously is now compiled off the program's thread, and the program gets that compile. Turbopack's 146 MB binary is one. The page downloads the binaries that the preload bundle only names as it starts the runtime, instead of the runtime asking for them once it has read the bundle. It compiles them as they arrive, and Next.js waits for that compile before it loads its bindings. A warm Turbopack run of the fixture app starts about 0.2–0.3 s sooner on a 4-core machine.
