import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WsClientCodec } from '../../src/node-runtime/websocket.ts';
import { wasiLauncher } from '../../src/node-runtime/wasi-program.ts';

function serverFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const header = payload.length < 126
    ? [0x80 | opcode, payload.length]
    : payload.length < 65536
      ? [0x80 | opcode, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]
      : [0x80 | opcode, 127, 0, 0, 0, 0, (payload.length >>> 24) & 0xff, (payload.length >>> 16) & 0xff, (payload.length >>> 8) & 0xff, payload.length & 0xff];
  const out = new Uint8Array(header.length + payload.length);
  out.set(header);
  out.set(payload, header.length);
  return out;
}

const HANDSHAKE_OK = new TextEncoder().encode('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');

test('WsClientCodec: server-initiated close whose reply synchronously ends the socket closes cleanly once', () => {
  const closed: Array<{ code: number; reason: string; wasClean: boolean }> = [];
  let replies = 0;
  let codec: WsClientCodec;
  codec = new WsClientCodec({
    accept: () => {},
    reject: () => {
      assert.fail('unexpected reject');
    },
    message: () => {},
    reply: () => {
      replies++;
      // Synchronous reentrant close of the underlying socket while echoing the close frame.
      codec.end();
    },
    closed: (code, reason, wasClean) => closed.push({ code, reason, wasClean }),
  });

  codec.receive(HANDSHAKE_OK);
  assert.equal(codec.isOpen, true);

  const reasonBytes = new TextEncoder().encode('bye');
  const closeBody = new Uint8Array(2 + reasonBytes.length);
  closeBody[0] = (1001 >> 8) & 0xff;
  closeBody[1] = 1001 & 0xff;
  closeBody.set(reasonBytes, 2);
  codec.receive(serverFrame(0x8, closeBody));

  assert.equal(replies, 1);
  assert.deepEqual(closed, [{ code: 1001, reason: 'bye', wasClean: true }]);
});

test('WsClientCodec: oversized frame buffer is released once fully consumed', () => {
  const received: number[] = [];
  const codec = new WsClientCodec({
    accept: () => {},
    reject: () => assert.fail('unexpected reject'),
    message: (data) => received.push(typeof data === 'string' ? data.length : data.length),
    reply: () => {},
    closed: () => {},
  });

  codec.receive(HANDSHAKE_OK);
  codec.receive(serverFrame(0x2, new Uint8Array(128 * 1024)));
  assert.deepEqual(received, [128 * 1024]);
  const internal = codec as unknown as { buffer: Uint8Array };
  assert.equal(internal.buffer.length, 0);
});

test('wasiLauncher: poll_oneoff rearms timer on early callback and delays above 2^31-1 ms', (t) => {
  let fakeNow = 1_000;
  t.mock.method(Date, 'now', () => fakeNow);

  const origArgv = process.argv;
  const origListen = process.env.SANDBURG_WASI_LISTEN;
  process.argv = ['node', '/app/tool.wasm'];
  process.env.SANDBURG_WASI_LISTEN = '0';

  const scheduled: Array<{ fn: () => void; delay: number; cleared: boolean }> = [];
  let spawned: (EventEmitter & { workerData: { ctl: SharedArrayBuffer; data: SharedArrayBuffer } }) | null = null;

  const recordWorker = (w: EventEmitter & { workerData: { ctl: SharedArrayBuffer; data: SharedArrayBuffer } }) => {
    spawned = w;
  };

  class FakeWorker extends EventEmitter {
    workerData: { ctl: SharedArrayBuffer; data: SharedArrayBuffer };
    constructor(_code: string, opts: { workerData: { ctl: SharedArrayBuffer; data: SharedArrayBuffer } }) {
      super();
      this.workerData = opts.workerData;
      recordWorker(this);
    }
  }

  const fakeTimers = {
    setTimeout(fn: () => void, delay: number) {
      const handle = { fn, delay, cleared: false };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout(handle?: { cleared: boolean }) {
      if (handle) handle.cleared = true;
    },
  };

  try {
    wasiLauncher((id: string) => {
      if (id === 'worker_threads') return { Worker: FakeWorker };
      if (id === 'http') return {};
      if (id === 'buffer') return { Buffer };
      if (id === 'timers') return fakeTimers;
      throw new Error(`unexpected module: ${id}`);
    });

    assert.ok(spawned);
    const worker = spawned as EventEmitter & { workerData: { ctl: SharedArrayBuffer; data: SharedArrayBuffer } };
    const ctl = new Int32Array(worker.workerData.ctl);
    const { data } = worker.workerData;
    const readReply = () => {
      const len = new DataView(data).getUint32(0, true);
      return JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, len))) as { ready: number[] };
    };

    // Delay > 2^31 - 1 ms, plus an early callback before due time must not reply prematurely.
    const longDelay = 2 ** 31 + 5_000;
    Atomics.store(ctl, 0, 0);
    worker.emit('message', { op: 'poll', subs: [{ type: 'clock', i: 7, ms: longDelay }] });

    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 2 ** 31 - 1);
    assert.equal(Atomics.load(ctl, 0), 0);

    // Timer fires early (before deadline): must send no reply and rearm for the remaining time.
    fakeNow += 2 ** 31 - 1;
    scheduled[0].fn();
    assert.equal(Atomics.load(ctl, 0), 0);
    assert.equal(scheduled.length, 2);
    assert.equal(scheduled[1].delay, 5_001);

    // Timer fires early again (still 1 ms left): still no reply, rearms again.
    fakeNow += 5_000;
    scheduled[1].fn();
    assert.equal(Atomics.load(ctl, 0), 0);
    assert.equal(scheduled.length, 3);
    assert.equal(scheduled[2].delay, 1);

    // Now the deadline arrives: sends the ready clock event.
    fakeNow += 1;
    scheduled[2].fn();
    assert.equal(Atomics.load(ctl, 0), 1);
    assert.deepEqual(readReply(), { ready: [7] });
  } finally {
    process.argv = origArgv;
    if (origListen === undefined) delete process.env.SANDBURG_WASI_LISTEN;
    else process.env.SANDBURG_WASI_LISTEN = origListen;
    process.stdin.removeAllListeners('data');
    process.stdin.removeAllListeners('end');
    process.stdin.pause();
  }
});
