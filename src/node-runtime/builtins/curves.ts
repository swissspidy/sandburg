import { ecdh, ecdsa, weierstrass, type ECDH as NobleEcdh, type ECDSA as NobleEcdsa } from '@noble/curves/abstract/weierstrass.js';
import { p256, p384, p521 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { md5, ripemd160, sha1 } from '@noble/hashes/legacy.js';
import { sha224, sha256, sha384, sha512 } from '@noble/hashes/sha2.js';

/**
 * The elliptic curves node:crypto's library takes from @noble/curves (audited, maintained): KeyObject,
 * sign and verify (crypto-keys.ts) and createECDH (ecdh.ts). They were elliptic's, whose ECDSA
 * signatures are wrong, and can give away the key, when the RFC 6979 nonce has leading zero bytes
 * (GHSA-848j-6mx2-7j84, which no release of elliptic fixes).
 */
export type Impl = Pick<NobleEcdh, 'Point' | 'getPublicKey' | 'getSharedSecret' | 'utils'>;

/** NIST P-192 and P-224 (SEC 2, FIPS 186-4), which @noble/curves leaves out: ECDH only, as before. */
const nist = (p: string, n: string, b: string, gx: string, gy: string): Impl => {
  const big = (h: string) => BigInt(`0x${h}`);
  return ecdh(weierstrass({ p: big(p), n: big(n), h: 1n, a: big(p) - 3n, b: big(b), Gx: big(gx), Gy: big(gy) }));
};
const p192 = nist(
  'fffffffffffffffffffffffffffffffeffffffffffffffff',
  'ffffffffffffffffffffffff99def836146bc9b1b4d22831',
  '64210519e59c80e70fa7e9ab72243049feb8deecc146b9b1',
  '188da80eb03090f67cbf20eb43a18800f4ff0afd82ff1012',
  '07192b95ffc8da78631011ed6b24cdd573f977a11e794811',
);
const p224 = nist(
  'ffffffffffffffffffffffffffffffff000000000000000000000001',
  'ffffffffffffffffffffffffffff16a2e0b8f03e13dd29455c5c2a3d',
  'b4050a850c04b3abf54132565044b0b7d7bfd8ba270b39432355ffb4',
  'b70e0cbd6bb4bf7f321390b94a03c1d356c21122343280d6115c1d21',
  'bd376388b5f723fb4c22dfe6cd4375a05a07476444d5819985007e34',
);

/** The ECDSA curves (KeyObject, sign and verify), by OpenSSL's names. */
export const ECDSA = { prime256v1: p256, secp384r1: p384, secp521r1: p521, secp256k1 } as const;

/** The hashes node:crypto signs with (crypto-keys.ts' HASH_OIDS), by createHash's names. */
const HASHES = { md5, sha1, sha224, sha256, sha384, sha512, ripemd160 } as const;
const signers = new Map<NobleEcdsa, Map<string, NobleEcdsa>>();
/**
 * curve's ECDSA whose nonce is RFC 6979's for a digest of hash: its HMAC-DRBG on that hash. Each
 * curve's own ECDSA (ECDSA's) takes the curve's hash (SHA-512 on P-521), whatever the digest's.
 */
export function ecdsaFor(curve: NobleEcdsa, hash: string): NobleEcdsa {
  if (!Object.hasOwn(HASHES, hash)) return curve;
  let byHash = signers.get(curve);
  if (!byHash) signers.set(curve, (byHash = new Map()));
  let signer = byHash.get(hash);
  if (!signer) byHash.set(hash, (signer = ecdsa(curve.Point, HASHES[hash as keyof typeof HASHES])));
  return signer;
}

/** createECDH's curves, by OpenSSL's names and the aliases create-ecdh took, and their field size in bytes. */
export const ECDH_CURVES: Record<string, { impl: Impl; size: number }> = {};
for (const [impl, size, names] of [
  [p192, 24, ['prime192v1', 'secp192r1', 'p192']],
  [p224, 28, ['secp224r1', 'p224']],
  [p256, 32, ['prime256v1', 'secp256r1', 'p256']],
  [secp256k1, 32, ['secp256k1']],
  [p384, 48, ['secp384r1', 'p384']],
  [p521, 66, ['secp521r1', 'p521']],
] as const) {
  for (const name of names) ECDH_CURVES[name] = { impl, size };
}

/** Whether bytes have the shape of a SEC1 point on a curve of size bytes: compressed, uncompressed or hybrid. */
export const pointShape = (bytes: Uint8Array, size: number) =>
  ((bytes[0] === 2 || bytes[0] === 3) && bytes.length === 1 + size) || ((bytes[0] === 4 || bytes[0] === 6 || bytes[0] === 7) && bytes.length === 1 + 2 * size);

/**
 * A SEC1 point, uncompressed (as OpenSSL keeps it); a compressed one is decompressed, and a hybrid one
 * (as OpenSSL takes it: 6 or 7 for y's parity) checked. Throws unless it is a point of the curve's group.
 */
export function uncompressed(impl: Impl, bytes: Uint8Array): Uint8Array {
  if (bytes[0] === 6 || bytes[0] === 7) {
    if ((bytes[bytes.length - 1] & 1) !== (bytes[0] & 1)) throw new Error('bad point: hybrid parity');
    bytes = Uint8Array.from(bytes);
    bytes[0] = 4;
  }
  const point = impl.Point.fromBytes(bytes);
  point.assertValidity();
  return point.toBytes(false);
}
