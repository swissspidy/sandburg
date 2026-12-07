/**
 * child_process for WebAssembly programs (wasip1): `spawn('/app/bin/tool.wasm', args)`, or a file
 * without the extension that starts with WebAssembly's magic bytes, runs `wasiLauncher` as the
 * child's Node program (child-process.ts), so its stdio, exit code and kill() are a child process's.
 * Next.js' Go routes are such programs (docs/research/turbopack-wasm/README.md#go-routes-routego).
 *
 * The launcher is source text for the child (`(${wasiLauncher})(require)`): it must not use anything from
 * this module's scope. Its process runs the program in a worker thread, under the runtime's
 * node:wasi with the file system at `/` and `PWD` the child's cwd (Go resolves relative paths with
 * it). The worker blocks in the program, so its calls that wait (stdin, a socket) are synchronous
 * requests to the process's thread, answered through shared memory:
 * - stdin: what the child's stdin receives, until it ends (Next.js ends a Go route by closing it).
 * - For a program that accepts connections (it imports wasi's sock_accept, as a Go program that serves
 *   HTTP does), or any with SANDBURG_WASI_LISTEN=1 (=0: none), a listening socket,
 *   fd $SANDBURG_LISTEN_FD (above any file the program opens), behind an HTTP server
 *   on port $SANDBURG_LISTEN_PORT (Go: net.FileListener(os.NewFile(fd, …))). The runtime's HTTP is
 *   message-level, so each request reaches the program as one connection carrying HTTP/1.1 bytes,
 *   with Connection: close, and its reply is parsed when it closes the connection.
 */

/** Whether a file's first bytes are WebAssembly's magic number (`\0asm`). */
export function isWasm(head: Uint8Array): boolean {
  return head.length >= 4 && head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d;
}

/** The child's program: process.argv[1] is the WebAssembly file, the rest its arguments. */
export function wasiLauncher(load: (id: string) => unknown): void {
  const { Worker } = load('worker_threads') as typeof import('worker_threads');
  const http = load('http') as typeof import('http');
  const { Buffer } = load('buffer') as typeof import('buffer');
  const timers = load('timers') as typeof import('timers');
  const [file, ...args] = process.argv.slice(1);
  const EAGAIN = 6;
  const EBADF = 8;
  // Sockets' fds are far above the files the program opens (WASI hands out the lowest free fd).
  const SOCKETS = 0x40000000;
  // What one reply carries: a read asks for at most this much, and the rest stays queued.
  const READ_MAX = (1 << 20) - 1024;
  // The worker's request: ctl[0] is 0 while it waits, 1 once the reply is in `data`.
  const ctl = new Int32Array(new SharedArrayBuffer(8));
  const data = new SharedArrayBuffer(1 << 20);
  const reply = (obj: object, bytes?: Uint8Array) => {
    const json = new TextEncoder().encode(JSON.stringify(obj));
    const view = new DataView(data);
    const u8 = new Uint8Array(data);
    const room = data.byteLength - 8 - json.length;
    const body = bytes && bytes.length > room ? bytes.subarray(0, room) : bytes;
    view.setUint32(0, json.length, true);
    u8.set(json, 4);
    view.setUint32(4 + json.length, body?.length ?? 0, true);
    if (body) u8.set(body, 8 + json.length);
    Atomics.store(ctl, 0, 1);
    Atomics.notify(ctl, 0);
  };

  // stdin, as it arrives.
  const stdin: Buffer[] = [];
  let stdinEnded = false;
  // Connections: fd -> request bytes still to read, and the reply so far.
  interface Conn { input: Buffer[]; output: Buffer[]; closed: boolean; done(raw: Buffer): void }
  const conns = new Map<number, Conn>();
  const accepted: Conn[] = [];
  let nextFd = SOCKETS + 1;
  let listenerClosed = false;
  let waiting: (() => void) | null = null;
  const wake = () => {
    const w = waiting;
    waiting = null;
    w?.();
  };
  process.stdin.on('data', (b: Buffer) => {
    stdin.push(Buffer.from(b));
    wake();
  });
  process.stdin.on('end', () => {
    stdinEnded = true;
    wake();
  });

  const respond = (res: import('http').ServerResponse, method: string, raw: Buffer) => {
    // Interim responses (1xx, such as 103 Early Hints) come before the final one.
    while (/^HTTP\/1\.[01] 1\d\d /.test(raw.subarray(0, 16).toString('latin1'))) {
      const end = raw.indexOf('\r\n\r\n');
      if (end < 0) break;
      raw = raw.subarray(end + 4);
    }
    const head = raw.indexOf('\r\n\r\n');
    if (head < 0) {
      res.writeHead(502);
      res.end();
      return;
    }
    const [status, ...lines] = raw.subarray(0, head).toString('latin1').split('\r\n');
    const headers: string[] = [];
    let chunked = false;
    for (const line of lines) {
      const colon = line.indexOf(':');
      const name = line.slice(0, colon);
      const value = line.slice(colon + 1).trim();
      if (/^transfer-encoding$/i.test(name)) chunked = /chunked/i.test(value);
      else if (!/^(connection|content-length|keep-alive)$/i.test(name)) headers.push(name, value);
    }
    let body = raw.subarray(head + 4);
    if (chunked) {
      const parts: Buffer[] = [];
      for (let i = 0; ; ) {
        const nl = body.indexOf('\r\n', i);
        const size = nl < 0 ? 0 : parseInt(body.subarray(i, nl).toString('latin1'), 16);
        if (!(size > 0)) break;
        parts.push(body.subarray(nl + 2, nl + 2 + size));
        i = nl + 2 + size + 2;
      }
      body = Buffer.concat(parts);
    }
    res.writeHead(Number(status.split(' ')[1]) || 502, headers);
    res.end(method === 'HEAD' ? undefined : body);
  };

  const ready = (sub: { type: string; fd?: number }) => {
    if (sub.type !== 'read') return true;
    if (sub.fd === 0) return stdin.length > 0 || stdinEnded;
    if (sub.fd === listenFd) return accepted.length > 0 || listenerClosed;
    // A connection has its whole request from the start, then its end.
    return true;
  };
  const take = (chunks: Buffer[], asked: number) => {
    const max = Math.min(asked, READ_MAX);
    const all = Buffer.concat(chunks);
    chunks.length = 0;
    if (all.length > max) chunks.push(all.subarray(max));
    return all.subarray(0, max);
  };

  /** Whether the module imports wasi's sock_accept: whether it can accept connections at all. */
  const acceptsConnections = (bytes: Uint8Array) => {
    let at = 8;
    const leb = () => {
      let value = 0;
      for (let shift = 0; ; shift += 7) {
        const byte = bytes[at++];
        value += (byte & 0x7f) * 2 ** shift;
        if (!(byte & 0x80) || at >= bytes.length) return value;
      }
    };
    const name = new TextEncoder().encode('sock_accept');
    while (at < bytes.length) {
      const id = bytes[at++];
      const size = leb();
      // The import section (2): the names it lists include the function's.
      if (id === 2) return Buffer.from(bytes.buffer, bytes.byteOffset + at, Math.min(size, bytes.length - at)).includes(name);
      at += size;
    }
    return false;
  };
  const listenVar = process.env.SANDBURG_WASI_LISTEN;
  const listen = listenVar === '1' || (listenVar !== '0' && acceptsConnections((load('fs') as typeof import('fs')).readFileSync(file)));
  const listenFd = listen ? SOCKETS : -1;
  const start = (port: number | null) => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), PWD: process.cwd() };
    delete env.SANDBURG_WASI_LISTEN;
    if (port !== null) Object.assign(env, { SANDBURG_LISTEN_FD: String(listenFd), SANDBURG_LISTEN_PORT: String(port) });
    const worker = new Worker(`(${wasiWorker})(require)`, { eval: true, workerData: { ctl: ctl.buffer, data, file, args, env, listenFd, sockets: SOCKETS } });
    worker.on('message', (m: { op: string; fd?: number; how?: number; max?: number; bytes?: Uint8Array; code?: number; subs?: { i: number; type: string; fd?: number; ms?: number }[] }) => {
      switch (m.op) {
        case 'exit':
          return process.exit(m.code);
        case 'stdin':
          if (stdin.length) return reply({ errno: 0 }, take(stdin, m.max!));
          return stdinEnded ? reply({ errno: 0 }, new Uint8Array(0)) : reply({ errno: EAGAIN });
        case 'accept': {
          if (listenerClosed) return reply({ errno: EBADF });
          const conn = accepted.shift();
          if (!conn) return reply({ errno: EAGAIN });
          const fd = nextFd++;
          conns.set(fd, conn);
          return reply({ errno: 0, fd });
        }
        case 'read': {
          const conn = conns.get(m.fd!);
          if (!conn) return reply({ errno: EBADF });
          if (conn.input.length) return reply({ errno: 0 }, take(conn.input, m.max!));
          return reply({ errno: 0 }, new Uint8Array(0));
        }
        case 'write': {
          const conn = conns.get(m.fd!);
          if (!conn) return reply({ errno: EBADF });
          conn.output.push(Buffer.from(m.bytes!));
          return reply({ errno: 0 });
        }
        case 'shutdown':
        case 'close': {
          if (m.fd === listenFd) {
            // Requests not accepted yet get no answer from the program.
            if (m.op === 'close') listenerClosed = true;
            for (const conn of listenerClosed ? accepted.splice(0) : []) conn.done(Buffer.alloc(0));
            return reply({ errno: 0 });
          }
          const conn = conns.get(m.fd!);
          // The reply is complete once the program stops sending (shutdown's SHUT_WR, 2) or closes.
          if (conn && !conn.closed && (m.op === 'close' || (m.how! & 2) !== 0)) {
            conn.closed = true;
            conn.done(Buffer.concat(conn.output));
          }
          if (m.op === 'close') conns.delete(m.fd!);
          return reply({ errno: 0 });
        }
        case 'poll': {
          const fds = m.subs!.filter((s) => s.type !== 'clock');
          const start = Date.now();
          const clocks = m.subs!.filter((s) => s.type === 'clock').map((s) => ({ i: s.i, at: start + Math.max(0, s.ms!) }));
          // The ready descriptors, and every clock that is due.
          const now = () => {
            const t = Date.now();
            const fired = clocks.filter((c) => c.at <= t).map((c) => c.i);
            const list = fds.filter(ready).map((s) => s.i);
            return list.length || fired.length ? list.concat(fired) : [];
          };
          if (now().length) return reply({ ready: now() });
          let timer: ReturnType<typeof timers.setTimeout> | undefined;
          const finish = (list: number[]) => {
            timers.clearTimeout(timer);
            waiting = null;
            reply({ ready: list });
          };
          const arm = () => {
            if (!clocks.length) return;
            const delay = Math.max(0, Math.min(...clocks.map((c) => c.at)) - Date.now());
            timer = timers.setTimeout(() => {
              const list = now();
              if (list.length) finish(list);
              else arm();
            }, Math.min(delay, 2 ** 31 - 1));
          };
          arm();
          const check = () => {
            const list = now();
            if (list.length) finish(list);
            else waiting = check;
          };
          waiting = check;
          return;
        }
      }
    });
    worker.on('error', (error: Error) => {
      process.stderr.write(`${file}: ${error.message}\n`);
      process.exit(1);
    });
  };
  if (!listen) start(null);
  else {
    const server = http.createServer((req, res) => {
      const body: Buffer[] = [];
      req.on('data', (b: Buffer) => body.push(Buffer.from(b)));
      req.on('end', () => {
        const payload = Buffer.concat(body);
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) if (!/^(connection|transfer-encoding|content-length|keep-alive)$/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        lines.push('Connection: close');
        if (payload.length || !/^(GET|HEAD)$/.test(req.method!)) lines.push(`Content-Length: ${payload.length}`);
        if (listenerClosed) {
          res.writeHead(502);
          res.end();
          return;
        }
        const conn: Conn = { input: [Buffer.from(`${lines.join('\r\n')}\r\n\r\n`), payload], output: [], closed: false, done: (raw) => respond(res, req.method!, raw) };
        accepted.push(conn);
        // A client that goes away before the program accepts its request: drop the request.
        res.on('close', () => {
          const i = accepted.indexOf(conn);
          if (i >= 0) accepted.splice(i, 1);
        });
        wake();
      });
    });
    server.listen(0, '127.0.0.1', () => start((server.address() as import('net').AddressInfo).port));
  }

  /** The worker: runs the program; its waiting calls are requests to the process's thread. */
  function wasiWorker(load: (id: string) => unknown): void {
    const { workerData, parentPort } = load('worker_threads') as typeof import('worker_threads');
    const { WASI } = load('node:wasi') as typeof import('wasi');
    const fs = load('fs') as typeof import('fs');
    const { Buffer } = load('buffer') as typeof import('buffer');
    const { ctl: ctlBuffer, data, file, args, env, listenFd, sockets } = workerData as { ctl: SharedArrayBuffer; data: SharedArrayBuffer; file: string; args: string[]; env: Record<string, string>; listenFd: number; sockets: number };
    const ctl = new Int32Array(ctlBuffer);
    const request = (msg: object) => {
      Atomics.store(ctl, 0, 0);
      parentPort!.postMessage(msg);
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const view = new DataView(data);
      const n = view.getUint32(0, true);
      const obj = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, n).slice())) as { errno?: number; fd?: number; ready?: number[] };
      const m = view.getUint32(4 + n, true);
      return { ...obj, bytes: new Uint8Array(data, 8 + n, m).slice() };
    };
    const wasi = new WASI({ version: 'preview1', args: [file, ...args], env, preopens: { '/': '/' }, returnOnExit: true } as never);
    const base = (wasi as unknown as { wasiImport: Record<string, (...a: number[]) => number> }).wasiImport;
    let memory: WebAssembly.Memory;
    const view = () => new DataView(memory.buffer);
    const isSocket = (fd: number) => fd >= sockets;
    // The listening socket starts out non-blocking, as wasmtime's preopened sockets do: Go polls only an fd
    // whose flags say so (os.NewFile). A program that blocks in accept clears the flag (Rust: set_nonblocking(false)).
    const nonBlocking = new Set<number>(listenFd >= 0 ? [listenFd] : []);
    // Stdin: whether the program saw it as non-blocking (fd_fdstat_get), and whether it asked to block.
    let stdinPolled = false;
    let stdinBlocking = false;
    const iovs = (ptr: number, len: number) => Array.from({ length: len }, (_, i) => new Uint8Array(memory.buffer, view().getUint32(ptr + i * 8, true), view().getUint32(ptr + i * 8 + 4, true)));
    const fill = (iov: number, len: number, bytes: Uint8Array, nread: number) => {
      let off = 0;
      for (const b of iovs(iov, len)) {
        const n = Math.min(b.length, bytes.length - off);
        b.set(bytes.subarray(off, off + n));
        off += n;
      }
      view().setUint32(nread, off, true);
      return 0;
    };
    const imports: Record<string, (...a: number[]) => number> = {
      ...base,
      fd_fdstat_get(fd, ptr) {
        if (fd === 0) {
          // Stdin reads as non-blocking to a program that looks (Go's os.Stdin, which then polls it
          // and runs its other goroutines meanwhile: wasm has one thread, and a read that blocked
          // would stop them all). A program that only reads it (Rust's) blocks, as on a pipe.
          const errno = base.fd_fdstat_get(fd, ptr);
          if (errno === 0 && !stdinBlocking) {
            stdinPolled = true;
            view().setUint16(ptr + 2, view().getUint16(ptr + 2, true) | 4, true);
          }
          return errno;
        }
        if (!isSocket(fd)) return base.fd_fdstat_get(fd, ptr);
        const v = view();
        v.setUint8(ptr, 6); // a stream socket
        v.setUint16(ptr + 2, nonBlocking.has(fd) ? 4 : 0, true);
        v.setBigUint64(ptr + 8, 0xffffffffn, true);
        v.setBigUint64(ptr + 16, 0xffffffffn, true);
        return 0;
      },
      fd_fdstat_set_flags(fd, flags) {
        if (fd === 0) {
          stdinBlocking = !(flags & 4);
          stdinPolled = !stdinBlocking;
          return 0;
        }
        if (!isSocket(fd)) return base.fd_fdstat_set_flags(fd, flags);
        if (flags & 4) nonBlocking.add(fd);
        else nonBlocking.delete(fd);
        return 0;
      },
      sock_accept(fd, flags, out) {
        if (fd !== listenFd) return 8;
        // Blocking only if the program cleared the socket's non-blocking flag.
        for (;;) {
          const r = request({ op: 'accept' });
          if (r.errno === 6 && !nonBlocking.has(fd)) {
            request({ op: 'poll', subs: [{ i: 0, type: 'read', fd }] });
            continue;
          }
          if (!r.errno) {
            view().setUint32(out, r.fd!, true);
            if (flags & 4) nonBlocking.add(r.fd!);
          }
          return r.errno!;
        }
      },
      sock_shutdown(fd, how) {
        return isSocket(fd) ? request({ op: 'shutdown', fd, how }).errno! : base.sock_shutdown(fd, how);
      },
      fd_close(fd) {
        nonBlocking.delete(fd);
        return isSocket(fd) ? request({ op: 'close', fd }).errno! : base.fd_close(fd);
      },
      fd_read(fd, iov, len, nread) {
        if (fd !== 0 && !isSocket(fd)) return base.fd_read(fd, iov, len, nread);
        const max = iovs(iov, len).reduce((a, b) => a + b.length, 0);
        // stdin blocks until it has something or ends, as a pipe does.
        for (;;) {
          const r = request(fd === 0 ? { op: 'stdin', max } : { op: 'read', fd, max });
          if (r.errno === 6 && fd === 0 && !stdinPolled) {
            request({ op: 'poll', subs: [{ i: 0, type: 'read', fd: 0 }] });
            continue;
          }
          return r.errno ? r.errno : fill(iov, len, r.bytes, nread);
        }
      },
      fd_write(fd, iov, len, nwritten) {
        if (fd !== 1 && fd !== 2 && !isSocket(fd)) return base.fd_write(fd, iov, len, nwritten);
        const chunks = iovs(iov, len);
        const bytes = new Uint8Array(chunks.reduce((a, b) => a + b.length, 0));
        let off = 0;
        for (const c of chunks) {
          bytes.set(c, off);
          off += c.length;
        }
        if (fd === 1 || fd === 2) (fd === 1 ? process.stdout : process.stderr).write(Buffer.from(bytes));
        else {
          const r = request({ op: 'write', fd, bytes });
          if (r.errno) return r.errno;
        }
        view().setUint32(nwritten, bytes.length, true);
        return 0;
      },
      poll_oneoff(inp, out, n, nevents) {
        const v = view();
        const subs: { i: number; type: string; fd?: number; ms?: number }[] = [];
        for (let i = 0; i < n; i++) {
          const p = inp + i * 48;
          const tag = v.getUint8(p + 8);
          if (tag === 0) {
            const timeout = v.getBigUint64(p + 24, true);
            const absolute = v.getUint16(p + 40, true) & 1;
            let ms = Number(timeout / 1000000n);
            if (absolute) {
              // An absolute deadline is on the clock the program chose (realtime, monotonic, ...): read
              // that clock as the program does, into the first event's slot, which is written below.
              base.clock_time_get(v.getUint32(p + 16, true), 0n as never, out);
              ms = Number((timeout - view().getBigUint64(out, true)) / 1000000n);
            }
            subs.push({ i, type: 'clock', ms });
          } else subs.push({ i, type: tag === 1 ? 'read' : 'write', fd: v.getUint32(p + 16, true) });
        }
        // Files are always ready; a wait on stdin or sockets goes to the process's thread.
        const waits = subs.some((s) => s.type === 'read' && (s.fd === 0 || isSocket(s.fd!)));
        let readyList: number[];
        if (waits || subs.every((s) => s.type === 'clock')) readyList = request({ op: 'poll', subs }).ready!;
        // Ready at once: every file subscription, and any clock already due.
        else readyList = subs.filter((s) => s.type !== 'clock' || s.ms! <= 0).map((s) => s.i);
        const w = view();
        readyList.forEach((i, k) => {
          const p = inp + i * 48;
          const e = out + k * 32;
          w.setBigUint64(e, w.getBigUint64(p, true), true);
          w.setUint16(e + 8, 0, true);
          w.setUint8(e + 10, w.getUint8(p + 8));
          w.setBigUint64(e + 16, 1n, true);
          w.setUint16(e + 24, 0, true);
        });
        w.setUint32(nevents, readyList.length, true);
        return 0;
      },
    };
    const module = new WebAssembly.Module(fs.readFileSync(file));
    const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: imports });
    memory = instance.exports.memory as WebAssembly.Memory;
    let code = 0;
    try {
      code = (wasi as unknown as { start(i: WebAssembly.Instance): number | undefined }).start(instance) ?? 0;
    } catch (error) {
      process.stderr.write(`${file}: ${(error as Error).message}\n`);
      code = 1;
    }
    parentPort!.postMessage({ op: 'exit', code });
  }
}
