# AGENTS.md

Node 24. `npm run typecheck`, `npm run lint` and `npm test` must pass; CI also runs a changeset check, the runtime tests in Chromium (`npm run test:runtime`) and the e2e files. The lint rules and tests hold the architecture, the security model and the test rules: when one fails, read its message and fix the code. Do not silence a rule or widen an exception list without saying why in the pull request.

What the checks cannot judge:

- New behaviour comes with a test, and a fixed bug with a test that fails without the fix.
- A change users can see (CLI, API, results, speed) adds a changeset (`npm run changeset`, or a file in `.changeset/`): patch for a fix, minor for a feature or a breaking change (0.x). Write it for the package's users: what changed for them, not how. Update the README and docs/guide where they describe the behaviour you changed.
- Whatever an app controls (its paths and file names, package names, output, URLs, bodies, exit codes) is untrusted: bound, coerce or escape it where it is read.
- `node scripts/architecture.ts` prints where each module runs and what it may import. A decision someone will later ask "why?" about gets an ADR in docs/adr; a bug fix or small feature does not.
- As root or in a container, Chromium's OS sandbox cannot start: `SANDBURG_NO_BROWSER_SANDBOX=1`, only on a machine where that is acceptable.
