# Embedding the browser runtime

Sandburg's Node.js runtime can run a project in any page, without the Sandburg CLI, a Node.js process
or Playwright: the project's dev server and the app run in the visitor's browser, packages install
from the npm registry in the page, and modules compile in the page. The package ships it prebuilt as
`sandburg/browser-runtime` ([ADR 0074](../adr/0074-browser-runtime-export.md)). The demo site's
generator page runs on the same files.

```sh
npm install sandburg   # Playwright is not needed for this
```

To look at a project in your browser without writing a page, `sandburg serve <project>` serves one on
this runtime ([CLI](cli.md#serve)).

## Serve the directory

Serve `node_modules/sandburg/dist/browser-runtime/` as static files, for example at `/sandburg/`. In
Node.js, find it with:

```js
const dir = new URL('./', import.meta.resolve('sandburg/browser-runtime/sw.js'));
```

- The page must be a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts):
  HTTPS, or `http://localhost`. Service workers and the runtime's shared memory need one.
- The runtime's service worker controls the embedding page. Its scope is the page's path; when that
  is not under the runtime's directory (a page at `/play/`, the runtime at `/sandburg/`), serve
  `sw.js` with `Service-Worker-Allowed: /play/` (or `/`).
- The service worker gives the page the headers that make it cross-origin isolated
  (`Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`), after one reload. A server that sets
  them itself saves the reload.

The API's declarations, with every type, are in
[`api/sandburg-browser-runtime.api.md`](../../api/sandburg-browser-runtime.api.md).

## Run a project

The page needs an `<iframe id="app">`: the runtime loads the app into it.

```html
<iframe id="app"></iframe>
<script type="module">
  import { isolate, loadHost, startProject, appPath, guardAppFrame } from '/sandburg/index.js';

  const options = { base: '/sandburg/', scope: '/play/', pass: ['/play/assets/'] };
  if (await isolate(options)) {
    const host = await loadHost(options);
    guardAppFrame(document.getElementById('app'), appPath(options));
    const { url } = await startProject(host, {
      'package.json': JSON.stringify({ scripts: { dev: 'node server.js' } }),
      'server.js': "require('node:http').createServer((q, s) => s.end('hello')).listen(3000);",
    }, options);
  }
</script>
```

| Export | What it does |
|---|---|
| `isolate(options?)` | Registers the service worker and reloads the page once, for cross-origin isolation. `true` when the page is isolated; `false` while it reloads (do nothing more). Rejects with what is wrong when the reload did not help. |
| `loadHost(options?)` | Loads the runtime's host (`host.js`) and returns its API (`HostApi`: `mount`, `install`, `start`, `ready`, `dispose`, …), the one a Sandburg run drives. |
| `startProject(host, files, options?)` | Ends the host's previous project, then mounts the files, installs the packages, starts the dev server (or `npm start`) and loads the app into the frame. Resolves to `{ url, install }`; rejects with the failing phase's error. |
| `appPath(options?)` | The path the app lives at (`options.app`). |
| `guardAppFrame(frame, appPath, onAddress?)` | Keeps the app frame under the app's path when the app reloads itself, and reports its address. |
| `isolationFailure()` | Why the page is not cross-origin isolated, worded for a visitor. |
| `detectFramework(files, packageJson)`, `pageInstall(project)`, `withGitDependencies(files, packageJson, fetcher)` | What `startProject` uses, for pages that drive the host themselves. |

`options` (`EmbedOptions`):

| Option | Default | What it is |
|---|---|---|
| `base` | where `index.js` was loaded from | Where the runtime's directory is served. |
| `scope` | the page's directory | The service worker's scope: a path that holds the embedding page. |
| `app` | `<scope>app` | The path the app lives at. The app sees itself at `/`: a link or redirect to a path that starts with this one is taken to be under it already (an app that writes deployment paths), so pick a path the app's own routes do not start with. |
| `pass` | — | Path prefixes under the scope that are the embedder's own files (scripts, styles), left to the network. The runtime's directory always is. Other paths outside the app are taken to be the app's own absolute paths (`/_next/…`, `/src/main.tsx`). |
| `git` | — | Fetches the project's git dependencies (`github:user/repo#v1` and npm's other git shapes): see [Git dependencies](#git-dependencies). Without it, a project with one fails to install. |

### Git dependencies

A Sandburg host fetches a project's git dependencies itself ([ADR 0073](../adr/0073-git-dependencies.md)).
A page cannot: GitHub's, GitLab's and Bitbucket's archive and git endpoints send no CORS headers. Give
`startProject` a fetcher, `options.git`, that does, through a server of yours for instance:

```js
const { url } = await startProject(host, files, {
  ...options,
  // dependency: { name, spec, host, url, path, committish, semver, subdir }
  git: async (dependency) => {
    const query = new URLSearchParams({ url: dependency.url, ref: dependency.committish ?? '', semver: dependency.semver ?? '' });
    const res = await fetch(`/my-git-proxy?${query}`);
    return res.json(); // { commit: '<40-character commit id>', files: { 'package.json': '…', 'index.js': '…' } }
  },
});
```

It resolves the dependency to a commit and returns the commit's files: `committish` is a branch, tag or
commit; `semver` (`#semver:^1.0.0`, `committish` then `null`) a range, for the highest tag that
satisfies it; neither, the default branch. The files are by path from the repository's root (a string
for a text file, `{ base64 }` for a binary one). Sandburg takes the `path:` subdirectory itself, leaves `.git/` and `node_modules/` out, and refuses an answer
without a full commit id, without a `package.json`, or with a path outside the repository. Git
dependencies a fetched package names are fetched in turn. Nothing of the repository runs, as on a host:
its `prepare` script is not run.

The files go where a host puts them, and where the install looks for them: each dependency's in
`.sandburg/git/<host>-<repository>-<commit>/`, and `.sandburg/git.json` maps each spec, as package.json
names it, to that directory. A page that drives the host itself can fill them in with
`withGitDependencies(files, packageJson, fetcher)`, or write them on its own, before `mount()` and
`pageInstall()` (`GIT_DIR` and `GIT_FILE` are exported).

## The preview shell

[`@swissspidy/sandburg-preview-ui`](../../packages/sandburg-preview-ui/README.md) is a whole preview
page on this runtime: a target picker, the app's frame with a route bar, a console, the visual
inspector ([`@swissspidy/sandburg-inspector`](../../packages/sandburg-inspector/README.md)) over the
app and a code explorer
([`@swissspidy/sandburg-code-explorer`](../../packages/sandburg-code-explorer/README.md)) beside it.
They are packages of their own, released with sandburg from this repository. A host serves the files
and answers a few API requests; the shell does the rest.

```sh
npm install @swissspidy/sandburg-preview-ui   # brings the sandburg it runs on
```

Serve two directories as static files:

```text
<shell>/         node_modules/@swissspidy/sandburg-preview-ui/dist/: index.html, app.mjs (the shell,
                 bundled with the inspector and the explorer), styles.css, code-explorer.css,
                 standalone.html, standalone.js
<runtimeBase>/   node_modules/sandburg/dist/browser-runtime/: the runtime (above)
```

- `<shell>` is any path: the shell finds its own files beside `app.mjs`. `runtimeBase` defaults to
  `/_sandburg_preview/browser-runtime`.
- Serve the runtime of the sandburg the shell's package depends on (the one npm installs with it),
  and update both together: the shell relies on that runtime's behaviour, such as the app routes
  `guardAppFrame()` reports.
- The shell's service worker scope is `/` and the app lives at `/app`: serve
  `<runtimeBase>/sw.js` with `Service-Worker-Allowed: /`. The site's `/app` belongs to the app, so
  neither the shell, the API nor the runtime may be under it (the shell says so and stops).
- **Give the shell an origin of its own** (a host name or port no other page uses). The worker
  answers the whole origin, not only `/app`: the app's absolute URLs (`/assets/...`) are outside
  `/app`, so every request it is not told to leave to the host goes to the app. Another page of the
  same origin would get the app's `/assets/site.js` instead of its own. Closing the shell does not
  unregister the worker: it stays until the browser's site data is cleared or a page unregisters it.
- **One shell tab per origin.** The worker sends the app's requests to one runtime, the last one
  started, so a second shell tab stops and says so; the stand-alone tab (`standalone.html`) shows
  the first tab's app and is no second shell.
- Open `<shell>/index.html`, or serve a page of your own with its markup. Before `app.mjs` loads, a
  script may set `window.__SANDBURG_PREVIEW_CONFIG__`:

```html
<script>
  window.__SANDBURG_PREVIEW_CONFIG__ = {
    brand: 'Acme',                     // the badge, top left
    title: 'Acme Preview',             // the tab's title
    apiBase: '/_acme/api',             // default /_sandburg_preview/api; '/' for the site's root
    runtimeBase: '/_acme/runtime',     // default /_sandburg_preview/browser-runtime; '/' for the root
    inspector: { hostId: 'acme-inspector-root', label: 'Acme inspector', categories: [{ id: 'lint', label: 'Lint' }] },
    features: { findings: true, gitProxy: true },
  };
</script>
```

A host written in TypeScript can type that object with the package's `PartialPreviewConfig`.

The shell asks the host for (`GET`, JSON):

| Request | Answer | When |
|---|---|---|
| `<apiBase>/targets` (`?job=…&trial=…` when the page has them) | `{ targets: [{ id, label, job?, trial?, credentials?: { username, password } }], initialTargetId, root }`. `?target=<id>` in the page's URL picks one. | Always |
| `<apiBase>/target/files?id=<id>` | `{ files: { '<path>': '<text>' \| { base64: '<bytes>' } }, skipped?: ['<path>'], truncated?: boolean }`. A binary file is `{ base64 }`, as the runtime takes it; the code explorer lists text files only. | Always |
| `<apiBase>/target/findings?id=<id>&run_live=1` (`&refresh=1` from the inspector's refresh button) | `{ findings: [InspectorFinding] }`: records without a string `id`, `category`, `rule_id` and `title` or a known `severity` are dropped. `file_path` is the project's path, or ends in it (`/workspace/src/App.tsx`). | `features.findings` (default on) |
| `<apiBase>/git?host=…&path=…&committish=…&semver=…` | `{ commit, files }`, as [Git dependencies](#git-dependencies) describes; on failure, a status and `{ detail }`. | `features.gitProxy` (default on), for a project with git dependencies |

The service worker leaves `<apiBase>/`, `<shell>/` and the runtime's own files to the host. A base at
the site's root leaves only the shell's own paths (`/targets`, `/target/`, `/git`, and the shell's
files by name), since the app has absolute URLs of its own. The declarations are in
[`api/sandburg-preview-ui.api.md`](../../api/sandburg-preview-ui.api.md),
[`api/sandburg-inspector.api.md`](../../api/sandburg-inspector.api.md) and
[`api/sandburg-code-explorer.api.md`](../../api/sandburg-code-explorer.api.md).

The inspector and the explorer also work on their own, in a page of your own: the inspector mounts
in a same-origin frame, and the explorer in any element (with its `styles.css`). Their READMEs show
how.

## What it does not do

- **No network controls.** A Sandburg run sends the app's requests through its egress gateway, with
  an allowlist ([Security](security.md)). An embedded runtime has none: the app's requests are the
  browser's.
- **The app runs on the page's origin.** Whatever the embedding page can read (its storage, its
  cookies), the app can too. The generator page keeps its API key in a sandboxed frame for this reason
  ([ADR 0021](../adr/0021-generate-in-the-browser.md)).
- **No checks or results.** Checks, the network check, classification and `result.json` are the
  CLI's and the library's, which need Playwright.
- **No host caches.** A Sandburg host keeps installs, compiled modules and dev-server caches between
  runs. An embedded runtime installs and compiles again on each page load.
