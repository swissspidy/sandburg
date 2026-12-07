/**
 * The host server's boundaries (ADR 0001, ADR 0030), tried from outside: a request names its
 * sandbox by its Host, requests from another site or from a client that is not a browser (no
 * Sec-Fetch-Site) are refused, and the file channel's upgrade is
 * routed to the sandbox it names and accepted only from that sandbox's own pages.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { HostServer, SANDBOX_DOMAIN } from '../../src/orchestrator/host-server.ts';
import { FILE_CHANNEL_PATH } from '../../src/file-channel.ts';
import type { AdapterDescriptor, HostRequest, HostResponse } from '../../src/types.ts';

const served: string[] = [];

function adapter(name: string): AdapterDescriptor {
  return {
    name,
    version: '0',
    browserEntry: '',
    assets: {},
    egress: [],
    crossOriginIsolation: false,
    probe: () => ({ verdict: 'supported' }),
    serve: async (req: HostRequest) => {
      served.push(`${name} ${req.method} ${req.path}`);
      return { status: 200, body: `${name} answers` };
    },
  };
}

let host: HostServer;
let one: string;
let two: string;

before(async () => {
  host = new HostServer();
  await host.listen();
  one = host.register('one', adapter('one'));
  two = host.register('two', adapter('two'));
});
after(() => host.close());

/**
 * A request to the host server as a browser would send it, with the headers given: a same-origin
 * request unless they say otherwise (a header given as null is not sent).
 */
function get(path: string, headers: Record<string, string | null>, method = 'GET'): Promise<{ status: number; body: string }> {
  const sent = Object.fromEntries(Object.entries({ 'sec-fetch-site': 'same-origin', ...headers }).filter((h): h is [string, string] => h[1] !== null));
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: host.port, path, method, headers: sent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const hostOf = (origin: string) => new URL(origin).host;

test('a request is served only for a registered sandbox on the host server port', async () => {
  served.length = 0;
  assert.equal((await get('/__sandburg/x', { host: hostOf(one), 'sec-fetch-site': 'same-origin' })).body, 'one answers');
  // The same name on another port, an unknown sandbox, no Host at all, and the bare domain.
  for (const h of [`one.${SANDBOX_DOMAIN}:${host.port + 1}`, `three.${SANDBOX_DOMAIN}:${host.port}`, `127.0.0.1:${host.port}`, `${SANDBOX_DOMAIN}:${host.port}`, `localhost:${host.port}`]) {
    const res = await get('/__sandburg/x', { host: h });
    assert.equal(res.status, 403, h);
  }
  assert.deepEqual(served, ['one GET /__sandburg/x']);
});

test('a sandbox that ended is not served any more', async () => {
  const gone = host.register('gone', adapter('gone'));
  assert.equal((await get('/__sandburg/x', { host: hostOf(gone) })).status, 200);
  host.unregister('gone');
  assert.equal((await get('/__sandburg/x', { host: hostOf(gone) })).status, 403);
});

test('requests from another site are refused before the adapter sees them', async () => {
  served.length = 0;
  for (const site of ['same-site', 'cross-site']) {
    for (const path of ['/', '/__sandburg/host.js', '/__sandburg/dev-cache/0123456789abcdef01234567', '/__sandburg/compile', '/__sw__.js', '/__sandburg/node-worker.js', `/__sandburg/runtime/${'0'.repeat(64)}.mjs`]) {
      for (const method of ['GET', 'POST']) {
        const res = await get(path, { host: hostOf(one), 'sec-fetch-site': site, origin: two }, method);
        assert.deepEqual(res, { status: 403, body: 'requests from another site are refused' }, `${method} ${path} (${site})`);
      }
    }
  }
  assert.deepEqual(served, []);
  // The sandbox's own requests, and navigations the user starts (none), are served.
  assert.equal((await get('/', { host: hostOf(one), 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await get('/', { host: hostOf(one), 'sec-fetch-site': 'none' })).status, 200);
});

test('a request without a browser fetch site (a client that is not a browser) is refused before the adapter sees it', async () => {
  served.length = 0;
  const path = host.stash('one', '[1]');
  // No Sec-Fetch-Site, an empty one, and values no browser sends.
  for (const site of [null, '', 'same-origin, cross-site', 'Same-Origin', 'nonsense']) {
    for (const target of ['/', '/__sandburg/host.js', '/__sandburg/x', '/__sandburg/compile', '/__sw__.js', path]) {
      for (const method of ['GET', 'POST']) {
        const res = await get(target, { host: hostOf(one), 'sec-fetch-site': site, origin: one }, method);
        assert.deepEqual(res, { status: 403, body: 'requests without a browser fetch site are refused' }, `${method} ${target} (${site})`);
      }
    }
  }
  assert.deepEqual(served, []);
  // The stashed arguments were not taken by the refused requests; the page's own request gets them.
  assert.equal((await get(path, { host: hostOf(one), 'sec-fetch-site': 'same-origin' })).body, '[1]');
  // A browser's own requests: same-origin, and none, which only the browser itself sends (user-initiated navigations).
  for (const site of ['same-origin', 'none']) {
    assert.equal((await get('/', { host: hostOf(one), 'sec-fetch-site': site })).status, 200, site);
    assert.equal((await get('/__sandburg/x', { host: hostOf(one), 'sec-fetch-site': site }, 'POST')).body, 'one answers', site);
  }
});

test('sandbox ids are DNS labels: no dots, so a Host cannot name one sandbox inside another', () => {
  for (const id of ['a.b', 'one.two', '', 'A', 'a_b', 'a'.repeat(64), 'a:1']) assert.throws(() => host.register(id, adapter('x')), /invalid sandbox id/, id);
});

/** Asks for the file channel; resolves with the HTTP status of the answer (101 when it is accepted). */
function upgrade(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const all: Record<string, string> = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers };
    const socket = connect(host.port, '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    });
    let head = '';
    socket.setEncoding('utf8');
    socket.on('data', (d) => {
      head += String(d);
      const line = /^HTTP\/1\.1 (\d+)/.exec(head);
      if (line) {
        socket.destroy();
        resolve(Number(line[1]));
      }
    });
    socket.on('error', reject);
  });
}

test("the file channel opens only for a sandbox's own pages", async () => {
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: hostOf(one), origin: one }), 101);
  // Another sandbox's page, a page of another site, and a client that sends no Origin.
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: hostOf(one), origin: two }), 403);
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: hostOf(one), origin: 'https://example.com' }), 403);
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: hostOf(one) }), 403);
  // The Origin of the sandbox named in the Host, on another port.
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: hostOf(one), origin: `http://one.${SANDBOX_DOMAIN}:${host.port + 1}` }), 403);
  // An unknown sandbox, and other paths: no channel.
  assert.equal(await upgrade(FILE_CHANNEL_PATH, { host: `three.${SANDBOX_DOMAIN}:${host.port}`, origin: `http://three.${SANDBOX_DOMAIN}:${host.port}` }), 404);
  assert.equal(await upgrade('/__sandburg/other', { host: hostOf(one), origin: one }), 404);
});

function stub(serve: (req: HostRequest) => Promise<HostResponse | null>): AdapterDescriptor {
  return { name: 'stub', version: '0', browserEntry: '', assets: {}, egress: [], crossOriginIsolation: false, probe: () => ({ verdict: 'supported' }), serve } as unknown as AdapterDescriptor;
}

/** Sends `text` to the server and resolves with what came back once the server closed (or after `ms`). */
function raw(port: number, text: string, ms = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(text));
    let buf = '';
    const timer = setTimeout(() => (sock.destroy(), resolve(buf)), ms);
    sock.on('data', (d) => (buf += d.toString('latin1')));
    sock.on('close', () => (clearTimeout(timer), resolve(buf)));
    sock.on('error', reject);
  });
}

test('a request target that is not a URL path fails that connection only: the host server keeps serving', async () => {
  const host = new HostServer();
  await host.listen();
  host.register('s-test', stub(async () => ({ status: 200, body: 'ok' })));
  const hostHeader = `s-test.sandburg.localhost:${host.port}`;
  try {
    // A WebSocket upgrade to `//[` (`new URL` throws for it): the upgrade handler threw, and the process exited.
    const upgrade = await raw(host.port, `GET //[ HTTP/1.1\r\nHost: ${hostHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    assert.match(upgrade, /^HTTP\/1\.1 404 /);
    const plain = await raw(host.port, `GET //[ HTTP/1.1\r\nHost: ${hostHeader}\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n`);
    assert.match(plain, /^HTTP\/1\.1 400 /);
    const ok = await raw(host.port, `GET /__sandburg/anything HTTP/1.1\r\nHost: ${hostHeader}\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n`);
    assert.match(ok, /^HTTP\/1\.1 200 /);
  } finally {
    await host.close();
  }
});

test('a request the host fails to answer gets a 500 without the error: its details are logged on the host', async () => {
  const logged: [unknown, string][] = [];
  const host = new HostServer({ onError: (err, path) => logged.push([err, path]) });
  await host.listen();
  const secret = new Error(`ENOENT: no such file, open '${process.cwd()}/.sandburg/installs/x/node_modules/a.js'`);
  host.register('s-test', stub(async () => {
    throw secret;
  }));
  try {
    const answer = await raw(host.port, `GET /__sandburg/nm/x?token=1 HTTP/1.1\r\nHost: s-test.sandburg.localhost:${host.port}\r\nSec-Fetch-Site: same-origin\r\nConnection: close\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 500 /);
    assert.ok(answer.includes('internal error (logged by the host)'), answer);
    for (const leak of [process.cwd(), 'ENOENT', 'at ', '.sandburg']) assert.ok(!answer.includes(leak), leak);
    assert.deepEqual(logged, [[secret, '/__sandburg/nm/x']]);
  } finally {
    await host.close();
  }
});

test('stashed arguments are served once, to their own sandbox, by GET only', async () => {
  const path = host.stash('one', JSON.stringify([{ index: { 'node_modules/a/index.js': 1 } }]));
  // Another sandbox's origin (it knows the path), another site, a POST: not found.
  assert.equal((await get(path, { host: hostOf(two) })).status, 404);
  assert.equal((await get(path, { host: hostOf(one), 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await get(path, { host: hostOf(one) }, 'POST')).status, 404);
  // A guessed id.
  assert.equal((await get(`${path.slice(0, -4)}AAAA`, { host: hostOf(one) })).status, 404);
  const first = await get(path, { host: hostOf(one), 'sec-fetch-site': 'same-origin' });
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(first.body), [{ index: { 'node_modules/a/index.js': 1 } }]);
  assert.equal((await get(path, { host: hostOf(one) })).status, 404);
  // Nothing reached the adapter.
  assert.ok(!served.some((s) => s.includes('/__sandburg/args/')));
});

test('a sandbox unregistered drops its stashed arguments', async () => {
  const three = host.register('three', adapter('three'));
  const path = host.stash('three', '[1]');
  host.unregister('three');
  host.register('three', adapter('three'));
  assert.equal((await get(path, { host: hostOf(three) })).status, 404);
  host.unregister('three');
});

test('a sandbox cannot hold more than its file-channel bound open at once', async () => {
  const host = new HostServer({ maxFileChannels: 2 });
  await host.listen();
  const origin = host.register('cap', adapter('cap'));
  const other = host.register('other', adapter('other'));
  const channels: { status: number; socket: ReturnType<typeof connect> }[] = [];
  // Opens a file channel and keeps it open; resolves once the status line is in.
  // `from` is the Origin header sent; a refused one keeps its socket half-open after the host ends its side.
  const openChannel = (o: string, from = o): Promise<{ status: number; socket: ReturnType<typeof connect> }> =>
    new Promise((resolve, reject) => {
      const socket = connect({ port: host.port, host: '127.0.0.1', allowHalfOpen: from !== o }, () => {
        socket.write(`GET ${FILE_CHANNEL_PATH} HTTP/1.1\r\nHost: ${new URL(o).host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${from}\r\n\r\n`);
      });
      let head = '';
      socket.on('data', (d) => {
        head += d.toString('latin1');
        const line = /^HTTP\/1\.1 (\d+)/.exec(head);
        if (line) {
          const channel = { status: Number(line[1]), socket };
          channels.push(channel);
          resolve(channel);
        }
      });
      socket.on('error', reject);
    });
  // A masked WebSocket close frame, as a browser sends to close cleanly (the host then ends the socket).
  const closeFrame = Buffer.from([0x88, 0x80, 0, 0, 0, 0]);
  const waitClosed = (socket: ReturnType<typeof connect>) => new Promise<void>((r) => socket.on('close', () => r()));
  try {
    // Refused handshakes hold no slot, even while their sockets stay open.
    assert.equal((await openChannel(origin, 'https://elsewhere.example')).status, 403);
    assert.equal((await openChannel(origin, 'https://elsewhere.example')).status, 403);
    assert.equal((await openChannel(origin)).status, 101);
    assert.equal((await openChannel(origin)).status, 101);
    // The third is refused while two are open.
    assert.equal((await openChannel(origin)).status, 503);
    // Another sandbox has its own budget.
    assert.equal((await openChannel(other)).status, 101);
    // Closing one cleanly frees a slot.
    const first = channels.find((c) => c.status === 101)!;
    first.socket.write(closeFrame);
    await waitClosed(first.socket);
    // The host frees the slot when it sees its side of that socket end, which may be a moment after
    // the client saw its own close: asked again until then (5 s at most).
    let again = await openChannel(origin);
    for (const deadline = Date.now() + 5_000; again.status === 503 && Date.now() < deadline; again = await openChannel(origin)) await new Promise((r) => setTimeout(r, 10));
    assert.equal(again.status, 101);
  } finally {
    for (const c of channels) if (c.status !== 101) c.socket.destroy();
    await Promise.all(channels.filter((c) => c.status === 101 && !c.socket.closed).map((c) => (c.socket.write(closeFrame), waitClosed(c.socket))));
    await host.close();
  }
});

test("a file channel's client that ends its side ends the channel: no socket outlives its slot", async () => {
  const host = new HostServer({ maxFileChannels: 1 });
  await host.listen();
  const origin = host.register('half', adapter('half'));
  const sockets: ReturnType<typeof connect>[] = [];
  const open = (): Promise<{ status: number; socket: ReturnType<typeof connect> }> =>
    new Promise((resolve, reject) => {
      // allowHalfOpen: the client's end of the socket stays readable after it ends its side.
      const socket = connect({ port: host.port, host: '127.0.0.1', allowHalfOpen: true }, () => {
        sockets.push(socket);
        socket.write(`GET ${FILE_CHANNEL_PATH} HTTP/1.1\r\nHost: ${new URL(origin).host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: ${origin}\r\n\r\n`);
      });
      let head = '';
      socket.on('data', (d) => {
        head += d.toString('latin1');
        const line = /^HTTP\/1\.1 (\d+)/.exec(head);
        if (line) resolve({ status: Number(line[1]), socket });
      });
      socket.on('error', reject);
    });
  try {
    const first = await open();
    assert.equal(first.status, 101);
    const closed = new Promise<boolean>((r) => {
      first.socket.on('close', () => r(true));
      setTimeout(() => r(false), 2000);
    });
    first.socket.end();
    // The host closes its side too (before, it kept the socket while its slot was freed).
    assert.equal(await closed, true);
    const second = await open();
    assert.equal(second.status, 101);
    second.socket.destroy();
  } finally {
    // A test whose fix is undone fails instead of waiting on the sockets the host kept.
    for (const socket of sockets) socket.destroy();
    await Promise.race([host.close(), new Promise((r) => setTimeout(r, 2000).unref())]);
  }
});

test('multi-label subdomains under sandburg.localhost do not match a registered sandbox', async () => {
  const res = await get('/__sandburg/anything', { host: `one.evil.sandburg.localhost:${host.port}`, 'sec-fetch-site': 'same-origin' });
  assert.equal(res.status, 403);
});
