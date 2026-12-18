import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp-dir.ts';

// packages/next-turbopack-wasi/wasi-fs.cjs: every WebAssembly thread's file descriptor calls run on one WASI instance.
const PATH = fileURLToPath(new URL('../../packages/next-turbopack-wasi/wasi-fs.cjs', import.meta.url));
const { createChannel, serveAsync } = createRequire(import.meta.url)(PATH) as {
  createChannel: () => SharedArrayBuffer;
  serveAsync: (wasi: { wasiImport: Record<string, (...args: unknown[]) => unknown> }, channel: SharedArrayBuffer) => void;
};

/** A thread that makes `calls` calls through the channel and posts how many were answered right. */
const CALLER = `
const { workerData, parentPort, threadId } = require('node:worker_threads');
const { sharedWasi } = require(workerData.path);
const local = { wasiImport: { fd_read: () => -1, fd_seek: () => -1, clock_time_get: () => 7 } };
const { wasiImport } = sharedWasi(local, workerData.channel);
let right = 0;
for (let i = 0; i < workerData.calls; i++) {
  // i32 and i64 arguments, as WebAssembly passes them.
  if (wasiImport.fd_read(i, threadId) === i + threadId) right++;
  if (wasiImport.fd_seek(threadId, BigInt(i) << 33n) === threadId) right++;
}
parentPort.postMessage({ right, local: wasiImport.clock_time_get() });
`;

/**
 * The server's WASI: fd_read answers the sum of its arguments, fd_seek its thread's id (its fd) if its
 * offset is a BigInt, exactly the one that thread sends next (iteration << 33: the high word counts).
 */
function server() {
  let calls = 0;
  const seeks = new Map<number, number>();
  const wasi = {
    wasiImport: {
      fd_read: (a: unknown, b: unknown) => (calls++, (a as number) + (b as number)),
      fd_seek: (fd: unknown, offset: unknown) => {
        calls++;
        const i = seeks.get(fd as number) ?? 0;
        seeks.set(fd as number, i + 1);
        return offset === BigInt(i) << 33n ? fd : -1;
      },
    },
  };
  return { wasi, calls: () => calls };
}

async function run(threads: number, calls: number) {
  const channel = createChannel();
  const s = server();
  serveAsync(s.wasi, channel);
  const results = await Promise.all(
    Array.from({ length: threads }, () => {
      const worker = new Worker(CALLER, { eval: true, workerData: { path: PATH, channel, calls } });
      return new Promise<{ right: number; local: number }>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      }).finally(() => void worker.terminate());
    }),
  );
  return { results, served: s.calls() };
}

test("every thread's calls are answered on the serving thread, each with its own arguments", async () => {
  const { results, served } = await run(4, 2000);
  for (const r of results) assert.deepEqual(r, { right: 4000, local: 7 }, 'right answers; local calls stay on the thread');
  assert.equal(served, 4 * 4000);
});

test('threads that share a slot (more threads than slots) take turns', async () => {
  const { results, served } = await run(40, 50);
  for (const r of results) assert.equal(r.right, 100);
  assert.equal(served, 40 * 100);
});

test('host-exec skips spawning when cancel arrives before exec', async () => {
  const hostExecPath = fileURLToPath(new URL('../../packages/next-turbopack-wasi/host-exec.cjs', import.meta.url));
  const { exec, cancel } = createRequire(import.meta.url)(hostExecPath) as {
    exec: (req: { id: number; program: string; args: string[]; env: Record<string, string> }) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
    cancel: (id: number) => void;
  };
  cancel(987654);
  const res = await exec({ id: 987654, program: process.execPath, args: ['-e', 'console.log("should-not-run")'], env: {} });
  assert.equal(res.code, null);
  assert.equal(res.stdout.length, 0);
});

test("host-exec stops a command whose output passes its limit, and fails it", { timeout: 20_000 }, async () => {
  const hostExec = createRequire(import.meta.url)(fileURLToPath(new URL('../../packages/next-turbopack-wasi/host-exec.cjs', import.meta.url))) as {
    exec: (req: { id: number; program: string; args: string[]; env: Record<string, string> }) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
    maxOutput: number;
  };
  const limit = hostExec.maxOutput;
  hostExec.maxOutput = 10_000;
  try {
    // Under the limit, on either stream: all of it, and the command's own exit code.
    const under = await hostExec.exec({ id: 987655, program: process.execPath, args: ['-e', 'process.stdout.write("o".repeat(9000)); process.stderr.write("e".repeat(9000))'], env: {} });
    assert.equal(under.code, 0);
    assert.equal(under.stdout.toString(), 'o'.repeat(9000));
    assert.equal(under.stderr.toString(), 'e'.repeat(9000));
    // Past it: the command, which would write forever (blocking on a full pipe), is stopped and fails with what it wrote up to the limit.
    for (const stream of ['stdout', 'stderr']) {
      const over = await hostExec.exec({ id: 987656, program: process.execPath, args: ['-e', `for (;;) require("node:fs").writeSync(${stream === 'stdout' ? 1 : 2}, "x".repeat(4096))`], env: {} });
      assert.notEqual(over.code, 0, stream);
      assert.ok((stream === 'stdout' ? over.stdout : over.stderr).length <= 10_000, stream);
      assert.match(over.stderr.toString(), new RegExp(`stopped, its ${stream} passed 10000 bytes`));
    }
    // One that writes past the limit and then exits 0 on its own still fails.
    const exited = await hostExec.exec({ id: 987657, program: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(20000))'], env: {} });
    assert.notEqual(exited.code, 0);
    assert.ok(exited.stdout.length <= 10_000);
  } finally {
    hostExec.maxOutput = limit;
  }
});

test("host-exec kills a command's process group when its output passes the limit after the command exited", { skip: process.platform === 'win32' && 'a process group is POSIX', timeout: 20_000 }, async () => {
  const hostExec = createRequire(import.meta.url)(fileURLToPath(new URL('../../packages/next-turbopack-wasi/host-exec.cjs', import.meta.url))) as {
    exec: (req: { id: number; program: string; args: string[]; env: Record<string, string> }) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
    maxOutput: number;
  };
  const limit = hostExec.maxOutput;
  hostExec.maxOutput = 10_000;
  const pidFile = join(tempDir('host-exec-'), 'writer.pid');
  // A writer that shares the command's stdout and outlives it. Its writes block on a full pipe
  // (writeSync), and it outlives the pipe's closing too (it catches EPIPE and keeps a timer): only a
  // kill of the group stops it.
  const writer = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => { try { for (;;) require("node:fs").writeSync(1, "x".repeat(4096)); } catch {} }, 200)`;
  const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0);
  const alive = (p: number) => {
    try {
      process.kill(p, 0);
    } catch {
      return false;
    }
    // A zombie, not yet reaped, counts as gone.
    try {
      return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${p}/stat`, 'utf8'));
    } catch {
      return true;
    }
  };
  try {
    // The command starts the writer, then exits 0 at once.
    const command = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: "inherit" }); process.exit(0)`;
    const result = await hostExec.exec({ id: 987658, program: process.execPath, args: ['-e', command], env: {} });
    assert.notEqual(result.code, 0);
    assert.ok(result.stdout.length <= 10_000);
    assert.match(result.stderr.toString(), /stopped, its stdout passed 10000 bytes/);
    assert.ok(pid() > 0);
    for (let i = 0; i < 50 && alive(pid()); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(pid()), false, `writer ${pid()} still runs`);
  } finally {
    hostExec.maxOutput = limit;
    if (pid() > 0 && alive(pid())) process.kill(pid(), 'SIGKILL');
  }
});

test("host-exec does not signal a command's process group once the group is empty, and still returns", { skip: process.platform === 'win32' && 'a process group is POSIX', timeout: 20_000 }, async () => {
  const hostExec = createRequire(import.meta.url)(fileURLToPath(new URL('../../packages/next-turbopack-wasi/host-exec.cjs', import.meta.url))) as {
    exec: (req: { id: number; program: string; args: string[]; env: Record<string, string> }) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
    maxOutput: number;
  };
  const limit = hostExec.maxOutput;
  hostExec.maxOutput = 10_000;
  const pidFile = join(tempDir('host-exec-'), 'writer.pid');
  // The writer leaves the command's process group (detached: a session of its own) but keeps its
  // stdout. Once the command exits, its group has no member: its id may name another group by now.
  const writer = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); setTimeout(() => { try { for (;;) require("node:fs").writeSync(1, "x".repeat(4096)); } catch {} }, 200)`;
  const command = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: "inherit", detached: true }).unref(); process.exit(0)`;
  const kill = process.kill;
  const groupSignals: Array<[number, string | number | undefined]> = [];
  process.kill = (target: number, signal?: string | number) => {
    if (target < 0 && signal !== 0) groupSignals.push([target, signal]);
    return kill.call(process, target, signal);
  };
  try {
    const result = await hostExec.exec({ id: 987659, program: process.execPath, args: ['-e', command], env: {} });
    // The pipes' closing ends the command: exec returns, failed.
    assert.notEqual(result.code, 0);
    assert.match(result.stderr.toString(), /stopped, its stdout passed 10000 bytes/);
    assert.deepEqual(groupSignals, []);
  } finally {
    process.kill = kill;
    hostExec.maxOutput = limit;
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Gone.
      }
    }
  }
});

test('loader-worker bridges workerCreated, recvTaskMessageInWorker, and sendTaskMessage across worker threads', async () => {
  const loaderWorkerPath = fileURLToPath(new URL('../../packages/next-turbopack-wasi/loader-worker.cjs', import.meta.url));
  const { CHANNEL_ENV, isLoaderWorker, serveLoaderWorkers } = createRequire(import.meta.url)(loaderWorkerPath) as {
    CHANNEL_ENV: string;
    isLoaderWorker: (env?: Record<string, string | undefined>, data?: unknown, main?: boolean) => boolean;
    serveLoaderWorkers: (
      bindings: {
        workerCreated: (workerId: number) => void;
        recvTaskMessageInWorker: (workerId: number) => Promise<{ taskId: number; data: Buffer }>;
        sendTaskMessage: (msg: { taskId: number; data: Buffer }) => void;
      },
      debug?: (...args: unknown[]) => void,
      env?: Record<string, string | undefined>,
    ) => { name: string; close: () => void } | null;
  };

  // Detection: only true in a non-main thread with workerData.bindingPath and the channel env var.
  assert.equal(isLoaderWorker({ [CHANNEL_ENV]: 'ch' }, { bindingPath: '/x' }, true), false);
  assert.equal(isLoaderWorker({ [CHANNEL_ENV]: 'ch' }, null, false), false);
  assert.equal(isLoaderWorker({ [CHANNEL_ENV]: 'ch' }, { cwd: '/app' }, false), false);
  assert.equal(isLoaderWorker({}, { bindingPath: '/x' }, false), false);
  assert.equal(isLoaderWorker({ [CHANNEL_ENV]: 'ch' }, { bindingPath: '/x' }, false), true);

  const created: number[] = [];
  const sent: Array<{ taskId: number; text: string; isBuffer: boolean }> = [];
  const recvCount = new Map<number, number>();
  const env: Record<string, string | undefined> = {};

  const host = serveLoaderWorkers(
    {
      workerCreated(workerId) {
        created.push(workerId);
      },
      async recvTaskMessageInWorker(workerId) {
        const count = (recvCount.get(workerId) ?? 0) + 1;
        recvCount.set(workerId, count);
        if (count === 1) return { taskId: workerId * 10, data: Buffer.from(`hello-${workerId}`) };
        throw new Error(`done-${workerId}`);
      },
      sendTaskMessage(msg) {
        sent.push({ taskId: msg.taskId, text: msg.data.toString('utf8'), isBuffer: Buffer.isBuffer(msg.data) });
      },
    },
    () => {},
    env,
  );
  assert.ok(host);
  assert.equal(env[CHANNEL_ENV], host.name);

  const WORKER_SCRIPT = `
    const { parentPort, threadId, workerData } = require('node:worker_threads');
    const lw = require(workerData.loaderWorkerPath);
    if (!lw.isLoaderWorker()) throw new Error('expected isLoaderWorker() === true');
    const binding = lw.connectLoaderWorker();
    (async () => {
      binding.workerCreated(threadId);
      const first = await binding.recvTaskMessageInWorker(threadId);
      const text = new TextDecoder().decode(first.data);
      binding.sendTaskMessage({ taskId: first.taskId, data: new TextEncoder().encode(text.toUpperCase()) });
      let errMsg = '';
      try {
        await binding.recvTaskMessageInWorker(threadId);
      } catch (e) {
        errMsg = e.message;
      }
      binding.close();
      parentPort.postMessage({ threadId, taskId: first.taskId, text, errMsg });
    })();
  `;

  try {
    // Two concurrent loader workers share one BroadcastChannel without crossing messages.
    const workers = [0, 1].map(
      () =>
        new Worker(WORKER_SCRIPT, {
          eval: true,
          env: { ...process.env, [CHANNEL_ENV]: host.name },
          workerData: { loaderWorkerPath, bindingPath: '/fake/index.cjs', cwd: '/app' },
        }),
    );
    const results = await Promise.all(
      workers.map((w) =>
        new Promise<{ threadId: number; taskId: number; text: string; errMsg: string }>((resolve, reject) => {
          w.once('message', resolve);
          w.once('error', reject);
        }).finally(() => void w.terminate()),
      ),
    );

    assert.equal(created.length, 2);
    for (const r of results) {
      assert.ok(created.includes(r.threadId));
      assert.equal(r.taskId, r.threadId * 10);
      assert.equal(r.text, `hello-${r.threadId}`);
      assert.equal(r.errMsg, `done-${r.threadId}`);
      const reply = sent.find((s) => s.taskId === r.taskId);
      assert.deepEqual(reply, { taskId: r.taskId, text: `HELLO-${r.threadId}`, isBuffer: true });
    }
  } finally {
    host.close();
  }
});

test('defaultParallelism caps TURBO_TASKS_AVAILABLE_PARALLELISM at 2', () => {
  const sharedPath = fileURLToPath(new URL('../../packages/next-turbopack-wasi/shared.cjs', import.meta.url));
  const { defaultParallelism } = createRequire(import.meta.url)(sharedPath) as {
    defaultParallelism: (cores?: number) => number;
  };
  assert.equal(defaultParallelism(0), 1);
  assert.equal(defaultParallelism(1), 1);
  assert.equal(defaultParallelism(2), 2);
  assert.equal(defaultParallelism(4), 2);
  assert.equal(defaultParallelism(8), 2);
  assert.equal(defaultParallelism(12), 2);
});

test('wakeful poll_oneoff and shared.cjs imports handle high-address negative i32 pointers', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tempDir } = await import('./temp-dir.ts');
  const req = createRequire(import.meta.url);
  const { wakeful } = req(PATH) as {
    wakeful: (wasi: { wasiImport: Record<string, (...args: number[]) => number>; initialize: (i: unknown) => void; start: (i: unknown) => void }) => {
      wasiImport: Record<string, (...args: number[]) => number>;
      initialize: (i: unknown) => void;
    };
  };
  const sharedPath = fileURLToPath(new URL('../../packages/next-turbopack-wasi/shared.cjs', import.meta.url));
  const { overwriteImports } = req(sharedPath) as {
    overwriteImports: (module: WebAssembly.Module, memory: { buffer: ArrayBuffer }) => (imp: Record<string, unknown>) => {
      env: {
        read_custom_section: (namePtr: number, nameLen: number, targetPtr: number, targetLen: number) => number;
        sandburg_set_executable: (pathPtr: number, pathLen: number) => number;
      };
    };
  };

  // >2 GiB ArrayBuffer (with 4 KiB headroom for long platform temp paths) so high addresses appear as negative signed i32.
  const buffer = new ArrayBuffer(0x80001000);
  const memory = { buffer };
  const view = new DataView(buffer);
  const base = 0x80000000;
  const highPtr = base | 0; // -2147483648 as signed i32

  // 1. wakeful poll_oneoff: count=0 writes 0 to negative i32 eventCount, and count=1 clamps MIO_TIMEOUT at negative i32 subscriptions.
  let forwarded = 0;
  const w = wakeful({
    wasiImport: { poll_oneoff: () => (++forwarded, 0) },
    initialize: () => {},
    start: () => {},
  });
  w.initialize({ exports: { memory } });
  const countPtr = (base + 64) | 0;
  view.setUint32(base + 64, 99, true);
  assert.equal(w.wasiImport.poll_oneoff(0, 0, 0, countPtr), 0);
  assert.equal(view.getUint32(base + 64, true), 0);

  // Clock subscription with MIO_TIMEOUT (0xffffffffffffffffn) and 10s relative timeout at negative i32 pointer.
  view.setBigUint64(base, 0xffffffffffffffffn, true);
  view.setUint8(base + 8, 0);
  view.setBigUint64(base + 24, 10_000_000_000n, true);
  view.setUint16(base + 40, 0, true);
  assert.equal(w.wasiImport.poll_oneoff(highPtr, 0, 1, countPtr), 0);
  assert.equal(forwarded, 1);
  assert.equal(view.getBigUint64(base + 24, true), 2_000_000n);

  // 2. shared.cjs: read_custom_section and sandburg_set_executable at negative i32 pointers.
  // Minimal valid Wasm module with a custom section named "sec" containing [1, 2, 3, 4].
  const wasmBytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x00, 0x08, 0x03, 0x73, 0x65, 0x63, 0x01, 0x02, 0x03, 0x04,
  ]);
  const mod = new WebAssembly.Module(wasmBytes);
  const { env } = overwriteImports(mod, memory)({ env: {}, napi: {}, emnapi: {} });
  const nameBytes = Buffer.from('sec');
  new Uint8Array(buffer, base + 128, nameBytes.length).set(nameBytes);
  const len = env.read_custom_section((base + 128) | 0, nameBytes.length, (base + 144) | 0, 16);
  assert.equal(len, 4);
  assert.deepEqual([...new Uint8Array(buffer, base + 144, 4)], [1, 2, 3, 4]);

  const tmpDir = tempDir('turbopack-exec-');
  const file = path.join(tmpDir, 'bin');
  fs.writeFileSync(file, 'x', { mode: 0o644 });
  const pathBytes = Buffer.from(file);
  new Uint8Array(buffer, base + 160, pathBytes.length).set(pathBytes);
  assert.equal(env.sandburg_set_executable((base + 160) | 0, pathBytes.length), 0);
  if (process.platform !== 'win32') assert.notEqual(fs.statSync(file).mode & 0o111, 0);
});

test('go-wasi parseBuild, globToRegExp, embedConfig, and capture cleanup on failure', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tempDir } = await import('./temp-dir.ts');
  const goPath = fileURLToPath(new URL('../../packages/go-wasi/go.cjs', import.meta.url));
  const { parseBuild, globToRegExp, embedConfig, run: runTool } = createRequire(import.meta.url)(goPath) as {
    parseBuild: (args: string[]) => { flags?: Map<string, string[]>; targets?: string[]; error?: string };
    globToRegExp: (pattern: string) => RegExp | null;
    embedConfig: (pkg: { Dir: string; EmbedPatterns?: string[]; EmbedFiles?: string[] }, replace: (f: string) => string) => { Patterns: Record<string, string[]>; Files: Record<string, string> };
    run: (name: string, args: string[], opts?: { capture?: 'stdout' | 'all' | null }) => { code: number; output: string };
  };

  // Bare -buildvcs does not consume the following target or fail at the end of argv.
  const bareWithTarget = parseBuild(['-buildvcs', '.']);
  assert.equal(bareWithTarget.error, undefined);
  assert.deepEqual(bareWithTarget.flags?.get('buildvcs'), ['true']);
  assert.deepEqual(bareWithTarget.targets, ['.']);
  const bareAtEnd = parseBuild(['-buildvcs']);
  assert.equal(bareAtEnd.error, undefined);
  assert.deepEqual(bareAtEnd.flags?.get('buildvcs'), ['true']);
  const explicitVcs = parseBuild(['-buildvcs=false', '-buildvcs=auto', './cmd']);
  assert.deepEqual(explicitVcs.flags?.get('buildvcs'), ['false', 'auto']);
  assert.deepEqual(explicitVcs.targets, ['./cmd']);

  // globToRegExp / embedConfig: escaped hyphens in character classes, unescaped ranges, and invalid patterns.
  const escClass = globToRegExp('assets/[a\\-z].txt');
  assert.ok(escClass);
  assert.equal(escClass.test('assets/-.txt'), true);
  assert.equal(escClass.test('assets/a.txt'), true);
  assert.equal(escClass.test('assets/b.txt'), false);
  const rangeClass = globToRegExp('assets/[a-z].txt');
  assert.ok(rangeClass);
  assert.equal(rangeClass.test('assets/b.txt'), true);
  assert.equal(rangeClass.test('assets/-.txt'), false);
  assert.equal(globToRegExp('assets/trailing\\'), null);
  assert.equal(globToRegExp('assets/[].txt'), null);
  assert.equal(globToRegExp('assets/[^].txt'), null);
  assert.equal(globToRegExp('assets/[z-a].txt'), null);
  const cfg = embedConfig(
    { Dir: '/proj', EmbedPatterns: ['assets/[a\\-z].txt', 'assets/[z-a].txt'], EmbedFiles: ['assets/-.txt', 'assets/b.txt'] },
    (f) => f,
  );
  assert.deepEqual(cfg.Patterns['assets/[a\\-z].txt'], ['assets/-.txt']);
  assert.deepEqual(cfg.Patterns['assets/[z-a].txt'], []);

  // run() cleans up its capture temp directory and fd when loading the missing wasm tool throws.
  const tmpRoot = path.dirname(tempDir('go-wasi-check-'));
  const before = new Set(fs.readdirSync(tmpRoot).filter((n) => n.startsWith('go-wasi-')));
  assert.throws(() => runTool('nonexistent-tool', [], { capture: 'stdout' }));
  const after = fs.readdirSync(tmpRoot).filter((n) => n.startsWith('go-wasi-') && !before.has(n));
  assert.deepEqual(after, []);
});
