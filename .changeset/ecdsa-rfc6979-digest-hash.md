---
"sandburg": patch
---

node:crypto's ECDSA signatures are now RFC 6979's for every digest: the deterministic nonce's HMAC takes the digest's hash, not the curve's (as @noble/curves' and elliptic's did, so that P-521 with SHA-256, for example, matched no published RFC 6979 vector). Signatures still verify as before; Node's own are randomized.
