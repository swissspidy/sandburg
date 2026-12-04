---
'sandburg': minor
---

`child_process.spawn` runs WebAssembly programs (`wasip1`) given by their path, through a launcher in the child process: arguments, environment, files, stdio (stdin is the parent's pipe), exit code and signals as for a Node child, and, with `SANDBURG_WASI_LISTEN=1`, a listening socket behind an HTTP server (ADR 0077). A step toward Next.js Go routes.
