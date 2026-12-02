/** Chromium's launch options (src/orchestrator/launch.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { BrowserSetupError, MIN_CHROMIUM, browserSandbox, launchOptions, oldBrowser, playwrightDisabledFeatures, sandboxUnavailable } from '../../src/orchestrator/launch.ts';

test("one --disable-features switch: Playwright's features and Sandburg's, in place of Playwright's own", () => {
  const features = playwrightDisabledFeatures();
  // Read from playwright-core: a version that builds its switch otherwise fails here, not silently.
  assert.ok(features && features.includes('AimEnabled') && features.includes('DestroyProfileOnBrowserClose'), JSON.stringify(features));
  const options = launchOptions({});
  const switches = (options.args ?? []).filter((a) => a.startsWith('--disable-features='));
  assert.equal(switches.length, 1);
  const ours = switches[0].slice('--disable-features='.length).split(',');
  for (const f of [...features, 'PreconnectToSearch', 'AutofillServerCommunication']) assert.ok(ours.includes(f), f);
  // Chromium takes the last switch only: Playwright's own is left out, not overridden by position.
  assert.deepEqual(options.ignoreDefaultArgs, ['--enable-unsafe-swiftshader', `--disable-features=${features.join(',')}`]);
});

test("Chromium runs inside its OS sandbox unless turned off, by the option or SANDBURG_NO_BROWSER_SANDBOX=1", async (t) => {
  const saved = process.env.SANDBURG_NO_BROWSER_SANDBOX;
  t.after(() => (saved === undefined ? delete process.env.SANDBURG_NO_BROWSER_SANDBOX : (process.env.SANDBURG_NO_BROWSER_SANDBOX = saved)));
  delete process.env.SANDBURG_NO_BROWSER_SANDBOX;
  assert.equal(browserSandbox({}), true);
  assert.equal(launchOptions({}).chromiumSandbox, true);
  assert.equal(launchOptions({ browserSandbox: false }).chromiumSandbox, false);
  // Only 1 turns it off: anything else (a typo, "true") leaves it on, and says so once (not for 0).
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(w.message);
  process.on('warning', onWarning);
  t.after(() => process.off('warning', onWarning));
  for (const value of ['0', '', 'true', 'yes']) {
    process.env.SANDBURG_NO_BROWSER_SANDBOX = value;
    assert.equal(launchOptions({}).chromiumSandbox, true, value);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings, ["SANDBURG_NO_BROWSER_SANDBOX=true leaves Chromium's OS sandbox on: only 1 turns it off"]);
  process.env.SANDBURG_NO_BROWSER_SANDBOX = '1';
  assert.equal(launchOptions({}).chromiumSandbox, false);
  // The option wins over the environment, either way.
  assert.equal(launchOptions({ browserSandbox: true }).chromiumSandbox, true);
});

test('every site in a process of its own, and without the SwiftShader fallback for web content', () => {
  const options = launchOptions({});
  assert.ok(options.args?.includes('--site-per-process'));
  assert.ok(Array.isArray(options.ignoreDefaultArgs) && options.ignoreDefaultArgs.includes('--enable-unsafe-swiftshader'));
  assert.ok(!options.args?.includes('--no-sandbox'));
});

test("WebRTC gets no UDP, under the switch's name in Chrome and in the headless shell (each ignores the other's)", () => {
  const args = launchOptions({}).args ?? [];
  assert.ok(args.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'));
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'));
});

test("a sandbox that cannot start fails the launch with the opt-out to use; other launch errors are left as they are", () => {
  // Playwright's message when Chromium reports no usable sandbox (its doRewriteStartupLog).
  const playwright = new Error("browserType.launch: Target page, context or browser has been closed\nBrowser logs:\nChromium sandboxing failed!\n================================\nTo avoid the sandboxing issue, do either of the following:");
  for (const err of [playwright, new Error('[pid=1][err] No usable sandbox! If you are running on Ubuntu 23.10+ ...'), new Error('see crbug.com/638180')]) {
    const advice = sandboxUnavailable(err);
    assert.ok(advice, err.message);
    assert.match(advice.message, /--no-browser-sandbox/);
    assert.match(advice.message, /SANDBURG_NO_BROWSER_SANDBOX=1/);
    assert.match(advice.message, /browserSandbox: false/);
    assert.match(advice.message, /apparmor_restrict_unprivileged_userns/);
    assert.equal(advice.cause, err);
    // The CLI prints such an error's message alone, and exits 2.
    assert.ok(advice instanceof BrowserSetupError);
  }
  assert.equal(sandboxUnavailable(new Error("Executable doesn't exist at /x/chrome")), null);
  assert.equal(sandboxUnavailable('Chromium sandboxing failed!'), null);
});

test("Playwright's SIGINT, SIGTERM and SIGHUP listeners are left out for a caller that handles them (the CLI)", () => {
  const off = { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false };
  assert.deepEqual(Object.fromEntries(Object.entries(launchOptions({ handleSignals: false })).filter(([k]) => k.startsWith('handleSIG'))), off);
  // A library caller's session keeps Playwright's defaults (they close the browser on a signal).
  for (const options of [{}, { handleSignals: true }]) assert.deepEqual(Object.keys(launchOptions(options)).filter((k) => k.startsWith('handleSIG')), []);
});

test('a browser older than Chromium 157 is warned of: its WebAssembly threads see memory growth late (ADR 0070)', () => {
  assert.match(oldBrowser('156.0.7999.1') ?? '', /^Chromium 156\.0\.7999\.1 is older than 157: .*memory access out of bounds/);
  assert.equal(oldBrowser('157.0.8000.0'), null);
  assert.equal(oldBrowser('159.0.8154.6'), null);
  assert.equal(oldBrowser('HeadlessChrome'), null, 'a version it cannot read is not warned of');
  // Playwright's own build is never warned of: a Playwright that went back past 157 fails here.
  const require = createRequire(import.meta.url);
  const browsers = require(require.resolve('playwright-core/package.json').replace(/package\.json$/, 'browsers.json')) as { browsers: { name: string; browserVersion: string }[] };
  for (const b of browsers.browsers.filter((b) => b.name.startsWith('chromium'))) assert.ok(Number.parseInt(b.browserVersion, 10) >= MIN_CHROMIUM, `${b.name} ${b.browserVersion}`);
});

test("Playwright is an optional peer dependency at the exact version Sandburg drives, the one it develops with (ADR 0074)", async () => {
  const { readFile } = await import('node:fs/promises');
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as Record<string, Record<string, unknown>>;
  for (const name of ['playwright-core', '@playwright/test']) {
    assert.equal(pkg.dependencies[name], undefined, `${name} is not a dependency: the browser runtime's embedders do without it`);
    assert.match(String(pkg.peerDependencies[name]), /^\d+\.\d+\.\d+$/, `${name}: an exact version (its Chromium build is that version's)`);
    // An update of the development copy (Dependabot) that leaves the peer behind fails here.
    assert.equal(pkg.peerDependencies[name], pkg.devDependencies[name], name);
    assert.deepEqual(pkg.peerDependenciesMeta[name], { optional: true }, name);
  }
});
