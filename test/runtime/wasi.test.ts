/**
 * child_process running WebAssembly programs (src/node-runtime/wasi-program.ts), with the wasip1
 * program in fixtures/wasi-program (its build.sh builds program.wasm from src/main.rs).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

const program = readFileSync(new URL('./fixtures/wasi-program/program.wasm', import.meta.url)).toString('base64');

test('child_process runs a WebAssembly program: its arguments, environment, files, output, exit code, stdin, and a listening socket behind HTTP', async () => {
  const out = await h.run(
    {
      'wasm.js': `module.exports = ${JSON.stringify(program)};`,
      'main.js': `
        const fs = require('fs');
        const cp = require('child_process');
        const http = require('http');
        fs.writeFileSync('/app/program.wasm', Buffer.from(require('./wasm.js'), 'base64'));
        // A program without the extension is recognised by its first bytes.
        fs.copyFileSync('/app/program.wasm', '/app/tool');
        const run = (file, args, options, input) => new Promise((resolve) => {
          const child = cp.spawn(file, args, options);
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += d));
          child.stderr.on('data', (d) => (stderr += d));
          if (input !== undefined) {
            child.stdin.write(input);
            setTimeout(() => child.stdin.end(), 50);
          }
          child.on('exit', (code) => resolve({ code, stdout, stderr }));
        });
        (async () => {
          const result = {};
          result.args = await run('/app/program.wasm', ['args', '3', 'two words'], { env: { GREETING: 'hello' } });
          result.cat = await run('./tool', ['cat'], { cwd: '/app' }, 'piped in\\n');
          const sync = cp.spawnSync('/app/program.wasm', ['cat'], { input: 'sync in\\n', encoding: 'utf8', timeout: 20000 });
          result.sync = { code: sync.status, stdout: sync.stdout };
          // It imports sock_accept: it gets a listening socket without asking (SANDBURG_WASI_LISTEN), as
          // a Go route that Next.js starts does.
          const server = cp.spawn('/app/program.wasm', ['serve']);
          const port = await new Promise((resolve) => server.stdout.on('data', (d) => {
            const m = /serving on (\\d+)/.exec(String(d));
            if (m) resolve(Number(m[1]));
          }));
          const ask = (method, path, body) => new Promise((resolve, reject) => {
            const req = http.request({ hostname: '127.0.0.1', port, method, path }, (res) => {
              let text = '';
              res.on('data', (d) => (text += d));
              res.on('end', () => resolve({ status: res.statusCode, from: res.headers['x-from'], held: res.headers['x-held'], text }));
            });
            req.on('error', reject);
            req.end(body);
          });
          result.get = await ask('GET', '/hello?x=1');
          result.post = await ask('POST', '/echo', 'a body');
          const exited = new Promise((resolve) => server.on('exit', (code, signal) => resolve(signal ?? code)));
          server.kill();
          result.killed = await exited;
          console.log(JSON.stringify(result));
        })();
      `,
    },
    '/app/main.js',
  );
  const result = JSON.parse(out.stdout.trim().split('\n').at(-1)!);
  assert.deepEqual(result.args, {
    code: 3,
    stdout: 'args ["3", "two words"]\ngreeting hello\nfiles [".sandburg", "main.js", "program.wasm", "tool", "wasm.js"]\n',
    stderr: 'to stderr\n',
  });
  assert.deepEqual(result.cat, { code: 0, stdout: 'piped in\nstdin ended\n', stderr: '' });
  // spawnSync's input is all of its stdin.
  assert.deepEqual(result.sync, { code: 0, stdout: 'sync in\nstdin ended\n' });
  // The program reads a file it keeps open beside the listening socket.
  assert.deepEqual(result.get, { status: 200, from: 'wasi', held: 'wasm', text: 'GET /hello?x=1 HTTP/1.1 ' });
  assert.deepEqual(result.post, { status: 200, from: 'wasi', held: 'wasm', text: 'POST /echo HTTP/1.1 a body' });
  assert.equal(result.killed, 'SIGTERM');
});
