/**
 * WebRTC from a sandbox's page (src/orchestrator/launch.ts, WEBRTC_IP_HANDLING): its UDP would go
 * around the egress gateway and proxy, so Chromium is launched to give WebRTC no UDP. A context set up
 * as Session.openTab sets one up tries STUN, TURN over UDP and TURN over TCP at a UDP socket on
 * 127.0.0.1, from each kind of frame an app reaches, in each Chromium build: the headless shell and
 * Chrome know the switch by different names. Then the reference runtime's context, through a Session.
 */
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Frame, type LaunchOptions, type Page } from 'playwright-core';
import { BrowserSetupError, launchOptions, missingBrowser, refuseWebRtcUdp } from '../../src/orchestrator/launch.ts';
import { EgressProxy } from '../../src/orchestrator/egress-proxy.ts';
import { newEgressStats, originMatcher } from '../../src/orchestrator/egress.ts';
import { Session, type NodeRuntime, type SessionOptions } from '../../src/orchestrator/session.ts';
import { tempDir } from '../unit/temp-dir.ts';

let udp: Socket;
let port: number;
const packets: string[] = [];
let barrier: (() => void) | null = null;

before(async () => {
  udp = createSocket('udp4');
  udp.on('message', (m, from) => {
    if (m.toString() === 'barrier') return barrier?.();
    packets.push(`${m.length} bytes from ${from.address}:${from.port}`);
  });
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  port = udp.address().port;
});
after(() => udp?.close());

/**
 * Waits for a datagram sent now to reach the socket: what Chromium sent before it (the page closed its
 * peer connection first) is queued ahead of it on loopback.
 */
async function drained(): Promise<void> {
  const sender = createSocket('udp4');
  const arrived = new Promise<void>((resolve) => (barrier = resolve));
  sender.send('barrier', port, '127.0.0.1');
  await arrived;
  barrier = null;
  sender.close();
}

/**
 * Has `frame` (or, with `fresh`, a new about:blank iframe of it, whose RTCPeerConnection is its own)
 * gather ICE candidates against 127.0.0.1:port; resolves when gathering is complete (with no UDP, at
 * once) and what was sent before has arrived. A packet that arrives first ends the wait, and fails.
 */
async function attempt(frame: Frame, fresh = false): Promise<void> {
  const packet = new Promise<void>((resolve) => udp.once('message', () => resolve()));
  const gathered = frame.evaluate(
    async ({ port, fresh }) => {
      let win: Window = window;
      if (fresh) {
        const iframe = document.createElement('iframe');
        document.body.append(iframe);
        win = iframe.contentWindow!;
      }
      const PC = (win as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection;
      const pc = new PC({
        iceServers: [
          { urls: `stun:127.0.0.1:${port}` },
          { urls: [`turn:127.0.0.1:${port}?transport=udp`, `turn:127.0.0.1:${port}?transport=tcp`], username: 'u', credential: 'c' },
        ],
      });
      pc.createDataChannel('x');
      const complete = new Promise<void>((resolve) => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve()));
      await pc.setLocalDescription(await pc.createOffer());
      await complete;
      pc.close();
    },
    { port, fresh },
  );
  await Promise.race([gathered.then(drained), packet]);
  assert.deepEqual(packets, [], `UDP left the sandbox (${frame.url()}${fresh ? ', fresh iframe' : ''}): ${packets.slice(0, 3).join('; ')}`);
}

/** Launches `options`; skips the test if that browser is not installed (never in CI, where both are). */
async function launch(t: TestContext, options: LaunchOptions): Promise<Browser | null> {
  try {
    return await chromium.launch(options);
  } catch (err) {
    if (!missingBrowser(err) || process.env.CI) throw err;
    t.skip(`not installed: ${(err as Error).message.split('\n')[0]}`);
    return null;
  }
}

const session = launchOptions({});
// The headless shell is what Playwright launches headless; Chromium itself runs in its new headless mode.
const browsers: [string, LaunchOptions][] = [
  ['the headless shell', { ...session, executablePath: undefined }],
  ['Chromium (new headless)', { ...session, executablePath: undefined, channel: 'chromium' }],
];
if (session.executablePath) browsers.unshift([`SANDBURG_CHROMIUM (${session.executablePath})`, session]);

for (const [name, options] of browsers) {
  test(`${name}: a page sends no UDP with WebRTC, from the page, its frames, a fresh iframe or a popup; its TURN over TCP is refused and recorded`, async (t) => {
    const browser = await launch(t, options);
    if (!browser) return;
    const stats = newEgressStats();
    const proxy = new EgressProxy(originMatcher([]), stats, { noTunnels: true });
    await proxy.listen();
    try {
      await refuseWebRtcUdp(browser, options.executablePath);
      // Gathering that does not complete in time fails the check (here: before it can).
      await assert.rejects(refuseWebRtcUdp(browser, undefined, 0), /did not finish gathering WebRTC candidates within 0 ms/);
      // As Session.openTab: the context's own egress proxy, only the host server bypassing it.
      const context: BrowserContext = await browser.newContext({ proxy: { server: proxy.server, bypass: '<-loopback>,*.sandburg.localhost:1' } });
      const page = await context.newPage();
      await page.setContent('<iframe srcdoc="<p>srcdoc</p>"></iframe><iframe></iframe>');
      const frames = page.frames();
      assert.equal(frames.length, 3);
      for (const frame of frames) await attempt(frame);
      await attempt(page.mainFrame(), true);
      // A popup is a page of its own in the same context.
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => void window.open('about:blank'))]);
      await attempt(popup.mainFrame());
      // What is left to WebRTC is TURN over TCP through the context's proxy: refused, and recorded.
      assert.ok(stats.blocked.some((b) => b.method === 'CONNECT' && b.url.includes(`127.0.0.1:${port}`)), JSON.stringify(stats.blocked));
      // Not exposed to workers at all.
      const inWorker = await page.evaluate(
        () =>
          new Promise((resolve) => {
            const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(typeof RTCPeerConnection)'], { type: 'text/javascript' })));
            worker.onmessage = (e) => resolve(e.data);
          }),
      );
      assert.equal(inWorker, 'undefined');
    } finally {
      await browser.close();
      await proxy.close();
    }
  });
}

// The session's launch without the switches (as a build that knows neither), or with another policy
// in their place. default_public_interface_only gathers no host candidate (Chromium 158), yet sends
// STUN over UDP: what it sends the check's own STUN server refuses it.
const permissive: [string, RegExp][] = [
  ['no policy', /\((it gathered "candidate:.* typ host|it sent UDP to a STUN server on 127\.0\.0\.1:\d+)/],
  ['default', /\((it gathered "candidate:.* typ host|it sent UDP to a STUN server on 127\.0\.0\.1:\d+)/],
  ['default_public_and_private_interfaces', /\((it gathered "candidate:.* typ host|it sent UDP to a STUN server on 127\.0\.0\.1:\d+)/],
  ['default_public_interface_only', /\(it sent UDP to a STUN server on 127\.0\.0\.1:\d+\)/],
];
for (const [policy, evidence] of permissive) {
  test(`a Chromium that gives WebRTC UDP (${policy}) is refused, naming the browser`, async (t) => {
    const args = session.args?.filter((a) => !a.includes('webrtc-ip-handling-policy')) ?? [];
    if (policy !== 'no policy') args.push(`--webrtc-ip-handling-policy=${policy}`, `--force-webrtc-ip-handling-policy=${policy}`);
    const browser = await launch(t, { ...session, args });
    if (!browser) return;
    try {
      await assert.rejects(refuseWebRtcUdp(browser, '/opt/my-chromium'), (err: Error) => {
        assert.ok(err instanceof BrowserSetupError);
        assert.match(err.message, /gives WebRTC UDP despite --webrtc-ip-handling-policy=disable_non_proxied_udp and --force-webrtc-ip-handling-policy=disable_non_proxied_udp/);
        assert.match(err.message, evidence);
        assert.match(err.message, /\/opt\/my-chromium \(SANDBURG_CHROMIUM or executablePath\)/);
        return true;
      });
    } finally {
      await browser.close();
    }
  });
}

/** A fake reference runtime whose start() serves `html` once `starting` lets it; `app` is its server. */
function fakeRuntime(html: string, starting: Promise<void> = Promise.resolve()): NodeRuntime & { app: Server } {
  const app = createHttpServer((_, res) => res.setHeader('content-type', 'text/html').end(html));
  return {
    app,
    name: 'fake-reference',
    version: '1',
    egress: [],
    probe: () => ({ verdict: 'supported' }),
    mount: async () => {},
    install: async () => ({ resolution: 'none', lockfileHonored: false, dependencies: {} }),
    start: async () => {
      await starting;
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      return { port: (app.address() as AddressInfo).port };
    },
    logs: () => [],
    dispose: async () => void app.close(),
  };
}

/** A project directory for a fake runtime's run. */
function project(): string {
  const dir = tempDir('sandburg-webrtc-');
  writeFileSync(join(dir, 'package.json'), '{"name":"webrtc-app","private":true}');
  return dir;
}

/** An open Session; skips the test if its browser is not installed (never in CI). */
async function openSession(t: TestContext, dir: string): Promise<Session | null> {
  const options: SessionOptions = { spareTab: false, storeDir: join(dir, '.store'), cacheDir: join(dir, '.cache'), codeCacheDir: null };
  const s = new Session(options);
  try {
    await s.open();
    return s;
  } catch (err) {
    if (!(err instanceof BrowserSetupError && /is not installed/.test(err.message)) || process.env.CI) throw err;
    t.skip(`not installed: ${err.message}`);
    return null;
  }
}

test("the reference runtime's page reaches no other port on *.sandburg.localhost: WebRTC's TURN over TCP goes to its egress proxy", async (t) => {
  // A TCP server on another port of the host's: what a TURN server over TCP would be.
  const connections: string[] = [];
  const tcp: Server = createTcpServer((socket) => {
    connections.push(`from ${socket.remotePort}`);
    socket.on('error', () => {});
    socket.destroy();
  });
  tcp.on('error', () => {});
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  let s: Session | null = null;
  try {
    const tcpPort = (tcp.address() as AddressInfo).port;
    const connected = new Promise<void>((resolve) => tcp.once('connection', () => resolve()));
    // The app: a page that asks for that TURN server, and says when gathering is complete.
    const html = `<!doctype html><body><script>
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'turn:other.sandburg.localhost:${tcpPort}?transport=tcp', username: 'u', credential: 'c' }] });
      pc.createDataChannel('x');
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { pc.close(); document.body.dataset.gathered = ''; } });
      pc.createOffer().then((o) => pc.setLocalDescription(o));
    </script></body>`;
    const dir = project();
    s = await openSession(t, dir);
    if (!s) return;
    const run = s.run(dir, { nodeRuntime: () => fakeRuntime(html), readySelector: 'body[data-gathered]', outDir: join(dir, '.out') });
    const result = await Promise.race([run, connected.then(() => null)]);
    assert.deepEqual(connections, [], 'TCP reached another port on the host');
    assert.ok(result, 'the run ended');
    assert.equal(result.phases.find((p) => p.name === 'ready')?.status, 'ok', JSON.stringify(result.failure));
    assert.ok(result.network.blocked.some((b) => b.method === 'CONNECT' && b.url.includes(`other.sandburg.localhost:${tcpPort}`)), JSON.stringify(result.network.blocked));
  } finally {
    await s?.close();
    tcp.close();
  }
});

test("a reference runtime that starts after its start phase timed out gets no browser context: the run had closed what it had", async (t) => {
  const dir = project();
  const s = await openSession(t, dir);
  if (!s) return;
  try {
    let release = () => {};
    const starting = new Promise<void>((resolve) => (release = resolve));
    const runtime = fakeRuntime('<p>late</p>', starting);
    t.after(() => void runtime.app.close());
    const result = await s.run(dir, { nodeRuntime: () => runtime, infraRetries: 0, timeouts: { start: 50 }, outDir: join(dir, '.out') });
    assert.equal(result.phases.find((p) => p.name === 'start')?.status, 'timeout');
    const browser = (s as unknown as { browser: Browser }).browser;
    release();
    await new Promise((resolve) => runtime.app.once('listening', resolve));
    // The late start's continuation runs in the microtasks after it returns; a context it asked for is
    // created before one asked for after it (one connection to the browser, in order).
    await new Promise((resolve) => setImmediate(resolve));
    const probe = await browser.newContext();
    await probe.close();
    // The session's own (the code cache compiles axe-core in one while it opens) aside.
    const contexts = browser.contexts().filter((c) => !c.pages().some((p) => p.url().startsWith('http://code-cache.sandburg.invalid/')));
    assert.deepEqual(contexts.map((c) => c.pages().map((p) => p.url())), []);
  } finally {
    await s.close();
  }
});

test('a held run whose start phase times out while its context is being set up holds one tab, not two', async (t) => {
  const dir = project();
  const s = await openSession(t, dir);
  if (!s) return;
  try {
    const runtime = fakeRuntime('<p>app</p>');
    t.after(() => void runtime.app.close());
    // The run's context (the one with its egress proxy) finishes its init script only once the held
    // tab is open: after the start phase's deadline, while the start callback still awaits it.
    const browser = (s as unknown as { browser: Browser }).browser;
    const newContext = browser.newContext.bind(browser);
    let held: Page | null = null;
    const opened: string[] = [];
    browser.newContext = async (options) => {
      const context = await newContext(options);
      if (!options?.proxy) return context;
      const tabOpened = new Promise<Page>((resolve) => context.once('page', resolve));
      const addInitScript = context.addInitScript.bind(context);
      context.addInitScript = (async (script: string) => {
        const added = await addInitScript(script);
        held = await tabOpened;
        return added;
      }) as BrowserContext['addInitScript'];
      const newPage = context.newPage.bind(context);
      context.newPage = () => {
        opened.push(new Error().stack?.split('\n')[2]?.trim() ?? '');
        return newPage();
      };
      return context;
    };
    const running = s.run(dir, { nodeRuntime: () => runtime, infraRetries: 0, hold: true, timeouts: { start: 50 }, outDir: join(dir, '.out') });
    while (!held) await new Promise((resolve) => setImmediate(resolve));
    // The start callback's continuation, after the init script, runs in the microtasks before this.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened.length, 1, opened.join('; '));
    await (held as Page).close();
    const result = await running;
    assert.equal(result.phases.find((p) => p.name === 'start')?.status, 'timeout');
  } finally {
    await s.close();
  }
});
