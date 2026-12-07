'use strict';
/**
 * One file-descriptor table for every thread of the bindings. Each WebAssembly thread has a WASI
 * instance of its own, and so its own file descriptors, but Turbopack (Tokio's fs, turbo-persistence)
 * opens a file on one thread and reads or writes it on another (the main thread opens the persistent
 * cache). So the WASI calls that take or make a file descriptor run on one WASI instance, which every
 * other thread calls synchronously over shared memory: the call's pointers are into the module's
 * memory, which every thread shares. The rest (the clock, the environment, random bytes, poll_oneoff,
 * which sleeps) stays on the calling thread.
 *
 * Where that instance is:
 * - in a thread of its own (wasi-fs-server.mjs, `serve`), the default: it does nothing else, so it
 *   never waits on a thread that waits on it, and the main thread calls it too;
 * - on the main thread (`serveAsync`, NEXT_TURBOPACK_WASI_FS=main), for runtimes where a thread's file
 *   system is its main thread's (Sandburg's: a thread's file system calls are answered by its parent's
 *   event loop), which could not answer the server while it waited on it. The main thread makes its
 *   own calls directly and answers the other threads' from its event loop.
 */

/** WASI preview1 calls that stay on the calling thread. */
const LOCAL = new Set(['args_get', 'args_sizes_get', 'environ_get', 'environ_sizes_get', 'clock_res_get', 'clock_time_get', 'random_get', 'sched_yield', 'proc_exit', 'proc_raise', 'poll_oneoff']);

/** The calls the server runs, by index. */
const REMOTE = ['fd_advise', 'fd_allocate', 'fd_close', 'fd_datasync', 'fd_fdstat_get', 'fd_fdstat_set_flags', 'fd_fdstat_set_rights', 'fd_filestat_get', 'fd_filestat_set_size', 'fd_filestat_set_times', 'fd_pread', 'fd_prestat_get', 'fd_prestat_dir_name', 'fd_pwrite', 'fd_read', 'fd_readdir', 'fd_renumber', 'fd_seek', 'fd_sync', 'fd_tell', 'fd_write', 'path_create_directory', 'path_filestat_get', 'path_filestat_set_times', 'path_link', 'path_open', 'path_readlink', 'path_remove_directory', 'path_rename', 'path_symlink', 'path_unlink_file', 'sock_accept', 'sock_recv', 'sock_send', 'sock_shutdown'];

// The channel: a doorbell, then SLOTS slots, each a call's Int32 fields and then its arguments as
// Int64 (a call's i32 and i64 arguments; MASK marks the i64s, which WebAssembly passes as BigInt). A
// thread calls in a slot of its own (by thread id; a lock settles the rare thread that shares one), so
// threads do not queue behind one another's calls: the server answers every waiting slot in one pass,
// and rings of the doorbell, which a caller increments after posting its call, wake it.
const DOORBELL = 0;
const HEADER = 8;
const SLOTS = 32;
const LOCK = 0; // 0 free, 1 a thread is calling
const STATE = 1; // 0 idle, 1 a call is waiting, 2 its result is in RESULT
const FN = 2;
const RESULT = 3;
const COUNT = 4;
const MASK = 5;
const ARGS_AT = 8 * 4;
const MAX_ARGS = 10;
const SLOT = ARGS_AT + MAX_ARGS * 8;

/** How long a caller looks for its answer before it waits for it. */
const ANSWER_SPIN_MS = 0.05;

exports.createChannel = () => new SharedArrayBuffer(HEADER + SLOTS * SLOT);

/** The channel's doorbell and slots, as views. */
function views(channel) {
  const slots = [];
  for (let i = 0; i < SLOTS; i++) {
    const at = HEADER + i * SLOT;
    slots.push({ ctl: new Int32Array(channel, at, ARGS_AT / 4), args: new BigInt64Array(channel, at + ARGS_AT, MAX_ARGS) });
  }
  return { bell: new Int32Array(channel, 0, 1), slots };
}

/**
 * A WASI object for emnapi's instantiation whose descriptor calls run on the server: `local` is this
 * thread's own WASI, for the calls that stay here.
 */
exports.sharedWasi = (local, channel) => {
  const { bell, slots } = views(channel);
  const { ctl, args } = slots[(require('node:worker_threads').threadId | 0) % SLOTS];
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
      Atomics.add(bell, DOORBELL, 1);
      Atomics.notify(bell, DOORBELL);
      // Most calls are answered within tens of microseconds: waking from a wait costs about as much.
      const spinUntil = performance.now() + ANSWER_SPIN_MS;
      while (Atomics.load(ctl, STATE) !== 2 && performance.now() < spinUntil);
      while (Atomics.load(ctl, STATE) !== 2) Atomics.wait(ctl, STATE, 1);
      const result = ctl[RESULT];
      Atomics.store(ctl, STATE, 0);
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

/** The longest the I/O driver sleeps (see `wakeful`). */
const DRIVER_SLEEP_MS = 2;
/** The userdata of mio's timeout subscription (Token::MAX in its WASI selector). */
const MIO_TIMEOUT = 0xffffffffffffffffn;

/**
 * A WASI object whose poll_oneoff never sleeps for long in Tokio's I/O driver. On WASI, mio has no
 * waker: a worker parked in the driver (poll_oneoff, until the next timer) cannot be woken when a
 * task is scheduled for it, and the task waits for that timer. The persistent cache sets one minutes
 * away, and requests were never answered. So mio's timeout is at most DRIVER_SLEEP_MS: a parked
 * driver looks for work that often. With no timer at all, mio polls with no subscriptions, which
 * WASI refuses (EINVAL) and the driver tried again at once, spinning a core: that sleeps
 * DRIVER_SLEEP_MS too, with no events. Other sleeps (std::thread::sleep) are left as they are.
 */
exports.wakeful = (wasi) => {
  let memory;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const poll = wasi.wasiImport.poll_oneoff;
  const wasiImport = {
    ...wasi.wasiImport,
    poll_oneoff(subscriptions, events, count, eventCount) {
      const subs = subscriptions >>> 0;
      const n = count >>> 0;
      const outCount = eventCount >>> 0;
      const view = new DataView(memory.buffer);
      if (n === 0) {
        Atomics.wait(sleeper, 0, 0, DRIVER_SLEEP_MS);
        view.setUint32(outCount, 0, true);
        return 0;
      }
      for (let i = 0; i < n; i++) {
        // A subscription: userdata (u64), tag (u8; 0 a clock), then the clock: id (u32) at 16,
        // timeout (u64) at 24, precision (u64) at 32, flags (u16; 1 an absolute time) at 40.
        const at = subs + 48 * i;
        const clock = view.getUint8(at + 8) === 0 && (view.getUint16(at + 40, true) & 1) === 0;
        if (clock && view.getBigUint64(at, true) === MIO_TIMEOUT && view.getBigUint64(at + 24, true) > BigInt(DRIVER_SLEEP_MS * 1e6)) {
          view.setBigUint64(at + 24, BigInt(DRIVER_SLEEP_MS * 1e6), true);
        }
      }
      return poll(subscriptions, events, count, eventCount);
    },
  };
  return {
    wasiImport,
    getImportObject: () => ({ wasi_snapshot_preview1: wasiImport }),
    initialize: (instance) => {
      memory = instance.exports.memory;
      return wasi.initialize(instance);
    },
    start: (instance) => {
      memory = instance.exports.memory;
      return wasi.start(instance);
    },
  };
};

/** Runs the call waiting in a slot on `wasi` and wakes its thread. */
function answer(wasi, { ctl, args }) {
  const count = ctl[COUNT];
  const mask = ctl[MASK];
  const values = [];
  for (let i = 0; i < count; i++) values.push(mask & (1 << i) ? args[i] : Number(args[i]));
  let result;
  try {
    result = wasi.wasiImport[REMOTE[ctl[FN]]](...values);
  } catch {
    result = 29; // EIO
  }
  ctl[RESULT] = typeof result === 'number' ? result : 0;
  Atomics.store(ctl, STATE, 2);
  Atomics.notify(ctl, STATE);
}

/**
 * Answers the calls waiting in the channel, from slot `from` on, stopping after a call once
 * performance.now() passes `until`; whether it answered one.
 */
function answerAll(wasi, slots, from = 0, until = Infinity) {
  let answered = false;
  for (let n = 0; n < SLOTS; n++) {
    const slot = slots[(from + n) % SLOTS];
    if (Atomics.load(slot.ctl, STATE) !== 1) continue;
    answer(wasi, slot);
    answered = true;
    if (performance.now() > until) break;
  }
  return answered;
}

/** Serves the calls of every thread on `wasi` (initialized with the module's memory), forever, blocking. */
exports.serve = (wasi, channel) => {
  const { bell, slots } = views(channel);
  for (;;) {
    const rung = Atomics.load(bell, DOORBELL);
    if (!answerAll(wasi, slots)) Atomics.wait(bell, DOORBELL, rung);
  }
};

/**
 * How long the main thread looks for the next call before it waits for one on its event loop (see
 * serveAsync), and the longest it answers calls without letting its event loop run.
 */
const LINGER_MS = 0.5;
const SLICE_MS = 8;

/**
 * Serves the other threads' calls on `wasi` from this thread's event loop (Atomics.waitAsync), which
 * keeps nothing alive. `wasi` is initialized by the time the first call is answered: that is after
 * this thread's current task, which instantiates the module. A wait on the event loop costs a task
 * each time, and a thread's calls come in runs (a file's open, stat, reads and close), each made as
 * the last is answered: so it looks for the next call for LINGER_MS before it waits, and yields to
 * the rest of the event loop every SLICE_MS while calls keep coming.
 */
exports.serveAsync = (wasi, channel) => {
  const { bell, slots } = views(channel);
  const yieldTask = typeof setImmediate === 'function' ? setImmediate : (fn) => setTimeout(() => fn(), 0);
  let from = 0;
  const next = () => {
    const start = performance.now();
    let idleSince = -1;
    for (;;) {
      const rung = Atomics.load(bell, DOORBELL);
      // From the next slot each pass, so that a pass cut short leaves no slot behind for long.
      from = (from + 1) % SLOTS;
      if (answerAll(wasi, slots, from, start + SLICE_MS)) {
        idleSince = -1;
        if (performance.now() - start > SLICE_MS) return void yieldTask(next);
        continue;
      }
      const now = performance.now();
      if (idleSince < 0) idleSince = now;
      if (now - idleSince < LINGER_MS && now - start < SLICE_MS) continue;
      const wait = Atomics.waitAsync(bell, DOORBELL, rung);
      if (wait.async) return void wait.value.then(next);
    }
  };
  next();
};
