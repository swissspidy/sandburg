---
"sandburg": patch
---

A large installed file that the preload bundle only names is no longer kept in every later bundle just because the runtime's helper downloaded it. Large files are WebAssembly binaries over 10 MB. The host counted the helper's download as a read, so once such a file was listed, every run downloaded it again. Now a file counts as read only when the program reads it. A Next.js run with Turbopack no longer downloads swc's 27 MB binary, which it never reads.
