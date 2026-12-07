/**
 * zlib's gzip, deflate and raw deflate streams (createGzip, createGunzip, createDeflate, …) and
 * their callback forms, on the browser's native CompressionStream / DecompressionStream. The
 * JavaScript port (browserify-zlib) takes seconds for tens of megabytes; webpack gzips its
 * persistent cache this way (Next.js' dev cache is 35–44 MB). The output is valid gzip/deflate, but
 * not byte for byte what Node's zlib makes at a given level; options such as level are not applied.
 * The synchronous functions (gzipSync, …) stay on the JavaScript port: there is no synchronous
 * native API.
 *
 * A native compressor cannot flush: CompressionStream has no Z_SYNC_FLUSH, so the bytes of what was
 * written so far may stay inside it. A compressing stream therefore holds its input until it knows
 * which kind it is. If `flush()` is called first (HTTP compression middleware flushing a streamed
 * response), it becomes the JavaScript port, which flushes as Node does. If 1 MB arrives, or the
 * input ends, first, it becomes native: bulk data such as webpack's cache packs. A native stream
 * that is flushed later waits for what was written to be taken in, but cannot force it out.
 */
import { Transform } from 'stream';
import type zlibPort from 'browserify-zlib';

type Format = 'gzip' | 'deflate' | 'deflate-raw';

const HOLD = 1024 * 1024;
const Z_FULL_FLUSH = 3;
/** The JavaScript port: a runtime library (libs.ts), which the runtime loads when it is first needed (useZlibPort). */
let loadPort: () => typeof zlibPort;
export function useZlibPort(load: () => typeof zlibPort): void {
  loadPort = load;
}

type Callback = (e?: Error | null) => void;

const normalizePortOptions = (opts: unknown): unknown => {
  if (!opts || typeof opts !== 'object') return opts;
  const o = opts as Record<string, unknown>;
  const dict = o.dictionary;
  if (dict === undefined || Buffer.isBuffer(dict)) return opts;
  if (ArrayBuffer.isView(dict)) {
    return { ...o, dictionary: Buffer.from(dict.buffer, dict.byteOffset, dict.byteLength) };
  }
  if (dict instanceof ArrayBuffer) {
    return { ...o, dictionary: Buffer.from(dict) };
  }
  return opts;
};

function applyRawInflateDictionary(stream: Transform): Transform {
  const handle = (stream as unknown as {
    _handle?: {
      dictionary?: Uint8Array | null;
      strm?: { state?: { wbits: number; wsize: number; wnext: number; whave: number; window: Uint8Array | null; havedict: number } };
      _setDictionary?: () => void;
    };
  })._handle;
  if (!handle?.dictionary || !handle.strm?.state) return stream;
  const install = () => {
    const dict = handle.dictionary;
    const state = handle.strm?.state;
    if (!dict || !state) return;
    const wsize = 1 << state.wbits;
    const win = state.window ?? new Uint8Array(wsize);
    state.window = win;
    state.wsize = wsize;
    if (dict.length >= wsize) {
      win.set(dict.subarray(dict.length - wsize), 0);
      state.wnext = 0;
      state.whave = wsize;
    } else {
      win.set(dict, 0);
      state.wnext = dict.length;
      state.whave = dict.length;
    }
    state.havedict = 1;
  };
  install();
  const origSetDict = handle._setDictionary;
  if (origSetDict) {
    handle._setDictionary = function () {
      origSetDict.call(this);
      install();
    };
  }
  return stream;
}

function wrapPortCompressor(stream: Transform): Transform {
  const s = stream as Transform & { _level?: number; _strategy?: number; params?: (level: number, strategy: number, cb?: (err?: Error | null) => void) => void };
  s.params = (level: number, strategy: number, cb?: (err?: Error | null) => void) => {
    if (level === s._level && strategy === s._strategy) {
      if (cb) queueMicrotask(() => cb(null));
      return;
    }
    const err = Object.assign(new Error('deflateParams Not supported'), { code: 'ERR_ZLIB_PARAMS_UNSUPPORTED' });
    if (cb) queueMicrotask(() => cb(err));
    else queueMicrotask(() => s.destroy(err));
  };
  return stream;
}

const ported: Record<Format, (opts?: unknown) => Transform> = {
  gzip: (o) => wrapPortCompressor(loadPort().createGzip(normalizePortOptions(o) as never)),
  deflate: (o) => wrapPortCompressor(loadPort().createDeflate(normalizePortOptions(o) as never)),
  'deflate-raw': (o) => wrapPortCompressor(loadPort().createDeflateRaw(normalizePortOptions(o) as never)),
};
const portedDecompress: Record<Format, (opts?: unknown) => Transform> = {
  gzip: (o) => loadPort().createGunzip(normalizePortOptions(o) as never),
  deflate: (o) => loadPort().createInflate(normalizePortOptions(o) as never),
  'deflate-raw': (o) => applyRawInflateDictionary(loadPort().createInflateRaw(normalizePortOptions(o) as never)),
};

const maxOutputOf = (opts: unknown): number | undefined => {
  if (!opts || typeof opts !== 'object') return undefined;
  const v = (opts as Record<string, unknown>).maxOutputLength;
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
};

const maxOutputError = () => Object.assign(new RangeError('Cannot create a Buffer larger than maxOutputLength'), { code: 'ERR_BUFFER_TOO_LARGE' });

function limitOutput(stream: Transform, maxOutputLength?: number): Transform {
  if (maxOutputLength === undefined) return stream;
  const rawPush = stream.push.bind(stream);
  let total = 0;
  stream.push = function (chunk: unknown, enc?: BufferEncoding) {
    if (chunk !== null && chunk !== undefined) {
      const len = typeof chunk === 'string' ? Buffer.byteLength(chunk, enc) : (chunk as Uint8Array).length;
      total += len;
      if (total > maxOutputLength) {
        stream.destroy(maxOutputError());
        return false;
      }
    }
    return rawPush(chunk, enc);
  };
  return stream;
}

const hasCustomZlibOptions = (opts: unknown): boolean => {
  if (!opts || typeof opts !== 'object') return false;
  const o = opts as Record<string, unknown>;
  return o.level !== undefined || o.windowBits !== undefined || o.memLevel !== undefined || o.strategy !== undefined || o.dictionary !== undefined || o.finishFlush !== undefined || o.info !== undefined;
};

const toZDataError = (e: unknown, compress: boolean) => {
  if (e instanceof Error && (e as Error & { code?: string }).code === 'Z_DATA_ERROR') return e;
  const msg = e instanceof Error ? e.message : String(e ?? 'zlib stream error');
  return Object.assign(new Error(compress ? msg : 'incorrect header check'), { code: 'Z_DATA_ERROR', errno: -3 });
};

/** A compressing stream: native, or the JavaScript port if it is flushed before 1 MB arrives. */
function compressor(format: Format, options?: unknown): Transform {
  if (hasCustomZlibOptions(options)) return ported[format](options);
  let inner: Transform | null = null;
  let held: Uint8Array[] = [];
  let heldBytes = 0;
  const t = new Transform({
    transform(chunk: Uint8Array, _enc: string, cb: Callback) {
      (t as unknown as { bytesWritten: number }).bytesWritten += chunk.length;
      if (inner) return void (inner.write(chunk) ? cb() : inner.once('drain', () => cb()));
      held.push(chunk);
      heldBytes += chunk.length;
      if (heldBytes >= HOLD) choose(nativeTransform(format, true));
      cb();
    },
    flush(cb: Callback) {
      if (!inner) choose(nativeTransform(format, true));
      inner!.once('end', () => cb());
      inner!.end();
    },
    destroy(err, cb) {
      held = [];
      inner?.destroy(err ?? undefined);
      cb(err);
    },
  });
  const baseRead = t._read.bind(t);
  t._read = (size: number) => {
    inner?.resume();
    baseRead(size);
  };
  const choose = (stream: Transform) => {
    inner = stream;
    inner.on('data', (c: Buffer) => {
      if (!t.push(c)) inner?.pause();
    });
    inner.on('error', (e: Error) => t.destroy(e));
    for (const c of held) inner.write(c);
    held = [];
  };
  Object.assign(t, {
    bytesWritten: 0,
    params: (_level: number, _strategy: number, cb?: () => void) => cb && queueMicrotask(cb),
    flush: (kind?: number | (() => void), cb?: () => void) => {
      const done = typeof kind === 'function' ? kind : cb;
      // Written chunks are still in this stream's buffer: flush after them, as Node does.
      t.write(Buffer.alloc(0), () => {
        if (!inner) choose(ported[format]());
        const flush = (inner as unknown as { flush(kind: number | undefined, cb: () => void): void }).flush;
        flush.call(inner, typeof kind === 'number' ? kind : Z_FULL_FLUSH, () => done && done());
      });
    },
    close: (cb?: () => void) => {
      t.destroy();
      inner?.destroy();
      if (cb) queueMicrotask(cb);
    },
  });
  return t;
}

function nativeTransform(format: Format, compress: boolean, options?: unknown, maxOut?: number): Transform {
  if (!compress && hasCustomZlibOptions(options)) return limitOutput(portedDecompress[format](options), maxOut);
  const stream = compress ? new CompressionStream(format) : new DecompressionStream(format);
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  let failed: Error | null = null;
  let resumeRead: (() => void) | null = null;
  const t = new Transform({
    transform(chunk: Uint8Array, _enc: string, cb: (e?: Error | null) => void) {
      if (failed) return cb(failed);
      (t as unknown as { bytesWritten: number }).bytesWritten += chunk.length;
      // A view of shared memory is copied (the native streams do not take one).
      const bytes = chunk.buffer instanceof ArrayBuffer ? (chunk as Uint8Array<ArrayBuffer>) : new Uint8Array(chunk);
      writer.write(bytes).then(
        () => cb(),
        (e: unknown) => cb(t.destroyed ? null : (failed ?? (failed = toZDataError(e, compress)))),
      );
    },
    flush(cb: (e?: Error | null) => void) {
      writer.close().then(
        () => pumped.then(() => cb(failed), (e: unknown) => cb(t.destroyed ? null : (failed ?? toZDataError(e, compress)))),
        (e: unknown) => cb(t.destroyed ? null : (failed ?? (failed = toZDataError(e, compress)))),
      );
    },
    destroy(err, cb) {
      resumeRead?.();
      resumeRead = null;
      const reason = err ?? new Error('zlib stream destroyed');
      void writer.abort(reason).catch(() => {});
      void reader.cancel(reason).catch(() => {});
      cb(err);
    },
  });
  const baseRead = t._read.bind(t);
  t._read = (size: number) => {
    if (resumeRead) {
      const r = resumeRead;
      resumeRead = null;
      r();
    }
    baseRead(size);
  };
  let emitted = 0;
  const pumped = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || t.destroyed) return;
      if (maxOut !== undefined && (emitted += value.byteLength) > maxOut) {
        failed = maxOutputError();
        t.destroy(failed);
        return;
      }
      if (!t.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength)) && !t.destroyed) {
        await new Promise<void>((resolve) => {
          resumeRead = resolve;
        });
      }
    }
  })().catch((e: unknown) => {
    if (t.destroyed) return;
    failed = toZDataError(e, compress);
    t.destroy(failed);
  });
  // zlib stream members that callers use.
  Object.assign(t, {
    bytesWritten: 0,
    params: (_level: number, _strategy: number, cb?: () => void) => cb && queueMicrotask(cb),
    // What was written has been taken in (the native streams cannot be made to emit it).
    flush: (kind?: number | (() => void), cb?: () => void) => {
      const done = typeof kind === 'function' ? kind : cb;
      writer.ready.then(() => setTimeout(() => done && done()), () => done && done());
    },
    close: (cb?: () => void) => {
      t.destroy();
      if (cb) queueMicrotask(cb);
    },
  });
  return t;
}

function convenience(format: Format, compress: boolean) {
  return (input: Uint8Array | string, options: unknown, cb?: (err: Error | null, result?: Buffer) => void) => {
    const hasOpts = typeof options !== 'function';
    const done = (hasOpts ? cb : options) as (err: Error | null, result?: Buffer) => void;
    const opts = hasOpts ? options : undefined;
    const maxOut = maxOutputOf(opts);
    const info = !!(opts && typeof opts === 'object' && (opts as Record<string, unknown>).info);
    const t = hasCustomZlibOptions(opts)
      ? limitOutput((compress ? ported[format] : portedDecompress[format])(opts), maxOut)
      : nativeTransform(format, compress, opts, maxOut);
    const chunks: Buffer[] = [];
    let settled = false;
    t.on('data', (c: Buffer) => chunks.push(c));
    t.on('end', () => {
      if (settled) return;
      settled = true;
      const buffer = Buffer.concat(chunks);
      done(null, info ? ({ buffer, engine: t } as unknown as Buffer) : buffer);
    });
    t.on('error', (e: Error) => {
      if (settled) return;
      settled = true;
      done(e);
    });
    t.end(typeof input === 'string' ? Buffer.from(input) : input);
  };
}

export const nativeZlib = {
  createGzip: (o?: unknown) => compressor('gzip', o),
  createGunzip: (o?: unknown) => nativeTransform('gzip', false, o),
  createDeflate: (o?: unknown) => compressor('deflate', o),
  createInflate: (o?: unknown) => nativeTransform('deflate', false, o),
  createDeflateRaw: (o?: unknown) => compressor('deflate-raw', o),
  createInflateRaw: (o?: unknown) => nativeTransform('deflate-raw', false, o),
  gzip: convenience('gzip', true),
  gunzip: convenience('gzip', false),
  deflate: convenience('deflate', true),
  inflate: convenience('deflate', false),
  deflateRaw: convenience('deflate-raw', true),
  inflateRaw: convenience('deflate-raw', false),
};
