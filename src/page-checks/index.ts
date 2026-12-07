/**
 * Checks that run in the page (`--checks-in page`, ADR 0023): the checks file's code runs in the
 * sandbox tab (page-checks/runtime.ts), not in this process. Here the file is only read and its
 * TypeScript types stripped: esbuild's transform parses one file, it does not resolve its imports or
 * read others, and nothing of it runs here. What comes back from the page is data, checked as such.
 */
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import * as esbuild from 'esbuild';
import type { Page } from 'playwright-core';
import { source } from '../sources.ts';
import { functionalCheckIds } from '../check-ids.ts';
import type { CheckResult } from '../types.ts';
import type { PageChecksOptions, PageChecksOutput } from './types.ts';

/** A checks file to run in the page: its code as JavaScript (an ES module). */
export interface PageChecks {
  kind: 'page';
  file: string;
  code: string;
}

export const isPageChecks = (checks: unknown): checks is PageChecks =>
  !!checks && typeof checks === 'object' && (checks as { kind?: unknown }).kind === 'page';

const LOADERS: Record<string, esbuild.Loader> = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.jsx': 'jsx' };

/** Reads a checks file to run in the page (RunOptions.checksIn 'page'): its TypeScript stripped, nothing of it run here. */
export async function loadPageChecks(file: string): Promise<PageChecks> {
  const text = await readFile(file, 'utf8');
  const { code } = await esbuild.transform(text, {
    loader: LOADERS[extname(file)] ?? 'ts',
    format: 'esm',
    target: 'es2022',
    sourcefile: file,
  });
  return { kind: 'page', file, code };
}

let bundle: Promise<string> | null = null;
/** Where the host server serves runtimeBundle() on a sandbox origin. */
export const PAGE_CHECKS_PATH = '/__sandburg/page-checks.js';
/** The page's runtime: page-checks/runtime.ts with ivya and user-event, as one script. */
export function runtimeBundle(): Promise<string> {
  bundle ??= esbuild
    .build({
      entryPoints: [source('page-checks/runtime.ts')],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      logLevel: 'silent',
      alias: { '@testing-library/dom': source('page-checks/dom-shim.ts') },
    })
    .then((r) => r.outputFiles[0].text);
  return bundle;
}

const MAX_MESSAGE = 8_000;
const MAX_RESULTS = 1_000;

/**
 * Loads the page's runtime into the sandbox tab: imported from `url` on the tab's origin, where the
 * host serves it (the browser compiles it off the main thread; the checks start this while the
 * artifacts are taken), else, or if that fails, added as an inline script.
 */
export async function loadPageChecksRuntime(page: Page, url?: string): Promise<void> {
  const main = page.mainFrame();
  if (await main.evaluate(() => !!window.__sandburgPageChecks)) return;
  if (url && URL.canParse(main.url()) && new URL(main.url()).origin === new URL(url).origin) {
    if (await main.evaluate((u) => import(u).then(() => !!window.__sandburgPageChecks), url).catch(() => false)) return;
  }
  await main.addScriptTag({ content: await runtimeBundle() });
}

/** Runs the checks in the sandbox tab, against its app frame (#app). `loaded`: the runtime, loading (loadPageChecksRuntime). */
export async function runPageChecks(page: Page, checks: PageChecks, options: PageChecksOptions, loaded?: Promise<void>): Promise<CheckResult[]> {
  const main = page.mainFrame();
  await (loaded ?? loadPageChecksRuntime(page));
  return fromPage(await main.evaluate(([code, opts]) => window.__sandburgPageChecks!.run(code, opts), [checks.code, options] as const));
}

/** Stops the checks running in the page (the phase is out of time, `reason`): those that finished, the one running as failed, the rest skipped. */
export async function stopPageChecks(page: Page, reason: string): Promise<CheckResult[]> {
  return fromPage(await page.mainFrame().evaluate((r) => window.__sandburgPageChecks?.stop(r) ?? null, reason));
}

/** The page's answer, checked as data. */
export function fromPage(out: unknown): CheckResult[] {
  if (!out || typeof out !== 'object') throw new Error('page checks: no result from the page');
  if ('error' in out) {
    return [{ id: 'functional:checks-file', kind: 'functional', name: 'checks file', blocking: true, durationMs: 0, status: 'error', message: String(out.error).slice(0, MAX_MESSAGE) }];
  }
  const results = (out as PageChecksOutput & { results: unknown }).results;
  if (!Array.isArray(results)) throw new Error('page checks: malformed result from the page');
  const overflow = results.length > MAX_RESULTS;
  const bounded = results.slice(0, overflow ? MAX_RESULTS - 1 : MAX_RESULTS).map((r) => (r && typeof r === 'object' ? (r as Record<string, unknown>) : {}));
  const names = bounded.map((r, i) => (typeof r.name === 'string' ? r.name.slice(0, 500) : `check ${i + 1}`));
  const ids = functionalCheckIds(overflow ? [...names, 'checks file'] : names);
  const outResults: CheckResult[] = bounded.map((r, i) => {
    const name = names[i];
    const status = r.status === 'passed' || r.status === 'failed' || r.status === 'skipped' ? r.status : 'error';
    return {
      id: ids[i],
      kind: 'functional',
      name,
      blocking: true,
      durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? Math.max(0, Math.round(r.durationMs)) : 0,
      status,
      message: typeof r.message === 'string' ? r.message.slice(0, MAX_MESSAGE) : undefined,
    };
  });
  if (overflow) {
    outResults.push({
      id: ids[bounded.length],
      kind: 'functional',
      name: 'checks file',
      blocking: true,
      durationMs: 0,
      status: 'error',
      message: `checks file returned ${results.length} results (limit: ${MAX_RESULTS})`,
    });
  }
  return outResults;
}
