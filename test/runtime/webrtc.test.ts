/**
 * WebRTC from a sandbox's page (src/orchestrator/launch.ts, WEBRTC_IP_HANDLING): its UDP would go
 * around the egress gateway and proxy, so Chromium is launched to give WebRTC no UDP. A context set up
 * as Session.openTab sets one up tries STUN, TURN over UDP and TURN over TCP at a UDP socket and a TCP
 * server on 127.0.0.1, from each kind of frame an app reaches.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { chromium, type Browser, type BrowserContext, type Frame } from 'playwright-core';
import { launchOptions } from '../../src/orchestrator/launch.ts';
import { EgressProxy } from '../../src/orchestrator/egress-proxy.ts';
import { newEgressStats, originMatcher } from '../../src/orchestrator/egress.ts';

let browser: Browser;
let context: BrowserContext;
let proxy: EgressProxy;
let udp: Socket;
let port: number;
const stats = newEgressStats();
const packets: string[] = [];

before(async () => {
  udp = createSocket('udp4');
  udp.on('message', (m, from) => packets.push(`${m.length} bytes from ${from.address}:${from.port}`));
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve));
  port = udp.address().port;
  browser = await chromium.launch(launchOptions({}));
  proxy = new EgressProxy(originMatcher([]), stats, { noTunnels: true });
  await proxy.listen();
  // As Session.openTab: the context's own egress proxy, only the host server bypassing it.
  context = await browser.newContext({ proxy: { server: proxy.server, bypass: '<-loopback>,*.sandburg.localhost:1' } });
});
after(async () => {
  await browser?.close();
  await proxy?.close();
  udp?.close();
});

/**
 * Has `frame` (or, with `fresh`, a new about:blank iframe of it, whose RTCPeerConnection is its own)
 * gather ICE candidates against 127.0.0.1:port, and resolves when gathering is complete: with no UDP,
 * at once. A packet that reaches the socket first ends the wait too, and fails the test.
 */
async function attempt(frame: Frame, fresh = false): Promise<void> {
  const packet = new Promise<void>((resolve) => udp.once('message', () => resolve()));
  const gathered = frame.evaluate(async ({ port, fresh }) => {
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
  }, { port, fresh });
  await Promise.race([gathered, packet]);
  assert.deepEqual(packets, [], `UDP left the sandbox (${frame.url()}${fresh ? ', fresh iframe' : ''}): ${packets.slice(0, 3).join('; ')}`);
}

test('a page cannot send UDP with WebRTC, from the page, its frames, a fresh iframe or a popup; its TURN over TCP is refused and recorded', async () => {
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
});

test('RTCPeerConnection is not exposed to workers', async () => {
  const page = await context.newPage();
  const types = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(typeof RTCPeerConnection)'], { type: 'text/javascript' })));
        worker.onmessage = (e) => resolve(e.data);
      }),
  );
  assert.equal(types, 'undefined');
});
