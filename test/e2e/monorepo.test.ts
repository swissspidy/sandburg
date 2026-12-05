/**
 * Monorepos and local packages (ADR 0064): npm and pnpm workspaces, file: and link: dependencies,
 * a run of a workspace package, the versions a pnpm-lock.yaml pins, git dependencies (ADR 0073), with either install; and what
 * neither install can give a project, said before anything is installed. Needs the npm registry
 * (the first time).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Session } from '../../src/orchestrator/session.ts';
import { projectFromFiles } from '../../src/project.ts';
import type { Checks } from '../../src/orchestrator/checks.ts';
import { node } from '../../src/adapters/node/index.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url));
const outDir = fileURLToPath(new URL('../../.sandburg/test-runs', import.meta.url));

let session: Session;
before(async () => {
  session = new Session();
  await session.open();
});
after(() => session?.close());

const failures = (r: Awaited<ReturnType<Session['run']>>) => JSON.stringify(r.failure ?? r.checks.filter((c) => c.status !== 'passed'), null, 2);

for (const installIn of ['host', 'browser'] as const) {
  test(`an npm workspaces monorepo runs from its root, its package-lock.json honoured (install: ${installIn})`, async () => {
    const result = await session.run(fixture('monorepo-workspaces'), { checks: fixture('monorepo-workspaces/checks.spec.ts'), outDir, installIn });
    assert.equal(result.status, 'passed', failures(result));
    assert.equal(result.install?.dependencies.ms, '2.1.2');
    assert.equal(result.install?.lockfileHonored, true);
  });

  test(`a workspace package runs in its monorepo (install: ${installIn})`, async () => {
    const result = await session.run(fixture('monorepo-workspaces/apps/web'), { checks: fixture('monorepo-workspaces/checks.spec.ts'), outDir, installIn });
    assert.equal(result.status, 'passed', failures(result));
  });

  test(`a pnpm workspace with workspace: and link: packages, at the versions its pnpm-lock.yaml pins (install: ${installIn})`, async () => {
    const result = await session.run(fixture('pnpm-lock-app'), { checks: fixture('pnpm-lock-app/checks.spec.ts'), outDir, installIn });
    assert.equal(result.status, 'passed', failures(result));
    // ^2.0.0 would be 2.1.3 without the lockfile.
    assert.equal(result.install?.dependencies.ms, '2.0.0');
    assert.equal(result.install?.resolution, 'lockfile');
    assert.equal(result.install?.lockfileHonored, true);
  });
}

test('a Vite app in a workspace imports a workspace package, run from the root and from its directory', async () => {
  const files = {
    'package.json': JSON.stringify({ name: 'vite-mono', private: true, workspaces: ['apps/*', 'packages/*'], scripts: { dev: 'npm run dev -w web' } }),
    'apps/web/package.json': JSON.stringify({ name: 'web', private: true, type: 'module', scripts: { dev: 'vite' }, dependencies: { '@acme/ui': '*' }, devDependencies: { vite: '^8.0.0' } }),
    'apps/web/index.html': '<!doctype html><html lang="en"><head><title>Vite mono</title></head><body><main id="app"></main><script type="module" src="/src/main.js"></script></body></html>',
    'apps/web/src/main.js': "import { badge } from '@acme/ui';\ndocument.querySelector('#app').innerHTML = `<h1>${badge('vite')}</h1>`;\n",
    'packages/ui/package.json': JSON.stringify({ name: '@acme/ui', version: '0.0.1', type: 'module', exports: './src/index.js', dependencies: { ms: '^2.1.0' } }),
    'packages/ui/src/index.js': "import ms from 'ms';\nexport const badge = (name) => `${name} in a workspace (${ms(1000)})`;\n",
  };
  const checks: Checks = { 'renders the workspace package': async ({ app, expect }) => expect(app.getByRole('heading')).toHaveText('vite in a workspace (1s)') };
  const root = projectFromFiles(files, { name: 'vite-mono', path: 'vite-mono' });
  for (const project of [root, { ...root, name: 'web', app: 'apps/web' }]) {
    const result = await session.run(project, { checks, outDir });
    assert.equal(result.status, 'passed', failures(result));
  }
});

// Git dependencies (ADR 0073): fetched by the host, linked as local packages, their registry
// dependencies installed with the app's. Needs github.com (the first time).
for (const installIn of ['host', 'browser'] as const) {
  test(`git dependencies from GitHub: a tag, a semver: range with a registry dependency of its own (install: ${installIn})`, async () => {
    const project = projectFromFiles(
      {
        'package.json': JSON.stringify({
          name: 'git-deps',
          private: true,
          scripts: { dev: 'node server.js' },
          dependencies: { 'escape-html': 'git+ssh://git@github.com/component/escape-html.git#v1.0.3', 'is-odd': 'github:jonschlinkert/is-odd#semver:^3.0.0' },
        }),
        'server.js':
          "const escape = require('escape-html');\nconst isOdd = require('is-odd');\nconst path = require('path');\nrequire('http').createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end(`<h1>${escape('<git>')} ${isOdd(3)} ${path.basename(path.dirname(require.resolve('is-number/package.json')))}</h1>`); }).listen(3000);\n",
      },
      { name: 'git-deps', path: 'git-deps' },
    );
    const checks: Checks = { 'uses the git packages': async ({ app, expect }) => expect(app.getByRole('heading')).toHaveText('<git> true is-number') };
    const result = await session.run(project, { checks, outDir, installIn });
    assert.equal(result.status, 'passed', failures(result));
  });
}

test('a git fetch slower than the install may fails the install, never installing against files the runtime was not given', async () => {
  const sources = node.sources!;
  // Done only after mounting gave up waiting for it.
  node.sources = async (project, options) => {
    // oxlint-disable-next-line sandburg/test-no-fixed-wait -- a stub git fetch, slower than mounting waits on purpose
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return sources(project, options);
  };
  try {
    const project = projectFromFiles(
      { 'package.json': JSON.stringify({ name: 'slow-git', private: true, scripts: { dev: 'node server.js' }, dependencies: { 'escape-html': 'github:component/escape-html#v1.0.3' } }), 'server.js': "require('http').createServer((q, s) => s.end('ok')).listen(3000);" },
      { name: 'slow-git', path: 'slow-git' },
    );
    const started = Date.now();
    const result = await session.run(project, { outDir, timeouts: { install: 500 } });
    assert.equal(result.status, 'error', failures(result));
    assert.equal(result.failure?.phase, 'install', failures(result));
    assert.match(result.failure?.message ?? '', /took longer than the install may \(500 ms\)/);
    assert.ok(Date.now() - started < 30_000, 'the run does not wait for the fetch');
  } finally {
    node.sources = sources;
  }
});

test('a run that ends before its git dependencies are fetched stops waiting for them: Session.close() returns', { timeout: 60_000 }, async () => {
  const sources = node.sources!;
  // A fetch that never finishes: only the run's signal ends the wait.
  node.sources = (_project, options) => new Promise((_, reject) => options.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true }));
  // No spare tab: one already loaded when the run starts would pass the load phase, and the run would
  // wait for the fetch for the whole install timeout. The run's own tab is given 1 ms to load: it never does.
  const own = new Session({ spareTab: false });
  try {
    await own.open();
    const project = projectFromFiles(
      { 'package.json': JSON.stringify({ name: 'held-git', private: true, scripts: { dev: 'node server.js' }, dependencies: { 'escape-html': 'github:component/escape-html#v1.0.3' } }), 'server.js': "require('http').createServer((q, s) => s.end('ok')).listen(3000);" },
      { name: 'held-git', path: 'held-git' },
    );
    // Its tab does not load in time: the run ends before mounting.
    const result = await own.run(project, { outDir, timeouts: { load: 1 }, infraRetries: 0 });
    assert.notEqual(result.status, 'passed', failures(result));
    assert.notEqual(result.phases.find((p) => p.name === 'load')?.status, 'ok', failures(result));
    assert.equal(result.phases.find((p) => p.name === 'mount')?.status, 'skipped', failures(result));
    const closing = Date.now();
    await own.close();
    assert.ok(Date.now() - closing < 20_000, 'close does not wait for the fetch');
  } finally {
    node.sources = sources;
    await own.close().catch(() => {});
  }
});

const app = (dependencies: Record<string, string>) =>
  projectFromFiles(
    {
      'package.json': JSON.stringify({ name: 'app', private: true, scripts: { dev: 'node server.js' }, dependencies }),
      'server.js': "require('http').createServer((q, s) => s.end('ok')).listen(3000);",
    },
    { name: 'monorepo-unsupported', path: 'monorepo-unsupported' },
  );

for (const [dep, spec, kind] of [
  ['a', 'gist:abc123', /a git repository dependency; gists are not fetched/],
  ['b', 'git+ssh://git@example.invalid/user/b.git', /a git repository dependency; example\.invalid is not a git host/],
  ['c', 'https://example.com/c.tgz', /a URL dependency/],
  ['d', 'file:../outside', /outside the project/],
] as const) {
  test(`${spec}: runtime-unsupported before anything is installed, naming the dependency`, async () => {
    for (const installIn of ['host', 'browser'] as const) {
      const result = await session.run(app({ [dep]: spec }), { outDir, installIn });
      assert.equal(result.status, 'error');
      assert.equal(result.failure?.class, 'runtime-unsupported', failures(result));
      assert.equal(result.failure?.phase, 'probe', failures(result));
      assert.ok(result.failure?.message.startsWith(`${dep}@${spec}: `), failures(result));
      assert.match(result.failure?.message ?? '', kind);
    }
  });
}
