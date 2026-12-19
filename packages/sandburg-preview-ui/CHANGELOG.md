# @swissspidy/sandburg-preview-ui

## 0.1.0

### Minor Changes

- [#307](https://github.com/swissspidy/sandburg/pull/307) [`ae53368`](https://github.com/swissspidy/sandburg/commit/ae53368ceb885565d30a867fb4c7953802be89b4) Thanks [@swissspidy](https://github.com/swissspidy)! - First release of three UI packages for pages built on `sandburg/browser-runtime`:
  
  - `@swissspidy/sandburg-inspector`: a Shadow-DOM visual inspector that pins findings to the elements of a page in a same-origin frame, with a few live checks and a findings drawer.
  - `@swissspidy/sandburg-code-explorer`: a file tree and source viewer with findings inline, and its stylesheet (`@swissspidy/sandburg-code-explorer/styles.css`).
  - `@swissspidy/sandburg-preview-ui`: a whole preview page (target picker, app frame with a route bar, console, the inspector and the explorer) that a host serves as static files from its `dist/`, beside sandburg's browser runtime at `runtimeBase`. The guide's [preview shell](https://github.com/swissspidy/sandburg/blob/main/docs/guide/browser-runtime.md#the-preview-shell) section lists the files to serve, the configuration, and the API the host answers.

### Patch Changes

- Updated dependencies [[`ae53368`](https://github.com/swissspidy/sandburg/commit/ae53368ceb885565d30a867fb4c7953802be89b4)]:
  - sandburg@0.6.3
