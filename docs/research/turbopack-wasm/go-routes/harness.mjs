// Spike: serve a wasip1 Go program's net.FileListener (fd 3) from an HTTP server, under Node or in
// Sandburg's runtime (as a project's `node harness.mjs server.wasm.gz 3000`):
//   GOOS=wasip1 GOARCH=wasm go build -o server.wasm . && node harness.mjs server.wasm 8787
// The program runs in a worker; its socket calls (sock_accept, fd_read/fd_write on connections,
// poll_oneoff) are synchronous requests to the main thread, which owns the server. The runtime's HTTP
// is message-level, so each request reaches Go as one connection carrying HTTP/1.1 bytes. A .gz file
// is unpacked first (a project file is 5 MB at most).
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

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
  // The runtime's HTTP is message-level: each request becomes a connection carrying HTTP/1.1 bytes,
  // with Connection: close, and Go's reply is parsed back when Go closes it.
  const srv = http.createServer((req, res) => {
    const body = [];
    req.on('data', (b) => body.push(b));
    req.on('end', () => {
      const payload = Buffer.concat(body);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^(connection|transfer-encoding|content-length|keep-alive)$/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      lines.push('Connection: close');
      if (payload.length || !/^(GET|HEAD)$/.test(req.method)) lines.push(`Content-Length: ${payload.length}`);
      const out = [];
      const sock = {
        write(b) { out.push(Buffer.from(b)); },
        end() { respond(res, req.method, Buffer.concat(out)); },
      };
      pending.push({ sock, request: Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), payload]) });
      wake();
    });
  });
  const respond = (res, method, raw) => {
    const head = raw.indexOf('\r\n\r\n');
    if (head < 0) { res.writeHead(502); return res.end(); }
    const [status, ...headerLines] = raw.subarray(0, head).toString('latin1').split('\r\n');
    const code = Number(status.split(' ')[1]);
    const headers = [];
    let chunked = false;
    for (const l of headerLines) { const k = l.slice(0, l.indexOf(':')), v = l.slice(l.indexOf(':') + 1).trim(); if (/^transfer-encoding$/i.test(k)) { chunked = /chunked/i.test(v); continue; } if (/^(connection|content-length|keep-alive)$/i.test(k)) continue; headers.push(k, v); }
    let body = raw.subarray(head + 4);
    if (chunked) {
      const parts = []; let i = 0;
      for (;;) { const nl = body.indexOf('\r\n', i); const n = parseInt(body.subarray(i, nl).toString(), 16); if (!n) break; parts.push(body.subarray(nl + 2, nl + 2 + n)); i = nl + 2 + n + 2; }
      body = Buffer.concat(parts);
    }
    res.writeHead(code, headers);
    res.end(method === 'HEAD' ? undefined : body);
  };
  srv.listen(port, '127.0.0.1');
  const worker = new Worker(new URL(import.meta.url), { workerData: { ctl: ctl.buffer, data, file: process.argv[2], port } });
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
        const next = pending.shift();
        if (!next) return reply({ errno: EAGAIN });
        const fd = nextFd++;
        conns.set(fd, { sock: next.sock, chunks: [next.request], ended: true, closed: false });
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
      case 'close': case 'shutdown': { const c = conns.get(m.fd); if (c && !c.closed) { c.closed = true; c.sock.end(); } if (c && m.op === 'close') conns.delete(m.fd); return reply({ errno: 0 }); }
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
  const { instance } = await WebAssembly.instantiate((workerData.file.endsWith('.gz') ? gunzipSync : (b) => b)(readFileSync(workerData.file)), { wasi_snapshot_preview1: imp });
  mem = instance.exports.memory;
  wasi.start(instance);
}
