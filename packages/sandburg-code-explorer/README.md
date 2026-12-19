# @swissspidy/sandburg-code-explorer

A small file tree and source viewer with findings inline: lint, accessibility, performance, or
categories of your own, on the lines they are about, with a filter per category and next/previous
navigation. Plain DOM, no framework; it stacks its tree above the source in a narrow container.

It is the code explorer of [Sandburg](https://github.com/swissspidy/sandburg)'s preview shell
([`@swissspidy/sandburg-preview-ui`](https://www.npmjs.com/package/@swissspidy/sandburg-preview-ui)),
and works on its own in any page.

```sh
npm install @swissspidy/sandburg-code-explorer
```

```js
import { createCodeExplorer } from '@swissspidy/sandburg-code-explorer';
import '@swissspidy/sandburg-code-explorer/styles.css'; // or a <link> to dist/styles.css

const explorer = createCodeExplorer({
  containerEl: document.getElementById('explorer'),
  onCountsChange: ({ flaggedFileCount, sourceFindings, highestSev }) => console.log(sourceFindings),
});
explorer.setFiles({ 'src/App.tsx': 'export function App() {\n  return <img src="logo.png" />;\n}\n' });
explorer.setFindings([
  { category: 'accessibility', severity: 'error', rule_id: 'image-alt', title: 'Image has no alt', file_path: 'src/App.tsx', line: 2 },
]);
explorer.openFile('/workspace/src/App.tsx', 2); // a path that ends in a loaded one is matched to it
```

The whole API, with its doc comments, is in the
[source](https://github.com/swissspidy/sandburg/blob/main/packages/sandburg-code-explorer/src/index.ts)
and its [API report](https://github.com/swissspidy/sandburg/blob/main/api/sandburg-code-explorer.api.md).

Apache-2.0.
