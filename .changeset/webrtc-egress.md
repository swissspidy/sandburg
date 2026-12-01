---
'sandburg': patch
---

An app's page can no longer reach the network with WebRTC. Chromium is launched with WebRTC's UDP turned off (`disable_non_proxied_udp`), so STUN, TURN over UDP and data channels send nothing past the egress gateway and proxy; TURN over TCP goes through the sandbox's egress proxy, which refuses it and records it in `network.blocked`. Before, WebRTC sent UDP to any host and port, with nothing recorded.
