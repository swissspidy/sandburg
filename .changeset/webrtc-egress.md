---
'sandburg': patch
---

An app's page can no longer reach the network with WebRTC. Chromium is launched with WebRTC's UDP turned off (`disable_non_proxied_udp`), so STUN, TURN over UDP and data channels send nothing past the egress gateway and proxy; TURN over TCP goes through the sandbox's egress proxy, which refuses it and records it in `network.blocked`. Before, WebRTC sent UDP to any host and port, with nothing recorded. In a Chromium that gives WebRTC UDP all the same (a `SANDBURG_CHROMIUM` build that knows neither switch, or one that sends STUN over UDP while gathering no host candidates), runs fail before the app's code runs, with an error that names the browser. A reference runtime's page (the Docker reference) can no longer reach other ports on the host through `*.sandburg.localhost`: only its app's own port bypasses its egress proxy.
