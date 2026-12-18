---
"sandburg": minor
---

Add three embeddable UI subpath exports: `sandburg/inspector` (Shadow-DOM visual inspector overlay), `sandburg/code-explorer` (file tree and inline diagnostic viewer with standalone CSS), and `sandburg/preview-ui` (configurable browser preview shell composing the runtime, inspector, and code explorer). The guide's [preview shell](https://github.com/swissspidy/sandburg/blob/main/docs/guide/browser-runtime.md#the-preview-shell) section lists the files to serve, the configuration, and the API the host answers. `apiBase` and `vendorBase` accept `'/'` for the site root and may not be under `/app`, where the app is served.
