/**
 * How a session launches Chromium: its OS sandbox, its flags, the proxy that blocks what escapes the
 * egress gateway, the extra CAs it pins, and the advice when the browser is missing or its sandbox
 * cannot start.
 */
import { X509Certificate, createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Browser, LaunchOptions } from 'playwright-core';
import { SANDBOX_DOMAIN } from './host-server.ts';
import type { SessionOptions } from './session.ts';

/** Blocks any request that escapes the gateway: the proxy address is unroutable. */
const DEAD_PROXY = 'http://127.0.0.1:9';

/** The browser cannot start on this host as it is: the message says what to change (the CLI prints it alone). */
export class BrowserSetupError extends Error {
  override name = 'BrowserSetupError';
}

/**
 * Playwright's own advice for a missing browser (`npx playwright install`) runs the latest
 * Playwright, whose Chromium build may not be the one the Playwright installed with Sandburg drives.
 */
export function missingBrowser(err: unknown): BrowserSetupError | null {
  if (!(err instanceof Error) || !err.message.includes("Executable doesn't exist")) return null;
  const { version } = createRequire(import.meta.url)('playwright-core/package.json') as { version: string };
  return new BrowserSetupError(`Chromium for Playwright ${version} is not installed. Run: npx playwright@${version} install chromium (on Linux, add --with-deps for its system libraries), or set SANDBURG_CHROMIUM to a Chromium binary.`);
}

/**
 * Whether a session runs Chromium inside its OS sandbox: SessionOptions.browserSandbox, else on
 * unless $SANDBURG_NO_BROWSER_SANDBOX is 1. Playwright launches Chromium with --no-sandbox unless
 * asked otherwise; Sandburg asks, and never falls back on its own (launch fails instead, see
 * sandboxUnavailable): a run without the sandbox is one someone chose, and its result says so.
 */
export function browserSandbox(options: SessionOptions): boolean {
  const value = process.env.SANDBURG_NO_BROWSER_SANDBOX;
  if (options.browserSandbox === undefined && value && value !== '1' && value !== '0' && !warnedValue) {
    warnedValue = true;
    process.emitWarning(`SANDBURG_NO_BROWSER_SANDBOX=${value} leaves Chromium's OS sandbox on: only 1 turns it off`);
  }
  return options.browserSandbox ?? value !== '1';
}

let warnedValue = false;

/** What the CLI says of a session (and a run's summary) without the sandbox. */
export const NO_SANDBOX = "Chromium's OS sandbox is off (--no-browser-sandbox or SANDBURG_NO_BROWSER_SANDBOX=1)";

/**
 * The launch failed because Chromium's OS sandbox could not start (Playwright's own message for
 * it, or Chromium's in the browser's log): what to change, and the explicit opt-out.
 */
export function sandboxUnavailable(err: unknown): BrowserSetupError | null {
  if (!(err instanceof Error) || !/Chromium sandboxing failed|No usable sandbox|crbug\.com\/(?:638180|357670)/.test(err.message)) return null;
  const root = process.getuid?.() === 0 ? ' Sandburg is running as root, where Chromium cannot use it: run as another user.' : '';
  return new BrowserSetupError(
    `Chromium's OS sandbox could not start on this host.${root} Sandburg runs the browser sandboxed and does not fall back to running it without the sandbox. ` +
      'Make the sandbox available (on Linux it needs unprivileged user namespaces; Ubuntu 23.10 and later restrict them with AppArmor: sysctl kernel.apparmor_restrict_unprivileged_userns=0, or an AppArmor profile for the Chromium binary), ' +
      'or turn it off explicitly: --no-browser-sandbox, SANDBURG_NO_BROWSER_SANDBOX=1, or browserSandbox: false in SessionOptions. Results record it (environment.browserSandbox).',
    { cause: err },
  );
}

/**
 * The first Chromium whose WebAssembly sees another thread's growth of a shared memory at once
 * (crbug.com/529880019, crbug.com/533026477). Before it, `memory.fill`, `memory.copy` and atomic
 * operations on memory another thread had just grown trapped as out of bounds (rolldown's
 * WebAssembly build did, in calloc; ADR 0070). Playwright's own build is newer: only a browser given
 * with SANDBURG_CHROMIUM or `executablePath` can be older.
 */
export const MIN_CHROMIUM = 157;

/** What to warn of a browser older than MIN_CHROMIUM (Browser.version(), e.g. "156.0.7999.1"), or null. */
export function oldBrowser(version: string): string | null {
  const major = Number.parseInt(version, 10);
  if (!(major < MIN_CHROMIUM)) return null;
  return `Chromium ${version} is older than ${MIN_CHROMIUM}: WebAssembly threads in it can trap with "memory access out of bounds" on memory another thread just grew (rolldown's WebAssembly build does). Use Playwright's Chromium (unset SANDBURG_CHROMIUM) or Chromium ${MIN_CHROMIUM} or later.`;
}

/**
 * Switches of Playwright's that Sandburg leaves out. --enable-unsafe-swiftshader lets web content
 * fall back to SwiftShader, a CPU implementation of the GPU, where Chromium otherwise refuses it: the
 * headless shell runs WebGL and WebGL 2 on SwiftShader (through ANGLE) without it (Chrome Headless
 * Shell 156: same renderer, same pixels), so it gave runs nothing but the exposure.
 */
const IGNORED_SWITCHES = ['--enable-unsafe-swiftshader'];

/**
 * How long a WebAssembly function runs before V8 compiles optimized code for it. Every run compiles
 * the dev tools' WebAssembly builds (esbuild, SWC, rolldown) anew, in its own browser context. At
 * V8's default (13M, a rough count of bytes executed), esbuild's Go build had ~35 functions
 * optimized in a warm Vite run: 2.5 s of CPU on background threads, for a run that took 3.5 s, while
 * the runtime's thread waited for cores. At 100 times the default, only code that keeps running (a
 * long build, an edit loop) is optimized. Warm runs took 20-37% less time (Vite, Next.js, SvelteKit,
 * Angular); turning optimization off altogether (--liftoff-only) helped Vite but not Next.js' SWC.
 */
const WASM_TIERING_BUDGET = 1_300_000_000;

/**
 * Chromium features that reach the network from a sandbox's browser context on their own, through
 * its egress proxy, which refuses them, so that the network check counted them against the app:
 * PreconnectToSearch opens connections to the default search engine as a context starts (`CONNECT
 * www.google.com:443`, 4 per context), AutofillServerCommunication asks content-autofill.googleapis.com
 * about forms. Playwright turns off others of the kind (AimEnabled, OptimizationHints).
 */
const DISABLED_FEATURES = ['PreconnectToSearch', 'AutofillServerCommunication'];

/**
 * WebRTC sends UDP (STUN, TURN, ICE checks, data channels) from the browser's network process
 * straight to any host and port, around the egress gateway and proxy: an app could reach the network
 * with nothing recorded in network.blocked. `disable_non_proxied_udp` leaves WebRTC no UDP at all,
 * only TURN over TCP through the context's proxy, which the egress proxy refuses (and records) like
 * any other tunnel. The browser enforces it for every page, frame and popup, before any script runs,
 * where deleting RTCPeerConnection from script would not hold (a fresh iframe's own copy). The two
 * Chromium builds name the switch differently: Chrome's (Chrome for Testing 158) is
 * --webrtc-ip-handling-policy, the headless shell's --force-webrtc-ip-handling-policy; each ignores
 * the other's: a build that knows neither is refused (refuseWebRtcUdp).
 */
const WEBRTC_IP_HANDLING = ['--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'];

/**
 * Fails unless `browser` keeps WebRTC off UDP (WEBRTC_IP_HANDLING), so that a Chromium that knows
 * neither switch (a SANDBURG_CHROMIUM build, a renamed switch) runs no app rather than one that can
 * reach the network around the egress gateway. The check's peer connection has a STUN server of its
 * own, a UDP socket on 127.0.0.1: where WebRTC may send UDP, it gathers a host candidate or sends that
 * server a binding request, and either fails the check. Only a browser that sends nothing and gathers
 * nothing passes, once gathering is complete (~200 ms with its context: Chrome for Testing 158). Not
 * gathering host candidates is no evidence alone: under `default_public_interface_only` Chromium 158
 * gathers none (without a STUN server it never completes), yet sends STUN over UDP. Gathering that does
 * not complete within `timeoutMs` fails the check too: a session that cannot tell does not open, rather
 * than hang.
 */
export async function refuseWebRtcUdp(browser: Browser, executablePath = process.env.SANDBURG_CHROMIUM, timeoutMs = 5_000): Promise<void> {
  const stun = createSocket('udp4');
  const bound = new Promise<void>((resolve, reject) => {
    stun.once('error', reject);
    stun.bind(0, '127.0.0.1', resolve);
  });
  await bound.catch((err: unknown) => {
    stun.close();
    throw err;
  });
  stun.on('error', () => {});
  const { port } = stun.address();
  const sent = new Promise<string>((resolve) => stun.once('message', () => resolve(`it sent UDP to a STUN server on 127.0.0.1:${port}`)));
  const context = await browser.newContext().catch((err: unknown) => {
    stun.close();
    throw err;
  });
  try {
    const page = await context.newPage();
    // What it did (null: nothing, false: gathering did not complete in time).
    const gathered = page.evaluate(
      ({ port, timeoutMs }) =>
        new Promise<string | null | false>((resolve) => {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });
          const end = (found: string | null | false) => {
            clearTimeout(timer);
            pc.close();
            resolve(found);
          };
          const timer = setTimeout(() => end(false), timeoutMs);
          pc.addEventListener('icecandidate', (e) => e.candidate?.candidate && e.candidate.type !== 'relay' && end(`it gathered "${e.candidate.candidate}"`));
          pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && end(null));
          pc.createDataChannel('check');
          void pc.createOffer().then((offer) => pc.setLocalDescription(offer));
        }),
      { port, timeoutMs },
    );
    // Closing the context rejects a check the datagram has already decided.
    gathered.catch(() => {});
    const found = await Promise.race([gathered, sent]);
    if (found === null) return;
    const named = executablePath ? ` ${executablePath} (SANDBURG_CHROMIUM or executablePath) is that browser: use Playwright's Chromium, or a build that knows one of the switches.` : '';
    if (found === false) {
      throw new BrowserSetupError(
        `Chromium ${browser.version()} did not finish gathering WebRTC candidates within ${timeoutMs} ms, so Sandburg cannot tell whether it keeps WebRTC off UDP (${WEBRTC_IP_HANDLING.join(' and ')}), and runs no app in it.${named}`,
      );
    }
    throw new BrowserSetupError(
      `Chromium ${browser.version()} gives WebRTC UDP despite ${WEBRTC_IP_HANDLING.join(' and ')} (${found}): an app could reach the network around the egress gateway, so Sandburg runs no app in it.${named}`,
    );
  } finally {
    await context.close().catch(() => {});
    stun.close();
  }
}

/**
 * Each site in a renderer process of its own, frames included. Each run already has its own browser
 * context, so its own renderer; without this switch the headless shell keeps a cross-site frame in
 * its parent's renderer (Chrome Headless Shell 141 and 156), and with it a frame of another site is
 * isolated from the app's page as in desktop Chrome.
 *
 * Playwright's --disable-popup-blocking stays: the headless shell has no popup blocker (a script's
 * window.open, even one without a user gesture, opens a page with the switch or without it, 156), and
 * a popup opens in the run's own browser context, its requests policed by the run's egress proxy and
 * routes like the page's (ADR 0030). It matters only to a headed browser (`sandburg open`).
 */
const SITE_ISOLATION = '--site-per-process';

let playwrightFeatures: string[] | null | undefined;

/**
 * The features Playwright's own `--disable-features` switch turns off (chromiumSwitches in
 * playwright-core, which does not export them), or null if they cannot be read. Chromium takes only
 * the last `--disable-features`: one of ours alone would turn Playwright's back on.
 */
export function playwrightDisabledFeatures(): string[] | null {
  if (playwrightFeatures !== undefined) return playwrightFeatures;
  try {
    const bundle = readFileSync(createRequire(import.meta.url).resolve('playwright-core/lib/coreBundle'), 'utf8');
    const list = /\bdisabledFeatures = \[([^\]]*)\]/.exec(bundle)?.[1] ?? '';
    const names = [...list.replace(/\/\/.*$/gm, '').matchAll(/"([A-Za-z0-9_]+)"/g)].map((m) => m[1]);
    playwrightFeatures = names.length && bundle.includes(`"--disable-features=" + disabledFeatures.join(",")`) ? names : null;
  } catch {
    playwrightFeatures = null;
  }
  return playwrightFeatures;
}

/** Chromium launch options. Exported so tests can check the network backstop without the gateway. */
export function launchOptions(options: SessionOptions): LaunchOptions {
  const ca = options.extraCaCerts === undefined ? (process.env.SANDBURG_EXTRA_CA_CERTS ?? process.env.NODE_EXTRA_CA_CERTS) : options.extraCaCerts;
  const spki = ca ? spkiHashes(ca) : [];
  // Playwright's switch is replaced by one with its features and ours (unread: left as it is).
  const features = playwrightDisabledFeatures();
  return {
    headless: options.headless ?? true,
    ...(options.handleSignals === false && { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }),
    chromiumSandbox: browserSandbox(options),
    args: [
      SITE_ISOLATION,
      `--js-flags=--wasm-tiering-budget=${WASM_TIERING_BUDGET}`,
      ...WEBRTC_IP_HANDLING,
      ...(spki.length ? [`--ignore-certificate-errors-spki-list=${spki.join(',')}`] : []),
      ...(features ? [`--disable-features=${[...features, ...DISABLED_FEATURES].join(',')}`] : []),
    ],
    ignoreDefaultArgs: [...IGNORED_SWITCHES, ...(features ? [`--disable-features=${features.join(',')}`] : [])],
    executablePath: options.executablePath ?? process.env.SANDBURG_CHROMIUM,
    // Default for contexts without their own egress-proxy credentials: only sandbox origins
    // bypass the dead proxy. Leading "<-loopback>" is required for
    // Chromium to honor the rule for *.localhost; it also keeps plain 127.0.0.1 blocked.
    proxy: { server: DEAD_PROXY, bypass: `<-loopback>,*.${SANDBOX_DOMAIN}` },
  };
}

/** base64 sha256 of each certificate's SubjectPublicKeyInfo, as Chromium's SPKI list expects. */
function spkiHashes(pemPath: string): string[] {
  const pem = readFileSync(pemPath, 'utf8');
  return (pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((c) =>
    createHash('sha256').update(new X509Certificate(c).publicKey.export({ type: 'spki', format: 'der' })).digest('base64'),
  );
}
