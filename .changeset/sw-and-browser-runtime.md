---
"sandburg": patch
---

Fix service worker, browser runtime, and WebSocket shim edge cases: preserve multi-byte UTF-8 sequences split across streaming HTML chunks during shim injection, fix port reconnection races and cleanup across run disposal, mark runtime workers in the embedded browser runtime so server-side `fetch` does not leak page cookies, anchor localhost URL rewriting and preserve `Blob` send ordering in the WebSocket shim, prevent reload loops when `sessionStorage` is unavailable, and settle all pending queries and WebSockets when a runtime stops or crashes.
