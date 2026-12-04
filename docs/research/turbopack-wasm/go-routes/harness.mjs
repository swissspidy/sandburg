// Spike: serve a wasip1 Go program's net.FileListener (fd 3) from a real TCP server.
//   GOOS=wasip1 GOARCH=wasm go build -o server.wasm . && node harness.mjs server.wasm 8787
// The program runs in a worker; its socket calls (sock_accept, fd_read/fd_write on connections,
// poll_oneoff) are synchronous requests to the main thread, which owns the TCP server.
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import net from 'node:net';
import { readFileSync } from 'node:fs';

const EAGAIN = 6, EBADF = 8;
if (isMainThread) {
  const port = Number(process.argv[3] ?? 8787);
  const ctl = new Int32Array(new SharedArrayBuffer(8));
  const data = new SharedArrayBuffer(1 << 20);
  const pending = []; // accepted sockets not yet handed to Go
  const conns = new Map(); // fd -> { sock, chunks: Buffer[], ended }
  let nextFd = 10;
  let waiter = null; // a poll_oneoff waiting for readiness
  const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
  net.createServer((sock) => { pending.push(sock); wake(); }).listen(port, '127.0.0.1');
  const worker = new Worker(new URL(import.meta.url), { workerData: { ctl: ctl.buffer, data, file: process.argv[2], port }, stdout: false });
  const reply = (obj, bytes) => {
    const json = Buffer.from(JSON.stringify(obj));
    const u8 = new Uint8Array(data);
    new DataView(data).setUint32(0, json.length, true);
    u8.set(json, 4);
    if (bytes) { new DataView(data).setUint32(4 + json.length, bytes.length, true); u8.set(bytes, 8 + json.length); }
    Atomics.store(ctl, 0, 1); Atomics.notify(ctl, 0);
  };
  const ready = (s) => s.type === 'read' ? (s.fd === 3 ? pending.length > 0 : (conns.get(s.fd)?.chunks.length > 0 || conns.get(s.fd)?.ended)) : true;
  worker.on('message', (m) => {
    switch (m.op) {
      case 'accept': {
        const sock = pending.shift();
        if (!sock) return reply({ errno: EAGAIN });
        const fd = nextFd++;
        const c = { sock, chunks: [], ended: false };
        sock.on('data', (b) => { c.chunks.push(b); wake(); });
        sock.on('end', () => { c.ended = true; wake(); });
        sock.on('error', () => { c.ended = true; wake(); });
        conns.set(fd, c);
        return reply({ errno: 0, fd });
      }
      case 'read': {
        const c = conns.get(m.fd);
        if (!c) return reply({ errno: EBADF });
        if (!c.chunks.length) return c.ended ? reply({ errno: 0 }, Buffer.alloc(0)) : reply({ errno: EAGAIN });
        let buf = Buffer.concat(c.chunks); const out = buf.subarray(0, m.max); c.chunks = buf.length > m.max ? [buf.subarray(m.max)] : [];
        return reply({ errno: 0 }, out);
      }
      case 'write': { const c = conns.get(m.fd); if (!c) return reply({ errno: EBADF }); c.sock.write(Buffer.from(m.bytes)); return reply({ errno: 0 }); }
      case 'close': case 'shutdown': { const c = conns.get(m.fd); if (c) { c.sock.end(); if (m.op === 'close') conns.delete(m.fd); } return reply({ errno: 0 }); }
      case 'poll': {
        // Reply at once when a socket is ready, else when one becomes ready or the clock runs out.
        const fds = m.subs.filter((s) => s.type !== 'clock');
        const clock = m.subs.find((s) => s.type === 'clock');
        const nowReady = () => fds.filter(ready).map((s) => s.i);
        if (nowReady().length) return reply({ ready: nowReady() });
        let timer;
        const finish = (list) => { clearTimeout(timer); waiter = null; reply({ ready: list }); };
        if (clock) timer = setTimeout(() => finish(nowReady().concat(clock.i)), Math.max(0, clock.ms));
        const check = () => { const list = nowReady(); if (list.length) finish(list); else waiter = check; };
        waiter = check;
        return;
      }
    }
  });
  worker.stdout?.pipe(process.stdout);
  worker.on('error', (e) => { console.error('worker error', e); process.exit(1); });
} else {
  const { WASI } = await import('node:wasi');
  const ctl = new Int32Array(workerData.ctl);
  const rpc = (msg) => {
    Atomics.store(ctl, 0, 0); parentPort.postMessage(msg); Atomics.wait(ctl, 0, 0);
    const dv = new DataView(workerData.data); const n = dv.getUint32(0, true);
    const obj = JSON.parse(Buffer.from(workerData.data, 4, n).toString());
    if (msg.op === 'read' && obj.errno === 0) { const m = dv.getUint32(4 + n, true); obj.bytes = new Uint8Array(workerData.data, 8 + n, m).slice(); }
    return obj;
  };
  const wasi = new WASI({ version: 'preview1', env: { __NEXT_GO_TOKEN: 'tok', PORT: String(workerData.port) }, args: ['server'] });
  const base = wasi.wasiImport; let mem;
  const isSock = (fd) => fd === 3 || fd >= 10;
  const iovs = (ptr, len) => { const dv = new DataView(mem.buffer); return Array.from({ length: len }, (_, i) => new Uint8Array(mem.buffer, dv.getUint32(ptr + i * 8, true), dv.getUint32(ptr + i * 8 + 4, true))); };
  const imp = {
    ...base,
    fd_fdstat_get(fd, ptr) {
      if (!isSock(fd)) return base.fd_fdstat_get(fd, ptr);
      const dv = new DataView(mem.buffer); dv.setUint8(ptr, 6); dv.setUint16(ptr + 2, 0, true); dv.setBigUint64(ptr + 8, 0xffffffffn, true); dv.setBigUint64(ptr + 16, 0xffffffffn, true); return 0;
    },
    fd_fdstat_set_flags(fd, flags) { return isSock(fd) ? 0 : base.fd_fdstat_set_flags(fd, flags); },
    sock_accept(fd, flags, out) { const r = rpc({ op: 'accept' }); if (!r.errno) new DataView(mem.buffer).setUint32(out, r.fd, true); return r.errno; },
    sock_shutdown(fd) { return rpc({ op: 'shutdown', fd }).errno; },
    fd_close(fd) { return isSock(fd) ? rpc({ op: 'close', fd }).errno : base.fd_close(fd); },
    fd_read(fd, iov, len, nread) {
      if (!isSock(fd)) return base.fd_read(fd, iov, len, nread);
      const bufs = iovs(iov, len); const max = bufs.reduce((a, b) => a + b.length, 0);
      const r = rpc({ op: 'read', fd, max }); if (r.errno) return r.errno;
      let off = 0; for (const b of bufs) { const n = Math.min(b.length, r.bytes.length - off); b.set(r.bytes.subarray(off, off + n)); off += n; }
      new DataView(mem.buffer).setUint32(nread, off, true); return 0;
    },
    fd_write(fd, iov, len, nw) {
      if (!isSock(fd)) return base.fd_write(fd, iov, len, nw);
      const bytes = Buffer.concat(iovs(iov, len).map((b) => Buffer.from(b)));
      const r = rpc({ op: 'write', fd, bytes }); if (!r.errno) new DataView(mem.buffer).setUint32(nw, bytes.length, true); return r.errno;
    },
    poll_oneoff(inp, out, n, nev) {
      const dv = new DataView(mem.buffer); const subs = [];
      for (let i = 0; i < n; i++) {
        const p = inp + i * 48; const tag = dv.getUint8(p + 8);
        if (tag === 0) { const t = dv.getBigUint64(p + 24, true); const abs = dv.getUint16(p + 40, true) & 1; subs.push({ i, type: 'clock', ms: abs ? Number((t - process.hrtime.bigint()) / 1000000n) : Number(t / 1000000n) }); }
        else subs.push({ i, type: tag === 1 ? 'read' : 'write', fd: dv.getUint32(p + 16, true) });
      }
      const r = rpc({ op: 'poll', subs });
      r.ready.forEach((i, k) => {
        const p = inp + i * 48, e = out + k * 32;
        dv.setBigUint64(e, dv.getBigUint64(p, true), true); dv.setUint16(e + 8, 0, true); dv.setUint8(e + 10, dv.getUint8(p + 8)); dv.setBigUint64(e + 16, 1n, true); dv.setUint16(e + 24, 0, true);
      });
      dv.setUint32(nev, r.ready.length, true); return 0;
    },
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(workerData.file), { wasi_snapshot_preview1: imp });
  mem = instance.exports.memory;
  wasi.start(instance);
}
