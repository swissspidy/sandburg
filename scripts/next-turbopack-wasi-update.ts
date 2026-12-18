/**
 * What .github/workflows/next-turbopack-wasi-update.yml moves to: the Next.js release to port
 * @swissspidy/next-turbopack-wasi's patch to, and the release to move the Next.js fixtures to.
 *
 *   node scripts/next-turbopack-wasi-update.ts port              # the release to port the patch to, or nothing
 *   node scripts/next-turbopack-wasi-update.ts readme <version>  # names <version> in the package README's examples
 *   node scripts/next-turbopack-wasi-update.ts fixtures          # the release to move the fixtures to, or nothing
 *   node scripts/next-turbopack-wasi-update.ts fixtures --write  # ... and moves them
 *
 * The registry's answers are untrusted: only plain x.y.z releases come out, whatever it lists.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Days a release waits before the patch is ported to it, as Dependabot's cooldown (dependabot.yml). */
export const COOLDOWN_DAYS = 7;
/** The fixtures that pin `next` to a release with a build of the package. */
export const NEXT_FIXTURES = ['fixtures/next-app-router', 'fixtures/next-go-route', 'fixtures/next-pages-router'];

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;
const BUILD = /^(\d+\.\d+\.\d+)-sandburg\.\d+$/;

/** a < b: negative, a > b: positive; both x.y.z. */
export function compareReleases(a: string, b: string): number {
  const [x, y] = [RELEASE.exec(a), RELEASE.exec(b)];
  if (!x || !y) throw new Error(`not a release: ${x ? b : a}`);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  return 0;
}

const newest = (releases: string[]) => releases.reduce<string | undefined>((max, r) => (max === undefined || compareReleases(r, max) > 0 ? r : max), undefined);

/**
 * The newest release of next (`npm view next time`: release to the time it was published) that is
 * newer than every patched one and was published `cooldownDays` before `now` or earlier; undefined
 * when there is none. Prereleases (canaries, release candidates) are not ported to.
 */
export function releaseToPort(published: Record<string, unknown>, patched: string[], now: Date, cooldownDays = COOLDOWN_DAYS): string | undefined {
  const base = newest(patched.filter((r) => RELEASE.test(r)));
  if (!base) throw new Error('no patched release to port from');
  const before = now.getTime() - cooldownDays * 86_400_000;
  return newest(
    Object.entries(published)
      .filter(([r, time]) => RELEASE.test(r) && typeof time === 'string' && Date.parse(time) <= before)
      .map(([r]) => r)
      .filter((r) => compareReleases(r, base) > 0),
  );
}

/**
 * The newest release with a published build among `builds` (the package's versions on npm, which lists
 * a staged one only once it is approved), if it is newer than `current`, the fixtures' release.
 */
export function fixturesRelease(current: string, builds: unknown[]): string | undefined {
  const release = newest(builds.flatMap((v) => (typeof v === 'string' ? (BUILD.exec(v)?.[1] ?? []) : [])).filter((r) => RELEASE.test(r)));
  return release && compareReleases(release, current) > 0 ? release : undefined;
}

/** The package README with its examples naming `release` and its first build. */
export function readmeFor(text: string, release: string): string {
  if (!RELEASE.test(release)) throw new Error(`not a release: ${release}`);
  const examples: [RegExp, string][] = [
    [/npm install next@\d+\.\d+\.\d+ @swissspidy\/next-turbopack-wasi@\d+\.\d+\.\d+-sandburg\.\d+/g, `npm install next@${release} @swissspidy/next-turbopack-wasi@${release}-sandburg.1`],
    [/build\.sh \d+\.\d+\.\d+ out/g, `build.sh ${release} out`],
    [/swissspidy-next-turbopack-wasi-\d+\.\d+\.\d+-sandburg\.\d+\.tgz/g, `swissspidy-next-turbopack-wasi-${release}-sandburg.1.tgz`],
  ];
  for (const [pattern, to] of examples) {
    if (!pattern.test(text)) throw new Error(`the README has no example that matches ${pattern}`);
    text = text.replace(pattern, to);
  }
  return text;
}

/** `package.json`'s text with its one `next` dependency on `release`, formatting kept. */
export function withNext(text: string, release: string): string {
  if (!RELEASE.test(release)) throw new Error(`not a release: ${release}`);
  const matches = text.match(/"next"\s*:\s*"[^"]*"/g) ?? [];
  if (matches.length !== 1) throw new Error(`expected one "next" in package.json, found ${matches.length}`);
  return text.replace(/("next"\s*:\s*")[^"]*(")/, `$1${release}$2`);
}

/** The fixtures' release of next: one exact release, the same in each. */
export function fixturesCurrent(manifests: string[]): string {
  const releases = new Set(manifests.map((m) => (JSON.parse(m) as { dependencies?: Record<string, unknown> }).dependencies?.next));
  const [release] = releases;
  if (releases.size !== 1 || typeof release !== 'string' || !RELEASE.test(release)) {
    throw new Error(`the Next.js fixtures are on ${[...releases].map(String).join(', ')}, not one release`);
  }
  return release;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const root = new URL('../', import.meta.url);
  const at = (path: string) => fileURLToPath(new URL(path, root));
  const npmView = (...args: string[]) => JSON.parse(execFileSync('npm', ['view', ...args, '--json'], { encoding: 'utf8' })) as unknown;
  const [command, arg] = process.argv.slice(2);
  if (command === 'port') {
    const patched = readdirSync(at('packages/next-turbopack-wasi/patches')).flatMap((f) => /^v(.+)\.patch$/.exec(f)?.[1] ?? []);
    const time = npmView('next', 'time');
    if (!time || typeof time !== 'object') throw new Error('npm view next time answered no object');
    console.log(releaseToPort(time as Record<string, unknown>, patched, new Date()) ?? '');
  } else if (command === 'readme' && arg) {
    const path = at('packages/next-turbopack-wasi/README.md');
    writeFileSync(path, readmeFor(readFileSync(path, 'utf8'), arg));
  } else if (command === 'fixtures' && (arg === undefined || arg === '--write')) {
    const paths = NEXT_FIXTURES.map((f) => at(`${f}/package.json`));
    const manifests = paths.map((p) => readFileSync(p, 'utf8'));
    const builds = npmView('@swissspidy/next-turbopack-wasi', 'versions');
    const release = fixturesRelease(fixturesCurrent(manifests), [builds].flat());
    if (release && arg === '--write') paths.forEach((p, i) => writeFileSync(p, withNext(manifests[i], release)));
    console.log(release ?? '');
  } else {
    console.error('usage: next-turbopack-wasi-update.ts port | readme <version> | fixtures [--write]');
    process.exitCode = 64;
  }
}
