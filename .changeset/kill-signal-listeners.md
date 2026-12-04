---
"sandburg": patch
---

`child.kill()` in the runtime now delivers the signal to a child program that listens for it (`process.on('SIGTERM', …)`), and the child ends as its handler decides, as in Node. Before, the child always ended at once. A child without a listener for the signal still ends at once.

A Next.js app's first run on Turbopack now stores Turbopack's cache as soon as its checks finish: the run stops `next dev`, which persists the cache as it shuts down. Before, the run waited until Turbopack had been idle for 2 s. On the fixture app, that took the end of a cold run from about 3.5 s to about 1.4 s.
