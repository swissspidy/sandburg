/**
 * Copies the static assets for `sandburg/code-explorer` and `sandburg/preview-ui` into `dist/`.
 * TypeScript modules (`dist/inspector/index.js`, `dist/code-explorer/index.js`,
 * `dist/preview-ui/index.js` and their `.d.ts` declarations) are emitted by `tsc -p tsconfig.build.json`.
 *
 *   node scripts/preview-ui.ts [--out dist]
 */
import { realpathSync } from 'node:fs';
import { cp, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Copies the static code-explorer and preview-ui assets into `<out>/code-explorer` and `<out>/preview-ui`. */
export async function buildPreviewUi(out: string): Promise<void> {
  const codeExplorerOut = join(out, 'code-explorer');
  const previewUiOut = join(out, 'preview-ui');
  await mkdir(codeExplorerOut, { recursive: true });
  await mkdir(previewUiOut, { recursive: true });

  await cp(join(ROOT, 'src/code-explorer/styles.css'), join(codeExplorerOut, 'styles.css'));

  for (const file of ['index.html', 'styles.css', 'app.mjs', 'standalone.html', 'standalone.js']) {
    await cp(join(ROOT, 'src/preview-ui', file), join(previewUiOut, file));
  }
}

// Not import.meta.main, which needs Node.js 24.2: the package supports every Node.js 24.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: 'dist' } } });
  const out = resolve(values.out);
  await buildPreviewUi(out);
  console.log(`preview ui: ${out}`);
}
