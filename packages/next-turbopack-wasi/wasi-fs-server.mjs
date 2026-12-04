// The thread that runs every thread's file-descriptor calls on one WASI instance (wasi-fs.cjs).
import { createRequire } from 'node:module';
import { WASI } from 'node:wasi';
import { workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const { serve } = require('./wasi-fs.cjs');
const { debug, wasiOptions } = require('./shared.cjs');

const { memory, channel } = workerData;
const wasi = new WASI(wasiOptions());
wasi.initialize({ exports: { memory } });
debug('file server starts');
serve(wasi, channel);
