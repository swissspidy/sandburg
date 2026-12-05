# Contributing to Sandburg

Thanks for helping. Security reports do not go here: see [SECURITY.md](SECURITY.md). Everyone taking
part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

```sh
npm ci
npx playwright install chromium     # on Linux, add --with-deps for its system libraries
npm run spike                       # one run of fixtures/vite-react-counter with its checks
```

A checkout runs its TypeScript sources directly (`node bin/sandburg.js …`). As root or in a container,
Chromium's OS sandbox cannot start ([ADR 0061](docs/adr/0061-chromium-sandbox.md)): change the host, or
`export SANDBURG_NO_BROWSER_SANDBOX=1` where running untrusted apps without that sandbox is acceptable
(see [SECURITY.md](SECURITY.md#scope)).

## Checks

`npm run typecheck`, `npm run lint` and `npm test` need nothing but Node; `npm run test:runtime` needs
Chromium, `npm run test:e2e` and `npm run test:pack` the network too. The other scripts say what they
do in their first comment. The lint rules (`.oxlintrc.json`, `lint/sandburg-plugin.ts`) and the tests
enforce the architecture ([docs/architecture.md](docs/architecture.md)), the security model and the
test rules; their messages say how to fix what they refuse.

## Pull requests

What the checks cannot judge is in [AGENTS.md](AGENTS.md), for people and coding agents alike: tests
for new behaviour, a changeset written for users, untrusted input, and when to write an
[ADR](docs/adr/README.md). Keep a pull request to one change, and say in it why if you accept a slowdown
the perf job reports or widen a lint exception. The Release workflow turns changesets into a "Version
packages" pull request and publishes it ([ADR 0022](docs/adr/0022-npm-package.md)).
