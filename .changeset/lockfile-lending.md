---
'sandburg': patch
---

A project's package-lock.json can no longer choose the packages of another project's install. An install without a lockfile starts its resolution only from an earlier install npm resolved itself, never from one seeded by a project's lockfile or pnpm/yarn pins. And a lockfile whose `resolved` URL names another package's tarball (`node_modules/ms` resolved to `is-number-7.0.0.tgz`) is refused, naming the entry and the tarball it should have: each registry entry must be resolved to `<registry>/<name>/-/<name>-<version>.tgz`.
