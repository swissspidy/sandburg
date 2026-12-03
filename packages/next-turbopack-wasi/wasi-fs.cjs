'use strict';
/**
 * One file-descriptor table for every thread of the bindings. Each WebAssembly thread has a WASI
 * instance of its own, and so its own file descriptors, but Turbopack (Tokio's fs, turbo-persistence)
 * opens a file on one thread and reads or writes it on another. So the WASI calls that take or make a
 * file descriptor run on one WASI instance, in a thread of its own (wasi-fs-server.mjs), which every
 * thread calls synchronously over shared memory: the call's pointers are into the module's memory,
 * which that thread shares. The rest (the clock, the environment, random bytes, poll_oneoff, which
 * sleeps) stays on the calling thread. The server does nothing else, so it never waits on a thread
 * that waits on it.
 */

/** WASI preview1 calls that stay on the calling thread. */
const LOCAL = new Set(['args_get', 'args_sizes_get', 'environ_get', 'environ_sizes_get', 'clock_res_get', 'clock_time_get', 'random_get', 'sched_yield', 'proc_exit', 'proc_raise', 'poll_oneoff']);

/** The calls the server runs, by index. */
const REMOTE = ['fd_advise', 'fd_allocate', 'fd_close', 'fd_datasync', 'fd_fdstat_get', 'fd_fdstat_set_flags', 'fd_fdstat_set_rights', 'fd_filestat_get', 'fd_filestat_set_size', 'fd_filestat_set_times', 'fd_pread', 'fd_prestat_get', 'fd_prestat_dir_name', 'fd_pwrite', 'fd_read', 'fd_readdir', 'fd_renumber', 'fd_seek', 'fd_sync', 'fd_tell', 'fd_write', 'path_create_directory', 'path_filestat_get', 'path_filestat_set_times', 'path_link', 'path_open', 'path_readlink', 'path_remove_directory', 'path_rename', 'path_symlink', 'path_unlink_file', 'sock_accept', 'sock_recv', 'sock_send', 'sock_shutdown'];

// The channel: Int32 slots, then the arguments as Int64 (a call's i32 and i64 arguments; MASK marks
// the i64s, which WebAssembly passes as BigInt).
const LOCK = 0; // 0 free, 1 a thread is calling
const STATE = 1; // 0 idle, 1 a call is waiting, 2 its result is in RESULT
const FN = 2;
const RESULT = 3;
const COUNT = 4;
const MASK = 5;
const ARGS_AT = 8 * 4;
const MAX_ARGS = 10;

exports.createChannel = () => new SharedArrayBuffer(ARGS_AT + MAX_ARGS * 8);

/**
 * A WASI object for emnapi's instantiation whose descriptor calls run on the server: `local` is this
 * thread's own WASI, for the calls that stay here.
 */
exports.sharedWasi = (local, channel) => {
  const ctl = new Int32Array(channel, 0, ARGS_AT / 4);
  const args = new BigInt64Array(channel, ARGS_AT, MAX_ARGS);
  const call = (fn, values) => {
    while (Atomics.compareExchange(ctl, LOCK, 0, 1) !== 0) Atomics.wait(ctl, LOCK, 1);
    try {
      let mask = 0;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (typeof v === 'bigint') mask |= 1 << i;
        args[i] = BigInt(v);
      }
      ctl[FN] = fn;
      ctl[COUNT] = values.length;
      ctl[MASK] = mask;
      Atomics.store(ctl, STATE, 1);
      Atomics.notify(ctl, STATE);
      while (Atomics.load(ctl, STATE) !== 2) Atomics.wait(ctl, STATE, 1);
      const result = ctl[RESULT];
      Atomics.store(ctl, STATE, 0);
      Atomics.notify(ctl, STATE);
      return result;
    } finally {
      Atomics.store(ctl, LOCK, 0);
      Atomics.notify(ctl, LOCK, 1);
    }
  };
  const wasiImport = {};
  for (const [name, fn] of Object.entries(local.wasiImport)) {
    const index = REMOTE.indexOf(name);
    wasiImport[name] = LOCAL.has(name) || index < 0 ? fn : (...values) => call(index, values);
  }
  return {
    wasiImport,
    getImportObject: () => ({ wasi_snapshot_preview1: wasiImport }),
    // The local WASI reads the memory for the calls it keeps (environ_get writes into it).
    initialize: (instance) => local.initialize(instance),
    start: (instance) => local.start(instance),
  };
};

/** Serves the calls of every thread on `wasi` (initialized with the module's memory), forever. */
exports.serve = (wasi, channel) => {
  const ctl = new Int32Array(channel, 0, ARGS_AT / 4);
  const args = new BigInt64Array(channel, ARGS_AT, MAX_ARGS);
  const fns = REMOTE.map((name) => wasi.wasiImport[name]);
  for (;;) {
    let state;
    while ((state = Atomics.load(ctl, STATE)) !== 1) Atomics.wait(ctl, STATE, state);
    const count = ctl[COUNT];
    const mask = ctl[MASK];
    const values = [];
    for (let i = 0; i < count; i++) values.push(mask & (1 << i) ? args[i] : Number(args[i]));
    let result;
    try {
      result = fns[ctl[FN]](...values);
    } catch {
      result = 29; // EIO
    }
    ctl[RESULT] = typeof result === 'number' ? result : 0;
    Atomics.store(ctl, STATE, 2);
    Atomics.notify(ctl, STATE);
  }
};
