/**
 * Names the host and the runtime both use. The host's code and the runtime's script are built
 * apart (the runtime's by bundle.ts), so each name is defined once here, not copied into each side.
 */

/** First line of code compiled from an ES module (adapters/node/compile.ts writes it; loader.ts and prefetch.ts read it). */
export const ESM_MARKER = '/*sandburg:esm*/';

/** The name of a runtime worker started as a spare for a later thread, and the message that wakes one (threads.ts; bundle.ts's spare script). */
export const SPARE_NAME = 'sandburg-spare';
export const SPARE_WAKE = 'sandburg-spare-wake';
/** What a spare posts once its script runs: its parent's messages reach it from then on (threads.ts' sparesStarting). */
export const SPARE_UP = 'sandburg-spare-up';

/** Node's conditions for `require`, and for `import` (ES modules are converted to CommonJS, but resolve as imports): the runtime's loader, and the host's prefetcher. */
export const REQUIRE_CONDITIONS: readonly string[] = ['require', 'node', 'module-sync', 'node-addons', 'default'];
export const IMPORT_CONDITIONS: readonly string[] = ['import', 'node', 'module-sync', 'node-addons', 'default'];

/** The global that awaits rewritten to carry async context call (await-context.ts writes the calls; async-context.ts installs it). */
export const AWAIT_CONTEXT_GLOBAL = '__sandburg_ac';

/**
 * Node's options that take a value as the next word (`node --watch-path src server.js`), from `node
 * --help` (Node 24): the runtime's child processes (child-process.ts), and the adapter's reading of a
 * dev script (adapters/node/scripts.ts). V8's (--max-old-space-size, --stack-size) take theirs after =.
 */
export const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '-e', '--eval', '-p', '--print', '--env-file', '--env-file-if-exists', '--input-type', '--run',
  '--watch-path', '--watch-kill-signal', '--inspect-port', '--debug-port', '--inspect-publish-uid', '--title', '--disable-warning', '--redirect-warnings', '--unhandled-rejections',
  '--dns-result-order', '--diagnostic-dir', '--report-filename', '--report-signal', '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit', '--icu-data-dir', '--openssl-config',
  '--experimental-config-file', '--experimental-sea-config', '--build-snapshot-config', '--snapshot-blob', '--localstorage-file', '--max-http-header-size', '--max-old-space-size-percentage',
  '--secure-heap', '--secure-heap-min', '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval', '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval', '--allow-fs-read', '--allow-fs-write',
  '--disable-proto', '--trace-event-categories', '--trace-event-file-pattern', '--trace-require-module', '--tls-cipher-list', '--tls-keylog', '--use-largepages', '--v8-pool-size',
  '--network-family-autoselection-attempt-timeout', '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-shard',
  '--test-timeout', '--test-coverage-include', '--test-coverage-exclude', '--test-coverage-branches', '--test-coverage-functions', '--test-coverage-lines', '--test-global-setup',
  '--test-isolation', '--experimental-test-isolation',
]);
