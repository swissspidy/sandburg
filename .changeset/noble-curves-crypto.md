---
"sandburg": patch
---

node:crypto's ECDSA, Ed25519 and ECDH are now @noble/curves' instead of elliptic's, whose deterministic ECDSA nonces were not RFC 6979's when they had a leading zero byte (GHSA-848j-6mx2-7j84, CVE-2025-14505; no fixed release of elliptic exists). The runtime no longer depends on crypto-browserify: node:crypto's library takes only the packages it still needs (ciphers, PBKDF2, Diffie-Hellman, RSA encryption, RIPEMD-160), so elliptic is no longer installed. node:crypto now also has `ECDH` (with `ECDH.convertKey`), and createECDH's keys, formats and errors are Node's.
