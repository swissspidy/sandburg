/**
 * MessagePorts as in Node (worker_threads), on the browser's MessagePorts.
 *
 * - They are EventEmitters: 'message' listeners get the message itself (and start the port),
 *   with ref/unref and a 'close' event.
 * - receiveMessageOnPort() takes the next message synchronously, which tools do while their thread
 *   is blocked in Atomics.wait (Angular's Sass worker asking the main thread to resolve an import,
 *   synckit). A browser delivers messages only through its event loop, so each MessageChannel made
 *   here has a mailbox in shared memory as well: a sender writes each message it can encode as JSON
 *   there too, and numbers every message. receiveMessageOnPort() reads the mailbox; the event loop
 *   later skips what was read. A port's mailbox travels with it when it is transferred (see
 *   mailboxesFor/adoptMailboxes for thread envelopes, and the wrapped messages of ports).
 *
 * Messages that cannot be encoded as JSON (typed arrays, shared memory, ports) are delivered
 * through the event loop only; receiveMessageOnPort() stops at them, as it cannot deliver them.
 */
import { EventEmitter } from 'events';
import { cloningEnv } from './env-clone.ts';

/** A port's mailbox: the shared memory of its channel, and which of the two inboxes is this port's. */
export interface Mailbox {
  sab: SharedArrayBuffer;
  side: 0 | 1;
}

const INBOX = 256 * 1024;
const HEADER = 8; // Int32 fields below
const H_WRITE = 0; // bytes written
const H_WRITTEN = 1; // entries written
const H_READ = 2; // entries read
const H_READ_AT = 3; // byte offset of the next entry to read
const H_SEQ = 4; // last sequence number given out (by the writer)
const H_FULL = 5; // the inbox is full: later messages go through the event loop only
const H_DONE = 6; // the last sequence number read or delivered
const H_CLOSED = 7; // the other port closed (see closedByPeer)
const GAP = -1; // an entry for a message that is not in the mailbox
const UNDEFINED = -2;
const SKIP = -3; // an entry whose postMessage threw (skipped by peek)

const MARK = '__sandburgPortMessage';
const mailboxes = new WeakMap<MessagePort, Mailbox>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function inbox(sab: SharedArrayBuffer, side: 0 | 1) {
  const base = side * INBOX;
  const bodyOffset = base + HEADER * 4;
  const bodyLength = INBOX - HEADER * 4;
  return {
    h: new Int32Array(sab, base, HEADER),
    data: new Uint8Array(sab, bodyOffset, bodyLength),
    words: new Int32Array(sab, bodyOffset, bodyLength >> 2),
    view: new DataView(sab, bodyOffset, bodyLength),
  };
}

/** Whether JSON keeps a value as a structured clone would (bounded against exponential DAGs). */
function jsonSafe(v: unknown, depth = 0, budget = { left: 10_000 }): boolean {
  if (--budget.left < 0) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (depth > 32 || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.every((x) => jsonSafe(x, depth + 1, budget));
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(v).every((x) => jsonSafe(x, depth + 1, budget));
}

/** Writes a message into the other side's inbox; returns its sequence number and a rollback hook if postMessage throws. */
function send(mb: Mailbox, message: unknown, hasTransfer: boolean): { seq: number; abort: () => void } {
  const { h, data, words, view } = inbox(mb.sab, mb.side === 0 ? 1 : 0);
  const seq = Atomics.add(h, H_SEQ, 1) + 1;
  const body = hasTransfer ? null : message === undefined ? null : jsonSafe(message) ? encoder.encode(JSON.stringify(message)) : null;
  const size = 8 + (body ? (body.length + 3) & ~3 : 0);
  // Everything sent before this message was read or delivered: the inbox can start again from the top.
  const drained = Atomics.load(h, H_READ) === Atomics.load(h, H_WRITTEN) && Atomics.load(h, H_DONE) === seq - 1;
  if (drained && (Atomics.load(h, H_FULL) || Atomics.load(h, H_WRITE) + size > data.length)) {
    Atomics.store(h, H_READ_AT, 0);
    Atomics.store(h, H_WRITE, 0);
    Atomics.store(h, H_FULL, 0);
  }
  if (Atomics.load(h, H_FULL)) return { seq, abort: () => {} };
  const at = Atomics.load(h, H_WRITE);
  if (at + size > data.length) {
    Atomics.store(h, H_FULL, 1);
    return { seq, abort: () => {} };
  }
  Atomics.store(words, at >> 2, seq);
  view.setInt32(at + 4, hasTransfer ? GAP : body ? body.length : message === undefined ? UNDEFINED : GAP, true);
  if (body) data.set(body, at + 8);
  Atomics.store(h, H_WRITE, at + size);
  Atomics.add(h, H_WRITTEN, 1);
  return {
    seq,
    abort: () => {
      // Mark seq as SKIP only if this slot still holds our sequence number (guards against inbox wrap/reuse).
      Atomics.compareExchange(words, at >> 2, seq, SKIP);
    },
  };
}

/** The next unread entry of a port's inbox. */
function peek(mb: Mailbox): { seq: number; length: number; at: number; size: number } | null {
  const { h, words, view } = inbox(mb.sab, mb.side);
  while (Atomics.load(h, H_READ) < Atomics.load(h, H_WRITTEN)) {
    const at = Atomics.load(h, H_READ_AT);
    const seq = Atomics.load(words, at >> 2);
    const length = view.getInt32(at + 4, true);
    const entry = { seq, length, at, size: 8 + (length > 0 ? (length + 3) & ~3 : 0) };
    if (seq === SKIP) {
      consume(mb, entry);
      continue;
    }
    return entry;
  }
  return null;
}

function consume(mb: Mailbox, entry: { seq: number; at: number; size: number }) {
  const { h } = inbox(mb.sab, mb.side);
  Atomics.store(h, H_READ_AT, entry.at + entry.size);
  Atomics.add(h, H_READ, 1);
  if (entry.seq > Atomics.load(h, H_DONE)) Atomics.store(h, H_DONE, entry.seq);
}

/** worker_threads.receiveMessageOnPort: the next message, if it can be taken synchronously. */
export function receiveMessageOnPort(port: MessagePort): { message: unknown } | undefined {
  const mb = mailboxes.get(port);
  const entry = mb && peek(mb);
  if (!mb || !entry || entry.length === GAP) return undefined;
  const { data } = inbox(mb.sab, mb.side);
  const message = entry.length === UNDEFINED ? undefined : JSON.parse(decoder.decode(data.slice(entry.at + 8, entry.at + 8 + entry.length)));
  consume(mb, entry);
  return { message };
}

/** A message that arrived through the event loop: false if receiveMessageOnPort() already took it. */
function arrived(port: MessagePort, seq: number): boolean {
  const mb = mailboxes.get(port);
  if (!mb || !seq) return true;
  const { h } = inbox(mb.sab, mb.side);
  if (seq <= Atomics.load(h, H_DONE)) return false;
  for (let e = peek(mb); e && e.seq <= seq; e = peek(mb)) consume(mb, e);
  Atomics.store(h, H_DONE, seq);
  return true;
}

const transferList = (t: unknown): Transferable[] => (Array.isArray(t) ? t : ((t as { transfer?: Transferable[] } | undefined)?.transfer ?? []));

/** The mailboxes of the ports in a transfer list, in order, for a message envelope (null: none). */
export function mailboxesFor(transfer: unknown): (Mailbox | null)[] | undefined {
  const ports = transferList(transfer).filter((t): t is MessagePort => t instanceof MessagePort);
  const list = ports.map((p) => mailboxes.get(p) ?? null);
  return list.some(Boolean) ? list : undefined;
}

/** Gives ports that arrived in a message (MessageEvent.ports, in transfer order) their mailboxes. */
export function adoptMailboxes(ports: readonly MessagePort[] | undefined, list: (Mailbox | null)[] | undefined): void {
  if (!ports || !list) return;
  list.forEach((mb, i) => mb && ports[i] && mailboxes.set(ports[i], mb));
}

/** A port message as sent: the message, its sequence number and the mailboxes of transferred ports. */
/** `closed`: its sender closed it, and so does its receiver (see close in installNodeMessagePorts). */
type Wrapped = { [MARK]: { seq: number; mailboxes?: (Mailbox | null)[]; closed?: true }; data: unknown };
const isWrapped = (d: unknown): d is Wrapped => typeof d === 'object' && d !== null && MARK in d;

/** A MessageChannel whose ports have mailboxes (when shared memory is available). */
function makeMessageChannel(Native: typeof MessageChannel): typeof MessageChannel {
  return class MessageChannel extends Native {
    constructor() {
      super();
      if (typeof SharedArrayBuffer === 'undefined') return;
      const sab = new SharedArrayBuffer(2 * INBOX);
      mailboxes.set(this.port1, { sab, side: 0 });
      mailboxes.set(this.port2, { sab, side: 1 });
    }
  };
}

/**
 * The browser's own MessageChannel and postMessage, for ports the runtime uses itself rather than the
 * program (the page's compiler, see worker.ts): plain messages, no Node semantics.
 */
export const NativeMessageChannel = globalThis.MessageChannel;
export const nativePostMessage = MessagePort.prototype.postMessage as (this: MessagePort, message: unknown, transfer: Transferable[]) => void;

/**
 * Ports the program ref()'d (and has not unref()'d or closed): they keep its process alive, as a ref'd
 * MessagePort keeps Node's event loop alive. emnapi (napi-rs' WebAssembly builds) refs one while async
 * work runs on its threads, which it unrefs. A port only listened to does not count, unlike in Node: the
 * runtime's own ports and those programs leave open would keep every process alive.
 */
export const refdPorts = new Set<MessagePort>();
/** Ports closed, here or by their peer: ref() keeps none of them. */
const closedPorts = new WeakSet<MessagePort>();
/** BroadcastChannels that were unref()'d. */
const unrefdBroadcasts = new WeakSet<BroadcastChannel>();

/**
 * Drops the ref'd ports whose peer closed, which close too, as in Node: a ref'd port that does not listen
 * gets no message to say so, but its channel's shared memory does (H_CLOSED). For the process's idle check.
 */
export function closedByPeer(): void {
  for (const port of refdPorts) {
    const mb = mailboxes.get(port);
    if (mb && Atomics.load(inbox(mb.sab, mb.side).h, H_CLOSED)) peerClosed(port);
  }
}

/** Closes a port whose peer closed (set by installNodeMessagePorts). */
let peerClosed: (port: MessagePort) => void = () => {};

export function installNodeMessagePorts(): void {
  const P = MessagePort.prototype as unknown as Record<string, unknown> & { __sandburg?: boolean };
  if (P.__sandburg) return;
  P.__sandburg = true;
  globalThis.MessageChannel = makeMessageChannel(globalThis.MessageChannel);

  // Sending: number the message, write it to the mailbox, pass on the mailboxes of transferred ports.
  const postMessage = MessagePort.prototype.postMessage as (this: MessagePort, message: unknown, transfer?: unknown) => void;
  P.postMessage = function (this: MessagePort, message: unknown, transfer?: unknown) {
    const mb = mailboxes.get(this);
    const boxes = mailboxesFor(transfer);
    const hasTransfer = transferList(transfer).length > 0;
    // process.env in it goes as a plain object (see cloningEnv); the mailbox has it once.
    if (!mb && !boxes) return cloningEnv(message, (data) => postMessage.call(this, data, transfer));
    const sent = mb ? send(mb, message, hasTransfer) : { seq: 0, abort: () => {} };
    const meta = { seq: sent.seq, mailboxes: boxes };
    try {
      return cloningEnv(message, (data) => postMessage.call(this, { [MARK]: meta, data } satisfies Wrapped, transfer));
    } catch (e) {
      sent.abort();
      throw e;
    }
  };

  // Receiving: every 'message' listener (and onmessage) gets the message as sent, once.
  const seen = new WeakMap<Event, MessageEvent | null>();
  const unwrap = (port: MessagePort, e: MessageEvent): MessageEvent | null => {
    if (seen.has(e)) return seen.get(e)!;
    let out: MessageEvent | null = e;
    if (isWrapped(e.data)) {
      const meta = e.data[MARK];
      if (meta.closed) {
        peerClosed(port);
        seen.set(e, null);
        return null;
      }
      adoptMailboxes(e.ports, meta.mailboxes);
      out = arrived(port, meta.seq) ? new MessageEvent('message', { data: e.data.data, ports: [...e.ports] }) : null;
    }
    seen.set(e, out);
    return out;
  };
  interface ListenerEntry {
    wrapper: EventListener;
    once: boolean;
    registered: boolean;
    signal?: AbortSignal;
    cleanup: () => void;
  }
  const registrations = new WeakMap<MessagePort, WeakMap<object, { bubble?: ListenerEntry; capture?: ListenerEntry }>>();
  const portCleanups = new WeakMap<MessagePort, Set<() => void>>();
  const captureFlag = (options: unknown) => (typeof options === 'boolean' ? options : Boolean((options as AddEventListenerOptions | null | undefined)?.capture));
  type Listen = (this: MessagePort, type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) => void;
  const addEventListener = MessagePort.prototype.addEventListener as Listen;
  const removeEventListener = MessagePort.prototype.removeEventListener as Listen;
  const registerMessage = (port: MessagePort, type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
    const optsObj = (typeof options === 'object' || typeof options === 'function') && options !== null ? (options as AddEventListenerOptions) : null;
    const capture = typeof options === 'boolean' ? options : Boolean(optsObj?.capture);
    const isOnce = Boolean(optsObj?.once);
    const passive = optsObj?.passive;
    const signal = optsObj?.signal;
    if (signal?.aborted) return;
    let byListener = registrations.get(port);
    if (!byListener) registrations.set(port, (byListener = new WeakMap()));
    let slots = byListener.get(listener);
    if (!slots) byListener.set(listener, (slots = {}));
    const slot = capture ? 'capture' : 'bubble';
    const existing = slots[slot];
    if (existing?.registered && !existing.signal?.aborted) return;
    existing?.cleanup();
    const nativeOpts: unknown = optsObj
      ? { capture, once: false, ...(passive !== undefined ? { passive } : {}), ...(signal !== undefined ? { signal } : {}) }
      : options;
    let onAbort: (() => void) | undefined;
    const cleanupOnClose = () => {
      entry.cleanup();
    };
    const entry: ListenerEntry = {
      once: isOnce,
      registered: true,
      signal,
      cleanup: () => {
        entry.registered = false;
        portCleanups.get(port)?.delete(cleanupOnClose);
        if (onAbort) {
          signal?.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      },
      wrapper: function (this: MessagePort, e: Event) {
        const event = unwrap(this, e as MessageEvent);
        if (!event) return;
        if (entry.once) {
          entry.cleanup();
          removeEventListener.call(this, type, entry.wrapper, capture);
        }
        if (typeof listener === 'function') listener.call(this, event);
        else listener.handleEvent(event);
      },
    };
    addEventListener.call(port, type, entry.wrapper, nativeOpts);
    slots[slot] = entry;
    if (signal && !closedPorts.has(port)) {
      let cleanups = portCleanups.get(port);
      if (!cleanups) portCleanups.set(port, (cleanups = new Set()));
      cleanups.add(cleanupOnClose);
      onAbort = () => {
        entry.cleanup();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  };
  P.addEventListener = function (this: MessagePort, type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) {
    if (type !== 'message' || !listener) return addEventListener.call(this, type, listener, options);
    return registerMessage(this, type, listener, options);
  };
  P.removeEventListener = function (this: MessagePort, type: string, listener: EventListenerOrEventListenerObject | null, options?: unknown) {
    if (type === 'message' && listener) {
      const slot = captureFlag(options) ? 'capture' : 'bubble';
      const entry = registrations.get(this)?.get(listener)?.[slot];
      if (entry) {
        entry.cleanup();
        return removeEventListener.call(this, type, entry.wrapper, options);
      }
    }
    return removeEventListener.call(this, type, listener, options);
  };
  const handlers = new WeakMap<MessagePort, EventListener>();
  Object.defineProperty(P, 'onmessage', {
    configurable: true,
    get(this: MessagePort) {
      return handlers.get(this) ?? null;
    },
    set(this: MessagePort, fn: EventListener | null) {
      const old = handlers.get(this);
      if (old) this.removeEventListener('message', old);
      if (fn) {
        handlers.set(this, fn);
        this.addEventListener('message', fn);
        this.start();
      } else handlers.delete(this);
    },
  });

  // EventEmitter methods.
  const emitters = new WeakMap<MessagePort, EventEmitter>();
  const emitterOf = (port: MessagePort) => {
    let em = emitters.get(port);
    if (!em) {
      const e = new EventEmitter();
      em = e;
      emitters.set(port, e);
      port.addEventListener('message', (m) => e.emit('message', m.data));
      port.addEventListener('messageerror', (m) => e.emit('messageerror', m.data));
    }
    return em;
  };
  type Fn = (...a: unknown[]) => unknown;
  for (const name of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener'] as const) {
    P[name] = function (this: MessagePort, event: string, fn: Fn) {
      emitterOf(this)[name](event, fn);
      if (event === 'message') this.start();
      return this;
    };
  }
  for (const name of ['off', 'removeListener'] as const) {
    P[name] = function (this: MessagePort, event: string, fn: Fn) {
      emitters.get(this)?.[name](event, fn);
      return this;
    };
  }
  P.removeAllListeners = function (this: MessagePort, event?: string) {
    emitters.get(this)?.removeAllListeners(event);
    return this;
  };
  P.emit = function (this: MessagePort, event: string, ...args: unknown[]) {
    return emitters.get(this)?.emit(event, ...args) ?? false;
  };
  P.listenerCount = function (this: MessagePort, event: string) {
    return emitters.get(this)?.listenerCount(event) ?? 0;
  };
  P.listeners = function (this: MessagePort, event: string) {
    return emitters.get(this)?.listeners(event) ?? [];
  };
  // Only a port ref()'d explicitly keeps its process alive (see refdPorts).
  P.ref = function (this: MessagePort) {
    if (!closedPorts.has(this)) refdPorts.add(this);
    return this;
  };
  P.unref = function (this: MessagePort) {
    refdPorts.delete(this);
    return this;
  };
  P.hasRef = function (this: MessagePort) {
    return refdPorts.has(this);
  };
  // Node's BroadcastChannel has them too (@nuxt/cli 4 unrefs its error channel).
  const B = BroadcastChannel.prototype as unknown as Record<string, unknown>;
  B.ref = function (this: BroadcastChannel) {
    unrefdBroadcasts.delete(this);
    return this;
  };
  B.unref = function (this: BroadcastChannel) {
    unrefdBroadcasts.add(this);
    return this;
  };
  B.hasRef = function (this: BroadcastChannel) {
    return !unrefdBroadcasts.has(this);
  };
  const broadcast = BroadcastChannel.prototype.postMessage;
  B.postMessage = function (this: BroadcastChannel, message: unknown) {
    return cloningEnv(message, (data) => broadcast.call(this, data));
  };
  const close = MessagePort.prototype.close;
  const closed = (port: MessagePort) => {
    closedPorts.add(port);
    refdPorts.delete(port);
    const cleanups = portCleanups.get(port);
    if (cleanups) {
      portCleanups.delete(port);
      for (const fn of [...cleanups]) {
        try {
          fn();
        } catch {
          // Best-effort abort subscription release; never block native close.
        }
      }
    }
    close.call(port);
    queueMicrotask(() => emitters.get(port)?.emit('close'));
  };
  P.close = function (this: MessagePort) {
    if (closedPorts.has(this)) return;
    // Its peer closes too, as in Node; the browser tells it nothing (no 'close' event), so this does, in
    // the channel: a peer that listens closes once it gets there. Only the program's channels (those with
    // a mailbox): the runtime's own ports may go to code that does not know the message.
    const mb = mailboxes.get(this);
    if (mb) {
      Atomics.store(inbox(mb.sab, mb.side === 0 ? 1 : 0).h, H_CLOSED, 1);
      postMessage.call(this, { [MARK]: { seq: 0, closed: true }, data: undefined } satisfies Wrapped, []);
    }
    closed(this);
  };
  peerClosed = (port) => {
    if (!closedPorts.has(port)) closed(port);
  };
}
