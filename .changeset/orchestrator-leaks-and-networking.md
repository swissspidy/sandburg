---
"sandburg": patch
---

Fix memory leaks, shutdown reliability, host routing, and proxy compatibility across sessions, `sandburg serve`, `sandburg compare`, and Docker reference runs:

- Lower memory use during long sessions by releasing cached upstream responses after reading them, and keep disk cache writes atomic and clean on failures.
- Prevent cross-sandbox host routing mismatches and handle malformed or oversized incoming requests and WebSocket upgrades cleanly.
- Improve proxy compatibility with TLS `https:` upstream proxies, IPv6 proxy hostnames, `NO_PROXY=*` / bracketed IPv6 exclusions, and bounded tunnel handshakes.
- Make shutdown and cancellation reliable across `sandburg serve`, `sandburg compare`, sessions, checks, batches, and Docker reference runs (including aborting in-flight installs and validating mounted file paths).
