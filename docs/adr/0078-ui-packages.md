# ADR 0078: The preview shell, inspector and code explorer as packages of their own

- Status: Accepted
- Date: 2026-12-18

## Context

Pull request [#307](https://github.com/swissspidy/sandburg/pull/307) adds three browser modules
built on the browser runtime (ADR 0074): a visual inspector that pins findings to a page's elements,
a code explorer that shows them in the source, and a preview shell (a whole page: targets, the app's
frame, a console, both views). It first shipped them as subpath exports of `sandburg`
(`sandburg/inspector`, `sandburg/code-explorer`, `sandburg/preview-ui`).

As subpaths they had sandburg's version and release notes, though they change for other reasons
than the CLI and the library and have their own users: the inspector and the explorer are useful in
a page with no Sandburg at all, and the shell's host (a preview server) needs none of the CLI. A
consumer of sandburg would see their changes in its changelog, and a user of the inspector would
install the whole of sandburg (21 MB, ADR 0074) for a small part of it.

## Decision

**Each is a package of its own, in this repository, released with Changesets beside sandburg.**

- `packages/sandburg-inspector`, `packages/sandburg-code-explorer` and
  `packages/sandburg-preview-ui`, published as `@swissspidy/sandburg-inspector`,
  `@swissspidy/sandburg-code-explorer` and `@swissspidy/sandburg-preview-ui`. The npm scope
  `@sandburg` belongs to another account; `@swissspidy` is the maintainer's, which already holds
  `@swissspidy/go-wasi`.
- **The workspaces are listed by name** in the root's `package.json`, and the scripts that walk the
  packages (`scripts/release-plan.ts`, `scripts/api-report.ts`, `scripts/changeset-check.ts`) read
  that list. `packages/go-wasi` and `packages/next-turbopack-wasi` are no workspaces: their own
  workflows build and release them, as before.
- **sandburg stays at the repository's root.** The root's `package.json` lists `"."` as a workspace
  beside `packages/*`: with workspaces, Changesets versions only the packages the workspaces list,
  and the root among them keeps sandburg's versioning as it is. Moving sandburg to `packages/` would
  change some 340 paths (the GitHub Action reads `$GITHUB_ACTION_PATH/package.json`, the docs link
  `src/`) for no gain to its users; it can be done on its own later.
- **The packages do not import each other in their declarations.** The shell's `app.mjs` imports the
  inspector and the explorer, and its build (`scripts/ui-packages.ts`) bundles them into it, so the
  shell is one directory a host serves with no import map, and the two are the shell's
  `devDependencies`. The shell's configuration module repeats the inspector's defaults (host ID,
  label, categories) rather than importing them; a unit test holds them equal.
- **The shell depends on sandburg** (`dependencies`) for the browser runtime its host serves, at
  `runtimeBase` (`/_sandburg_preview/browser-runtime` by default). The shell finds its own files
  beside `app.mjs`, wherever they are served. This replaces the subpaths' `vendorBase`, which assumed
  one directory holding sandburg's whole `dist/`.
- **Tags**: sandburg keeps `v<version>`; a workspace package's is `<name>@<version>`, as Changesets
  names them. `scripts/release-plan.ts` lists the packages whose version has no tag, and
  `release.yml` packs, stages and tags each. A package at `0.0.0` has never been versioned and is not
  released: its first changeset versions it. Each package is staged and tagged on its own: one that cannot be
  staged does not hold back another's GitHub release.
- **The shell owns its origin.** Its service worker's scope is `/` (the app's absolute URLs are
  outside `/app`), so the guide asks for an origin of its own, and one shell tab per origin holds a
  Web Lock: the worker sends the app's requests to one runtime connection, so a second shell tab
  stops rather than take the first one's requests.

## Consequences

- Three more npm packages, each with a trusted publisher on npmjs.com naming `release.yml` and the
  `npm` environment. npm sets one up only for a package that exists, so each package's first version
  is published by a maintainer by hand or the package is created first.
- A change to a package's sources or its `package.json` needs a changeset that names that package
  (`scripts/changeset-check.ts` reads the changesets' front matter): one for sandburg alone would
  leave the other package's change unreleased.
- The API reports cover each package (`api/sandburg-inspector.api.md`, …).
- sandburg's `0.x` minor versions are breaking (AGENTS.md): when sandburg moves to a new minor, the
  shell's `dependencies` range moves with it (Changesets' `updateInternalDependencies`) and the shell
  gets a patch release.

## Tests

- `test/unit/preview-ui.test.ts`: the configuration and its defaults, equal to the inspector's;
  each package's build (`scripts/ui-packages.ts`) and its files, the shell bundled with no imports.
- `test/runtime/preview-ui.test.ts`: the components in Chromium, and the shell as its package builds
  it, served at a path of its own with the runtime at the default and at a custom `runtimeBase`; a
  shell, an API or a runtime under `/app` is refused.
- `test/pack/ui-packages.test.ts`: each package packed, holding only its build, README and license,
  and installed with the sandburg packed from the same commit; the modules load, the host finds the
  shell's and the runtime's files, and the types check.
- `test/unit/release-plan.test.ts` and `test/unit/changeset-check.test.ts`: the release plan's tags
  and skips, and the changeset check for workspace packages.
