// The browser polyfills implement Node's APIs; type them as Node's modules.
declare module 'readable-stream' {
  import stream = require('node:stream');
  export = stream;
}
declare module 'path-browserify' {
  import path = require('node:path');
  export = path;
}
declare module 'querystring-es3' {
  import qs = require('node:querystring');
  export = qs;
}
// node:crypto's runtime library (crypto-lib.ts) is made of these: they implement Node's members.
declare module 'create-hash' {
  const createHash: typeof import('node:crypto').createHash;
  export = createHash;
}
declare module 'create-hmac' {
  const createHmac: typeof import('node:crypto').createHmac;
  export = createHmac;
}
declare module 'browserify-cipher' {
  const cipher: Pick<typeof import('node:crypto'), 'createCipheriv' | 'createDecipheriv' | 'getCiphers'>;
  export = cipher;
}
declare module 'diffie-hellman' {
  const dh: Pick<typeof import('node:crypto'), 'DiffieHellmanGroup' | 'createDiffieHellmanGroup' | 'getDiffieHellman' | 'createDiffieHellman' | 'DiffieHellman'>;
  export = dh;
}
declare module 'pbkdf2' {
  const pbkdf2: Pick<typeof import('node:crypto'), 'pbkdf2' | 'pbkdf2Sync'>;
  export = pbkdf2;
}
declare module 'public-encrypt' {
  const rsa: Pick<typeof import('node:crypto'), 'publicEncrypt' | 'privateEncrypt' | 'publicDecrypt' | 'privateDecrypt'>;
  export = rsa;
}
declare module 'browserify-zlib' {
  import zlib = require('node:zlib');
  export = zlib;
}
declare module '@napi-rs/wasm-runtime';
declare module '@pkgjs/parseargs';
declare module 'sha.js/hash.js' {
  const Hash: { prototype: { update(data: unknown, enc?: string): unknown } };
  export default Hash;
}

/** The host's esbuild version (bundle.ts defines it). */
declare const __SANDBURG_ESBUILD__: string;
