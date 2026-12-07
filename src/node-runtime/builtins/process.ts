/**
 * node:process and node:timers for the runtime. Reports Node.js 24 on
 * linux/x64; stdout and stderr go to the host page. Timers return Node-style
 * Timeout objects (ref/unref/refresh) and carry async context.
 */
import { EventEmitter } from 'events';
import { Readable, Writable } from 'readable-stream';
import { bindContext } from '../async-context.ts';

import { NODE_VERSION } from '../version.ts';
import { norm } from '../vfs.ts';
import { cloningEnv, envTargets } from '../env-clone.ts';


/** The process's working directory (createProcess sets it), for socketPaths. */
let processCwd = () => '/';
/**
 * The local sockets servers listen on (net and http), by server: each one's absolute path, resolved
 * against the working directory when it began to listen, as the kernel binds it. fs's chmod and
 * utimes find a socket there; the registries keep the path as given, which connections look up.
 */
export const socketPaths = new Map<object, string>();
/** Active listeners (net and http) by port or socket path for cross-protocol EADDRINUSE checks. */
export const boundListeners = new Map<number | string, object>();
/** Notes a server's socket path (not an abstract \0name, which is no file). */
export function bindSocketPath(server: object, path: string): void {
  if (!path.startsWith('\0')) socketPaths.set(server, norm(path.startsWith('/') ? path : `${processCwd()}/${path}`));
}

export class ExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.name = 'ExitError';
    this.code = code;
  }
}

/** Linux's signals (Node's os.constants.signals on Linux, the platform the runtime reports: no SIGBREAK, Windows' Ctrl-Break). */
export const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGSTKFLT: 16, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29, SIGPOLL: 29, SIGPWR: 30, SIGSYS: 31 };

/**
 * Signals that leave a Node process running: ignored (Node ignores SIGPIPE), stopping (nothing ends
 * it here either), or SIGUSR1 (Node starts its inspector; the runtime has none).
 */
const NOT_ENDING = new Set(['SIGCHLD', 'SIGCONT', 'SIGURG', 'SIGWINCH', 'SIGSTOP', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGPIPE', 'SIGUSR1']);

/** The process's own 'warning' listener, which prints warnings (removed for --no-warnings: see worker.ts). */
export const WARNING_PRINTER = Symbol('sandburg.warningPrinter');

/** Where a function keeps its promise form (util.promisify.custom), as Node's: util.promisify returns it. */
export const PROMISIFY_CUSTOM = Symbol.for('nodejs.util.promisify.custom');

/** How Node's ERR_INVALID_ARG_TYPE describes the value it received. */
export function received(v: unknown): string {
  if (v == null) return String(v);
  if (typeof v === 'object') return `an instance of ${v.constructor?.name ?? 'Object'}`;
  if (typeof v === 'function') return `function ${v.name}`;
  return `type ${typeof v} (${typeof v === 'string' ? `'${v}'` : String(v)})`;
}

/** Where a process keeps its process.setUncaughtExceptionCaptureCallback() function (see uncaught.ts). */
export const CAPTURE_CALLBACK = Symbol('sandburg.uncaughtExceptionCapture');

// --- timers ---------------------------------------------------------------------

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
/** Reports an error as uncaught (the worker's 'error' event), as one thrown from a task would be. */
const reportUncaught = globalThis.reportError?.bind(globalThis) ?? ((e: unknown) => queueMicrotask(() => { throw e; }));

/**
 * The time a timer is set at, in whole ms as Node's timers take it: timers set together come due
 * together (unless a millisecond boundary falls between them, as in Node). Not cached: one set after a
 * long synchronous block counts from its end, as in Node.
 */
function timerNow(): number {
  return Math.floor(performance.now());
}
/**
 * Timers' handles (their numbers) count from 2^30: never a browser timer's id (those count from 1), so
 * that a browser timer's id given to the program's clearTimeout() cannot cancel a program's timer.
 */
let timerSeq = 2 ** 30;
class Timeout {
  /** The browser's timer for its next firing (an interval's too: it is set again after each run). */
  private id: ReturnType<typeof nativeSetTimeout> | null = null;
  /** Set and not cleared, nor fired (a timeout). */
  private scheduled = false;
  /** Its handle (byId, its number), the same across an interval's runs; and the order it was set in. */
  readonly seq = ++timerSeq;
  private refed = true;
  private fn: () => void;
  private ms: number;
  private repeat: boolean;
  constructor(fn: () => void, ms: number, repeat: boolean) {
    this.fn = fn;
    this.ms = ms;
    this.repeat = repeat;
    this.start();
  }
  /** Scheduled, and pending (in byId) until it fires or is cleared; a refresh() after it fired schedules it again. */
  private start() {
    this.scheduled = true;
    this.arm();
    byId.set(this.seq, this);
  }
  private arm() {
    this.due = timerNow() + this.ms;
    this.wait(this.ms);
  }
  /**
   * Its browser timer, `ms` from now. Fired before its time by performance.now() (a browser may fire it
   * a little early by that clock), it is set again for the rest: it runs neither early nor never.
   */
  private wait(ms: number) {
    this.id = nativeSetTimeout(() => {
      this.id = null;
      const rest = this.due - performance.now();
      if (rest > 0 && Math.floor(performance.now()) < this.due) return this.wait(Math.max(1, Math.ceil(rest)));
      this.fn();
    }, ms);
  }
  /** An interval that ran: its next run, its time from now (as Node's). */
  rearm() {
    if (!this.repeat || !this.scheduled) return;
    this.cancelNative();
    this.arm();
  }
  /** When it fires next (see takeDueTimers). */
  due = 0;
  /** Its callback, for the loop to run it as it comes due (see takeDueTimers). */
  run: () => void = () => {};
  /** A timer the loop runs itself: the browser's timer for it no longer fires. */
  cancelNative() {
    if (this.id !== null) nativeClearTimeout(this.id);
    this.id = null;
  }
  /** Scheduled and not cleared (a timeout: not fired). */
  get pending() {
    return this.scheduled;
  }
  /** Its browser timer is set (it has not fired yet: the loop has not run it either). */
  get armed() {
    return this.id !== null;
  }
  /** A timeout fired: no longer due (refresh() schedules it again). */
  fired() {
    this.scheduled = false;
    byId.delete(this.seq);
  }
  clear() {
    if (!this.scheduled) return;
    this.scheduled = false;
    byId.delete(this.seq);
    this.cancelNative();
    // Nor does it wait for a turn's end any more (refresh() sets it again: due later).
    const waiting = dueTimers.indexOf(this);
    if (waiting >= 0) dueTimers.splice(waiting, 1);
  }
  ref() {
    this.refed = true;
    return this;
  }
  unref() {
    this.refed = false;
    return this;
  }
  hasRef() { return this.refed; }
  /** Whether it keeps the process alive (see activeHandles). */
  get alive() {
    return this.refed && this.scheduled;
  }
  /** Cleared by the program (clearTimeout, close()): refresh() does not bring it back, as in Node. */
  private destroyed = false;
  destroy() {
    this.destroyed = true;
    this.clear();
  }
  refresh() {
    if (this.destroyed) return this;
    this.clear();
    this.start();
    return this;
  }
  close() {
    this.destroy();
    return this;
  }
  [Symbol.toPrimitive]() {
    return this.seq;
  }
  [Symbol.dispose]() {
    this.clear();
  }
}

/**
 * The phase of libuv's loop the program's code runs in, as far as it decides what a connection's other
 * end sees when (see onPeerPhase): a timer's callback (and what it queued), an immediate, a close
 * callback, else I/O ('poll': messages, fetches).
 */
type Phase = 'timers' | 'poll' | 'check' | 'close';
let phase: Phase = 'poll';
const toPoll = () => void (phase = 'poll');

const byId = new Map<number, Timeout>();
/** The longest delay a timer takes, as Node's (a 32-bit signed integer of ms). */
const TIMEOUT_MAX = 2 ** 31 - 1;
/** Emits a warning on the process (see createProcess). */
let timerWarning: ((message: string, type: string) => void) | null = null;
/** A negative delay and one that is not a number warn once a process, as in Node. */
const warned = { negative: false, nan: false };
/**
 * A timer's delay, as Node's: one that is not a number of ms from 1 to TIMEOUT_MAX is 1 ms, with a
 * warning: past TIMEOUT_MAX (Infinity too) a TimeoutOverflowWarning each time (not a timer that never
 * fires), a negative one or NaN once. No delay (undefined) is 1 ms without one.
 */
function timerDelay(ms: unknown): number {
  const after = ms === undefined ? 1 : Number(ms);
  if (after >= 1 && after <= TIMEOUT_MAX) return Math.trunc(after);
  const tail = '\nTimeout duration was set to 1.';
  if (after > TIMEOUT_MAX) timerWarning?.(`${after} does not fit into a 32-bit signed integer.${tail}`, 'TimeoutOverflowWarning');
  else if (after < 0 && !warned.negative) {
    warned.negative = true;
    timerWarning?.(`${after} is a negative number.${tail}`, 'TimeoutNegativeWarning');
  } else if (Number.isNaN(after) && !warned.nan) {
    warned.nan = true;
    timerWarning?.(`${after} is not a number.${tail}`, 'TimeoutNaNWarning');
  }
  return 1;
}
/** The process exited: nothing it scheduled runs any more (see stopTimers). */
let stopped = false;
function make(repeat: boolean) {
  return (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function');
    const bound = bindContext(fn as never) as (...a: unknown[]) => void;
    const fire = () => {
      // Cleared while it waited for a turn to end (see dueTimers).
      if (!t.pending) return;
      if (!repeat) t.fired();
      if (stopped) return t.clear();
      phase = 'timers';
      try {
        bound(...args);
      } finally {
        // An interval's next run, unless it cleared itself; what it queued (process.nextTick,
        // promises) still runs in it.
        if (repeat) t.rearm();
        queueMicrotask(toPoll);
      }
    };
    // While a turn is posted or going, it waits for the turn's end (see takeDueTimers); else it starts a
    // timers phase of its own, with the others due by then.
    const t: Timeout = new Timeout(() => (turnPosted || turnRunning ? void dueTimers.push(t) : void runTimers(t)), timerDelay(ms), repeat);
    t.run = fire;
    return t;
  };
}
function clear(t: unknown) {
  if (t instanceof Timeout) t.destroy();
  // Its number (an unknown one, as in Node, nothing).
  else if (typeof t === 'number') byId.get(t)?.destroy();
}

/**
 * Whether anything scheduled keeps the process alive: ref'd timers, immediates, and async work
 * others report (in-flight fetches, see `pendingWork`). Used to end child processes whose event loop
 * has drained, as Node does.
 */
export const pendingWork = { count: 0 };
export function timersActive(): boolean {
  if (turnPosted || turnRunning || immediateQueue.length || closeQueue.length || ioQueue.length || nextIoQueue.length || dueTimers.length || pendingWork.count > 0) return true;
  for (const t of byId.values()) if (t.alive) return true;
  return false;
}

/**
 * The process exited (process.exit): its timers and immediates, and any it sets after, do not run.
 * A known limit: a shell this runtime runs in-process (child_process with shell: true, see shell.ts)
 * uses these timers too, and stops with it, where in Node it is a process of its own that goes on.
 */
export function stopTimers(): void {
  stopped = true;
  for (const t of [...byId.values()]) t.clear();
  immediateQueue.length = 0;
  closeQueue.length = 0;
  ioQueue.length = 0;
  nextIoQueue.length = 0;
  dueTimers.length = 0;
}

class Immediate {
  cancelled = false;
  ref() { return this; }
  unref() { return this; }
  hasRef() { return true; }
}
const immediateChannel = new MessageChannel();
const immediateQueue: (() => void)[] = [];
/** What runs as Node's close callbacks do (see onClosePhase): after the immediates of the same turn. */
const closeQueue: (() => void)[] = [];
/** What runs as I/O callbacks do (see onIoPhase): on the next turn, before its immediates. */
const ioQueue: (() => void)[] = [];
/** I/O for the loop's next iteration, after this one's close callbacks (see onPeerPhase), in the order it came. */
const nextIoQueue: (() => void)[] = [];
/**
 * A turn of the loop: its I/O callbacks, then its immediates, then its close callbacks (each step's as
 * they were when it began: those queued since wait for the next iteration), then the timers that came
 * due meanwhile. Each callback is a task of its own: what it queued with process.nextTick or promises
 * runs, all of it, before the next (a browser drains its microtasks only between tasks). A timer that
 * comes due while a turn is posted waits for the turn's end, as Node's wait for the next timers phase.
 */
type Step = 'io' | 'check' | 'close';
const STEPS: Step[] = ['io', 'check', 'close'];
const queues: Record<Step, (() => void)[]> = { io: ioQueue, check: immediateQueue, close: closeQueue };
/** A turn is wanted (posted, going, or asked for while one goes): timers wait for it, and it keeps the process alive (see timersActive). */
let turnPosted = false;
/** A turn is going (its steps or its timers phase): one at a time, so a timer of it runs once. */
let turnRunning = false;
/** The message that starts the next turn is posted. */
let turnMessage = false;
/** Timers that came due while a turn was posted: they run as it ends. */
const dueTimers: Timeout[] = [];
const yieldChannel = new MessageChannel();
const yielded: (() => void)[] = [];
yieldChannel.port1.onmessage = () => yielded.shift()?.();
/** Ends this task: what the callback before queued (microtasks) runs, and the browser's other tasks. */
const nextTask = () =>
  new Promise<void>((resume) => {
    yielded.push(resume);
    yieldChannel.port2.postMessage(0);
  });
function postTurn() {
  turnPosted = true;
  // One going posts the next as it ends.
  if (turnRunning || turnMessage) return;
  turnMessage = true;
  immediateChannel.port2.postMessage(0);
}
immediateChannel.port1.onmessage = () => {
  turnMessage = false;
  void runTurn();
};
// (Under Node, as in the unit tests, its ports do not keep the process alive; a browser's have no unref.)
for (const port of [immediateChannel.port1, yieldChannel.port1] as (MessagePort & { unref?: () => void })[]) port.unref?.();
/** Runs a callback of the turn: as in Node, what it throws is uncaught (process 'uncaughtException'), and the rest still run. */
function runOne(fn: () => void) {
  try {
    fn();
  } catch (e) {
    // process.exit() reports too, and ends it there (nothing runs once it stopped).
    reportUncaught(e);
  }
}
/**
 * The timers due now, in the order they came due: those that fired while the turn went, and those
 * whose browser timer has not fired yet (it would lose to the next turn's task), which the loop runs itself.
 */
function takeDueTimers(): Timeout[] {
  const now = Math.floor(performance.now());
  // Each still set whose browser timer fired (the browser's clock: performance.now() may read a little
  // behind it, so not by its time): one cleared since is not, nor one refreshed (set again, due later).
  const due = dueTimers.splice(0).filter((t) => t.pending && !t.armed);
  const seen = new Set(due);
  for (const t of byId.values()) {
    if (t.due > now || seen.has(t)) continue;
    t.cancelNative();
    seen.add(t);
    due.push(t);
  }
  // In the order they came due, those due together in the order they were set (as Node's lists).
  return due.sort((a, b) => a.due - b.due || a.seq - b.seq);
}
async function runTurn() {
  turnRunning = true;
  try {
    do {
      for (const step of STEPS) {
        if (!queues[step].length) continue;
        // As libuv's closing handles, the last closed first.
        const batch = step === 'close' ? closeQueue.splice(0).reverse() : queues[step].splice(0);
        for (let i = 0; i < batch.length; i++) {
          phase = step === 'io' ? 'poll' : step;
          runOne(batch[i]);
          await nextTask();
          if (stopped) return;
        }
      }
      // What this iteration's other ends see on the next.
      ioQueue.push(...nextIoQueue.splice(0));
      // The next iteration at once, unless a timer is due (its timers phase comes first).
    } while ((ioQueue.length || immediateQueue.length || closeQueue.length) && !dueTimers.length && !byIdDue());
  } finally {
    turnPosted = false;
    await timersPhase();
    endTurn();
  }
}
/**
 * The loop's timers phase: each timer due by then (`first` too, a timer whose browser timer fired: it
 * may fire after one due before it), in the order they came due, a task each. A timer one of them sets
 * runs on a later one, as in Node, and so does one they refresh (it is due later now). What they
 * queue (an immediate) waits for its end.
 */
async function timersPhase(first?: Timeout) {
  const due = takeDueTimers();
  if (first && first.pending && !first.armed && !due.includes(first)) {
    due.push(first);
    due.sort((a, b) => a.due - b.due || a.seq - b.seq);
  }
  for (const [timer, at] of due.map((t) => [t, t.due] as const)) {
    if (stopped) return;
    if (timer.due !== at) continue;
    runOne(timer.run);
    await nextTask();
  }
}
/** A timer whose browser timer fired while no turn was posted or going: a timers phase of its own. */
async function runTimers(first?: Timeout) {
  turnRunning = true;
  try {
    await timersPhase(first);
  } finally {
    endTurn();
  }
}
/** A turn or timers phase ended: the next turn it asked for, or the timers that came due meanwhile. */
function endTurn() {
  phase = 'poll';
  turnRunning = false;
  if (stopped) return;
  if (turnPosted || ioQueue.length || immediateQueue.length || closeQueue.length || nextIoQueue.length) postTurn();
  else if (dueTimers.length) void runTimers();
}
/** Whether a timeout has come due (its browser timer has not run it yet). */
function byIdDue(): boolean {
  const now = performance.now();
  for (const t of byId.values()) if (t.due <= now) return true;
  return false;
}

/**
 * Runs `fn` as libuv runs a closed handle's callback (a socket's 'close'): after what process.nextTick,
 * promises and setImmediate queued before it in this turn, before the timers of the next.
 */
export function onClosePhase(fn: () => void): void {
  closeQueue.push(() => {
    if (!stopped) fn();
  });
  postTurn();
}

/** Runs `fn` as libuv runs an I/O callback: on the next turn, before the immediates queued until then. */
function onIoPhase(fn: () => void): void {
  ioQueue.push(() => {
    if (!stopped) fn();
  });
  postTurn();
}

/**
 * Runs `fn` as the other end of a connection in this process sees what this end did now (its data,
 * end or reset): in libuv's next poll phase. In a timer's callback that is the same loop iteration's,
 * before the immediates and close callbacks this turn queued; else the next iteration's, after them.
 */
export function onPeerPhase(fn: () => void): void {
  if (phase === 'timers') return onIoPhase(fn);
  onLaterIo(fn);
}

/**
 * Runs `fn` as an I/O callback of the loop's next iteration (a file system call's, done in the
 * thread pool): after the immediates and close callbacks this one queued, before the next one's.
 */
export function onLaterIo(fn: () => void): void {
  nextIoQueue.push(() => {
    if (!stopped) fn();
  });
  postTurn();
}

export const timers = {
  setTimeout: make(false),
  setInterval: make(true),
  clearTimeout: clear,
  clearInterval: clear,
  setImmediate(fn: (...args: unknown[]) => void, ...args: unknown[]) {
    const bound = bindContext(fn as never) as (...a: unknown[]) => void;
    const imm = new Immediate();
    immediateQueue.push(() => {
      if (!imm.cancelled && !stopped) bound(...args);
    });
    postTurn();
    return imm;
  },
  clearImmediate(imm: unknown) {
    if (imm instanceof Immediate) imm.cancelled = true;
  },
};

type TimerOptions = { signal?: AbortSignal; ref?: boolean };
/**
 * A timers/promises timer: `set` starts it and returns what clears it. As Node's: invalid arguments
 * reject; with a `signal`, aborted already or while it waits, it rejects with an AbortError (the
 * signal's reason its cause) and the timer is cleared.
 */
function timerPromise(value: unknown, options: TimerOptions | undefined, set: (done: () => void) => () => void, delay?: unknown): Promise<unknown> {
  const invalid = (what: string, expected: string, v: unknown) => Promise.reject(Object.assign(new TypeError(`The "${what}" ${what.includes('.') ? 'property' : 'argument'} must be ${expected}. Received ${received(v)}`), { code: 'ERR_INVALID_ARG_TYPE' }));
  if (delay !== undefined && typeof delay !== 'number') return invalid('delay', 'of type number', delay);
  if (options === null || typeof options !== 'object') return invalid('options', 'of type object', options);
  const { signal, ref } = options;
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) return invalid('options.signal', 'an instance of AbortSignal', signal);
  if (ref !== undefined && typeof ref !== 'boolean') return invalid('options.ref', 'of type boolean', ref);
  const aborted = () => Object.assign(new Error('The operation was aborted', { cause: signal!.reason }), { name: 'AbortError', code: 'ABORT_ERR' });
  if (signal?.aborted) return Promise.reject(aborted());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clear();
      reject(aborted());
    };
    const clear = set(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(value);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const timersPromises = {
  setTimeout: (ms?: number, value?: unknown, options: TimerOptions = {}) =>
    timerPromise(value, options, (done) => {
      const t = timers.setTimeout(done, ms);
      if (options.ref === false) t.unref();
      return () => timers.clearTimeout(t);
    }, ms),
  // (`ref: false` is not honoured here: an immediate runs on the loop's next turn whatever keeps it alive.)
  setImmediate: (value?: unknown, options: TimerOptions = {}) =>
    timerPromise(value, options, (done) => {
      const imm = timers.setImmediate(done);
      return () => timers.clearImmediate(imm);
    }),
  async *setInterval(ms?: number, value?: unknown, options: TimerOptions = {}) {
    if (ms !== undefined && typeof ms !== 'number') {
      throw Object.assign(new TypeError(`The "delay" argument must be of type number. Received ${received(ms)}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (options === null || typeof options !== 'object') {
      throw Object.assign(new TypeError(`The "options" argument must be of type object. Received ${received(options)}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const { signal, ref } = options;
    if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
      throw Object.assign(new TypeError(`The "options.signal" property must be an instance of AbortSignal. Received ${received(signal)}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (ref !== undefined && typeof ref !== 'boolean') {
      throw Object.assign(new TypeError(`The "options.ref" property must be of type boolean. Received ${received(ref)}`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    const aborted = () => Object.assign(new Error('The operation was aborted', { cause: signal!.reason }), { name: 'AbortError', code: 'ABORT_ERR' });
    if (signal?.aborted) throw aborted();
    // One interval, as Node's: one TimeoutOverflowWarning, not one a tick.
    const delay = timerDelay(ms);
    let timer: Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      for (;;) {
        if (signal?.aborted) throw aborted();
        await new Promise<void>((resolve, reject) => {
          onAbort = () => {
            timers.clearTimeout(timer);
            timer = undefined;
            reject(aborted());
          };
          timer = timers.setTimeout(() => {
            timer = undefined;
            if (onAbort) signal?.removeEventListener('abort', onAbort);
            onAbort = undefined;
            resolve();
          }, delay);
          if (ref === false) timer.unref();
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        yield value;
      }
    } finally {
      if (timer !== undefined) timers.clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  },
  scheduler: { wait: (ms: number, options?: TimerOptions): Promise<unknown> => timersPromises.setTimeout(ms, undefined, options), yield: () => new Promise((r) => timers.setImmediate(r)) },
};
// util.promisify(setTimeout) and (setImmediate) are the timers/promises functions, as Node's: their
// callbacks take no error.
Object.defineProperty(timers.setTimeout, PROMISIFY_CUSTOM, { value: timersPromises.setTimeout });
Object.defineProperty(timers.setImmediate, PROMISIFY_CUSTOM, { value: timersPromises.setImmediate });

// --- process ----------------------------------------------------------------------

export interface ProcessOptions {
  cwd: string;
  env: Record<string, string>;
  argv: string[];
  write(stream: 'stdout' | 'stderr', text: string): void;
  /** When set, the process has an IPC channel (process.send), as a child forked with one does. */
  send?(message: unknown): void;
  /** What stdin reads (a synchronous child process's `input`); otherwise it is empty. */
  stdin?: Uint8Array;
  /** Stdin is the parent's pipe: the runtime pushes what arrives (see ThreadInit's stdinPipe). */
  stdinPipe?: boolean;
}

function stdinStream(input?: Uint8Array, pipe?: boolean): Readable {
  if (pipe) return new Readable({ read() {} });
  let left = input?.length ? Buffer.from(input) : null;
  return new Readable({
    read() {
      if (left) this.push(left);
      left = null;
      this.push(null);
    },
  });
}

/** Marks the structuredClone that clones process.env (see createProcess). */
const CLONES_ENV = Symbol('sandburg.clonesEnv');

/**
 * An environment that keeps strings, as Node's process.env: a value set is made a string (1 is '1',
 * undefined 'undefined'), and only a plain data property can be defined. Reads are not trapped (apps
 * read process.env on hot paths), and it spreads as the plain object it wraps (child processes and
 * threads get a copy). A Proxy cannot be cloned: what posts or clones a value goes through cloningEnv.
 */
export function envObject(target: Record<string, string>): Record<string, string> {
  const env = new Proxy(target, {
    set(t, key, value) {
      if (typeof key === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      t[key] = String(value);
      return true;
    },
    defineProperty(t, key, d) {
      if (typeof key === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      if (!('value' in d) || !d.writable || !d.enumerable || !d.configurable) {
        throw Object.assign(new TypeError("'process.env' only accepts a configurable, writable, and enumerable data descriptor"), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
      }
      t[key] = String(d.value);
      return true;
    },
  });
  envTargets.set(env, target);
  return env;
}

export function createProcess(opts: ProcessOptions) {
  let cwd = opts.cwd;
  processCwd = () => cwd;
  let exiting = false;
  const t0 = performance.now();
  const proc = new EventEmitter() as EventEmitter & Record<string | symbol, unknown>;
  const out = (name: 'stdout' | 'stderr') => {
    // One decoder for the stream: a character's bytes may come in two chunks.
    const decoder = new TextDecoder();
    const w = new Writable({
      write(chunk, _enc, cb) {
        opts.write(name, typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
        cb();
      },
    });
    return Object.assign(w, { isTTY: false, columns: 120, rows: 40, fd: name === 'stdout' ? 1 : 2, getColorDepth: () => 1, hasColors: () => false, cursorTo() {}, clearLine() {}, moveCursor() {} });
  };
  const hrtimeNs = () => {
    const originMs = Math.trunc(performance.timeOrigin);
    const now = performance.now() + (performance.timeOrigin - originMs);
    const nowMs = Math.trunc(now);
    return BigInt(originMs + nowMs) * 1_000_000n + BigInt(Math.round((now - nowMs) * 1e6));
  };
  const hrtime = (prev?: [number, number]) => {
    const ns = hrtimeNs();
    const s = Number(ns / 1_000_000_000n);
    const n = Number(ns % 1_000_000_000n);
    if (!prev) return [s, n];
    let ds = s - prev[0];
    let dn = n - prev[1];
    if (dn < 0) {
      ds--;
      dn += 1e9;
    }
    return [ds, dn];
  };
  hrtime.bigint = hrtimeNs;
  const memory = () => {
    const heap = performance.memory;
    const used = heap?.usedJSHeapSize ?? 64e6;
    return { rss: used * 1.5, heapTotal: heap?.totalJSHeapSize ?? used * 1.2, heapUsed: used, external: 0, arrayBuffers: 0 };
  };
  const memoryUsage = Object.assign(memory, { rss: () => memory().rss });

  timerWarning = (message, type) => (proc.emitWarning as (w: string, type: string) => void)(message, type);
  // structuredClone(process.env) clones it as a plain object, as Node's does.
  const nativeClone = globalThis.structuredClone as typeof structuredClone & { [CLONES_ENV]?: true };
  if (!nativeClone[CLONES_ENV]) {
    const clone = (value: unknown, options?: StructuredSerializeOptions) => cloningEnv(value, (v) => nativeClone(v, options));
    globalThis.structuredClone = Object.assign(clone, { [CLONES_ENV]: true as const }) as typeof structuredClone;
  }
  Object.assign(proc, {
    title: 'node',
    version: `v${NODE_VERSION}`,
    versions: { node: NODE_VERSION, v8: '13.6.233.10-node.24', uv: '1.51.0', zlib: '1.3.1', modules: '137', napi: '10', openssl: '3.0.15', unicode: '16.0' },
    release: { name: 'node', lts: 'Krypton' },
    arch: 'x64',
    platform: 'linux',
    pid: 42,
    ppid: 1,
    execPath: '/usr/local/bin/node',
    execArgv: [],
    argv: opts.argv,
    argv0: 'node',
    // Strings, as Node's (see envObject); an object assigned to process.env after is kept as it is, as in Node.
    env: envObject(opts.env),
    config: { variables: { napi_build_version: '10' } },
    features: { inspector: false, ipv6: true, tls: false, typescript: 'strip' },
    allowedNodeEnvironmentFlags: new Set<string>(),
    stdout: out('stdout'),
    stderr: out('stderr'),
    stdin: Object.assign(stdinStream(opts.stdin, opts.stdinPipe), { isTTY: false, fd: 0, setRawMode() {} }),
    cwd: () => cwd,
    // (That the directory exists is checked where the files are: see buildBuiltins.)
    chdir: (dir: string) => {
      if (typeof dir !== 'string') throw Object.assign(new TypeError(`The "directory" argument must be of type string. Received ${received(dir)}`), { code: 'ERR_INVALID_ARG_TYPE' });
      cwd = norm(dir.startsWith('/') ? dir : `${cwd}/${dir}`);
    },
    umask: () => 0o022,
    getuid: () => 0,
    geteuid: () => 0,
    getgid: () => 0,
    getegid: () => 0,
    getgroups: () => [0],
    uptime: () => (performance.now() - t0) / 1000,
    hrtime,
    memoryUsage,
    // In microseconds; since `prev` (an earlier result) when given.
    cpuUsage: (prev?: { user: number; system: number }) => ({ user: Math.round(performance.now() * 1000) - (prev?.user ?? 0), system: 0 - (prev?.system ?? 0) }),
    resourceUsage: () => ({ maxRSS: memory().rss / 1024 }),
    constrainedMemory: () => 0,
    availableMemory: () => 4e9,
    nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]) {
      const bound = bindContext(fn as never) as (...a: unknown[]) => void;
      queueMicrotask(() => bound(...args));
    },
    ...(opts.send
      ? {
          connected: true,
          send(message: unknown, ...rest: unknown[]) {
            opts.send!(JSON.parse(JSON.stringify(message)));
            const cb = rest.find((a) => typeof a === 'function') as (() => void) | undefined;
            if (cb) queueMicrotask(cb);
            return true;
          },
          disconnect() {
            proc.connected = false;
          },
        }
      : {}),
    // As in Node: a 'warning' event on the next tick, which the process's own listener prints (a
    // program that removes the listeners prints none).
    // As Node's: a DeprecationWarning is dropped with process.noDeprecation, thrown (on the next
    // tick) with process.throwDeprecation.
    emitWarning(warning: unknown, type?: string | { type?: string; code?: string; detail?: string }, code?: string) {
      const options = typeof type === 'object' && type !== null ? type : { type, code };
      if (typeof warning !== 'string' && !(warning instanceof Error)) {
        throw Object.assign(new TypeError(`The "warning" argument must be of type string or an instance of Error. Received ${received(warning)}`), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      const w = typeof warning === 'string' ? Object.assign(new Error(warning), { name: options.type || 'Warning' }) : warning;
      if (options.code !== undefined && typeof warning === 'string') Object.assign(w, { code: options.code });
      if (typeof options.detail === 'string' && typeof warning === 'string') Object.assign(w, { detail: options.detail });
      const nextTick = proc.nextTick as (fn: () => void) => void;
      if (w.name === 'DeprecationWarning') {
        if (proc.noDeprecation) return;
        if (proc.throwDeprecation) return nextTick(() => {
          throw w;
        });
      }
      nextTick(() => proc.emit('warning', w));
    },
    exit(...args: [code?: number | string | null]) {
      // As in Node: 'exit' listeners see the code as process.exitCode (and may change it); one that
      // calls process.exit() ends the process there, with its code, without emitting 'exit' again.
      // process.exit(undefined) is process.exit(0), whatever exitCode was.
      if (args.length) proc.exitCode = args[0];
      if (!exiting) {
        exiting = true;
        proc.emit('exit', Number(proc.exitCode ?? 0));
      }
      throw new ExitError(Number(proc.exitCode ?? 0));
    },
    reallyExit(code: number) {
      throw new ExitError(code);
    },
    abort() {
      throw new ExitError(134);
    },
    kill(pid: unknown, signal?: unknown) {
      // As Node's (on Linux): a signal it does not know (SIGBREAK, Windows' Ctrl-Break, among them) is
      // ERR_UNKNOWN_SIGNAL. One to this process goes to its listeners; with none, one that ends a
      // process ends it, without 'exit', with exit code 128 + its number (what a shell reports for a
      // process a signal ended: there is no exit by signal here). Another process's pid is not
      // looked up: true.
      // eslint-disable-next-line eqeqeq -- as Node's check: an integer string ('42') is the pid.
      if ((pid as number) != ((pid as number) | 0)) {
        const received = typeof pid === 'string' ? `type string ('${pid}')` : typeof pid === 'number' ? `type number (${pid})` : pid == null ? String(pid) : typeof pid === 'object' ? `an instance of ${pid.constructor?.name ?? 'Object'}` : `type ${typeof pid} (${String(pid)})`;
        throw Object.assign(new TypeError(`The "pid" argument must be of type number. Received ${received}`), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      let number: number;
      if (typeof signal === 'number' && signal === (signal | 0)) number = signal;
      else {
        const name = (signal || 'SIGTERM') as string;
        if (!Object.prototype.hasOwnProperty.call(SIGNALS, name)) throw Object.assign(new TypeError(`Unknown signal: ${String(name)}`), { code: 'ERR_UNKNOWN_SIGNAL' });
        number = SIGNALS[name];
      }
      const name = Object.keys(SIGNALS).find((n) => SIGNALS[n] === number);
      if (number !== 0 && !name) throw Object.assign(new Error('kill EINVAL'), { errno: -22, code: 'EINVAL', syscall: 'kill' });
      if (Number(pid) !== proc.pid || !name) return true;
      // Without a listener, the end comes at once: nothing after process.kill() runs.
      if (!proc.listenerCount(name)) {
        if (NOT_ENDING.has(name)) return true;
        throw new ExitError(128 + number);
      }
      // After the nextTick callbacks queued with it (microtasks here, see nextTick).
      queueMicrotask(() => queueMicrotask(() => proc.emit(name, name, number)));
      return true;
    },
    binding(name: string) {
      throw new Error(`No such module: ${name}`);
    },
    _linkedBinding(name: string) {
      throw new Error(`No such binding: ${name}`);
    },
    dlopen(_m: unknown, filename: string) {
      throw new Error(`native addons cannot be loaded in the browser runtime: ${filename}`);
    },
    report: { getReport: () => ({ header: { glibcVersionRuntime: '2.36' }, sharedObjects: [] }) },
    setSourceMapsEnabled() {},
    sourceMapsEnabled: false,
    getActiveResourcesInfo: () => [],
    setUncaughtExceptionCaptureCallback(fn: unknown) {
      if (fn !== null && typeof fn !== 'function') {
        const received = fn === undefined ? 'undefined' : typeof fn === 'object' ? `an instance of ${fn.constructor?.name ?? 'Object'}` : `type ${typeof fn} (${typeof fn === 'string' ? `'${fn}'` : String(fn)})`;
        throw Object.assign(new TypeError(`The "fn" argument must be of type function or null. Received ${received}`), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      if (fn !== null && proc[CAPTURE_CALLBACK]) {
        throw Object.assign(new Error('`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active'), { code: 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET' });
      }
      proc[CAPTURE_CALLBACK] = fn;
    },
    hasUncaughtExceptionCaptureCallback: () => !!proc[CAPTURE_CALLBACK],
    // loadEnvFile: with the files (see buildBuiltins).
  });
  // As in Node: an integer string ('2') is the number.
  let exitCode: number | undefined;
  Object.defineProperty(proc, 'exitCode', {
    get: () => exitCode,
    set: (code: unknown) => {
      exitCode = code === null || code === undefined ? undefined : typeof code === 'string' && code !== '' && Number.isInteger(+code) ? +code : (code as number);
    },
    enumerable: true,
    configurable: true,
  });
  // Set once 'exit' is being emitted (process.exit, or an uncaught exception: see uncaught.ts), as Node's.
  Object.defineProperty(proc, '_exiting', {
    get: () => exiting,
    set: (v: unknown) => {
      exiting = !!v;
    },
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(proc, CAPTURE_CALLBACK, { value: null, writable: true, enumerable: false });
  // Node's own 'warning' listener: what it prints (a program may remove it). With --trace-warnings
  // (process.traceProcessWarnings), or --trace-deprecation for a deprecation, the stack.
  let traceHint = false;
  const printer = (w: Error & { code?: string; detail?: string }) => {
    if (!(w instanceof Error)) return;
    const deprecation = w.name === 'DeprecationWarning';
    if (deprecation && proc.noDeprecation) return;
    const trace = !!proc.traceProcessWarnings || (deprecation && !!proc.traceDeprecation);
    let text = `(node:${proc.pid as number}) ${w.code ? `[${w.code}] ` : ''}${trace && w.stack ? w.stack : typeof w.toString === 'function' ? w.toString() : `${w.name}: ${w.message}`}`;
    if (typeof w.detail === 'string') text += `\n${w.detail}`;
    if (!trace && !traceHint) {
      traceHint = true;
      text += `\n(Use \`node ${deprecation ? '--trace-deprecation' : '--trace-warnings'} ...\` to show where the warning was created)`;
    }
    opts.write('stderr', `${text}\n`);
  };
  proc.on('warning', printer);
  Object.defineProperty(proc, WARNING_PRINTER, { value: printer });
  return proc;
}
