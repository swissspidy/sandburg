import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloningEnv, envTargets } from '../../src/node-runtime/env-clone.ts';

test("a refused clone with no environment keeps the clone's own error, even when a getter throws on a second read", () => {
  let reads = 0;
  const value = {
    get n() {
      if (++reads > 1) throw new Error('second read');
      return 1;
    },
    f: () => {},
  };
  assert.throws(() => cloningEnv(value, structuredClone), { name: 'DataCloneError' });
});

test('a refused clone caused by an environment is retried with the environment as a plain object', () => {
  const target = { A: '1' };
  const env = new Proxy(target, {});
  envTargets.set(env, target);
  const fake = (v: unknown) => {
    if (JSON.stringify(v) && containsProxy(v, env)) throw Object.assign(new Error('refused'), { name: 'DataCloneError' });
    return structuredClone(v);
  };
  assert.deepEqual(cloningEnv({ env }, fake), { env: { A: '1' } });
});

function containsProxy(v: unknown, env: object): boolean {
  return typeof v === 'object' && v !== null && (v === env || Object.values(v).some((x) => containsProxy(x, env)));
}
