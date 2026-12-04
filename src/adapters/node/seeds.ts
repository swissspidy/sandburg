/**
 * Seed runs: the session's own small apps, whose dev-server caches (Next.js' webpack cache, Vite's
 * pre-bundled packages) later apps with the same versions start from.
 */
import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectFromFiles } from '../../project.ts';
import { NODE_VERSION } from '../../node-runtime/version.ts';
import type { HostInstallOptions, Project } from '../../types.ts';
import { TRANSFORM_VERSION } from './install.ts';
import { viteSeed } from './vite-seed.ts';
import { devCacheRoot } from './installs.ts';

/**
 * Next.js' webpack cache, seeded per version (ADR 0014). In an app's first compile, almost every
 * module is the framework's (React, Next.js' client and server runtimes), the same in every app with
 * the same versions. For each set of versions, the session runs Sandburg's own seed app once; the
 * webpack cache it leaves (with the key Next.js derives the cache version from) is where every later
 * app with those versions starts. Webpack still checks each cached module against its files, so the
 * app's own modules are compiled; a different next.config gives a different cache version, and
 * webpack starts empty: such an app keeps a cache of its own (nextOwnCacheKey, under its own key), which
 * its later runs start from instead. The seed is the session's, never a project's: a project cannot
 * write a cache that another project's run starts from.
 *
 * The cache is in .next/cache, or in .next/dev/cache from Next.js 16 on (next dev builds into
 * .next/dev): a seed that kept .next/cache there kept nothing, and every app compiled from scratch.
 */
const nextSeedDirs = (version: string) => [Number.parseInt(version, 10) >= 16 ? '.next/dev/cache' : '.next/cache'];

/** The packs webpack stores last in a Next.js cache under `dirs`: a run that keeps the cache waits for them. */
export const nextCachePacks = (dirs: string[]) => [`${dirs[0]}/webpack/client-development/index.pack.gz`, `${dirs[0]}/webpack/server-development/index.pack.gz`];

/**
 * Turbopack's persistent cache (@swissspidy/next-turbopack-wasi), kept with the app's own dev cache:
 * a database under a directory named for the build (v16.5.0-<commit>), which it writes once it is idle
 * for a moment. Its CURRENT file names the committed tables and is written last (through CURRENT.next,
 * renamed over it); on open, Turbopack deletes the files a commit that never finished left. A run waits
 * for a table and CURRENT (`*` entries match the end of a path: see unsettled), and for the tree to
 * settle, before it stores the cache. There is no seed: each app keeps its own.
 */
export const TURBOPACK_CACHE_DIR = '.next/dev/cache/turbopack';
export const TURBOPACK_CACHE_WAIT = ['*/CURRENT', '*.sst'];

/** The builds of @swissspidy/next-turbopack-wasi whose persistent cache is off (each thread had its own file descriptors). */
export const TURBOPACK_UNCACHED = ['16.5.0-sandburg.1'];

/**
 * The key of the webpack cache an app keeps of its own (when the seed is for another cache version):
 * derived from the app's own dev-cache key (its install and files), so that only its own runs read it,
 * and, as a seed's, from the runtime's and the transform's versions (a patch of Next.js' loaders
 * changes what webpack's packs hold, not its cache version).
 */
export const nextOwnCacheKey = (devCacheKey: string) => createHash('sha256').update(`next-own\0${devCacheKey}\0${NODE_VERSION}\0${TRANSFORM_VERSION}`).digest('hex').slice(0, 24);

const seeding = new Map<string, Promise<void>>();

/**
 * Starts the seed run for `key` unless one has run in this process. A seed run that stored its cache
 * is forgotten once it has: a later app finds the cache, or, if it was removed since (.sandburg
 * cleared while the process kept running), seeds again. One that stored nothing is not run again.
 */
function startSeed(key: string, stored: () => Promise<boolean>, run: () => Promise<unknown>, log: (line: string) => void): void {
  if (seeding.has(key)) return;
  const running: Promise<void> = run()
    .catch((e: Error) => log(`seeding failed: ${e.message}`))
    .then(async () => {
      if ((await stored()) && seeding.get(key) === running) seeding.delete(key);
    });
  seeding.set(key, running);
}

/** The seed run for `key` this process started and has not forgotten, until it has ended (and its cache was checked). */
export const seedRun = (key: string): Promise<void> | undefined => seeding.get(key);

/**
 * The App Router's seed fits apps with an app directory, the Pages Router's those without: webpack
 * names a module by the index of the loader rule that compiled it (`??ruleSet[1].rules[9]…`), and
 * Next.js has more rules with an app directory, so a Pages Router app found none of its modules in
 * the App Router's seed (its first compile built ~200 of Next.js' modules on the client).
 */
type NextRouter = 'app' | 'pages';

export const nextRouter = (project: Project): NextRouter => (Object.keys(project.files).some((p) => /^(src\/)?app\//.test(p)) ? 'app' : 'pages');

function nextSeedKey(versions: Record<string, string>, router: NextRouter): string {
  return createHash('sha256').update(`next-seed\0${router === 'app' ? '' : `${router}\0`}${JSON.stringify(versions)}\0${NODE_VERSION}\0${TRANSFORM_VERSION}`).digest('hex').slice(0, 24);
}

/**
 * The seed project: a page with a client component and a link, another page, a route handler. Its run
 * has no checks of its own: webpack stores its cache once, 5 s after the first page's compile, and
 * what checks compiled after it (the route handler, the other page) was never stored, while compiling
 * it competed with the app that started the seed run, and kept the seed from being stored sooner.
 */
function nextSeedProject(versions: Record<string, string>, router: NextRouter): Project {
  const counter = `import { useState } from 'react';\nexport default function Counter() {\n  const [n, setN] = useState(0);\n  return <button onClick={() => setN(n + 1)}>Count {n}</button>;\n}\n`;
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'sandburg-next-seed', private: true, scripts: { dev: 'next dev --webpack' }, dependencies: versions }, null, 2),
    ...(router === 'app'
      ? {
          'app/layout.js': `export const metadata = { title: 'Seed' };\nexport default function RootLayout({ children }) {\n  return (<html lang="en"><body>{children}</body></html>);\n}\n`,
          'app/page.js': `import Counter from './counter';\nimport Link from 'next/link';\nexport default function Page() {\n  return (<main><h1>Seed</h1><Counter /><Link href="/about">About</Link></main>);\n}\n`,
          'app/counter.js': `'use client';\n${counter}`,
          'app/about/page.js': `export default function About() {\n  return <p>About</p>;\n}\n`,
          'app/api/ping/route.js': `export async function GET() {\n  return Response.json({ ok: true });\n}\n`,
        }
      : {
          'pages/index.js': `import Head from 'next/head';\nimport Link from 'next/link';\nimport Counter from '../components/counter';\nexport default function Page() {\n  return (<main><Head><title>Seed</title></Head><h1>Seed</h1><Counter /><Link href="/about">About</Link></main>);\n}\n`,
          'components/counter.js': counter,
          'pages/about.js': `export default function About() {\n  return <p>About</p>;\n}\n`,
          'pages/api/ping.js': `export default function handler(req, res) {\n  res.status(200).json({ ok: true });\n}\n`,
        }),
  };
  const name = router === 'app' ? 'next-seed' : `next-${router}-seed`;
  return projectFromFiles(files, { name: `sandburg-${name}@${versions.next}`, path: `sandburg:${name}/${versions.next}` });
}

/**
 * The key of the Vite seed for an app (see vite-seed.ts), and whether its cache exists. A key's
 * second app starts its seed run; apps never wait for one.
 */
export async function viteSeedCache(project: Project, installKey: string, options: HostInstallOptions | undefined, log: (line: string) => void): Promise<{ key: string; ready: boolean } | null> {
  const seed = viteSeed(project, installKey, `${NODE_VERSION}\0${TRANSFORM_VERSION}`);
  if (!seed) return null;
  const stored = () => stat(join(devCacheRoot(), `${seed.key}.json`)).then(() => true, () => false);
  if (options?.seed) return { key: seed.key, ready: false };
  // Seeded when a second app with this key comes: most keys belong to one app, which would pay for
  // a seed run it gains nothing from. The first app pre-bundles on its own, as without seeds.
  const seen = join(devCacheRoot(), `vite-seen-${seed.key}`);
  if (!(await stored()) && !(await stat(seen).then(() => true, () => false))) {
    await mkdir(devCacheRoot(), { recursive: true });
    await writeFile(seen, '');
    return { key: seed.key, ready: false };
  }
  if (await stored()) return { key: seed.key, ready: true };
  // Made beside the app, which does not wait for it: an app pre-bundles its packages in about the
  // time a seed run takes, so waiting would only gain for large packages. Later apps use the seed.
  if (options?.runSeed && !seeding.has(seed.key)) {
    log(`pre-bundling the app's packages in a seed run, for later apps with the same packages and config`);
    const runSeed = options.runSeed.bind(options);
    startSeed(seed.key, stored, () => runSeed(seed.project, {}), log);
  }
  return { key: seed.key, ready: false };
}

/**
 * The key of the Next.js seed cache for an install's versions, and whether it exists. Without one,
 * the seed run starts beside the app, which does not wait for it: a seed run takes ~40 s, and the app
 * compiles Next.js on its own in a few seconds more than with a seed. Later apps use the seed.
 */
export async function nextSeedCache(resolved: Record<string, string>, router: NextRouter, options: HostInstallOptions | undefined, log: (line: string) => void): Promise<{ key: string; ready: boolean; dirs: string[] } | null> {
  const versions = { next: resolved.next, react: resolved.react, 'react-dom': resolved['react-dom'] };
  if (!versions.next || !versions.react || !versions['react-dom']) return null;
  const key = nextSeedKey(versions, router);
  const dirs = nextSeedDirs(versions.next);
  const stored = () => stat(join(devCacheRoot(), `${key}.json`)).then(() => true, () => false);
  if (options?.seed) return { key, ready: false, dirs };
  if (await stored()) return { key, ready: true, dirs };
  if (options?.runSeed && !seeding.has(key)) {
    log(`seeding the webpack cache for next@${versions.next} beside this app (once per set of versions and router)`);
    const runSeed = options.runSeed.bind(options);
    startSeed(key, stored, () => runSeed(nextSeedProject(versions, router), {}), log);
  }
  return { key, ready: false, dirs };
}
