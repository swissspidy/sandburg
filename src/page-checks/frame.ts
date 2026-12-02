/**
 * What the page checks' modules share: the app's frame, the run's settings, polling and the errors
 * they throw, named as Playwright names them.
 */
import { Ivya } from 'ivya';
import type { PageChecksOptions } from './types.ts';
import type { Text } from './locator.ts';

export const ivya = Ivya.create({ browser: 'chromium', testIdAttribute: 'data-testid' });

/** The run's timeouts (run() sets them). */
export const settings: PageChecksOptions = { checkTimeoutMs: 30_000, expectTimeoutMs: 5_000 };

export function appIframe(): HTMLIFrameElement {
  const frame = document.getElementById('app');
  if (!(frame instanceof HTMLIFrameElement)) throw new Error('the app frame is not there');
  return frame;
}

export const appWindow = (): Window & typeof globalThis => appIframe().contentWindow as Window & typeof globalThis;

export function appDocument(): Document {
  const doc = appIframe().contentDocument;
  if (!doc) throw new Error('the app frame has no document');
  return doc;
}

/**
 * The running check's signal (run() sets it): aborted when the check's time is up. A wait or an
 * action started while it runs stops then, with the signal's reason.
 */
export const running = { signal: new AbortController().signal };

export const sleep = (ms: number, signal = running.signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });

/** How long to wait between tries, as Playwright does. */
const POLL_MS = [0, 20, 50, 100, 100, 250];

/** Polls until `attempt` returns a value (not undefined), or the time is up (then undefined). */
export async function poll<T>(timeoutMs: number, attempt: () => T | undefined | Promise<T | undefined>): Promise<T | undefined> {
  const deadline = performance.now() + timeoutMs;
  const { signal } = running;
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    const value = await attempt();
    if (value !== undefined) return value;
    if (performance.now() >= deadline) return undefined;
    await sleep(Math.min(POLL_MS[Math.min(i, POLL_MS.length - 1)], Math.max(0, deadline - performance.now())), signal);
  }
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** An error named as Playwright names it, so the result tells a failed assertion from a broken check. */
export function named(name: 'AssertionError' | 'TimeoutError', text: string): Error {
  const error = new Error(text);
  error.name = name;
  return error;
}

export const isFailure = (e: unknown) => e instanceof Error && (e.name === 'AssertionError' || e.name === 'TimeoutError');

/**
 * As Playwright and Jest match: on a copy, so a /g or /y pattern's lastIndex never carries between
 * calls; `ignoreCase` adds the i flag, as Playwright's does.
 */
export const matchesText = (actual: string, expected: RegExp, ignoreCase = false): boolean =>
  (ignoreCase && !expected.ignoreCase ? new RegExp(expected.source, `${expected.flags}i`) : new RegExp(expected)).test(actual);

export function matchesUrl(actual: string, expected: Text, base: string): boolean {
  return typeof expected === 'string' ? actual === new URL(expected, base).href : matchesText(actual, expected);
}

/** Anything else a check reaches for is not there: say so by name rather than "is not a function". */
export function guarded<T extends object>(target: T, label: string): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop in t || typeof prop === 'symbol' || prop === 'then' || prop === 'toJSON') return Reflect.get(t, prop, receiver);
      return () => {
        throw new Error(`${label}.${String(prop)} is not available in checks that run in the page (--checks-in page)`);
      };
    },
  });
}
