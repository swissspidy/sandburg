# @swissspidy/sandburg-preview-ui

A whole preview page for apps that [Sandburg](https://github.com/swissspidy/sandburg)'s browser
runtime runs in the browser: a target picker, the app's frame with a route bar, a console, the
visual inspector
([`@swissspidy/sandburg-inspector`](https://www.npmjs.com/package/@swissspidy/sandburg-inspector))
over the app and a code explorer
([`@swissspidy/sandburg-code-explorer`](https://www.npmjs.com/package/@swissspidy/sandburg-code-explorer))
beside it. A host serves the files and answers a few API requests; the shell does the rest.

```sh
npm install @swissspidy/sandburg-preview-ui   # brings the sandburg it runs on
```

Serve as static files:

- `node_modules/@swissspidy/sandburg-preview-ui/dist/` at any path outside `/app` (the shell, one
  bundled `app.mjs`);
- `node_modules/sandburg/dist/browser-runtime/` at `runtimeBase` (default
  `/_sandburg_preview/browser-runtime`), with `Service-Worker-Allowed: /` on its `sw.js`.

Serve the shell from an origin of its own: its service worker answers every path of the origin,
and one shell tab per origin runs (a second one stops and says why).

Then open the shell's `index.html`. A script before `app.mjs` may set
`window.__SANDBURG_PREVIEW_CONFIG__` (typed by this package's `PartialPreviewConfig`):

```html
<script>
  window.__SANDBURG_PREVIEW_CONFIG__ = { brand: 'Acme', apiBase: '/_acme/api', runtimeBase: '/_acme/runtime' };
</script>
```

The requests the shell makes to `apiBase`, and what the service worker leaves to the host, are in
the guide: [The preview shell](https://github.com/swissspidy/sandburg/blob/main/docs/guide/browser-runtime.md#the-preview-shell).

Apache-2.0.
