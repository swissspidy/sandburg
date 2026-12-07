/**
 * node:wasi for the node runtime (ADR 0012): WASI preview1 from napi-rs's
 * WebAssembly runtime (@tybys/wasm-util), backed by the runtime's own `fs`,
 * so WebAssembly programs see the same files as JavaScript (and, through the
 * shared VFS, as every thread). napi-rs WASI bindings (rolldown, the Astro
 * compiler, oxc, …) load through this in the main thread and in their worker
 * threads. As in Node, `stdin`, `stdout` and `stderr` name the file descriptors that the program's 0, 1
 * and 2 are (a file the parent opened, to capture a program's output); otherwise its output is this
 * process's.
 */

export interface WasiOptions {
  version?: 'preview1' | 'unstable';
  args?: string[];
  env?: Record<string, string | undefined>;
  preopens?: Record<string, string>;
  returnOnExit?: boolean;
  stdin?: number;
  stdout?: number;
  stderr?: number;
}

/** NapiWASI: @napi-rs/wasm-runtime's WASI, a runtime library (RUNTIME_LIBS in libs.ts) the runtime loads for node:wasi. */
export function createWasi(fs: unknown, write: (stream: 'stdout' | 'stderr', text: string) => void, NapiWASI: unknown) {
  class WASI {
    private impl: {
      wasiImport: Record<string, unknown>;
      start(instance: WebAssembly.Instance): number | undefined;
      initialize(instance: WebAssembly.Instance): void;
      getImportObject?(): Record<string, unknown>;
    };
    /** The imports, with the program's 0, 1 and 2 on the descriptors the options name. */
    private imports: Record<string, unknown>;
    private memory: WebAssembly.Memory | null = null;

    constructor(options: WasiOptions = {}) {
      const env = Object.fromEntries(Object.entries(options.env ?? {}).filter(([, v]) => v !== undefined)) as Record<string, string>;
      this.impl = new (NapiWASI as new (o: object) => WASI['impl'])({
        version: options.version ?? 'preview1',
        args: options.args ?? [],
        env,
        preopens: options.preopens ?? {},
        returnOnExit: options.returnOnExit ?? true,
        fs,
        print: (...a: unknown[]) => write('stdout', `${a.join(' ')}\n`),
        printErr: (...a: unknown[]) => write('stderr', `${a.join(' ')}\n`),
      });
      this.imports = this.impl.wasiImport;
      const to: Record<number, number> = {};
      if (options.stdin !== undefined && options.stdin !== 0) to[0] = options.stdin;
      if (options.stdout !== undefined && options.stdout !== 1) to[1] = options.stdout;
      if (options.stderr !== undefined && options.stderr !== 2) to[2] = options.stderr;
      if (Object.keys(to).length) this.imports = { ...this.impl.wasiImport, ...this.redirected(to) };
    }

    /** fd_write, fd_read, and metadata syscalls for redirected stdio descriptors (`to`), through fs. */
    private redirected(to: Record<number, number>) {
      const files = fs as {
        writeSync(fd: number, b: Uint8Array): number;
        readSync(fd: number, b: Uint8Array, o: number, l: number, p: null): number;
        fstatSync?(fd: number, o?: { bigint?: boolean }): { dev: bigint; ino: bigint; size: bigint; atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; isDirectory(): boolean; isCharacterDevice(): boolean };
      };
      const base = this.impl.wasiImport as Record<string, (...a: number[]) => number>;
      // Each iovec: a buffer's address and length, in the program's memory.
      const iovecs = (iovs: number, count: number) => {
        const view = new DataView(this.memory!.buffer);
        return Array.from({ length: count >>> 0 }, (_, i) => new Uint8Array(this.memory!.buffer, view.getUint32((iovs >>> 0) + i * 8, true), view.getUint32((iovs >>> 0) + i * 8 + 4, true)));
      };
      const EBADF = 8;
      const EFAULT = 21;
      const EIO = 29;
      return {
        fd_write: (fd: number, iovs: number, count: number, written: number) => {
          if (!(fd in to) || fd === 0) return base.fd_write(fd, iovs, count, written);
          if (!this.memory) return EBADF;
          const outPtr = written >>> 0;
          let bufs: Uint8Array[];
          try {
            if (outPtr + 4 > this.memory.buffer.byteLength) return EFAULT;
            bufs = iovecs(iovs, count);
          } catch {
            return EFAULT;
          }
          let n = 0;
          try {
            for (const buffer of bufs) {
              for (let at = 0; at < buffer.length; ) at += files.writeSync(to[fd], buffer.subarray(at));
              n += buffer.length;
            }
            new DataView(this.memory.buffer).setUint32(outPtr, n, true);
          } catch {
            return EIO;
          }
          return 0;
        },
        fd_read: (fd: number, iovs: number, count: number, read: number) => {
          if (fd !== 0 || !(0 in to)) return base.fd_read(fd, iovs, count, read);
          if (!this.memory) return EBADF;
          const outPtr = read >>> 0;
          let bufs: Uint8Array[];
          try {
            if (outPtr + 4 > this.memory.buffer.byteLength) return EFAULT;
            bufs = iovecs(iovs, count);
          } catch {
            return EFAULT;
          }
          let n = 0;
          try {
            for (const buffer of bufs) {
              const got = files.readSync(to[0], buffer, 0, buffer.length, null);
              n += got;
              if (got < buffer.length) break;
            }
            new DataView(this.memory.buffer).setUint32(outPtr, n, true);
          } catch {
            return EIO;
          }
          return 0;
        },
        fd_fdstat_get: (fd: number, statPtr: number) => {
          if (!(fd in to) || !files.fstatSync || !this.memory) return base.fd_fdstat_get(fd, statPtr);
          try {
            const st = files.fstatSync(to[fd], { bigint: true });
            const view = new DataView(this.memory.buffer);
            const ptr = statPtr >>> 0;
            const filetype = st.isCharacterDevice() ? 2 : st.isDirectory() ? 3 : 4;
            view.setUint8(ptr, filetype);
            view.setUint16(ptr + 2, 0, true);
            const rights = fd === 0 ? 0x2n : 0x40n;
            view.setBigUint64(ptr + 8, rights, true);
            view.setBigUint64(ptr + 16, rights, true);
            return 0;
          } catch {
            return EBADF;
          }
        },
        fd_filestat_get: (fd: number, statPtr: number) => {
          if (!(fd in to) || !files.fstatSync || !this.memory) return base.fd_filestat_get(fd, statPtr);
          try {
            const st = files.fstatSync(to[fd], { bigint: true });
            const view = new DataView(this.memory.buffer);
            const ptr = statPtr >>> 0;
            view.setBigUint64(ptr, st.dev, true);
            view.setBigUint64(ptr + 8, st.ino, true);
            view.setUint8(ptr + 16, st.isCharacterDevice() ? 2 : st.isDirectory() ? 3 : 4);
            view.setBigUint64(ptr + 24, 1n, true);
            view.setBigUint64(ptr + 32, st.size, true);
            view.setBigUint64(ptr + 40, st.atimeNs, true);
            view.setBigUint64(ptr + 48, st.mtimeNs, true);
            view.setBigUint64(ptr + 56, st.ctimeNs, true);
            return 0;
          } catch {
            return EBADF;
          }
        },
        // Once the program closes one, it is the base's again, which answers EBADF for it.
        fd_close: (fd: number) => {
          const result = base.fd_close(fd);
          if (result === 0) delete to[fd];
          return result;
        },
      };
    }

    get wasiImport() {
      return this.imports;
    }

    getImportObject() {
      if (this.imports !== this.impl.wasiImport) return { wasi_snapshot_preview1: this.imports };
      return this.impl.getImportObject?.() ?? { wasi_snapshot_preview1: this.impl.wasiImport };
    }

    start(instance: WebAssembly.Instance) {
      this.memory = (instance.exports.memory as WebAssembly.Memory | undefined) ?? null;
      return this.impl.start(instance);
    }

    initialize(instance: WebAssembly.Instance) {
      this.memory = (instance.exports.memory as WebAssembly.Memory | undefined) ?? null;
      return this.impl.initialize(instance);
    }
  }
  return { WASI };
}
