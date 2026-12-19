# @swissspidy/sandburg-inspector

A visual inspector for a page in a same-origin frame: it pins findings (lint, accessibility,
performance, runtime, or categories of your own) to the elements they are about, checks a few rules
live in the page, and lists them in a drawer. Its UI is in a Shadow DOM, so the page's styles do not
reach it and it does not reach the page's.

It is the inspector of [Sandburg](https://github.com/swissspidy/sandburg)'s preview shell
([`@swissspidy/sandburg-preview-ui`](https://www.npmjs.com/package/@swissspidy/sandburg-preview-ui)),
and works on its own in any page.

```sh
npm install @swissspidy/sandburg-inspector
```

```js
import { createVisualInspectorController, normalizeInspectorFindings } from '@swissspidy/sandburg-inspector';

const frameEl = document.querySelector('iframe'); // same origin as this page
const inspector = createVisualInspectorController({
  frameEl,
  onStateChange: (state) => console.log(state.totalCount, 'findings'),
  onOpenFile: (path, line) => console.log('open', path, line),
});
// Again on each load of the frame's document; now too, if it has loaded already (mount() returns
// false while the frame's document cannot be reached yet).
frameEl.addEventListener('load', () => inspector.mount());
inspector.mount();

// Findings from your backend: records that do not fit are dropped and counted.
const { findings, invalidCount } = normalizeInspectorFindings(await (await fetch('/findings')).json());
inspector.setBackendFindings({ findings });
```

A finding is `{ id, category, severity: 'error' | 'warning' | 'info', rule_id, title, message }`,
with optional `selectors` (where to pin it), `file_path` and `line` (a link `onOpenFile` gets). The
whole API, with its doc comments, is in the
[source](https://github.com/swissspidy/sandburg/blob/main/packages/sandburg-inspector/src/index.ts)
and its [API report](https://github.com/swissspidy/sandburg/blob/main/api/sandburg-inspector.api.md).

Apache-2.0.
