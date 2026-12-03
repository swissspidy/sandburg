/**
 * Generates the synthetic fidelity corpus: `node scripts/corpus/generate.ts [outDir] [count] [seed] [--latest]`.
 * The corpus is not committed: it is generated where it is needed (`corpus/` is ignored), and the
 * same seed and count give the same files, byte for byte.
 *
 * Apps are assembled the way code generators assemble them: a framework
 * scaffold (create-vite / create-next-app shapes), 2–4 features with common
 * dependencies, optional Tailwind, and in about a third of apps one seeded
 * fault with a known expected outcome. meta.json records all of it, so the
 * study can split agreement by framework, feature, dependency and fault.
 *
 * Apps 0–99 are the corpus of studies v1–v6, unchanged. From app 100 on (study v7), the
 * frameworks added since take turns, 12 apps each (stacks.ts): each framework's apps carry every
 * fault that applies to it, so each is measured against every kind of fault.
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FEATURES, type Target } from './features.ts';
import { CORE } from './components.ts';
import { componentName, pkg, stackFiles, type Stack } from './stacks.ts';

export type Fault = 'none' | 'logic' | 'crash' | 'undeclared-import' | 'bad-version' | 'syntax' | 'type-error';

export interface AppMeta {
  id: string;
  target: Target | Stack;
  framework: 'vite-react' | 'nextjs' | 'vite-vanilla' | (typeof STACK_FRAMEWORKS)[number];
  features: string[];
  tailwind: boolean;
  react: string | null;
  fault: Fault;
  /** Feature that carries a logic bug, if fault is "logic". */
  buggyFeature: string | null;
  /** Ground truth: should a correct environment pass this app's checks? */
  expected: 'pass' | 'fail';
}

/** The v1–v6 corpus: apps 0 to 99. */
const V6_APPS = 100;

/** The frameworks added in v7, in the order their apps take turns, and the stacks that make each. */
const STACK_FRAMEWORKS = ['sveltekit', 'angular', 'nuxt', 'astro', 'solid-start', 'react-router', 'vue', 'svelte', 'lit', 'express-sqlite', 'static'] as const;
const STACKS: Record<(typeof STACK_FRAMEWORKS)[number], Stack[]> = {
  sveltekit: ['sveltekit'],
  angular: ['angular'],
  nuxt: ['nuxt'],
  astro: ['astro'],
  'solid-start': ['solid-start'],
  'react-router': ['react-router'],
  vue: ['vue-vite'],
  svelte: ['svelte-vite'],
  lit: ['lit-vite'],
  'express-sqlite': ['vue-express', 'react-express'],
  static: ['static'],
};

/**
 * Each framework's 12 faults, in an order shuffled per framework: about half its apps are faulty
 * (a third in v1–v6), so that every fault is measured on every framework. A static site has no
 * package.json and no TypeScript, so no bad-version or type-error faults.
 */
const STACK_FAULTS: Fault[] = ['none', 'none', 'none', 'none', 'none', 'logic', 'logic', 'crash', 'undeclared-import', 'bad-version', 'syntax', 'type-error'];

const TITLES = ['Habit', 'Budget', 'Recipe', 'Workout', 'Reading', 'Travel', 'Garden', 'Pantry', 'Study', 'Movie', 'Chore', 'Music'];

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateApp(index: number, seed: number): { meta: AppMeta; files: Record<string, string> } {
  if (index >= V6_APPS) return stackApp(index, seed);
  const r = rng(seed * 1000 + index);
  const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)];
  const target: Target = index % 3 === 0 ? 'vite-react' : index % 3 === 1 ? (r() < 0.67 ? 'next-app' : 'next-pages') : 'vite-vanilla';
  const react = target === 'vite-vanilla' ? null : target === 'vite-react' && r() < 0.3 ? '18.3.1' : '19.1.0';
  const tailwind = target === 'vite-vanilla' ? false : r() < (target === 'vite-react' ? 0.35 : 0.6);

  const eligible = Object.entries(FEATURES)
    .filter(([, f]) => (target === 'vite-vanilla' ? !!f.vanilla : !!f.react))
    .filter(([, f]) => !f.targets || f.targets.includes(target))
    .filter(([id]) => id !== 'tailwind-modal' || tailwind)
    .map(([id]) => id);
  const count = 2 + Math.floor(r() * 3);
  const features: string[] = [];
  while (features.length < Math.min(count, eligible.length)) {
    const f = pick(eligible);
    if (!features.includes(f)) features.push(f);
  }
  if (tailwind && eligible.includes('tailwind-modal') && !features.includes('tailwind-modal') && r() < 0.5) features.push('tailwind-modal');

  const roll = r();
  const fault: Fault =
    roll < 0.65 ? 'none' : roll < 0.78 ? 'logic' : roll < 0.83 ? 'crash' : roll < 0.87 ? 'undeclared-import' : roll < 0.91 ? 'bad-version' : roll < 0.95 ? 'syntax' : 'type-error';
  const buggyFeature = fault === 'logic' ? pick(features) : null;
  // The undeclared import is nanoid, which npm hoists from Vite's and Next.js's own dependencies (postcss):
  // it resolves, and the app passes. Labelled "fail" until v7 (ADR 0004, "Phantom dependencies").
  const expected = fault === 'none' || fault === 'type-error' || fault === 'undeclared-import' ? 'pass' : 'fail';

  const title = `${pick(TITLES)} Tracker`;
  const id = `${String(index).padStart(3, '0')}-${target}`;
  const meta: AppMeta = {
    id,
    target,
    framework: target === 'vite-react' ? 'vite-react' : target === 'vite-vanilla' ? 'vite-vanilla' : 'nextjs',
    features,
    tailwind,
    react,
    fault,
    buggyFeature,
    expected,
  };
  const files = target === 'vite-vanilla' ? vanillaApp(meta, title) : reactApp(meta, title);
  files['checks.spec.ts'] = checksFile(meta, title);
  files['meta.json'] = JSON.stringify(meta, null, 2) + '\n';
  return { meta, files };
}

function stackApp(index: number, seed: number): { meta: AppMeta; files: Record<string, string> } {
  const r = rng(seed * 1000 + index);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const turn = index - V6_APPS;
  const slot = turn % STACK_FRAMEWORKS.length;
  const framework = STACK_FRAMEWORKS[slot];
  const round = Math.floor(turn / STACK_FRAMEWORKS.length);
  const stacks = STACKS[framework];
  const target = stacks[round % stacks.length];
  const react = target === 'react-router' || target === 'react-express';

  const eligible: string[] = [...CORE].filter((f) => target !== 'static' || f !== 'dates');
  if (react) eligible.push('store', 'icons');
  const count = 2 + Math.floor(r() * 3);
  // The full-stack apps always load their data from the server.
  const features: string[] = framework === 'express-sqlite' ? ['fetch'] : [];
  while (features.length < count) {
    const f = pick(eligible);
    if (!features.includes(f)) features.push(f);
  }

  const faults = shuffle(
    STACK_FAULTS.map((f) => (target === 'static' && (f === 'bad-version' || f === 'type-error') ? 'none' : f)),
    rng(seed * 1000 + 900 + slot),
  );
  const fault = faults[round % faults.length];
  const buggyFeature = fault === 'logic' ? pick(features) : null;
  // Angular type-checks as it serves: a type error fails its build. The other dev servers strip types.
  const expected = fault === 'none' || (fault === 'type-error' && target !== 'angular') ? 'pass' : 'fail';

  const title = `${pick(TITLES)} Tracker`;
  const meta: AppMeta = { id: `${String(index).padStart(3, '0')}-${target}`, target, framework, features, tailwind: false, react: react ? '19.3.1' : null, fault, buggyFeature, expected };
  const files = stackFiles(meta, title);
  files['checks.spec.ts'] = checksFile(meta, title);
  files['meta.json'] = JSON.stringify(meta, null, 2) + '\n';
  return { meta, files };
}

function shuffle<T>(xs: T[], r: () => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function fetchSource(target: AppMeta['target']): string {
  return target === 'vite-react' ? '/data/products.json' : '/api/products';
}

function reactApp(meta: AppMeta, title: string): Record<string, string> {
  const files: Record<string, string> = {};
  const deps: Record<string, string> = { react: meta.react!, 'react-dom': meta.react! };
  for (const f of meta.features) Object.assign(deps, FEATURES[f].deps);
  const next = meta.target !== 'vite-react';
  if (next) deps.next = '15.5.4';
  if (meta.fault === 'bad-version') deps['react-confetti'] = '^99.0.0';

  const componentDir = meta.target === 'vite-react' ? 'src/components' : meta.target === 'next-app' ? 'app/components' : 'components';
  for (const f of meta.features) {
    let code = FEATURES[f].react!(meta.buggyFeature === f);
    if (next && meta.target === 'next-app') code = `'use client';\n\n${code}`;
    files[`${componentDir}/${componentName(f)}.tsx`] = code;
    Object.assign(files, FEATURES[f].files?.(meta.target));
  }
  const faulted = meta.features[0];
  const faultFile = `${componentDir}/${componentName(faulted)}.tsx`;
  if (meta.fault === 'syntax') files[faultFile] = files[faultFile].replace(/\nexport default function/, '\nconst broken = ;\n\nexport default function');
  if (meta.fault === 'type-error') files[faultFile] = files[faultFile].replace(/\nexport default function/, "\nconst budget: number = 'unlimited';\nvoid budget;\n\nexport default function");
  if (meta.fault === 'undeclared-import') {
    files[faultFile] = files[faultFile].replace(/(\n\nexport default function)/, `\nimport { nanoid } from 'nanoid';\nconst sessionId = nanoid(8);\nvoid sessionId;$1`);
    if (!files[faultFile].includes('nanoid')) files[faultFile] = `import { nanoid } from 'nanoid';\nvoid nanoid(8);\n` + files[faultFile];
  }

  const imports = meta.features.map((f) => `import ${componentName(f)} from '${meta.target === 'vite-react' ? './components' : meta.target === 'next-app' ? './components' : '../components'}/${componentName(f)}';`).join('\n');
  const body = meta.features.map((f) => `        <${componentName(f)}${f === 'fetch' ? ` source="${fetchSource(meta.target)}"` : ''} />`).join('\n');
  const crash = meta.fault === 'crash' ? `  const settings = (globalThis as any).__APP_SETTINGS__;\n  const theme = settings.theme;\n` : '';
  const main = `<main${meta.tailwind ? ' className="mx-auto max-w-2xl p-6 space-y-6"' : ''}${meta.fault === 'crash' ? ' data-theme={theme}' : ''}>
        <h1${meta.tailwind ? ' className="text-2xl font-bold"' : ''}>${title}</h1>
${body}
      </main>`;
  const tailwindCss = `@import "tailwindcss";\n\n`;
  const baseCss = `body {\n  font-family: system-ui, sans-serif;\n  margin: 0;\n}\n\nmain {\n  max-width: 40rem;\n  margin: 2rem auto;\n  padding: 0 1rem;\n}\n\nsection {\n  margin-bottom: 1.5rem;\n}\n`;

  const devDeps: Record<string, string> = { typescript: '^5.7.2', '@types/react': meta.react!.startsWith('19') ? '^19.0.0' : '^18.3.12', '@types/react-dom': meta.react!.startsWith('19') ? '^19.0.0' : '^18.3.1' };
  if (meta.target === 'vite-react') {
    Object.assign(devDeps, { vite: '^6.0.5', '@vitejs/plugin-react': '^4.3.4' });
    if (meta.tailwind) Object.assign(devDeps, { tailwindcss: '^4.0.0', '@tailwindcss/vite': '^4.0.0' });
    files['package.json'] = pkg(meta.id, { dev: 'vite', build: 'tsc -b && vite build', preview: 'vite preview' }, deps, devDeps, true);
    files['index.html'] = `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${title}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n`;
    files['vite.config.ts'] = `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n${meta.tailwind ? "import tailwindcss from '@tailwindcss/vite';\n" : ''}\nexport default defineConfig({\n  plugins: [react()${meta.tailwind ? ', tailwindcss()' : ''}],\n});\n`;
    files['src/main.tsx'] = `import { StrictMode } from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App';\nimport './index.css';\n\ncreateRoot(document.getElementById('root')!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n);\n`;
    files['src/App.tsx'] = `${imports}\n\nexport default function App() {\n${crash}  return (\n    ${main}\n  );\n}\n`;
    files['src/index.css'] = (meta.tailwind ? tailwindCss : '') + baseCss;
    files['tsconfig.json'] = JSON.stringify({ compilerOptions: { target: 'ES2020', lib: ['ES2020', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] }, null, 2) + '\n';
  } else {
    Object.assign(devDeps, { '@types/node': '^20' });
    if (meta.tailwind) Object.assign(devDeps, { tailwindcss: '^4.0.0', '@tailwindcss/postcss': '^4.0.0' });
    files['package.json'] = pkg(meta.id, { dev: 'next dev', build: 'next build', start: 'next start' }, deps, devDeps, false);
    files['next.config.ts'] = `import type { NextConfig } from 'next';\n\nconst nextConfig: NextConfig = {};\n\nexport default nextConfig;\n`;
    files['tsconfig.json'] = JSON.stringify({ compilerOptions: { target: 'ES2017', lib: ['dom', 'dom.iterable', 'esnext'], allowJs: true, skipLibCheck: true, strict: true, noEmit: true, esModuleInterop: true, module: 'esnext', moduleResolution: 'bundler', resolveJsonModule: true, isolatedModules: true, jsx: 'preserve', incremental: true, plugins: [{ name: 'next' }], paths: { '@/*': ['./*'] } }, include: ['next-env.d.ts', '**/*.ts', '**/*.tsx'], exclude: ['node_modules'] }, null, 2) + '\n';
    if (meta.tailwind) files['postcss.config.mjs'] = `const config = {\n  plugins: ['@tailwindcss/postcss'],\n};\n\nexport default config;\n`;
    const css = (meta.tailwind ? tailwindCss : '') + baseCss;
    if (meta.target === 'next-app') {
      files['app/globals.css'] = css;
      files['app/layout.tsx'] = `import type { Metadata } from 'next';\nimport './globals.css';\n\nexport const metadata: Metadata = {\n  title: '${title}',\n};\n\nexport default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {\n  return (\n    <html lang="en">\n      <body${meta.tailwind ? ' className="antialiased bg-gray-50"' : ''}>{children}</body>\n    </html>\n  );\n}\n`;
      const clientCrash = meta.fault === 'crash';
      files['app/page.tsx'] = `${clientCrash ? "'use client';\n\n" : ''}${imports}\n\nexport default function Home() {\n${crash}  return (\n    ${main}\n  );\n}\n`;
    } else {
      files['styles/globals.css'] = css;
      files['pages/_app.tsx'] = `import type { AppProps } from 'next/app';\nimport Head from 'next/head';\nimport '../styles/globals.css';\n\nexport default function App({ Component, pageProps }: AppProps) {\n  return (\n    <>\n      <Head>\n        <title>${title}</title>\n      </Head>\n      <Component {...pageProps} />\n    </>\n  );\n}\n`;
      files['pages/index.tsx'] = `${imports}\n\nexport default function Home() {\n${crash}  return (\n    ${main}\n  );\n}\n`;
    }
  }
  return files;
}

function vanillaApp(meta: AppMeta, title: string): Record<string, string> {
  const files: Record<string, string> = {};
  const deps: Record<string, string> = {};
  if (meta.fault === 'bad-version') deps['canvas-confetti'] = '^99.0.0';
  files['package.json'] = pkg(meta.id, { dev: 'vite', build: 'tsc && vite build', preview: 'vite preview' }, deps, { typescript: '^5.7.2', vite: '^6.0.5' }, true);
  files['index.html'] = `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>${title}</title>\n  </head>\n  <body>\n    <div id="app"></div>\n    <script type="module" src="/src/main.ts"></script>\n  </body>\n</html>\n`;
  for (const f of meta.features) {
    files[`src/features/${f}.ts`] = FEATURES[f].vanilla!(meta.buggyFeature === f);
    Object.assign(files, FEATURES[f].files?.(meta.target));
  }
  const faultFile = `src/features/${meta.features[0]}.ts`;
  if (meta.fault === 'syntax') files[faultFile] = files[faultFile].replace('export function mount', 'const broken = ;\nexport function mount');
  if (meta.fault === 'type-error') files[faultFile] = files[faultFile].replace('export function mount', "const budget: number = 'unlimited';\nvoid budget;\nexport function mount");
  if (meta.fault === 'undeclared-import') files[faultFile] = `import { nanoid } from 'nanoid';\nconst sessionId = nanoid(8);\nvoid sessionId;\n` + files[faultFile];
  const imports = meta.features.map((f, i) => `import { mount as mount${i} } from './features/${f}';`).join('\n');
  const mounts = meta.features.map((_, i) => `mount${i}(main);`).join('\n');
  const crash = meta.fault === 'crash' ? `const settings = (globalThis as any).__APP_SETTINGS__;\ndocument.body.dataset.theme = settings.theme;\n` : '';
  files['src/main.ts'] = `import './style.css';\n${imports}\n\n${crash}const main = document.createElement('main');\nmain.append(Object.assign(document.createElement('h1'), { textContent: '${title}' }));\n${mounts}\ndocument.querySelector('#app')!.append(main);\n`;
  files['src/style.css'] = `body {\n  font-family: system-ui, sans-serif;\n  margin: 0;\n}\n\nmain {\n  max-width: 40rem;\n  margin: 2rem auto;\n  padding: 0 1rem;\n}\n`;
  files['tsconfig.json'] = JSON.stringify({ compilerOptions: { target: 'ES2020', lib: ['ES2020', 'DOM', 'DOM.Iterable'], module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] }, null, 2) + '\n';
  return files;
}

function checksFile(meta: AppMeta, title: string): string {
  const checks = [
    `  'renders the app title': async ({ app, expect }) => {\n    await expect(app.getByRole('heading', { level: 1 })).toHaveText('${title}');\n  },`,
    ...meta.features.map((f) => `  '${f}': async ({ app, expect }) => {\n    ${FEATURES[f].check}\n  },`),
  ];
  return `// Generated by scripts/corpus/generate.ts. Default export: check name → check function.\nexport default {\n${checks.join('\n')}\n};\n`;
}

/**
 * A package.json with each exact version made a caret range (`7.4.13` → `^7.4.13`): the newest
 * release of the same major when installed (`--latest`). The corpus otherwise pins the releases of
 * its day; a scheduled check runs it on today's (.github/workflows/canary.yml). A new major is a
 * decision, not a drift: Next.js 15 apps stay on 15, Solid on 1.
 */
export function floatPins(packageJson: string): string {
  const pkg = JSON.parse(packageJson) as Record<string, unknown>;
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field] as Record<string, string> | undefined;
    for (const [name, spec] of Object.entries(deps ?? {})) if (/^\d+\.\d+\.\d+$/.test(spec)) deps![name] = `^${spec}`;
  }
  return JSON.stringify(pkg, null, 2) + (packageJson.endsWith('\n') ? '\n' : '');
}

/** What `_corpus.json` records: how the corpus was generated, and each app's meta.json. */
export interface CorpusIndex {
  seed: number;
  count: number;
  /** Only when true: the corpus generated with --latest. */
  latest?: true;
  apps: AppMeta[];
}

/** Every file of a corpus, by its path in the corpus directory (`_corpus.json` with them). */
export function corpusFiles(count: number, seed: number, latest = false): Map<string, string> {
  const out = new Map<string, string>();
  const apps: AppMeta[] = [];
  for (let i = 0; i < count; i++) {
    const { meta, files } = generateApp(i, seed);
    apps.push(meta);
    for (const [path, content] of Object.entries(files)) out.set(`${meta.id}/${path}`, latest && /(?:^|\/)package\.json$/.test(path) ? floatPins(content) : content);
  }
  const index: CorpusIndex = { seed, count, ...(latest ? { latest: true as const } : {}), apps };
  out.set('_corpus.json', JSON.stringify(index, null, 2) + '\n');
  return out;
}

/** Generates a corpus into `out`, replacing what is there. */
export async function writeCorpus(out: string, count: number, seed: number, latest = false): Promise<CorpusIndex> {
  await rm(out, { recursive: true, force: true });
  for (const [path, content] of corpusFiles(count, seed, latest)) {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await writeFile(join(out, path), content);
  }
  return JSON.parse(await readFile(join(out, '_corpus.json'), 'utf8')) as CorpusIndex;
}

/**
 * How the corpus in `dir` differs from what the generator makes for its `_corpus.json` (seed, count,
 * --latest): the first file missing, extra or changed, or null when it is the generator's output,
 * byte for byte. An edit to a generated app is not what a study measures (scripts/fidelity-study.ts).
 */
export async function corpusDrift(dir: string): Promise<string | null> {
  let index: CorpusIndex;
  try {
    index = JSON.parse(await readFile(join(dir, '_corpus.json'), 'utf8')) as CorpusIndex;
  } catch {
    return 'no _corpus.json';
  }
  const expected = corpusFiles(index.count, index.seed, index.latest === true);
  const onDisk = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile() && !/(?:^|[\\/])(?:node_modules|\.sandburg)[\\/]/.test(relative(dir, join(e.parentPath, e.name))))
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
  for (const path of onDisk) {
    if (!expected.has(path)) return `${path}: not the generator's`;
    if ((await readFile(join(dir, path), 'utf8')) !== expected.get(path)) return `${path}: changed`;
  }
  const missing = [...expected.keys()].sort().find((p) => !onDisk.includes(p));
  return missing ? `${missing}: missing` : null;
}

// Not a comparison of URLs: a path with a space, or Windows', is not its file: URL.
// node scripts/corpus/generate.ts [out] [count] [seed] [--latest]
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const latest = process.argv.includes('--latest');
  const [outArg, countArg, seedArg] = process.argv.slice(2).filter((a) => a !== '--latest');
  const { apps: metas } = await writeCorpus(outArg ?? 'corpus', Number(countArg ?? 100), Number(seedArg ?? 1), latest);
  const by = (k: (m: AppMeta) => string) => metas.reduce<Record<string, number>>((a, m) => ((a[k(m)] = (a[k(m)] ?? 0) + 1), a), {});
  console.log('frameworks', by((m) => m.target), '\nfaults', by((m) => m.fault), '\nexpected', by((m) => m.expected));
}
