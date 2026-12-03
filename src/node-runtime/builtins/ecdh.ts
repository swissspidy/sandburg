import { Buffer } from 'buffer';
import { ECDH_CURVES, pointShape, uncompressed, type Impl } from './curves.ts';

/**
 * node:crypto's ECDH and createECDH, on @noble/curves (curves.ts): they were create-ecdh's, on
 * elliptic. As Node's: keys and secrets as Buffers or strings in an encoding, public keys
 * uncompressed, compressed or hybrid, and Node's errors.
 */
const err = <E extends Error>(e: E, code: string) => Object.assign(e, { code });
const received = (v: unknown) => (v === null ? 'null' : v === undefined ? 'undefined' : typeof v === 'object' ? `an instance of ${v.constructor?.name ?? 'Object'}` : `type ${typeof v} (${String(v)})`);

function bytesOf(v: unknown, enc: unknown, name: string): Uint8Array {
  if (typeof v === 'string') return Buffer.from(v, (typeof enc === 'string' && enc !== 'buffer' ? enc : 'utf8') as BufferEncoding);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  throw err(new TypeError(`The "${name}" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received ${received(v)}`), 'ERR_INVALID_ARG_TYPE');
}
const out = (b: Uint8Array, enc: unknown) => {
  const buf = Buffer.from(b); // a copy: what a caller changes is not the key
  return typeof enc === 'string' && enc !== 'buffer' ? buf.toString(enc as BufferEncoding) : buf;
};
function curveOf(name: unknown) {
  if (typeof name !== 'string') throw err(new TypeError(`The "curve" argument must be of type string. Received ${received(name)}`), 'ERR_INVALID_ARG_TYPE');
  const c = Object.hasOwn(ECDH_CURVES, name) ? ECDH_CURVES[name] : undefined;
  if (!c) throw err(new TypeError('Invalid EC curve name'), 'ERR_CRYPTO_INVALID_CURVE');
  return c;
}
/** As Node's: computeSecret's peer key is invalid; setPublicKey's and convertKey's is not a point. */
const invalidPublic = () => err(new Error('Public key is not valid for specified curve'), 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY');
const notAPoint = () => err(new Error('Failed to convert Buffer to EC_POINT'), 'ERR_CRYPTO_OPERATION_FAILED');
function publicPoint(impl: Impl, size: number, bytes: Uint8Array, invalid: () => Error): Uint8Array {
  if (!pointShape(bytes, size)) throw invalid();
  try {
    return uncompressed(impl, bytes);
  } catch {
    throw invalid();
  }
}
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
/** An uncompressed point in format: uncompressed (the default), compressed or hybrid. */
function formatted(impl: Impl, pub: Uint8Array, format: unknown): Uint8Array {
  // As Node's: no format (undefined, null, '') is uncompressed.
  if (!format || format === 'uncompressed') return pub;
  if (format === 'compressed') return impl.Point.fromBytes(pub).toBytes(true);
  if (format === 'hybrid') {
    const h = Uint8Array.from(pub);
    h[0] = 6 | (pub[pub.length - 1] & 1);
    return h;
  }
  throw err(new TypeError(`Invalid ECDH format: ${String(format)}`), 'ERR_CRYPTO_ECDH_INVALID_FORMAT');
}

class EcdhKeys {
  #impl: Impl;
  #size: number;
  #d: Uint8Array | undefined;
  #pub: Uint8Array | undefined;

  constructor(curve: string) {
    const c = curveOf(curve);
    this.#impl = c.impl;
    this.#size = c.size;
  }

  /** A public key (key, in inputEncoding) in another format (and outputEncoding). */
  static convertKey(key: unknown, curve: string, inputEncoding?: string, outputEncoding?: string, format?: string): Buffer | string {
    const c = curveOf(curve);
    const pub = publicPoint(c.impl, c.size, bytesOf(key, inputEncoding, 'key'), notAPoint);
    return out(formatted(c.impl, pub, format), outputEncoding);
  }

  generateKeys(encoding?: string, format?: string): Buffer | string {
    this.#setPrivate(this.#impl.utils.randomSecretKey());
    return this.getPublicKey(encoding, format);
  }

  computeSecret(otherPublicKey: unknown, inputEncoding?: string, outputEncoding?: string): Buffer | string {
    const peer = bytesOf(otherPublicKey, inputEncoding, 'otherPublicKey');
    // As Node's, before the peer's key: no keys, or a public key (setPublicKey's) that is not the private key's.
    if (!this.#d || !this.#pub || !same(this.#pub, this.#impl.getPublicKey(this.#d, false))) throw err(new Error('Invalid key pair'), 'ERR_CRYPTO_INVALID_KEYPAIR');
    const pub = publicPoint(this.#impl, this.#size, peer, invalidPublic);
    // The shared point's x coordinate, as OpenSSL's ECDH derives it.
    return out(this.#impl.getSharedSecret(this.#d, pub, true).subarray(1), outputEncoding);
  }

  getPublicKey(encoding?: string, format?: string): Buffer | string {
    if (!this.#pub) throw err(new Error('Failed to get ECDH public key'), 'ERR_CRYPTO_OPERATION_FAILED');
    return out(formatted(this.#impl, this.#pub, format), encoding);
  }

  getPrivateKey(encoding?: string): Buffer | string {
    if (!this.#d) throw err(new Error('Failed to get ECDH private key'), 'ERR_CRYPTO_OPERATION_FAILED');
    // As Node's: the number's bytes, without leading zeros.
    let i = 0;
    while (i < this.#d.length - 1 && this.#d[i] === 0) i++;
    return out(this.#d.slice(i), encoding);
  }

  setPrivateKey(privateKey: unknown, encoding?: string): this {
    const bytes = bytesOf(privateKey, encoding, 'privateKey');
    let i = 0;
    while (i < bytes.length && bytes[i] === 0) i++;
    const d = new Uint8Array(this.#size);
    const digits = bytes.subarray(i);
    if (digits.length <= this.#size) d.set(digits, this.#size - digits.length);
    if (digits.length > this.#size || !this.#impl.utils.isValidSecretKey(d)) {
      throw err(new Error('Private key is not valid for specified curve.'), 'ERR_CRYPTO_INVALID_KEYTYPE');
    }
    this.#setPrivate(d);
    return this;
  }

  /** Deprecated in Node (DEP0031), as there: the public key alone, which computeSecret does not use. */
  setPublicKey(publicKey: unknown, encoding?: string): this {
    this.#pub = publicPoint(this.#impl, this.#size, bytesOf(publicKey, encoding, 'publicKey'), notAPoint);
    return this;
  }

  #setPrivate(d: Uint8Array) {
    this.#d = d;
    this.#pub = this.#impl.getPublicKey(d, false);
  }
}

/** As Node's ECDH: a constructor that can also be called without new. */
interface EcdhConstructor {
  new (curve: string): EcdhKeys;
  (curve: string): EcdhKeys;
  convertKey: typeof EcdhKeys.convertKey;
  prototype: EcdhKeys;
}
export const ECDH = function ECDH(this: unknown, curve: string) {
  // new.target: a subclass's instances are its own, with the keys' private fields.
  return Reflect.construct(EcdhKeys, [curve], new.target ?? EcdhKeys) as EcdhKeys;
} as unknown as EcdhConstructor;
ECDH.prototype = EcdhKeys.prototype;
Object.defineProperty(EcdhKeys.prototype, 'constructor', { value: ECDH, writable: true, configurable: true });
ECDH.convertKey = EcdhKeys.convertKey.bind(EcdhKeys);

export const createECDH = (curve: string) => new EcdhKeys(curve);
