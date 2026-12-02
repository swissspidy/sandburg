/**
 * process.env is a Proxy (envObject in builtins/process.ts), which structured cloning refuses; Node
 * clones it as a plain object. What posts or clones a program's value goes through cloningEnv.
 */

/** Each environment made by envObject, to the plain object it wraps. */
export const envTargets = new WeakMap<object, Record<string, string>>();

/**
 * Posts or clones `value` with `clone`. Structured cloning refuses a Proxy, and so process.env
 * (envObject): when it refuses `value` for an environment in it, `value` goes again as a copy with each
 * environment as the plain object it wraps (see plainEnvCopy), as Node clones process.env. A value the
 * clone takes is read once. One it refuses is scanned for an environment, a second read of its getters
 * (with an environment or not): a value with none then fails with the clone's own error, as does a
 * scan that throws.
 */
export function cloningEnv<T, R>(value: T, clone: (v: T) => R): R {
  try {
    return clone(value);
  } catch (e) {
    if ((e as Error | null)?.name !== 'DataCloneError') throw e;
    const found = { env: false };
    let plain: unknown;
    try {
      plain = plainEnvCopy(value, new Map(), found);
    } catch {
      // A getter that throws on this second read: the clone's own error is the one to report.
      throw e;
    }
    if (!found.env) throw e;
    return clone(plain as T);
  }
}

/**
 * `value` as structured serialization takes it, with each environment as the plain object it wraps:
 * arrays (their other properties too), Maps, Sets and ordinary objects (class instances as plain ones)
 * are copied, each before what it holds (a cycle stays one); other objects are left to the clone.
 */
function plainEnvCopy(value: unknown, seen: Map<object, unknown>, found: { env: boolean }): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const target = envTargets.get(value);
  if (target) {
    found.env = true;
    return target;
  }
  if (seen.has(value)) return seen.get(value);
  const copy = (v: unknown) => plainEnvCopy(v, seen, found);
  if (value instanceof Map) {
    const map = new Map<unknown, unknown>();
    seen.set(value, map);
    for (const [k, v] of value) map.set(copy(k), copy(v));
    return map;
  }
  if (value instanceof Set) {
    const set = new Set<unknown>();
    seen.set(value, set);
    for (const v of value) set.add(copy(v));
    return set;
  }
  const array = Array.isArray(value);
  if (!array && Object.prototype.toString.call(value) !== '[object Object]') return value;
  const out: Record<string, unknown> = array ? (new Array((value as unknown[]).length) as unknown as Record<string, unknown>) : {};
  seen.set(value, out);
  for (const k of Object.keys(value)) out[k] = copy((value as Record<string, unknown>)[k]);
  return out;
}
