import createHash from 'create-hash';
import createHmac from 'create-hmac';
import cipher from 'browserify-cipher';
import dh from 'diffie-hellman';
import pbkdf2Lib from 'pbkdf2';
import rsaEncrypt from 'public-encrypt';

/**
 * node:crypto's runtime library (RUNTIME_LIBS): the members that node:crypto (builtins.ts' makeCrypto)
 * does not implement itself, from the packages crypto-browserify put together. Not crypto-browserify
 * itself: its signing (browserify-sign) and ECDH (create-ecdh) were elliptic's, whose ECDSA signatures
 * can give away the key (GHSA-848j-6mx2-7j84, unfixed). Those are builtins/crypto-keys.ts' and
 * builtins/ecdh.ts', on @noble/curves; hashes, HMACs, random bytes and the lists of algorithms are the
 * runtime's own (crypto-browserify's createHash and createHmac remain here for RIPEMD-160).
 */
export { createHash, createHmac };
export const { pbkdf2, pbkdf2Sync } = pbkdf2Lib;
export const { Cipher, createCipher, createCipheriv, Decipher, createDecipher, createDecipheriv } = cipher as typeof cipher & Record<'Cipher' | 'createCipher' | 'Decipher' | 'createDecipher', unknown>;
export const { DiffieHellmanGroup, createDiffieHellmanGroup, getDiffieHellman, createDiffieHellman, DiffieHellman } = dh;
export { ECDH, createECDH } from './builtins/ecdh.ts';
export const { publicEncrypt, privateEncrypt, publicDecrypt, privateDecrypt } = rsaEncrypt;
