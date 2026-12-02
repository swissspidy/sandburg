/**
 * path.matchesGlob, as Node's: Node's is minimatch (lib/internal/fs/glob.js, createMatcher), and so is
 * this, the version Node 24 bundles with the options Node passes on Linux: `\` is a path separator,
 * `!` and `#` are literal, case matters. minimatch is a runtime library (RUNTIME_LIBS), loaded the
 * first time a program matches a glob.
 */
import type { Minimatch, MinimatchOptions } from 'minimatch';
import { received } from './process.ts';

export type MinimatchClass = new (pattern: string, options: MinimatchOptions) => Minimatch;

const OPTIONS: MinimatchOptions = { nocase: false, windowsPathsNoEscape: true, nonegate: true, nocomment: true, optimizationLevel: 2, platform: 'linux', nocaseMagicOnly: true };
/** As Node's cache of compiled patterns (kGlobPatternCacheLimit). */
const CACHE_LIMIT = 250;

/** matchesGlob with minimatch's class, which `lib` gives the first time it is needed. */
export function globMatcher(lib: () => MinimatchClass): (path: string, pattern: string) => boolean {
  const cache = new Map<string, Minimatch>();
  return function matchesGlob(path: string, pattern: string): boolean {
    for (const [name, v] of [['path', path], ['pattern', pattern]] as const) {
      if (typeof v !== 'string') throw Object.assign(new TypeError(`The "${name}" argument must be of type string. Received ${received(v)}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    let matcher = cache.get(pattern);
    if (!matcher) {
      matcher = new (lib())(pattern, OPTIONS);
      cache.set(pattern, matcher);
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    return matcher.match(path);
  };
}
