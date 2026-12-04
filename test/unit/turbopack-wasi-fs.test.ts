import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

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
