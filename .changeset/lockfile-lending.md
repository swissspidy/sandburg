---
'sandburg': patch
---

A project's package-lock.json, pnpm/yarn pins or `npm:` aliases no longer reach another project's install. An install without a lockfile still starts its resolution from an earlier install's lockfile, but now only from one npm resolved itself, with no project lockfile, pins or alias in it (an alias puts another package at a name, such as is-number at `ms`). So a lent lockfile only ever gives an install registry packages under their own names, from the host's configured registry, verified by integrity, at versions that install's own ranges accept.

Installs already cached are no longer lent; until new lockfile-free installs exist, installs without a lockfile resolve from scratch.
