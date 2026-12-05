---
'sandburg': minor
---

`child_process.spawn` runs WebAssembly programs (`wasip1`) given by their path, through a launcher in the child process: arguments, environment, files, stdio (stdin is the parent's pipe), exit code and signals as for a Node child, and, for a program that can accept connections (it imports `sock_accept`, as a Go HTTP server does), a listening socket behind an HTTP server (ADR 0077). `SANDBURG_WASI_LISTEN=1` gives any program one, and `=0` none. A step toward Next.js Go routes.
