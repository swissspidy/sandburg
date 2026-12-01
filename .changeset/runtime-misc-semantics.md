---
'sandburg': patch
---

In the in-browser Node runtime, a timer set for 2^31 ms or more (or `Infinity`) fires after 1 ms with a `TimeoutOverflowWarning`, as in Node, instead of never firing and keeping the process alive; this holds for `setTimeout`, `setInterval` and `timers/promises`. `process.env` keeps strings: `process.env.PORT = 3000` stores `'3000'` and `= undefined` stores `'undefined'`. `buffer.isUtf8` checks the bytes (it said `true` for anything), `buffer.transcode` converts between UTF-8, Latin-1, ASCII and UTF-16 (it returned its input), `buf.write('abc', 'hex')` writes one byte, `path.matchesGlob` matches (it was always `false`), and `url.fileURLToPath` refuses a host other than localhost or an encoded `/`. `crypto.generateKeyPairSync` and `generateKeyPair` fail with `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` instead of a `TypeError`.
