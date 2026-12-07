import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandScript, frontendProxy, matchProxy, readViteProxy, splitWords } from '../../src/adapters/node/scripts.ts';
import { browserInstall, startCommand } from '../../src/adapters/node/plan.ts';
import { projectFromFiles } from '../../src/project.ts';

const pkg = (scripts: Record<string, string>, extra: object = {}) => JSON.stringify({ scripts, ...extra });
/** How a run that installs in the page starts a project with these scripts and a server.js. */
const startOf = (scripts: Record<string, string>) => browserInstall(projectFromFiles({ 'package.json': pkg(scripts, { dependencies: {} }), 'server.js': '' }, { name: 'app', path: 'app' })).start;

test('splitWords keeps quoted commands together', () => {
  assert.deepEqual(splitWords(`concurrently -n api,web "node server.js" 'vite --port 5173'`), ['concurrently', '-n', 'api,web', 'node server.js', 'vite --port 5173']);
});

test("the front end's proxy rules: the package whose dev script runs Vite, from the root's script or a directory of its own", () => {
  const proxy = (target: string) => `export default { server: { proxy: { '/api': { target: '${target}', changeOrigin: true, rewrite: (path) => path.replace(/^\\/api/, '') } } } }`;
  // One package: concurrently with npm: shorthands.
  const one = {
    'package.json': pkg({ dev: 'concurrently "npm:server" "npm:client"', server: 'node --watch server/index.js', client: 'vite' }),
    'server/index.js': '',
    'index.html': '',
    'vite.config.ts': proxy('http://localhost:4000'),
  };
  assert.deepEqual(frontendProxy(one), [{ prefix: '/api', regex: undefined, port: 4000, strip: '/api' }]);
  // client/ and server/ packages started from the root with --prefix and cd.
  const split = {
    'package.json': pkg({ dev: 'concurrently -n api,web -c blue,green "npm run dev --prefix server" "cd client && npm run dev"' }),
    'server/package.json': pkg({ dev: 'nodemon --watch src src/index.ts' }),
    'server/src/index.ts': '',
    'client/package.json': pkg({ dev: 'vite' }),
    'client/index.html': '',
    'client/vite.config.ts': proxy('http://localhost:5000'),
  };
  assert.deepEqual(frontendProxy(split), [{ prefix: '/api', regex: undefined, port: 5000, strip: '/api' }]);
  // No script that runs Vite: the directory with an index.html.
  assert.deepEqual(frontendProxy({ 'package.json': pkg({ dev: 'node server.js' }), 'web/index.html': '', 'web/vite.config.js': proxy('http://localhost:6000') }), [{ prefix: '/api', regex: undefined, port: 6000, strip: '/api' }]);
  assert.deepEqual(frontendProxy({ 'package.json': pkg({ dev: 'vite' }), 'index.html': '' }), []);
});

test('expandScript: sequences run every part', () => {
  const files = { 'package.json': pkg({ seed: 'node seed.js', dev: 'npm run seed && node server.js' }) };
  assert.deepEqual(expandScript(files, '', 'npm run dev').map((l) => l.command), ['node seed.js', 'node server.js']);
});

test('expandScript: bunx and bun x run the binary as npx does', () => {
  const files = { 'package.json': pkg({ dev: 'bunx --bun vite & bun x tsx server.ts' }) };
  assert.deepEqual(expandScript(files, '', 'npm run dev').map((l) => l.command), ['vite', 'tsx server.ts']);
});

test('Vite proxy: string and object targets, regex keys, env fallbacks', () => {
  const files = {
    'vite.config.js': `export default defineConfig({
      server: {
        port: 5173,
        proxy: {
          '/api': 'http://localhost:3001',
          "/auth": { target: process.env.API_URL || "http://127.0.0.1:8080", changeOrigin: true },
          '^/files/.*': { target: 'http://localhost:9000' },
          '/cdn': 'https://example.com',
        },
      },
    })`,
  };
  const rules = readViteProxy(files, '');
  assert.deepEqual(rules.map((r) => [r.prefix || r.regex, r.port]), [['/api', 3001], ['/auth', 8080], ['^/files/.*', 9000]]);
  assert.deepEqual(matchProxy(rules, '/api/notes?x=1'), { rule: rules[0], path: '/api/notes?x=1' });
  assert.equal(matchProxy(rules, '/files/a.png')?.rule.port, 9000);
  assert.equal(matchProxy(rules, '/assets/x.js'), null);
});

test('Vite proxy: rewrite strips the prefix', () => {
  const rules = [{ prefix: '/api', port: 4000, strip: '/api' }];
  assert.equal(matchProxy(rules, '/api/users')?.path, '/users');
  assert.equal(matchProxy(rules, '/api')?.path, '/');
});

test('a workspace package\'s script, by name or path: npm -w, pnpm --filter, yarn workspace', () => {
  const files = {
    'package.json': JSON.stringify({ workspaces: ['apps/*'], scripts: { dev: 'concurrently "npm run dev -w api" "pnpm --filter=./apps/web dev" "yarn workspace web start"' } }),
    'apps/api/package.json': pkg({ dev: 'node server.js' }, { name: 'api' }),
    'apps/web/package.json': pkg({ dev: 'vite', start: 'vite --port 4000' }, { name: 'web' }),
  };
  assert.deepEqual(
    expandScript(files, '', JSON.parse(files['package.json']).scripts.dev).map((l) => [l.dir, l.command]),
    [['apps/api', 'node server.js'], ['apps/web', 'vite'], ['apps/web', 'vite --port 4000']],
  );
  // Every workspace's script is not one script: left as a command (not the root's own script, again).
  assert.deepEqual(expandScript(files, '', 'npm run dev --workspaces').map((l) => [l.dir, l.command]), [['', 'npm run dev --workspaces']]);
  assert.deepEqual(expandScript(files, '', 'npm run dev -w missing'), []);
});

test("a runner's flags and their values are not its entry file", () => {
  const start = (dev: string) => {
    const cmd = startCommand(projectFromFiles({ 'package.json': pkg({ dev }) }, { name: 'app', path: 'app' }));
    return cmd && [cmd.file, ...cmd.argv];
  };
  assert.deepEqual(start('node -r dotenv/config server.js 3000'), ['server.js', '3000']);
  assert.deepEqual(start('node --env-file .env --watch server.js'), ['server.js']);
  assert.deepEqual(start('node --import tsx server.ts'), ['server.ts']);
  assert.deepEqual(start('nodemon --watch src src/index.js'), ['src/index.js']);
  assert.deepEqual(start('nodemon --exec tsx server.ts'), ['server.ts']);
  assert.deepEqual(start('tsx watch --tsconfig tsconfig.server.json ./server.ts'), ['server.ts']);
  assert.deepEqual(start('tsx --watch server.ts'), ['server.ts']);
});

test("node's own flags that take a value are not its entry file", () => {
  const start = (dev: string) => {
    const cmd = startCommand(projectFromFiles({ 'package.json': pkg({ dev }) }, { name: 'app', path: 'app' }));
    return cmd && [cmd.file, ...cmd.argv];
  };
  assert.deepEqual(start('node --watch-path src server.js'), ['server.js']);
  assert.deepEqual(start('node --watch --watch-path src --watch-path lib server.js 3000'), ['server.js', '3000']);
  assert.deepEqual(start('node -C development --input-type module server.mjs'), ['server.mjs']);
  assert.deepEqual(start('node --env-file-if-exists .env --max-old-space-size=4096 --inspect server.js'), ['server.js']);
  assert.deepEqual(start('node --test-reporter spec --test-concurrency 1 server.js'), ['server.js']);
  // tsx takes node's; nodemon's -C is a switch (--on-change-only).
  assert.deepEqual(start('tsx -C development server.ts'), ['server.ts']);
  assert.deepEqual(start('nodemon -C server.js'), ['server.js']);
});

test('node --run, env and exec start what they name', () => {
  const direct = (env?: Record<string, string>) => ({ main: 'server.js', argv: [], command: 'node server.js', tsRunner: false, ...(env ? { env } : {}) });
  assert.deepEqual(startOf({ dev: 'node --run serve', serve: 'node server.js' }), direct());
  assert.deepEqual(startOf({ dev: 'env PORT=4123 node server.js' }), direct({ PORT: '4123' }));
  assert.deepEqual(startOf({ dev: 'PORT=1 exec node server.js' }), direct({ PORT: '1' }));
  assert.deepEqual(startOf({ dev: 'node --run serve -- --x', serve: 'node server.js' }), { ...direct(), argv: ['--x'], command: 'node server.js --x' });
  // --run is node's only before its entry, and not with -e.
  assert.deepEqual(startOf({ dev: 'node server.js --run fast' }), { ...direct(), argv: ['--run', 'fast'], command: 'node server.js --run fast' });
  assert.deepEqual(expandScript({}, '', 'node -e "x" --run fast').map((l) => l.command), ['node -e "x" --run fast']);
  // With options, they are the shell's.
  assert.deepEqual(startOf({ dev: 'env -u HOME node server.js' }), { shell: 'env -u HOME node server.js', command: 'env -u HOME node server.js', tsRunner: false });
});

test('a direct start keeps the environment variables its scripts set, in a script the dev script runs too', () => {
  const direct = (env: Record<string, string>) => ({ main: 'server.js', argv: [], command: 'node server.js', tsRunner: false, env });
  assert.deepEqual(startOf({ dev: 'npm run serve', serve: 'PORT=4123 node server.js' }), direct({ PORT: '4123' }));
  assert.deepEqual(startOf({ dev: 'npm run serve', serve: 'cross-env NODE_ENV=development node server.js' }), direct({ NODE_ENV: 'development' }));
  // npm passes the dev script's own on to what it runs; the nearer assignment wins; quotes are the shell's.
  assert.deepEqual(startOf({ dev: 'GREETING="hi there" MODE=a npm run serve', serve: 'MODE=b node server.js' }), direct({ GREETING: 'hi there', MODE: 'b' }));
  assert.deepEqual(startOf({ dev: 'PORT=4000 node server.js' }), direct({ PORT: '4000' }));
  assert.deepEqual(startOf({ dev: 'node server.js' }), { main: 'server.js', argv: [], command: 'node server.js', tsRunner: false });
  // The script's arguments go with it (npm run x -- args), empty ones too.
  assert.deepEqual(startOf({ dev: 'PORT=4000 npm run serve -- --port 4123', serve: 'node server.js' }), { ...direct({ PORT: '4000' }), argv: ['--port', '4123'], command: 'node server.js --port 4123' });
  assert.deepEqual(startOf({ dev: 'node --run serve -- "" tail', serve: 'node server.js' }), { main: 'server.js', argv: ['', 'tail'], command: 'node server.js "" tail', tsRunner: false });
  // A variable set on its own reaches node only if exported already: that is the shell's.
  for (const dev of ['PORT=4123; node server.js', 'PORT=4123 && npm run serve']) assert.deepEqual(startOf({ dev, serve: 'node server.js' }), { shell: dev, command: dev, tsRunner: false }, dev);
});

test("a direct start keeps node's own options (the runtime takes --require, --import and --conditions from them), and the program's after its entry", () => {
  const dev = 'node -r dotenv/config --conditions=development server.js --port 3000';
  assert.deepEqual(startOf({ dev }), { main: 'server.js', argv: ['--port', '3000'], command: dev, tsRunner: false, execArgv: ['-r', 'dotenv/config', '--conditions=development'] });
});

test('expansions, escapes, pipes and redirections, in the dev script or one it runs, go to the shell', () => {
  const cases: Record<string, string>[] = [
    { dev: 'node server.js | pino-pretty' },
    { dev: 'MSG=a\\ b node server.js' },
    { dev: 'npm run serve', serve: 'node server.js \\"x' },
    { dev: 'npm run serve', serve: 'node server.js > server.log' },
    { dev: 'npm run serve', serve: 'node server.js < input.txt' },
    { dev: 'npm run serve', serve: 'PORT=$APP_PORT node server.js' },
    { dev: 'HOST=`hostname` npm run serve', serve: 'node server.js' },
  ];
  for (const scripts of cases) assert.deepEqual(startOf(scripts), { shell: scripts.dev, command: scripts.dev, tsRunner: false }, scripts.dev);
  // In quotes, they are the program's arguments ('$' only in single quotes).
  assert.deepEqual(startOf({ dev: `node server.js "a|b" '$HOME'` }), { main: 'server.js', argv: ['a|b', '$HOME'], command: `node server.js "a|b" '$HOME'`, tsRunner: false });
});

test('expandScript keeps shell operators inside quotes, matchProxy tolerates invalid regexes, and devScript quotes metacharacters', async () => {
  const { matchProxy } = await import('../../src/adapters/node/scripts.ts');
  const { devScript } = await import('../../src/adapters/node/plan.ts');
  const leaves = expandScript({}, '', 'concurrently "cd server && node index.js" "cd client && vite"');
  assert.deepEqual(
    leaves.map((l) => [l.dir, l.command]),
    [['server', 'node index.js'], ['client', 'vite']],
  );
  assert.equal(matchProxy([{ prefix: '', regex: '[invalid', port: 3001 }], '/api'), null);
  const p = { ...projectFromFiles({ 'apps/a&b/package.json': JSON.stringify({ main: 'index;x.js' }) }, { name: 'mono', path: 'mono' }), app: 'apps/a&b' };
  assert.equal(devScript(p), "cd 'apps/a&b' && node 'index;x.js'");
  assert.deepEqual(expandScript({}, '', 'npx node server.js "a;"').map((l) => l.words), [['node', 'server.js', 'a;']]);
  assert.deepEqual(expandScript({}, '', "node server.js # don't change; required for dev").map((l) => l.words), [['node', 'server.js']]);
  assert.deepEqual(expandScript({}, '', 'node server.js http://example.com#frag').map((l) => l.words), [['node', 'server.js', 'http://example.com#frag']]);
  assert.deepEqual(
    expandScript({}, '', 'cd api # use API;\nnode server.js').map((l) => [l.dir, l.words]),
    [['api', ['node', 'server.js']]],
  );
  assert.deepEqual(
    startOf({ dev: 'npm run setup\nnode server.js', setup: 'cd .', presetup: 'node generate.js' }),
    { shell: 'npm run setup\nnode server.js', command: 'npm run setup\nnode server.js', tsRunner: false },
  );
});
