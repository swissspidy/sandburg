---
"sandburg": patch
---

Fix resource leaks, host routing, and networking edge cases across the orchestrator, egress gateway/proxy, `serve`, and Docker reference:

- Dispose Playwright `APIResponse` objects after reading bodies and following redirects in `EgressGateway` to avoid retaining every upstream response body in memory for the lifetime of a `Session`, and use retrying atomic renames with temp-file cleanup in `egress.ts` and `code-cache.ts`.
- Require exact single-label `Host` matching in `HostServer.sandboxOf()`, attach upgrade socket error handlers before handshake writes, and drain oversized request bodies cleanly.
- Support IPv6 `HTTPS_PROXY` hostnames, `NO_PROXY=*`, and bounded CONNECT header/pre-connect buffering in `EgressProxy`.
- Abort early `checkSources` workers when the ready phase finishes early, avoid leaking abort/wake/unsubscribe listeners in `checks`, `batch`, and `collect-garbage`, close keep-alive connections promptly in `serve`, harden path containment and signal/timer cleanup in `dockerReference`, and prevent double-close / skipped-close in `compare`.
