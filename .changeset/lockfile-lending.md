---
'sandburg': patch
---

A project can no longer choose the packages of another project's install. An install without a lockfile starts its resolution from an earlier install's lockfile only when npm resolved that one itself: never from one seeded by a project's package-lock.json or pnpm/yarn pins, nor from one with an `npm:` alias in its tree (which puts another package at a name, such as is-number at `ms`). What a project's lockfile or aliases choose now stays in that project's own install.
