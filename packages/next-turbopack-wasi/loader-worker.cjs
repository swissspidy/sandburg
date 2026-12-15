'use strict';
/**
 * Bridges Turbopack's webpack loader worker threads back to the host thread's WebAssembly instance.
 *
 * On native bindings, each loader worker (`worker_threads.Worker` spawned by Next.js's
 * `loaderWorkerPool`) calls `require(workerData.bindingPath)` and shares the `.node` addon's
 * process-global state. In WebAssembly, re-running `index.cjs` in a worker would compile and
 * instantiate a second, isolated module whose `workerCreated` / `recvTaskMessageInWorker` /
 * `sendTaskMessage` calls never reach the host instance, stalling compilation.
 *
 * Instead, the host instance opens an unref'd BroadcastChannel (named in an env var inherited by
 * child worker threads) and serves those three functions for every loader worker. When `index.cjs`
 * is required inside a loader worker, it returns a lightweight proxy over that channel without
 * loading the WebAssembly module again.
 */
const crypto = require('node:crypto');
const { BroadcastChannel, isMainThread, threadId, workerData } = require('node:worker_threads');

const CHANNEL_ENV = 'NEXT_TURBOPACK_WASI_LOADER_CHANNEL';
exports.CHANNEL_ENV = CHANNEL_ENV;

/**
 * Whether this module is being loaded inside a Next.js Turbopack loader worker thread spawned by
 * an active host instance in the same process.
 */
exports.isLoaderWorker = (env = process.env, data = workerData, main = isMainThread) =>
  !main &&
  data != null &&
  typeof data === 'object' &&
  typeof data.bindingPath === 'string' &&
  typeof env[CHANNEL_ENV] === 'string' &&
  env[CHANNEL_ENV].length > 0;

/**
 * Returns a bindings proxy for a loader worker thread that forwards `workerCreated`,
 * `recvTaskMessageInWorker` and `sendTaskMessage` to the host instance over BroadcastChannel.
 */
exports.connectLoaderWorker = (channelName = process.env[CHANNEL_ENV]) => {
  const channel = new BroadcastChannel(channelName);
  let seq = 0;
  /** @type {Map<string, { resolve: (value: unknown) => void, reject: (error: Error) => void }>} */
  const pending = new Map();

  channel.onmessage = ({ data }) => {
    if (!data || data.to !== 'worker' || typeof data.id !== 'string') return;
    const req = pending.get(data.id);
    if (!req) return;
    pending.delete(data.id);
    if (data.ok) req.resolve(data.message);
    else req.reject(new Error(String(data.error ?? 'loader worker request failed')));
  };

  return {
    workerCreated(workerId) {
      channel.postMessage({ to: 'host', op: 'workerCreated', workerId });
    },
    recvTaskMessageInWorker(workerId) {
      const id = `${threadId}:${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        channel.postMessage({ to: 'host', op: 'recv', id, workerId });
      });
    },
    sendTaskMessage(message) {
      channel.postMessage({ to: 'host', op: 'send', message });
    },
    close() {
      channel.close();
    },
  };
};

/**
 * Starts serving loader-worker calls on the host's `bindings` object over a unique, unref'd
 * BroadcastChannel and records its name in `env[CHANNEL_ENV]` for child workers to inherit.
 */
exports.serveLoaderWorkers = (bindings, debug = () => {}, env = process.env) => {
  if (
    typeof bindings?.workerCreated !== 'function' ||
    typeof bindings?.recvTaskMessageInWorker !== 'function' ||
    typeof bindings?.sendTaskMessage !== 'function'
  ) {
    return null;
  }
  const name = `next-turbopack-wasi-loader-${crypto.randomUUID()}`;
  env[CHANNEL_ENV] = name;
  const channel = new BroadcastChannel(name);
  channel.unref?.();
  let closed = false;

  const reply = (payload) => {
    if (closed) return;
    try {
      channel.postMessage(payload);
    } catch {
      // Channel was closed while a pending recvTaskMessageInWorker settled.
    }
  };

  channel.onmessage = ({ data }) => {
    if (!data || data.to !== 'host') return;
    if (data.op === 'workerCreated' && typeof data.workerId === 'number') {
      try {
        bindings.workerCreated(data.workerId);
      } catch (err) {
        debug('loader workerCreated error:', err?.message ?? err);
      }
    } else if (data.op === 'recv' && typeof data.workerId === 'number' && typeof data.id === 'string') {
      const { id, workerId } = data;
      Promise.resolve()
        .then(() => bindings.recvTaskMessageInWorker(workerId))
        .then(
          (message) => reply({ to: 'worker', id, ok: true, message: { taskId: message.taskId, data: message.data } }),
          (err) => reply({ to: 'worker', id, ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
    } else if (data.op === 'send' && data.message && typeof data.message.taskId === 'number' && ArrayBuffer.isView(data.message.data)) {
      try {
        const raw = data.message.data;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        bindings.sendTaskMessage({ taskId: data.message.taskId, data: buf });
      } catch (err) {
        debug('loader sendTaskMessage error:', err?.message ?? err);
      }
    }
  };

  return {
    name,
    channel,
    close() {
      closed = true;
      channel.close();
    },
  };
};
