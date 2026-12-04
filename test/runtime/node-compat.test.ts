/**
 * Node's behaviour where the runtime's own modules stood in for it differently: each program's
 * expected output is what Node 24 prints for it.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeHarness } from './harness.ts';

const h = new RuntimeHarness();
before(() => h.open());
after(() => h.close());

test('fs: open flags as open(2) has them, writeFile flags, read and write signatures, stream and watchFile events', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const out = {};
        const f = '/app/f.txt';
        const read = () => fs.readFileSync(f, 'utf8');
        const code = (fn) => { try { fn(); return 'ok'; } catch (e) { return e.code; } };
        const { O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_WRONLY, O_APPEND } = fs.constants;
        out.rdwrMissing = code(() => fs.openSync(f, O_RDWR));
        fs.writeFileSync(f, 'abcdef');
        // O_RDWR without O_TRUNC (node:wasi's path_open) keeps what the file has.
        let fd = fs.openSync(f, O_RDWR);
        fs.writeSync(fd, 'XY');
        fs.closeSync(fd);
        out.rdwr = read();
        out.excl = code(() => fs.openSync(f, O_CREAT | O_EXCL | O_WRONLY));
        fd = fs.openSync(f, O_WRONLY | O_APPEND);
        fs.writeSync(fd, '+');
        fs.closeSync(fd);
        out.append = read();
        fs.closeSync(fs.openSync(f, 'r+'));
        out.rplus = read();
        fs.closeSync(fs.openSync(f, O_WRONLY | O_TRUNC));
        out.trunc = read();
        out.badFlag = code(() => fs.openSync(f, 'q'));
        fs.writeFileSync(f, 'abcdef');
        out.wx = code(() => fs.writeFileSync(f, 'new', { flag: 'wx' }));
        fs.writeFileSync(f, 'gh', { flag: 'a' });
        out.writeA = read();
        fs.writeFileSync(f, 'XY', { flag: 'r+' });
        out.writeRplus = read();
        out.writeRplusMissing = code(() => fs.writeFileSync(f + '.missing', 'x', { flag: 'r+' }));
        fd = fs.openSync(f, 'r');
        const b = Buffer.alloc(4);
        out.readSyncOpts = [fs.readSync(fd, b, { offset: 1, length: 2, position: 2 }), b.toString('latin1')];
        out.readSyncRange = code(() => fs.readSync(fd, b, 2, 3, 0));
        fs.read(fd, { buffer: Buffer.alloc(3), position: 1 }, (err, n, buf) => {
          out.readOpts = [err, n, buf.toString()];
          fs.read(fd, Buffer.alloc(5), { length: 2, position: 0 }, (err, n, buf) => {
            out.readBufOpts = [err, n, buf.toString('latin1')];
            fs.closeSync(fd);
            const wfd = fs.openSync(f, 'w');
            const data = Buffer.from('hello');
            fs.write(wfd, data, 0, 5, null, (err, n, buffer) => {
              out.writeBuf = [err, n, buffer === data];
              fs.write(wfd, ' str', (err, n, s) => {
                out.writeStr = [err, n, s];
                fs.closeSync(wfd);
                streams();
              });
            });
          });
        });
        function streams() {
          const events = [];
          const ws = fs.createWriteStream(f, { flags: 'a' });
          for (const e of ['open', 'ready', 'finish', 'close']) ws.on(e, (fd) => events.push(e === 'open' ? 'open ' + typeof fd : e));
          ws.end('!');
          ws.on('close', () => {
            const rs = fs.createReadStream(f, { encoding: 'utf8' });
            let text = '';
            for (const e of ['open', 'ready', 'end', 'close']) rs.on(e, (fd) => events.push(e === 'open' ? 'open ' + typeof fd : e));
            rs.on('data', (d) => (text += d));
            rs.on('close', () => {
              out.streams = [events, text];
              const missing = fs.createReadStream(f + '.missing');
              missing.on('open', () => events.push('missing open'));
              missing.on('error', (e) => {
                out.missingStream = e.code;
                watching();
              });
            });
          });
        }
        // Two listeners of one file: unwatchFile with a listener stops only that one.
        function watching() {
          const seen = [];
          const a = () => seen.push('a');
          const b = () => seen.push('b');
          fs.watchFile(f, { interval: 20 }, a);
          fs.watchFile(f, { interval: 20 }, b);
          const steps = [
            () => fs.writeFileSync(f, '1'),
            () => (fs.unwatchFile(f, a), fs.writeFileSync(f, '22')),
            () => (fs.unwatchFile(f), fs.writeFileSync(f, '333')),
            () => {
              out.watchFile = seen;
              console.log(JSON.stringify(out));
            },
          ];
          let i = 0;
          const next = () => {
            steps[i++]();
            if (i < steps.length) setTimeout(next, 100);
          };
          setTimeout(next, 100);
        }`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  assert.deepEqual(JSON.parse(out.stdout), {
    rdwrMissing: 'ENOENT',
    rdwr: 'XYcdef',
    excl: 'EEXIST',
    append: 'XYcdef+',
    rplus: 'XYcdef+',
    trunc: '',
    badFlag: 'ERR_INVALID_ARG_VALUE',
    wx: 'EEXIST',
    writeA: 'abcdefgh',
    writeRplus: 'XYcdefgh',
    writeRplusMissing: 'ENOENT',
    readSyncOpts: [2, '\u0000cd\u0000'],
    readSyncRange: 'ERR_OUT_OF_RANGE',
    readOpts: [null, 3, 'Ycd'],
    readBufOpts: [null, 2, 'XY\u0000\u0000\u0000'],
    writeBuf: [null, 5, true],
    writeStr: [null, 4, ' str'],
    streams: [['open number', 'ready', 'finish', 'close', 'open number', 'ready', 'end', 'close'], 'hello str!'],
    missingStream: 'ENOENT',
    watchFile: ['a', 'b', 'b'],
  });
});

test('fs: a write stream renamed as the gzip stream piped into it finishes keeps all it was sent (webpack\'s cache packs)', async () => {
  const out = await h.run(
    {
      'main.js': `
        const fs = require('fs');
        const zlib = require('zlib');
        const f = '/app/index.pack.gz';
        const gz = zlib.createGzip();
        const ws = fs.createWriteStream(f + '_');
        gz.pipe(ws);
        gz.on('finish', () => fs.renameSync(f + '_', f));
        ws.on('close', () => setTimeout(() => console.log(JSON.stringify([zlib.gunzipSync(fs.readFileSync(f)).toString().length, fs.existsSync(f + '_')])), 50));
        for (let i = 0; i < 64; i++) gz.write(Buffer.alloc(16384, i));
        gz.end('packed');`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [64 * 16384 + 'packed'.length, false]);
});

test('timers: a throwing immediate leaves the rest of its batch to run; a timeout refreshed after it fired keeps the process alive', async () => {
  const out = await h.run(
    {
      'main.js': `
        const out = [];
        process.on('uncaughtException', (e) => out.push('caught ' + e.message));
        setImmediate(() => {
          out.push('a');
          setImmediate(() => out.push('d'));
        });
        setImmediate(() => {
          throw new Error('b');
        });
        setImmediate(() => out.push('c'));
        setTimeout(() => console.log(JSON.stringify(out)), 100);
        // Longer apart than the runtime waits on an idle event loop before the process ends.
        let n = 0;
        const t = setTimeout(() => {
          console.log('fired', ++n);
          if (n === 1) t.refresh();
        }, 400);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['["a","caught b","c","d"]', 'fired 1', 'fired 2']);
  assert.equal(out.exit, 0);
});

test('a cleared timeout stays cleared when refreshed; output and exec decode a character split over chunks, in the encoding asked for; crc32 goes on from a value', async () => {
  const out = await h.run(
    {
      'print.js': `process.stdout.write('héllo');`,
      'main.js': `
        const out = [];
        const t = setTimeout(() => out.push('cleared timer fired'), 10);
        clearTimeout(t);
        t.refresh();
        const zlib = require('zlib');
        out.push(zlib.crc32('world', zlib.crc32('hello ')) === zlib.crc32('hello world'));
        out.push(typeof require('fs').realpath.native);
        const euro = Buffer.from('€');
        process.stdout.write(euro.subarray(0, 1));
        process.stdout.write(euro.subarray(1));
        process.stdout.write('\\n');
        const { text } = require('stream/consumers');
        const { Readable } = require('stream');
        text(Readable.from([euro.subarray(0, 2), euro.subarray(2)])).then((s) => {
          out.push(s);
          require('child_process').exec('node print.js', { encoding: 'latin1' }, (err, stdout) => {
            out.push(err, stdout);
            // After the cleared timer's time: timers run in the order they are due.
            setTimeout(() => console.log(JSON.stringify(out)), 50);
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['€', JSON.stringify([true, 'function', '€', null, 'hÃ©llo'])]);
});

test("fs reads a synchronous child's input from descriptor 0, once, as a pipe", async () => {
  const out = await h.run(
    {
      'read.js': `const fs = require('fs'); const b = Buffer.alloc(3); const n = fs.readSync(0, b, 0, 3, null); console.log(JSON.stringify([n, b.toString(), fs.readFileSync(0, 'utf8'), fs.readFileSync(0, 'utf8')]));`,
      'main.js': `console.log(require('child_process').execSync('node read.js', { input: 'hello stdin' }).toString().trim());`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim()), [3, 'hel', 'lo stdin', '']);
});

test("process.exit in an 'exit' listener ends the process with its code, and 'exit' sees process.exitCode", async () => {
  const out = await h.run(
    {
      'main.js': `
        process.on('exit', (code) => {
          console.log('exit', code, process.exitCode);
          process.exit(5);
        });
        process.on('exit', () => console.log('not reached'));
        process.exit(3);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'exit 3 3\n');
  assert.equal(out.exit, 5);
});

test('process.exit(undefined) exits 0 whatever exitCode was; an integer string is the exit code', async () => {
  const codes = [];
  for (const program of ['process.exitCode = 4; process.exit(undefined);', "process.exitCode = '2'; console.log(typeof process.exitCode);", "process.exit('3');"]) {
    const out = await h.run({ 'main.js': program }, '/app/main.js');
    assert.equal(out.fatal, null, out.fatal ?? out.stderr);
    codes.push([out.exit, out.stdout]);
  }
  assert.deepEqual(codes, [[0, ''], [2, 'number\n'], [3, '']]);
});

test("http: a request in flight to a child process's server is answered after its parent exits", async () => {
  const out = await h.run(
    {
      'main.js': `
        const child = require('child_process').fork(require('path').join(__dirname, 'child.js'));
        child.on('message', (m) => m === 'asked' && process.exit(0));`,
      'child.js': `
        require('http').createServer((req, res) => {
          process.send('asked');
          setTimeout(() => res.end('from the child'), 300);
        }).listen(3001);`,
    },
    '/app/main.js',
    [{ url: '/' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.exit, 0);
  assert.deepEqual(out.responses.map((r) => [r.status, r.body]), [[200, 'from the child']]);
});

test("http: a request in flight to the program's own server gets an error when it exits", { timeout: 30_000 }, async () => {
  const out = await h.run(
    { 'main.js': `require('http').createServer(() => setTimeout(() => process.exit(0), 50)).listen(3000);` },
    '/app/main.js',
    [{ url: '/' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.responses.map((r) => [r.status, r.body]), [[0, 'the process exited with code 0']]);
});

test("http: a child process that exits with a request in flight answers it itself, before its parent learns it is gone", { timeout: 30_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').fork(require('path').join(__dirname, 'child.js'));`,
      'child.js': `require('http').createServer(() => setTimeout(() => process.exit(0), 50)).listen(3001);`,
    },
    '/app/main.js',
    [{ url: '/' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // The child's own answer (it exited), not its parent's for a child that is gone ('socket hang up').
  assert.deepEqual(out.responses.map((r) => [r.status, r.body]), [[0, 'the process exited with code 0']]);
});

/** How many messages ended each request, from a run's `ends`. */
const endsPerRequest = (ends: [string, number][]) => {
  const count = new Map<number, number>();
  for (const [type, id] of ends) if (type !== 'exit') count.set(id, (count.get(id) ?? 0) + 1);
  return Object.fromEntries(count);
};

test('http: requests in flight to a child process that exits are answered once each', { timeout: 30_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `require('child_process').fork(require('path').join(__dirname, 'child.js'));`,
      'child.js': `let n = 0; require('http').createServer(() => ++n === 2 && setTimeout(() => process.exit(0), 20)).listen(3001);`,
    },
    '/app/main.js',
    [{ url: '/a' }, { url: '/b' }],
    undefined,
    // Long after the child's runtime has ended (forgetNested), which answers what is still open.
    { linger: 500 },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(endsPerRequest(out.ends), { 0: 1, 1: 1 }, JSON.stringify(out.ends));
  assert.deepEqual(out.responses.map((r) => r.body), ['the process exited with code 0', 'the process exited with code 0']);
});

test("http: a response a handler writes after its process exited is not sent", { timeout: 30_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `
        require('http').createServer((req, res) => setTimeout(() => {
          // Runs once process.exit() has ended the process (after the timer's task).
          Promise.resolve().then(() => res.end('late'));
          process.exit(0);
        }, 10)).listen(3000);`,
    },
    '/app/main.js',
    [{ url: '/' }],
    undefined,
    { linger: 300 },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // The late write ('late', a response-full) is not sent: the request's only answer is the error.
  assert.deepEqual(out.ends.filter(([type]) => type !== 'exit'), [['response-error', 0]]);
  assert.deepEqual(out.ends.filter(([type]) => type === 'exit'), [['exit', 0]]);
});

test('http: process.exit() in a request handler ends the process with its code', { timeout: 30_000 }, async () => {
  const out = await h.run({ 'main.js': `require('http').createServer(() => process.exit(7)).listen(3000);` }, '/app/main.js', [{ url: '/' }], undefined, { linger: 300 });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.ends, [['response-error', 0], ['exit', 7]]);
  assert.equal(out.responses[0].body, 'the process exited with code 7');
});

test('process.exit() ends the process once: nothing it scheduled runs after, and it exits once', async () => {
  // Not again as a callback queued before it runs, or once its event loop is found idle.
  const once = await h.run({ 'main.js': `Promise.resolve().then(() => process.exit(4)); process.exit(3);` }, '/app/main.js', [], undefined, { linger: 500 });
  assert.deepEqual(once.ends, [['exit', 3]]);
  const ticks = await h.run(
    {
      'main.js': `
        setInterval(() => console.log('tick'), 5);
        setImmediate(() => setTimeout(() => process.exit(0), 30));
        process.on('exit', () => console.log('exit'));`,
    },
    '/app/main.js',
    [],
    undefined,
    { linger: 300 },
  );
  assert.equal(ticks.fatal, null, ticks.fatal ?? ticks.stderr);
  assert.equal(ticks.stdout.trim().split('\n').at(-1), 'exit', ticks.stdout);
  assert.deepEqual(ticks.ends, [['exit', 0]]);
});

test("http: process.exit() in a handler of a child process's request ends the process; the child's request fails", async () => {
  const out = await h.run(
    {
      'main.js': `
        process.on('exit', (code) => console.log('parent exit', code));
        require('http').createServer(() => process.exit(5)).listen(3000, () => require('child_process').fork(require('path').join(__dirname, 'child.js'), { stdio: 'inherit' }));`,
      'child.js': `require('http').get('http://localhost:3000/', () => console.log('answered')).on('error', (e) => console.log('child got', e.code, e.message));`,
    },
    '/app/main.js',
    [],
    undefined,
    // The child, a process of its own, reports after its parent exited: the run is kept until it has.
    { linger: 10_000, until: ({ stdout }) => stdout.includes('child got') },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.ends, [['exit', 5]]);
  assert.deepEqual(out.stdout.trim().split('\n'), ['parent exit 5', 'child got ECONNRESET socket hang up']);
});

test("http: a child process's request is reset when its parent's handler destroys the response, and answered when it ends it", async () => {
  const out = await h.run(
    {
      'main.js': `
        const serving = globalThis[Symbol.for('sandburg.servingLoopback')];
        require('http').createServer((req, res) => {
          if (req.url === '/destroy') res.destroy();
          else if (req.url === '/socket') {
            res.writeHead(200);
            res.write('part');
            setTimeout(() => req.socket.destroy(), 10);
          } else if (req.url === '/end-then-close') {
            res.write('all ');
            res.end('sent');
            req.socket.destroy();
          } else res.end('whole');
        }).listen(3000, () => {
          const child = require('child_process').fork(require('path').join(__dirname, 'child.js'));
          child.on('message', (m) => {
            console.log(m);
            if (m === 'done') setTimeout(() => console.log('serving', serving()), 50);
          });
        });`,
      'child.js': `
        const http = require('http');
        const get = (path) => new Promise((resolve) => {
          const log = [path];
          http.get('http://localhost:3000' + path, (res) => {
            log.push(res.statusCode);
            // The body whole, however it was cut in chunks.
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('aborted', () => log.push(body, 'aborted'));
            res.on('error', (e) => log.push('res error ' + e.code));
            res.on('end', () => log.push(body, 'end'));
            res.on('close', () => resolve(log.join(' ')));
          }).on('error', (e) => resolve(log.concat('error', e.code, e.message).join(' ')));
        });
        (async () => {
          for (const path of ['/destroy', '/socket', '/end-then-close', '/ok']) process.send(await get(path));
          process.send('done');
        })();`,
    },
    '/app/main.js',
    [],
    undefined,
    { linger: 10_000, until: ({ stdout }) => stdout.includes('serving') },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), [
    '/destroy error ECONNRESET socket hang up',
    '/socket 200 part aborted res error ECONNRESET',
    '/end-then-close 200 all sent end',
    '/ok 200 whole end',
    'done',
    // What the parent's servers answer for its child is answered, and forgotten.
    'serving 0',
  ]);
});

/**
 * A server whose client, a child process, is killed (/killed) or exits (/exits) mid-request; with
 * `read`, once the handler has read the request to its end. Node 24 prints what the tests expect.
 */
const dyingClient = (read: boolean) => `
  const serving = globalThis[Symbol.for('sandburg.servingLoopback')] ?? (() => 0);
  const { fork } = require('child_process');
  const path = require('path');
  let child;
  require('http').createServer((req, res) => {
    const log = [req.url];
    req.on('aborted', () => log.push('aborted ' + req.aborted));
    req.on('error', (e) => log.push('req error ' + e.code + ' ' + e.message));
    req.on('end', () => log.push('end'));
    req.on('close', () => log.push('req close'));
    res.on('close', () => {
      log.push('res close');
      setTimeout(() => {
        console.log(log.join(', ') + ' | serving ' + serving());
        // The child that exits on its own next.
        if (req.url === '/killed') child = fork(path.join(__dirname, 'child.js'), ['/exits']);
        else process.exit(0);
      }, 50);
    });
    const go = () => (req.url === '/killed' ? child.kill() : child.send('exit'));
    if (${read}) {
      req.resume();
      req.on('end', () => setTimeout(go, 20));
    } else go();
  }).listen(3000, () => (child = fork(path.join(__dirname, 'child.js'), ['/killed'])));`;

const dyingChild = `
  process.on('message', () => process.exit(0));
  require('http').get('http://localhost:3000' + process.argv[2], () => console.log('answered'));`;

test("http: a child process that dies mid-request aborts its request in the parent's server, in Node's order", async () => {
  const out = await h.run({ 'main.js': dyingClient(false), 'child.js': dyingChild }, '/app/main.js', [], undefined, { linger: 10_000, until: ({ stdout }) => stdout.split('serving').length === 3 });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), [
    '/killed, aborted true, res close, req error ECONNRESET aborted, req close | serving 0',
    '/exits, aborted true, res close, req error ECONNRESET aborted, req close | serving 0',
  ]);
});

test('http: a request read to its end is not aborted when its client then dies; its response closes', async () => {
  const out = await h.run({ 'main.js': dyingClient(true), 'child.js': dyingChild }, '/app/main.js', [], undefined, { linger: 10_000, until: ({ stdout }) => stdout.split('serving').length === 3 });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['/killed, end, req close, res close | serving 0', '/exits, end, req close, res close | serving 0']);
});

test("http: res.destroy(err) goes to the server's 'clientError', not to the response's 'error'", async () => {
  const out = await h.run(
    {
      'main.js': `
        const s = require('http').createServer((req, res) => {
          const log = [];
          res.on('error', (e) => log.push('res error ' + e.message));
          res.on('close', () => {
            log.push('res close');
            setTimeout(() => {
              console.log(log.join(', '));
              process.exit(0);
            }, 50);
          });
          s.on('clientError', (e) => log.push('clientError ' + e.message));
          res.destroy(new Error('x'));
        }).listen(3001, () => require('http').get('http://localhost:3001/').on('error', () => {}));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'clientError x, res close\n');
});

test('http: res.destroy() for a client in the same process closes the connection, then fails the request', async () => {
  const out = await h.run(
    {
      'main.js': `
        const log = [];
        require('http').createServer((req, res) => {
          req.on('close', () => log.push('req close'));
          res.on('close', () => log.push('res close'));
          res.on('error', (e) => log.push('res error ' + e.message));
          res.destroy();
          log.push('socket destroyed ' + req.socket.destroyed);
        }).listen(3002, () => {
          const c = require('http').get('http://localhost:3002/');
          c.on('error', (e) => log.push('client error ' + e.code + ' ' + e.message));
          c.on('close', () => {
            log.push('client close destroyed=' + c.destroyed);
            setTimeout(() => {
              console.log(log.join(', '));
              process.exit(0);
            }, 50);
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'socket destroyed true, res close, req close, client error ECONNRESET socket hang up, client close destroyed=true\n');
});

test("http: process.exit() in a request's 'aborted' listener ends the process when its client, a child process, dies", async () => {
  const out = await h.run(
    {
      'main.js': `
        const { fork } = require('child_process');
        let child;
        require('http').createServer((req, res) => {
          req.on('aborted', () => {
            console.log('aborted');
            process.exit(3);
          });
          req.on('error', (e) => console.log('req error ' + e.message));
          res.on('close', () => console.log('res close'));
          child.kill();
        }).listen(3000, () => (child = fork(__dirname + '/child.js')));
        setTimeout(() => console.log('still alive'), 2000);`,
      'child.js': `require('http').get('http://localhost:3000/', () => {});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual([out.stdout, out.exit], ['aborted\n', 3]);
});

test("http: process.exit() in an 'aborted', 'close' or 'clientError' listener of a response destroyed for the same process ends it", async () => {
  const exits = [];
  for (const [listener, destroy] of [
    [`req.on('aborted', () => { console.log('aborted'); process.exit(5); })`, 'res.destroy()'],
    [`res.on('close', () => { console.log('res close'); process.exit(6); })`, 'res.destroy()'],
    [`req.on('close', () => { console.log('req close'); process.exit(7); })`, 'res.destroy()'],
    [`s.on('clientError', () => { console.log('clientError'); process.exit(8); })`, "res.destroy(new Error('x'))"],
  ]) {
    const out = await h.run(
      {
        'main.js': `
          const s = require('http').createServer((req, res) => {
            // Handled: the exit is not an unhandled 'error' that would end the process anyway.
            req.on('error', (e) => console.log('req error ' + e.message));
            res.on('error', (e) => console.log('res error ' + e.message));
            ${listener};
            ${destroy};
          }).listen(3001, () => require('http').get('http://localhost:3001/').on('error', () => console.log('client error')));
          setTimeout(() => console.log('still alive'), 1000);`,
      },
      '/app/main.js',
    );
    assert.equal(out.fatal, null, out.fatal ?? out.stderr);
    exits.push([out.stdout, out.exit]);
  }
  assert.deepEqual(exits, [['aborted\n', 5], ['res close\n', 6], ['req error aborted\nreq close\n', 7], ['clientError\n', 8]]);
});

test('http: req.destroy() in a handler closes the connection: the client gets ECONNRESET', async () => {
  const out = await h.run(
    {
      'main.js': `
        const log = [];
        require('http').createServer((req, res) => {
          req.on('aborted', () => log.push('req aborted'));
          req.on('close', () => log.push('req close'));
          res.on('close', () => log.push('res close'));
          req.destroy();
          log.push('socket destroyed ' + req.socket.destroyed);
        }).listen(3002, () => require('http').get('http://localhost:3002/').on('error', (e) => {
          log.push('client error ' + e.code + ' ' + e.message);
          setTimeout(() => {
            console.log(log.join(', '));
            process.exit(0);
          }, 50);
        }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'req aborted, socket destroyed true, req close, res close, client error ECONNRESET socket hang up\n');
});

test("http: res.destroy(err) once the response ended still goes to 'clientError'; the client has the response", async () => {
  const out = await h.run(
    {
      'main.js': `
        // The server's side and the client's (which here has its response as it ends, before the destroy).
        const log = [];
        const client = [];
        const done = () => setTimeout(() => {
          console.log(log.join(', '));
          console.log(client.join(', '));
          process.exit(0);
        }, 50);
        const s = require('http').createServer((req, res) => {
          s.on('clientError', (e) => log.push('clientError ' + e.message));
          res.on('close', () => log.push('res close'));
          res.on('error', (e) => log.push('res error ' + e.message));
          res.end('x');
          res.destroy(new Error('boom'));
        }).listen(3003, () => {
          require('http').get('http://localhost:3003/', (res) => {
            client.push('client ' + res.statusCode);
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('aborted', () => client.push('client aborted'));
            res.on('error', (e) => client.push('client res error ' + e.code));
            res.on('end', () => client.push('client body ' + body));
            res.on('close', () => {
              client.push('client close');
              done();
            });
          }).on('error', (e) => {
            client.push('client error ' + e.code + ' ' + e.message);
            done();
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'clientError boom, res close\nclient 200, client body x, client close\n');
});

test("http: a response that came through fetch() and was read to its end is complete, not 'aborted'", async () => {
  const out = await h.run(
    {
      'main.js': `
        // Another origin's (not this machine's servers: through fetch()), the harness's.
        require('http').get(process.env.REMOTE, (res) => {
          const log = [];
          res.on('aborted', () => log.push('aborted'));
          res.on('data', (d) => log.push('data ' + d));
          res.on('end', () => log.push('end'));
          res.on('close', () => {
            log.push('close', 'aborted ' + res.aborted, 'complete ' + res.complete);
            console.log(log.join(', '));
          });
        });`,
    },
    '/app/main.js',
    [],
    undefined,
    { env: { REMOTE: `http://fetch.localhost:${h.port}/__test/remote` } },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'data remote, end, close, aborted false, complete true\n');
});

test('http: a request ended after it has its socket goes out once, to another origin (through fetch()) and to a server of its own', async () => {
  const out = await h.run(
    {
      'main.js': `
        // Ended in its 'socket' listener, a tick after it, or with a body after it (a POST), or a GET 20 ms
        // after: one request each, as in Node.
        const http = require('http');
        const counted = new Map();
        http.createServer((req, res) => {
          const key = new URL(req.url, 'http://x').searchParams.get('key');
          if (new URL(req.url, 'http://x').searchParams.get('read') === '1') return res.end(String(counted.get(key) ?? 0));
          counted.set(key, (counted.get(key) ?? 0) + 1);
          req.resume();
          req.on('end', () => res.end('counted'));
        }).listen(3019, () => run());
        const cases = {
          'end() on socket': (req) => req.on('socket', () => req.end()),
          'end() a tick after socket': (req) => req.on('socket', () => setTimeout(() => req.end(), 0)),
          'end(body) after socket': (req) => req.on('socket', () => setTimeout(() => req.end('body'), 0)),
          'GET end() 20 ms after socket': (req) => req.on('socket', () => setTimeout(() => req.end(), 20)),
        };
        const key = (name) => encodeURIComponent(name);
        const run = async () => {
          const lines = [];
          for (const [where, base] of [['remote', process.env.REMOTE], ['own', 'http://localhost:3019/']]) {
          for (const [name, act] of Object.entries(cases)) await new Promise((done) => {
            const req = http.request(base + '?key=' + key(name), { method: name.startsWith('GET') ? 'GET' : 'POST' }, (res) => { res.resume(); res.on('end', done); });
            req.on('error', (e) => { console.log(name + ': error ' + e.message); done(); });
            act(req);
          });
          for (const name of Object.keys(cases)) lines.push(where + ', ' + name + ': ' + await new Promise((done) => http.get(base + '?read=1&key=' + key(name), (res) => {
            let b = '';
            res.on('data', (d) => (b += d));
            res.on('end', () => done(b));
          })));
          }
          console.log(lines.join('\\n'));
          process.exit(0);
        };`,
    },
    '/app/main.js',
    [],
    undefined,
    { env: { REMOTE: `http://fetch.localhost:${h.port}/__test/count` } },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['remote', 'own'].flatMap((where) => ['end() on socket', 'end() a tick after socket', 'end(body) after socket', 'GET end() 20 ms after socket'].map((name) => `${where}, ${name}: 1`)));
});

/**
 * A program's requests to a server of its own (3005: through the runtime) and, with REMOTE, to another
 * origin's (through fetch()): /ok answers, /hold starts a response and never ends it. Logs each case on a line.
 */
const clientCases = (cases: string) => `
  const http = require('http');
  const local = 'http://localhost:3005';
  const remote = process.env.REMOTE;
  const lines = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/hold') {
      res.writeHead(200);
      res.write('a');
    } else res.end('ok');
  }).listen(3005, async () => {
    const steps = [${cases}];
    for (const step of steps) lines.push(await new Promise((resolve) => step(resolve)));
    console.log(lines.join('\\n'));
    process.exit(0);
  });`;

test('http: a request closes (destroyed) once its response ended, or once it failed, as in Node', async () => {
  const out = await h.run(
    {
      'main.js': clientCases(`
        ...[local + '/ok', remote + '/__test/remote'].map((url) => (done) => {
          const log = [];
          const req = http.get(url, (res) => {
            res.resume();
            res.on('end', () => log.push('res end destroyed=' + req.destroyed));
            res.on('close', () => log.push('res close'));
          });
          req.on('close', () => {
            log.push('req close');
            setTimeout(() => done(log.join(' | ')), 20);
          });
        }),
        (done) => {
          const log = [];
          const req = http.get('http://fetch.localhost:1/');
          req.on('error', (e) => log.push('req error ' + e.code));
          req.on('close', () => {
            log.push('req close destroyed=' + req.destroyed);
            setTimeout(() => done(log.join(' | ')), 20);
          });
        },`),
    },
    '/app/main.js',
    [],
    undefined,
    { env: { REMOTE: `http://fetch.localhost:${h.port}` } },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['res end destroyed=true | req close | res close', 'res end destroyed=true | req close | res close', 'req error ECONNREFUSED | req close destroyed=true']);
});

test('http: destroying a request whose response is in flight aborts the response; destroying the response closes the request', async () => {
  const out = await h.run(
    {
      'main.js': clientCases(`
        ...[local + '/hold', remote + '/__test/hold'].flatMap((url) => ['req', 'res'].map((which) => (done) => {
          const log = [];
          const req = http.get(url, (res) => {
            log.push('response');
            res.on('aborted', () => log.push('res aborted'));
            res.on('error', (e) => log.push('res error ' + e.code));
            res.on('close', () => log.push('res close destroyed=' + req.destroyed));
            (which === 'req' ? req : res).destroy();
          });
          req.on('error', (e) => log.push('req error ' + e.code + ' ' + e.message));
          req.on('close', () => log.push('req close'));
          setTimeout(() => done(log.join(' | ')), 200);
        })),
        // Destroyed before its response: it failed ("socket hang up").
        ...[local + '/ok', remote + '/__test/remote'].map((url) => (done) => {
          const log = [];
          const req = http.get(url, () => log.push('response'));
          req.on('error', (e) => log.push('req error ' + e.code + ' ' + e.message));
          req.on('close', () => log.push('req close destroyed=' + req.destroyed));
          req.destroy();
          setTimeout(() => done(log.join(' | ')), 200);
        }),
        // The other origin saw both of its connections close, while this program still runs (it
        // answers once it has, or after 10 s): not as the run ended and took its fetches with it.
        (done) => http.get(remote + '/__test/hold-closed?count=2', (res) => {
          let count = '';
          res.on('data', (d) => (count += d));
          res.on('end', () => done('hold closed: ' + count));
        }),`),
    },
    '/app/main.js',
    [],
    undefined,
    { env: { REMOTE: `http://fetch.localhost:${h.port}` } },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const inFlight = ['response | res aborted | req close | res error ECONNRESET | res close destroyed=true', 'response | res aborted | res close destroyed=false | req close'];
  const before = 'req error ECONNRESET socket hang up | req close destroyed=true';
  assert.deepEqual(out.stdout.trim().split('\n'), [...inFlight, ...inFlight, before, before, 'hold closed: 2']);
  // What was still coming from the other origin is not read: its two responses' connections closed.
  assert.deepEqual(h.asked.filter((a) => a === 'hold closed'), ['hold closed', 'hold closed']);
});

test("http: what an 'aborted' listener throws is the request's error; the process goes on", async () => {
  const out = await h.run(
    {
      'main.js': `
        const s = require('http').createServer((req, res) => {
          req.on('aborted', () => {
            console.log('aborted');
            throw new Error('boom');
          });
          req.on('error', (e) => console.log('req error ' + e.message));
          res.destroy();
        }).listen(3006, () => require('http').get('http://localhost:3006/').on('error', () => {}));
        setTimeout(() => {
          console.log('still alive');
          process.exit(0);
        }, 300);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual([out.stdout, out.exit], ['aborted\nreq error boom\nstill alive\n', 0]);
});

test("http: 'clientError' comes after res.destroy(err) returns; what its listener throws is uncaught, not the handler's", async () => {
  const out = await h.run(
    {
      'main.js': `
        process.on('uncaughtException', (e) => console.log('uncaught ' + e.message));
        const s = require('http').createServer((req, res) => {
          s.on('clientError', (e) => {
            console.log('clientError ' + e.message);
            throw new Error('thrown');
          });
          try {
            res.destroy(new Error('x'));
            console.log('after destroy');
          } catch (e) {
            console.log('caught in handler ' + e.message);
          }
        }).listen(3007, () => require('http').get('http://localhost:3007/').on('error', () => {}));
        setTimeout(() => process.exit(0), 300);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'after destroy\nclientError x\nuncaught thrown\n');
});

test('http: req.abort() destroys the request (no error) and emits \'abort\'; with a response in flight, that is aborted', async () => {
  const out = await h.run({ 'main.js': `
        // req.abort() before a response, and with one in flight; to a server of this program's and (REMOTE) another origin's.
        const http = require('http');
        const lines = [];
        http.createServer((req, res) => {
          if (req.url === '/hold') {
            res.writeHead(200);
            res.write('a');
          } else res.end('ok');
        }).listen(3010, async () => {
          for (const [ok, hold] of [['http://localhost:3010/ok', 'http://localhost:3010/hold'], [process.env.REMOTE + '/__test/remote', process.env.REMOTE + '/__test/hold']]) {
            lines.push(await new Promise((done) => {
              const log = [];
              const req = http.get(ok, () => log.push('response'));
              req.on('abort', () => log.push('abort'));
              req.on('error', (e) => log.push('error ' + e.code));
              req.on('close', () => log.push('close destroyed=' + req.destroyed));
              req.abort();
              setTimeout(() => done(log.join(',')), 200);
            }));
            lines.push(await new Promise((done) => {
              const log = [];
              const req = http.get(hold, (res) => {
                log.push('response');
                res.on('aborted', () => log.push('res aborted'));
                res.on('error', (e) => log.push('res error ' + e.code));
                res.on('close', () => log.push('res close'));
                req.abort();
              });
              req.on('abort', () => log.push('abort'));
              req.on('error', (e) => log.push('error ' + e.code));
              req.on('close', () => log.push('close'));
              setTimeout(() => done(log.join(',')), 200);
            }));
          }
          console.log(lines.join('\\n'));
          process.exit(0);
        });` }, '/app/main.js', [], undefined, { env: { REMOTE: `http://fetch.localhost:${h.port}` } });
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const before = 'close destroyed=true,abort';
  const inFlight = 'response,abort,res aborted,close,res error ECONNRESET,res close';
  assert.deepEqual(out.stdout.trim().split('\n'), [before, inFlight, before, inFlight]);
});

test('http: a server learns its client went away: the request destroyed or aborted, or its response destroyed, before or after a response', async () => {
  const out = await h.run({ 'main.js': `
        // The server learns its client went away: the request destroyed or aborted, or its response destroyed; or the request destroyed before any response.
        const http = require('http');
        const lines = [];
        let log;
        http.createServer((req, res) => {
          log.push('server request');
          req.on('aborted', () => log.push('server aborted'));
          req.on('close', () => log.push('server req close'));
          res.on('close', () => log.push('server res close'));
          if (req.url === '/silent') return;
          res.writeHead(200);
          res.write('a');
        }).listen(3011, async () => {
          for (const how of ['req.destroy', 'res.destroy', 'req.abort']) {
            log = [];
            await new Promise((done) => {
              const req = http.get('http://localhost:3011/', (res) => {
                res.on('error', () => {});
                setTimeout(() => (how === 'res.destroy' ? res.destroy() : how === 'req.destroy' ? req.destroy() : req.abort()), 20);
              });
              req.on('error', () => {});
              setTimeout(done, 200);
            });
            lines.push(how + ': ' + log.join(','));
          }
          // Destroyed before any response.
          log = [];
          await new Promise((done) => {
            const req = http.get('http://localhost:3011/silent');
            req.on('error', () => {});
            setTimeout(() => req.destroy(), 20);
            setTimeout(done, 200);
          });
          lines.push('before a response: ' + log.join(','));
          console.log(lines.join('\\n'));
          process.exit(0);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const events = 'server request,server aborted,server res close,server req close';
  assert.deepEqual(out.stdout.trim().split('\n'), [`req.destroy: ${events}`, `res.destroy: ${events}`, `req.abort: ${events}`, `before a response: ${events}`]);
});

test("http: a server in another process (a child's, its parent's) learns its client went away", async () => {
  const out = await h.run(
    {
      'main.js': `
        const http = require('http');
        const { fork } = require('child_process');
        const lines = [];
        const log = [];
        http.createServer((req, res) => {
          log.push('server request');
          req.on('aborted', () => log.push('server aborted'));
          req.on('close', () => log.push('server req close'));
          res.on('close', () => log.push('server res close'));
          res.writeHead(200);
          res.write('a');
        }).listen(3020, () => {
          const child = fork(__dirname + '/child.js');
          child.on('message', (m) => {
            if (m === 'listening') {
              // To the child's server, which learns this client went away.
              const req = http.get('http://localhost:3021/', (res) => {
                res.on('error', () => {});
                setTimeout(() => req.destroy(), 20);
              });
              req.on('error', () => {});
            } else if (m.child) {
              lines.push('child server: ' + m.child);
              child.send('client');
            } else if (m === 'client done') {
              setTimeout(() => {
                lines.push('parent server: ' + log.join(','));
                console.log(lines.join('\\n'));
                process.exit(0);
              }, 200);
            }
          });
        });`,
      'child.js': `
        const http = require('http');
        const log = [];
        http.createServer((req, res) => {
          log.push('server request');
          req.on('aborted', () => log.push('server aborted'));
          req.on('close', () => log.push('server req close'));
          res.on('close', () => {
            log.push('server res close');
            setTimeout(() => process.send({ child: log.join(',') }), 50);
          });
          res.writeHead(200);
          res.write('a');
        }).listen(3021, () => process.send('listening'));
        process.on('message', (m) => {
          if (m !== 'client') return;
          // To the parent's server, which learns this client went away.
          const req = http.get('http://localhost:3020/', (res) => {
            res.on('error', () => {});
            setTimeout(() => {
              req.destroy();
              setTimeout(() => process.send('client done'), 50);
            }, 20);
          });
          req.on('error', () => {});
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const events = 'server request,server aborted,server res close,server req close';
  assert.deepEqual(out.stdout.trim().split('\n'), [`child server: ${events}`, `parent server: ${events}`]);
});

test('http: what a response wrote in the tick it is destroyed in does not go out: its client sees only the reset', async () => {
  const out = await h.run({ 'main.js': `
        const http = require('http');
        http.createServer((req, res) => {
          res.write('a');
          res.destroy(new Error('x'));
        }).listen(3012, () => {
          const log = [];
          http.get('http://localhost:3012/', (res) => {
            log.push('response ' + res.statusCode);
            res.on('error', (e) => log.push('res error ' + e.code));
            res.on('aborted', () => log.push('res aborted'));
          }).on('error', (e) => log.push('req error ' + e.code + ' ' + e.message));
          setTimeout(() => {
            console.log(log.join(','));
            process.exit(0);
          }, 200);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'req error ECONNRESET socket hang up\n');
});

test("http: req.destroy(err) with a response in flight: the request's error, then the response is aborted", async () => {
  const out = await h.run({ 'main.js': `
        const http = require('http');
        http.createServer((req, res) => {
          res.writeHead(200);
          res.write('a');
        }).listen(3013, () => {
          const log = [];
          const req = http.get('http://localhost:3013/', (res) => {
            log.push('response');
            res.on('aborted', () => log.push('res aborted'));
            res.on('error', (e) => log.push('res error ' + e.code + ' ' + e.message));
            res.on('close', () => log.push('res close'));
            req.destroy(new Error('mine'));
          });
          req.on('error', (e) => log.push('req error ' + e.message));
          req.on('close', () => log.push('req close'));
          setTimeout(() => {
            console.log(log.join(','));
            process.exit(0);
          }, 200);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'response,req error mine,res aborted,req close,res error ECONNRESET aborted,res close\n');
});

test("http: req.setTimeout(ms, cb) and the timeout option emit 'timeout' once the request is idle that long", async () => {
  const out = await h.run({ 'main.js': `
        // req.setTimeout(ms, cb), and http.get's timeout option, on a request its server never answers.
        const http = require('http');
        const lines = [];
        http.createServer(() => {}).listen(3014, async () => {
          lines.push(await new Promise((done) => {
            const log = [];
            const req = http.get('http://localhost:3014/');
            req.setTimeout(50, () => {
              log.push('timeout cb');
              req.destroy();
            });
            req.on('timeout', () => log.push('req timeout'));
            req.on('error', (e) => log.push('req error ' + e.code));
            req.on('close', () => done(log.concat('req close').join(' | ')));
          }));
          lines.push(await new Promise((done) => {
            const log = [];
            const req = http.get({ port: 3014, path: '/', timeout: 50 });
            req.on('timeout', () => {
              log.push('req timeout');
              req.destroy();
            });
            req.on('error', (e) => log.push('req error ' + e.code));
            req.on('close', () => done(log.concat('req close').join(' | ')));
          }));
          console.log(lines.join('\\n'));
          process.exit(0);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['timeout cb | req timeout | req error ECONNRESET | req close', 'req timeout | req error ECONNRESET | req close']);
});

test("http: a request's timeout counts idle time: not while its response keeps coming, nor once it completed", async () => {
  const out = await h.run({ 'main.js': `
        // The timeout counts idle time only: a response that keeps coming (a chunk each 100 ms for 3 s,
        // timeout 1 s: each gap far from it, so that a late loop does not time it out) is not timed out,
        // and a request that completed is not timed out after. Each case is reported once its request
        // closed and twice the timeout went by, whatever the machine's speed.
        const http = require('http');
        const lines = [];
        http.createServer((req, res) => {
          if (req.url === '/quick') return res.end('done');
          let n = 0;
          res.writeHead(200);
          const tick = setInterval(() => {
            res.write('x');
            if (++n === 30) {
              clearInterval(tick);
              res.end();
            }
          }, 100);
        }).listen(3017, async () => {
          for (const path of ['/trickle', '/quick']) {
            lines.push(await new Promise((done) => {
              const log = [path];
              const req = http.get('http://localhost:3017' + path, (res) => {
                let body = '';
                res.on('data', (d) => (body += d));
                res.on('end', () => log.push('end ' + body));
              });
              req.setTimeout(1000, () => log.push('timeout'));
              req.on('close', () => {
                log.push('req close');
                setTimeout(() => done(log.join(' | ')), 2000);
              });
            }));
          }
          console.log(lines.join('\\n'));
          process.exit(0);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['/trickle | end ' + 'x'.repeat(30) + ' | req close', '/quick | end done | req close']);
});

test("http: a response's start is activity for its request's timeout", async () => {
  const out = await h.run({ 'main.js': `
        // The response's start is activity too: headers halfway into the timeout (1 of 2 s), the body after
        // the timeout would have come without them (2.1 s), each a second from the next deadline (a late
        // loop runs timers due together in one phase: close ones could come in either order). Reported once
        // the request closed.
        const http = require('http');
        http.createServer((req, res) => {
          setTimeout(() => res.flushHeaders(), 1000);
          setTimeout(() => res.end('late'), 2100);
        }).listen(3018, () => {
          const log = [];
          const req = http.get('http://localhost:3018/', (res) => {
            log.push('response');
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => log.push('end ' + body));
          });
          req.setTimeout(2000, () => log.push('timeout'));
          req.on('close', () => {
            console.log(log.concat('req close').join(' | '));
            process.exit(0);
          });
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'response | end late | req close\n');
});

test("http: an agent's queued request destroyed with no 'error' listener (its error uncaught, and handled) frees its turn: the next request completes", async () => {
  const out = await h.run({ 'main.js': `
        // maxSockets 1: a queued request destroyed with no 'error' listener (its error uncaught, and handled):
        // the request after it still gets the socket and completes.
        const http = require('http');
        const log = [];
        process.on('uncaughtException', (e) => log.push('uncaught ' + e.message));
        http.createServer((req, res) => setTimeout(() => res.end(req.url), 30)).listen(3021, () => {
          const agent = new http.Agent({ maxSockets: 1 });
          const get = (path, cb) => http.get(\`http://localhost:3021\${path}\`, { agent }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => { log.push('got ' + b); cb?.(); }); });
          get('/a');
          const b = get('/b');
          b.destroy();
          get('/c', () => setTimeout(() => { console.log(log.join(', ')); process.exit(0); }, 20));
          setTimeout(() => { console.log(log.join(', ') + ' | TIMING: not over in 3000 ms'); process.exit(0); }, 3000);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'got /a, uncaught socket hang up, got /c\n');
});

test("http: an agent's maxSockets: its requests to a host wait for one of its sockets", async () => {
  const out = await h.run({ 'main.js': `
        // An agent's maxSockets: its requests to a host go one at a time (here, one socket).
        const http = require('http');
        const log = [];
        let active = 0;
        http.createServer((req, res) => {
          active++;
          log.push('start ' + req.url + ' active=' + active);
          setTimeout(() => {
            active--;
            res.end('x');
          }, 50);
        }).listen(3015, () => {
          const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
          let n = 0;
          for (const path of ['/a', '/b', '/c']) {
            http.get({ port: 3015, path, agent }, (res) => {
              res.resume();
              res.on('end', () => {
                if (++n < 3) return;
                console.log(log.join(' | '));
                process.exit(0);
              });
            });
          }
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'start /a active=1 | start /b active=1 | start /c active=1\n');
});

test("http: stray loopback messages after cancel: what a child's server sent for a request its parent cancelled reaches no one", async () => {
  const out = await h.run(
    {
      'main.js': `
        // Requests to a child's server cancelled mid-stream (its response destroyed) or as it answers with a
        // cookie (the request destroyed): what the child had already sent for them goes nowhere.
        const http = require('http');
        const { fork } = require('child_process');
        const child = fork(__dirname + '/child.js');
        child.on('message', async () => {
          let n = 0;
          for (let i = 0; i < 20; i++) {
            await new Promise((done) => {
              const req = http.get('http://localhost:3040/stream', (res) => {
                res.on('error', () => {});
                res.once('data', () => {
                  res.destroy();
                  setTimeout(done, 10);
                });
              });
              req.on('error', () => done());
            });
            await new Promise((done) => {
              const req = http.get('http://localhost:3040/cookie', (res) => res.resume());
              req.on('error', () => {});
              setTimeout(() => {
                req.destroy();
                setTimeout(done, 10);
              }, i % 4);
            });
            n++;
          }
          console.log('done ' + n);
          child.kill();
          process.exit(0);
        });`,
      'child.js': `
        require('http').createServer((req, res) => {
          if (req.url === '/cookie') {
            res.setHeader('set-cookie', 'stray=1');
            return res.end('c');
          }
          res.writeHead(200);
          const tick = setInterval(() => res.write('x'.repeat(100)), 1);
          res.on('close', () => clearInterval(tick));
        }).listen(3040, () => process.send('ready'));`,
    },
    '/app/main.js',
    [],
    undefined,
    // What the child sent last comes after: the run is kept to see it.
    { linger: 500 },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'done 20\n');
  assert.deepEqual(out.stray, []);
});

test('http: res.flushHeaders() sends the headers at once: a destroy right after cuts the response short', async () => {
  const out = await h.run({ 'main.js': `
        // res.flushHeaders() sends the headers at once: a destroy right after cuts the response short, not the request.
        const http = require('http');
        http.createServer((req, res) => {
          res.writeHead(200);
          res.flushHeaders();
          res.destroy();
        }).listen(3030, () => {
          const log = [];
          http.get('http://localhost:3030/', (res) => {
            log.push('response ' + res.statusCode);
            res.on('aborted', () => log.push('aborted'));
            res.on('error', (e) => log.push('res error ' + e.code));
          }).on('error', (e) => log.push('req error ' + e.code + ' ' + e.message));
          setTimeout(() => {
            console.log(log.join(', '));
            process.exit(0);
          }, 200);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'response 200, aborted, res error ECONNRESET\n');
});

test("http: a request's timeout starts once it has a socket, not while it waits for one of its agent's", async () => {
  const out = await h.run({ 'main.js': `
        // A request's timeout starts once it has a socket, not while it waits in its agent's queue: /a (600 ms)
        // times out at 300; /b (50 ms) waits for its socket meanwhile, then is answered. Reported once both
        // closed and twice the timeout went by, whatever the machine's speed.
        const http = require('http');
        const log = [];
        http.createServer((req, res) => setTimeout(() => res.end('x'), req.url === '/a' ? 600 : 50)).listen(3031, () => {
          const agent = new http.Agent({ maxSockets: 1 });
          let open = 2;
          for (const path of ['/a', '/b']) {
            const req = http.get({ port: 3031, path, agent, timeout: 300 }, (res) => {
              res.resume();
              res.on('end', () => log.push('end ' + path));
            });
            req.on('timeout', () => {
              log.push('timeout ' + path);
              req.destroy();
            });
            req.on('error', (e) => log.push('error ' + path + ' ' + e.code));
            req.on('close', () => {
              if (--open) return;
              setTimeout(() => {
                console.log(log.join(' | '));
                process.exit(0);
              }, 600);
            });
          }
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'timeout /a | error /a ECONNRESET | end /b\n');
});

test("http: an agent's requests get its sockets in the order they were made", async () => {
  const out = await h.run({ 'main.js': `
        // An agent's queue goes in the order the requests were made, not the order they were ended.
        const http = require('http');
        const log = [];
        http.createServer((req, res) => {
          log.push(req.url);
          setTimeout(() => res.end('x'), 30);
        }).listen(3032, () => {
          const agent = new http.Agent({ maxSockets: 1 });
          const reqs = ['/a', '/b', '/c'].map((path) => http.request({ port: 3032, path, agent }, (res) => res.resume()));
          for (const req of reqs.reverse()) req.end();
          setTimeout(() => {
            console.log(log.join(' '));
            process.exit(0);
          }, 400);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, '/a /b /c\n');
});

test("http: a request made and not ended keeps its agent's socket", async () => {
  const out = await h.run({ 'main.js': `
        // A request made and not ended holds its agent's socket: the next waits until it is ended (and answered).
        const http = require('http');
        const log = [];
        http.createServer((req, res) => {
          log.push('start ' + req.url);
          res.end('x');
        }).listen(3035, () => {
          const agent = new http.Agent({ maxSockets: 1 });
          const a = http.request({ port: 3035, path: '/a', agent }, (res) => res.resume());
          http.get({ port: 3035, path: '/b', agent }, (res) => res.resume());
          setTimeout(() => {
            log.push('ending /a');
            a.end();
          }, 150);
          setTimeout(() => {
            console.log(log.join(' | '));
            process.exit(0);
          }, 400);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'ending /a | start /a | start /b\n');
});

test("http: a request's 'timeout' comes once (setTimeout again in its handler makes no other)", async () => {
  const out = await h.run({ 'main.js': `
        // 'timeout' comes once: setTimeout again in its handler does not make another (it would at 500 ms, before
        // the response at 1200). Reported once the request closed.
        const http = require('http');
        http.createServer((req, res) => setTimeout(() => res.end('x'), 1200)).listen(3033, () => {
          const log = [];
          const req = http.get('http://localhost:3033/', (res) => {
            res.resume();
            res.on('end', () => log.push('end'));
          });
          req.setTimeout(300, () => {
            log.push('timeout');
            req.setTimeout(200);
          });
          req.on('timeout', () => log.push('req timeout'));
          req.on('close', () => {
            log.push('close');
            console.log(log.join(' | '));
            process.exit(0);
          });
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'timeout | req timeout | end | close\n');
});

test('http: req.destroy() then req.abort() in the same tick, before a response: it was aborted (no error)', async () => {
  const out = await h.run({ 'main.js': `
        // req.destroy() then req.abort() in the same tick, before a response.
        const http = require('http');
        http.createServer((req, res) => res.end('ok')).listen(3034, () => {
          const log = [];
          const req = http.get('http://localhost:3034/');
          req.on('abort', () => log.push('abort'));
          req.on('error', (e) => log.push('error ' + e.message));
          req.on('close', () => log.push('close'));
          req.destroy();
          req.abort();
          setTimeout(() => {
            console.log(log.join(', '));
            process.exit(0);
          }, 200);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'close, abort\n');
});

test("http: a child that dies with a request to its sibling's server (through their parent) aborts it there", async () => {
  const out = await h.run(
    {
      'main.js': `
        // A child's request to its sibling's server (through their parent): the child dies, and its sibling's server learns it.
        const { fork } = require('child_process');
        const server = fork(__dirname + '/server.js');
        server.on('message', (m) => {
          if (m === 'listening') {
            const client = fork(__dirname + '/client.js');
            client.on('message', () => client.kill());
          } else {
            console.log(m);
            server.kill();
            process.exit(0);
          }
        });`,
      'server.js': `
        const log = [];
        require('http').createServer((req, res) => {
          log.push('request');
          req.on('aborted', () => log.push('aborted'));
          req.on('close', () => log.push('req close'));
          res.on('close', () => {
            log.push('res close');
            setTimeout(() => process.send(log.join(',')), 50);
          });
          res.writeHead(200);
          res.write('a');
        }).listen(3041, () => process.send('listening'));`,
      'client.js': `
        require('http').get('http://localhost:3041/', (res) => res.once('data', () => process.send('got')));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'request,aborted,res close,req close\n');
});

test("http: a child's server that flushes its headers and is destroyed: its client in the parent gets the response, then its abort", async () => {
  const out = await h.run(
    {
      'main.js': `
        // A child's server sends its headers (flushHeaders) and is destroyed: its client here gets the response,
        // then its abort; what the server wrote in the same tick after its headers does not come.
        const http = require('http');
        const { fork } = require('child_process');
        const child = fork(__dirname + '/child.js');
        child.on('message', async () => {
          const lines = [];
          for (const path of ['/flush', '/flush-write']) {
            lines.push(await new Promise((done) => {
              const log = [path];
              http.get('http://localhost:3050' + path, (res) => {
                log.push('response ' + res.statusCode);
                res.on('data', (d) => log.push('data ' + d));
                res.on('aborted', () => log.push('aborted'));
                res.on('error', (e) => log.push('res error ' + e.code));
                res.on('close', () => setTimeout(() => done(log.join(', ')), 20));
              }).on('error', (e) => done(log.concat('req error ' + e.code + ' ' + e.message).join(', ')));
            }));
          }
          console.log(lines.join('\\n'));
          child.kill();
          process.exit(0);
        });`,
      'child.js': `
        require('http').createServer((req, res) => {
          res.writeHead(200);
          res.flushHeaders();
          if (req.url === '/flush-write') res.write('a');
          res.destroy();
        }).listen(3050, () => process.send('ready'));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.stdout.trim().split('\n'), ['/flush, response 200, aborted, res error ECONNRESET', '/flush-write, response 200, aborted, res error ECONNRESET']);
});

test('http: a server that flushes its headers and is destroyed: the page gets the response start, then the error, and nothing written after', async () => {
  const out = await h.run(
    {
      'main.js': `
        require('http').createServer((req, res) => {
          res.writeHead(200);
          res.flushHeaders();
          if (req.url === '/flush-write') res.write('a');
          res.destroy();
        }).listen(3000);`,
    },
    '/app/main.js',
    [{ url: '/flush' }, { url: '/flush-write' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.ends, [['response-error', 0], ['response-error', 1]]);
  assert.deepEqual(out.responses.map((r) => [r.status, r.body]), [[200, ''], [200, '']]);
});

test('http: destroy() then abort(), or abort() alone, once the request has its socket: \'abort\', the error (socket hang up), then \'close\'', async () => {
  const out = await h.run({ 'main.js': `
        // destroy() then abort(), and abort() alone, once the request has its socket (20 ms in), before a response.
        const http = require('http');
        const lines = [];
        http.createServer(() => {}).listen(3051, async () => {
          for (const how of ['destroy+abort', 'abort']) {
            lines.push(await new Promise((done) => {
              const log = [how + ':'];
              const req = http.get('http://localhost:3051/');
              req.on('abort', () => log.push('abort'));
              req.on('error', (e) => log.push('error ' + e.message));
              req.on('close', () => {
                log.push('close');
                setTimeout(() => done(log.join(' ')), 20);
              });
              setTimeout(() => {
                if (how === 'destroy+abort') req.destroy();
                req.abort();
              }, 20);
            }));
          }
          console.log(lines.join('\\n'));
          process.exit(0);
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'destroy+abort: abort error socket hang up close\nabort: abort error socket hang up close\n');
});

test("http: a response nobody listens for is read and dropped: its request closes and frees its agent's socket", async () => {
  const out = await h.run({ 'main.js': `
        // A response nobody listens for is read and dropped: its request closes, and frees its agent's socket.
        const http = require('http');
        const log = [];
        http.createServer((req, res) => res.end('x')).listen(3052, () => {
          const agent = new http.Agent({ maxSockets: 1 });
          const r1 = http.get({ port: 3052, path: '/1', agent });
          r1.on('close', () => log.push('r1 close'));
          http.get({ port: 3052, path: '/2', agent }, (res) => {
            res.resume();
            res.on('end', () => {
              log.push('r2 end');
              // Without an agent too.
              const r3 = http.get('http://localhost:3052/3');
              r3.on('close', () => {
                log.push('r3 close');
                console.log(log.join(', '));
                process.exit(0);
              });
            });
          });
        });` }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'r1 close, r2 end, r3 close\n');
});

test("process.exit() in an 'uncaughtException' or 'unhandledRejection' handler ends the process with its code", async () => {
  const outs = [];
  for (const program of [
    `
      process.on('uncaughtException', (e) => {
        console.log('caught ' + e.message);
        process.exit(4);
      });
      setTimeout(() => {
        throw new Error('boom');
      }, 10);
      setTimeout(() => console.log('still alive'), 500);`,
    `
      process.on('unhandledRejection', (e) => {
        console.log('rejected ' + e.message);
        process.exit(5);
      });
      setTimeout(() => Promise.reject(new Error('nope')), 10);
      setTimeout(() => console.log('still alive'), 500);`,
  ]) {
    const out = await h.run({ 'main.js': program }, '/app/main.js');
    assert.equal(out.fatal, null, out.fatal ?? out.stderr);
    outs.push([out.stdout, out.exit]);
  }
  assert.deepEqual(outs, [['caught boom\n', 4], ['rejected nope\n', 5]]);
});

test('http: a response its handler destroys is reset, not left waiting', { timeout: 30_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `
        require('http').createServer((req, res) => {
          if (req.url === '/destroy') return res.destroy();
          res.writeHead(200);
          res.write('part');
          setTimeout(() => res.destroy(), 10);
        }).listen(3000);`,
    },
    '/app/main.js',
    [{ url: '/destroy' }, { url: '/part' }],
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.ends, [['response-error', 0], ['response-error', 1]]);
  assert.deepEqual(out.responses.map((r) => [r.status, r.body]), [[0, 'socket hang up'], [200, 'part']]);
});

test('timers: nothing set after process.exit(), or in an exit listener, runs', async () => {
  const out = await h.run(
    {
      'main.js': `
        process.on('exit', () => setTimeout(() => console.log('timer in exit listener'), 0));
        setTimeout(() => {
          Promise.resolve().then(() => {
            setTimeout(() => console.log('timeout'), 0);
            setImmediate(() => console.log('immediate'));
            setInterval(() => console.log('interval'), 5);
          });
          process.exit(0);
        }, 10);`,
    },
    '/app/main.js',
    [],
    undefined,
    { linger: 300 },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, '');
  assert.deepEqual(out.ends, [['exit', 0]]);
});

test('WebSockets: an open connection closes (1006) when its process exits', async () => {
  const server = `
    const crypto = require('crypto');
    const server = require('http').createServer();
    server.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
      setTimeout(() => process.exit(0), 20);
    });
    server.listen(3000);`;
  const out = await h.runWebSocket({ 'main.js': server }, '/app/main.js', '/', [], []);
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(out.events, [['open', ''], ['closed', 1006, '', false], ['exit', 0]]);
});

test('net: a socket ends its side once the peer ends, unless allowHalfOpen; then both close and the process ends', async () => {
  const out = await h.run(
    {
      'main.js': `
        const net = require('net');
        const log = [];
        // Both sides closed (in no set order): the next connection.
        let open = 2;
        const closed = (who) => {
          log.push(who + ' close');
          if (--open === 0) (log.sort(), plain.close(), halfOpen());
        };
        const plain = net.createServer((s) => {
          s.on('data', (d) => s.write('echo:' + d));
          s.on('end', () => log.push('server end, writable ' + s.writable));
          s.on('close', () => closed('server'));
        });
        plain.listen(0, '127.0.0.1', () => {
          const c = net.connect(plain.address().port, '127.0.0.1', () => c.end('hi'));
          c.on('data', (d) => log.push('client got ' + d));
          c.on('close', () => closed('client'));
        });
        function halfOpen() {
          const server = net.createServer({ allowHalfOpen: true }, (s) => {
            s.on('end', () => {
              log.push('half-open end, writable ' + s.writable);
              s.end('late');
            });
            s.on('close', () => server.close());
          });
          server.listen(0, '127.0.0.1', () => {
            const c = net.connect(server.address().port, '127.0.0.1', () => c.end());
            c.on('data', (d) => log.push('client got ' + d));
            c.on('close', () => console.log(JSON.stringify(log)));
          });
        }`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), ['client close', 'client got echo:hi', 'server close', 'server end, writable true', 'half-open end, writable true', 'client got late']);
  assert.equal(out.exit, 0, 'nothing left open');
});

test('child_process: a shell command killed exits with its signal, not the shell\'s code', async () => {
  const out = await h.run(
    {
      'main.js': `
        const c = require('child_process').spawn('node forever.js', { shell: true });
        c.stdout.once('data', () => c.kill());
        c.on('exit', (code, signal) => console.log('exit', JSON.stringify([code, signal, c.killed, c.exitCode, c.signalCode])));`,
      'forever.js': `setInterval(() => {}, 1000); console.log('started');`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'exit [null,"SIGTERM",true,null,"SIGTERM"]\n');
});

test('child_process: kill() delivers a signal to the child\'s listeners, which decide how it ends; one without listeners ends at once', async () => {
  const out = await h.run(
    {
      'main.js': `
        const { fork } = require('child_process');
        const results = [];
        const run = (script) => new Promise((done) => {
          const c = fork(script, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          let text = '';
          c.stdout.on('data', (d) => (text += d));
          c.once('message', () => c.kill('SIGTERM'));
          c.on('exit', (code, signal) => done([script, code, signal, c.killed, text.trim()]));
        });
        (async () => {
          results.push(await run('graceful.js'));
          results.push(await run('plain.js'));
          results.push(await run('removed.js'));
          console.log(JSON.stringify(results));
        })();`,
      // Cleans up after the signal (as next dev persists its cache), then exits as it chooses.
      'graceful.js': `
        process.on('SIGTERM', (name, number) => {
          console.log('got', name, number);
          setTimeout(() => { console.log('cleaned up'); process.exit(7); }, 50);
        });
        setInterval(() => {}, 1000);
        process.send('ready');`,
      'plain.js': `setInterval(() => {}, 1000); process.send('ready');`,
      // A listener that is gone again: the signal ends it.
      'removed.js': `
        const onTerm = () => console.log('not called');
        process.on('SIGTERM', onTerm);
        setTimeout(() => { process.off('SIGTERM', onTerm); setTimeout(() => process.send('ready'), 20); }, 20);
        setInterval(() => {}, 1000);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [
    ['graceful.js', 7, null, true, 'got SIGTERM 15\ncleaned up'],
    ['plain.js', null, 'SIGTERM', true, ''],
    ['removed.js', null, 'SIGTERM', true, ''],
  ]);
});

test('child_process: execSync, execFileSync and spawnSync run Node programs and shell commands while the caller waits', async () => {
  const out = await h.run(
    {
      'main.js': `
        // Called before the program has run a task: the helper that starts the child is waited for.
        const cp = require('child_process');
        const fs = require('fs');
        const out = {};
        out.top = cp.execSync('node -e "console.log(6 * 7)"', { encoding: 'utf8' });
        fs.writeFileSync('from-parent.txt', 'shared');
        out.execSync = cp.execSync('node child.js one "two words"');
        out.execFileSync = cp.execFileSync(process.execPath, ['child.js', 'three'], { encoding: 'utf8', env: { GREETING: 'hello' } });
        const r = cp.spawnSync(process.execPath, ['-e', 'require("fs").writeFileSync("from-child.txt", "written"); console.error("to stderr")']);
        out.spawnSync = [r.status, r.signal, r.stdout, r.stderr.toString(), r.output.map((o) => o && o.toString()), Buffer.isBuffer(r.stdout), typeof r.pid, 'error' in r];
        out.fromChild = fs.readFileSync('from-child.txt', 'utf8');
        out.shell = cp.spawnSync('echo a && node -p "1 + 1" && echo b', { shell: true, encoding: 'utf8' }).stdout;
        out.nested = cp.execSync(\`node -e "console.log(require('child_process').execSync('node -p 2+3', { encoding: 'utf8' }).trim())"\`, { encoding: 'utf8' });
        console.log(JSON.stringify(out));`,
      'child.js': `
        console.log(JSON.stringify({ argv: process.argv.slice(2), greeting: process.env.GREETING, read: require('fs').readFileSync('from-parent.txt', 'utf8') }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const shown = JSON.stringify({ argv: ['one', 'two words'], read: 'shared' });
  assert.deepEqual(JSON.parse(out.stdout), {
    top: '42\n',
    execSync: { type: 'Buffer', data: [...Buffer.from(`${shown}\n`)] },
    execFileSync: `${JSON.stringify({ argv: ['three'], greeting: 'hello', read: 'shared' })}\n`,
    spawnSync: [0, null, { type: 'Buffer', data: [] }, 'to stderr\n', [null, '', 'to stderr\n'], true, 'number', false],
    fromChild: 'written',
    shell: 'a\n2\nb\n',
    nested: '5\n',
  });
});

test("child_process: a synchronous command's non-zero exit: execSync and execFileSync throw Node's error, spawnSync reports the status", async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const n = process.execPath;
        const out = {};
        const thrown = (f) => {
          try {
            return ['returned', f()];
          } catch (e) {
            return [e.message.replace(process.execPath, "node"), e.status, e.signal, String(e.stdout), String(e.stderr), Object.keys(e)];
          }
        };
        out.execSync = thrown(() => cp.execSync('node -e "console.log(\\'out\\'); console.error(\\'err\\'); process.exit(3)"', { stdio: 'pipe' }));
        out.execSyncShell = thrown(() => cp.execSync('exit 2'));
        out.execFileSync = thrown(() => cp.execFileSync(n, ['-e', 'process.exitCode = 4'], { stdio: 'pipe' }));
        const r = cp.spawnSync(n, ['-e', 'throw new Error("boom")'], { encoding: 'utf8' });
        out.spawnSync = [r.status, r.signal, r.stderr.includes('Error: boom'), 'error' in r];
        // Not a Node program: the shell cannot find it (127; natively git runs).
        out.notNode = [cp.spawnSync("git", ["rev-parse", "HEAD"]).status, cp.spawnSync("git", ["status"], { encoding: "utf8" }).stderr];
        console.log(JSON.stringify(out));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const keys = ['status', 'signal', 'output', 'pid', 'stdout', 'stderr'];
  assert.deepEqual(JSON.parse(out.stdout), {
    execSync: [`Command failed: node -e "console.log('out'); console.error('err'); process.exit(3)"\nerr\n`, 3, null, 'out\n', 'err\n', keys],
    execSyncShell: ['Command failed: exit 2', 2, null, '', '', keys],
    execFileSync: ['Command failed: node -e process.exitCode = 4', 4, null, '', '', keys],
    spawnSync: [1, null, true, false],
    notNode: [127, 'sh: git: not found (only Node programs run in the browser runtime)\n'],
  });
});

test('child_process: a synchronous command past its timeout is killed: ETIMEDOUT, with the kill signal', { timeout: 60_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const out = {};
        let t = Date.now();
        const r = cp.spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeout: 1000 });
        out.spawnSync = [r.error.code, r.error.errno, r.status, r.signal, Date.now() - t >= 1000, Date.now() - t < 20000];
        t = Date.now();
        try {
          cp.execSync('sleep 10', { timeout: 300 });
        } catch (e) {
          out.execSync = [e.message, e.code, e.status, e.signal, Date.now() - t >= 300, Date.now() - t < 5000];
        }
        try {
          cp.execFileSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1000, killSignal: 'SIGKILL' });
        } catch (e) {
          out.execFileSync = [e.code, e.status, e.signal];
        }
        console.log(JSON.stringify(out));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    spawnSync: ['ETIMEDOUT', -110, null, 'SIGTERM', true, true],
    execSync: ['spawnSync /bin/sh ETIMEDOUT', 'ETIMEDOUT', null, 'SIGTERM', true, true],
    execFileSync: ['ETIMEDOUT', null, 'SIGKILL'],
  });
});

test("child_process: a synchronous command's input is its stdin", async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const upper = 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(s.toUpperCase()))';
        console.log(JSON.stringify({
          spawnSync: cp.spawnSync(process.execPath, ['-e', upper], { input: 'abc', encoding: 'utf8' }).stdout,
          execSync: cp.execSync(\`node -e '\${upper}'\`, { input: Buffer.from('from a buffer') }).toString(),
          execFileSync: cp.execFileSync(process.execPath, ['-e', upper], { input: new Uint8Array([104, 105]), encoding: 'utf8' }),
          none: cp.execFileSync(process.execPath, ['-e', upper], { encoding: 'utf8' }),
        }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { spawnSync: 'ABC\n', execSync: 'FROM A BUFFER\n', execFileSync: 'HI\n', none: '\n' });
});

test('child_process: a synchronous command whose output passes maxBuffer is killed: ENOBUFS', async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const out = {};
        const t = Date.now();
        const r = cp.spawnSync(process.execPath, ['-e', 'console.log("x".repeat(100)); setTimeout(() => {}, 60000)'], { maxBuffer: 10, encoding: 'utf8' });
        out.spawnSync = [r.error.code, r.error.errno, r.status, r.signal, r.stdout.length, Date.now() - t < 20000];
        try {
          cp.execSync('node -p 1234567', { maxBuffer: 3 });
        } catch (e) {
          out.execSync = [e.message, e.code, e.status, e.signal, String(e.stdout)];
        }
        out.within = cp.execFileSync(process.execPath, ['-p', '"y".repeat(9)'], { maxBuffer: 10, encoding: 'utf8' });
        console.log(JSON.stringify(out));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    spawnSync: ['ENOBUFS', -105, null, 'SIGTERM', 101, true],
    execSync: ['spawnSync /bin/sh ENOBUFS', 'ENOBUFS', null, 'SIGTERM', '1234567\n'],
    within: 'yyyyyyyyy\n',
  });
});

test("child_process: a synchronous command's stdio: pipe, ignore, inherit, and execSync's stderr shown by default", async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const n = process.execPath;
        const both = 'console.log("o"); console.error("e")';
        const show = (r) => [r.stdout === null ? null : String(r.stdout), r.stderr === null ? null : String(r.stderr), r.output && r.output.map((o) => (o === null ? null : String(o)))];
        console.log(JSON.stringify({
          pipe: show(cp.spawnSync(n, ['-e', both], { stdio: 'pipe' })),
          ignore: show(cp.spawnSync(n, ['-e', both], { stdio: 'ignore' })),
          inherit: show(cp.spawnSync(n, ['-e', both], { stdio: 'inherit' })),
          mixed: show(cp.spawnSync(n, ['-e', both], { stdio: ['pipe', 'ignore', 'pipe'] })),
          execInherit: cp.execSync(\`node -e '\${both}'\`, { stdio: 'inherit' }),
          // execSync's stderr goes to this process's unless stdio is given.
          execDefault: cp.execSync(\`node -e '\${both}'\`).toString(),
        }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.deepEqual(JSON.parse(lines.pop()!), {
    pipe: ['o\n', 'e\n', [null, 'o\n', 'e\n']],
    ignore: [null, null, [null, null, null]],
    inherit: [null, null, [null, null, null]],
    mixed: [null, 'e\n', [null, null, 'e\n']],
    execInherit: null,
    execDefault: 'o\n',
  });
  // inherit (spawnSync's and execSync's) writes to this process's output; execSync shows its stderr after.
  assert.deepEqual(lines, ['o', 'o']);
  assert.equal(out.stderr, 'e\ne\ne\n');
});

test('child_process: a synchronous command the runtime cannot start yet fails at once, with an error that names the call', async () => {
  // The helper that starts a synchronous child's runtime is slow to start (a loaded machine): the
  // program runs without it after a while, and its synchronous commands fail instead of blocking forever.
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const out = {};
        try {
          cp.execSync('node -p 1');
        } catch (e) {
          out.execSync = [e.code, e.message.split(':')[0]];
        }
        const r = cp.spawnSync(process.execPath, ['-p', '1']);
        out.spawnSync = [r.error.code, r.status, r.error.message.split(':')[0]];
        out.result = [Object.keys(r), r.output, typeof r.stdout, typeof r.stderr];
        try {
          cp.execFileSync(process.execPath, ['-p', '1']);
        } catch (e) {
          out.execFileSync = [e.code, e.message.split(':')[0]];
        }
        console.log(JSON.stringify(out));`,
    },
    '/app/main.js',
    [],
    undefined,
    { prepare: 50, helperDelay: 10_000 },
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const why = "cannot run yet";
  assert.deepEqual(JSON.parse(out.stdout), {
    execSync: ['ENOSYS', `child_process.execSync("node -p 1") ${why}`],
    spawnSync: ['ENOSYS', null, `child_process.spawnSync("/usr/local/bin/node -p 1") ${why}`],
    execFileSync: ['ENOSYS', `child_process.execFileSync("/usr/local/bin/node -p 1") ${why}`],
    // As Node's result for a command that did not start: no output, stdout and stderr undefined.
    result: [['error', 'status', 'signal', 'output', 'pid', 'stdout', 'stderr'], null, 'undefined', 'undefined'],
  });
});

test('child_process: a child process in a project with an install runs synchronous commands as it starts', async () => {
  // A child process with an install starts a file helper of its own; it starts synchronous children
  // through the main runtime's, which is up (its own is not yet).
  const out = await h.runInstalled(
    {
      'main.js': `
        const cp = require('child_process');
        const r = cp.spawnSync(process.execPath, ['child.js'], { encoding: 'utf8' });
        console.log('sync', r.stdout.trim(), r.status);
        const c = cp.spawn(process.execPath, ['child.js']);
        c.stdout.on('data', (d) => console.log('async', String(d).trim()));`,
      'child.js': `console.log(require('child_process').execFileSync(process.execPath, ['-p', '6 * 7'], { encoding: 'utf8' }).trim());`,
    },
    { files: {}, bundled: [] },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stdout, 'sync 42 0\nasync 42\n', out.stderr);
});

test("child_process: the shell's sleep takes units, fractions and several numbers, as GNU sleep does, synchronously and not", { timeout: 60_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const out = {};
        let t = Date.now();
        out.units = cp.spawnSync('sleep 0.2s && sleep 0.1 0.1 && sleep .05 && echo slept', { shell: true, encoding: 'utf8' }).stdout;
        out.unitsWaited = Date.now() - t >= 400;
        out.invalid = ['abc', '', '1x', '1S'].map((a) => {
          const r = cp.spawnSync(\`sleep \${a}\`, { shell: true, encoding: 'utf8' });
          return [r.status, r.stderr];
        });
        out.hex = cp.execSync('sleep 0x0 0x0.1 0x1p-3 && echo slept', { encoding: 'utf8' });
        try {
          cp.execSync('sleep INF', { timeout: 300 });
        } catch (e) {
          out.inf = e.code;
        }
        t = Date.now();
        try {
          cp.execSync('sleep 1m', { timeout: 300 });
        } catch (e) {
          out.timeout = [e.code, Date.now() - t < 5000];
        }
        t = Date.now();
        cp.exec('sleep 0.2s && sleep 0.1 0.1 && echo slept', (err, stdout) => {
          out.async = [err, stdout, Date.now() - t >= 400];
          cp.exec('sleep abc', (err, stdout, stderr) => {
            out.asyncInvalid = [err.code, stderr];
            console.log(JSON.stringify(out));
          });
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const invalid = (what: string) => [1, `sleep: ${what}\nTry 'sleep --help' for more information.\n`];
  assert.deepEqual(JSON.parse(out.stdout), {
    units: 'slept\n',
    unitsWaited: true,
    invalid: [invalid("invalid time interval 'abc'"), invalid('missing operand'), invalid("invalid time interval '1x'"), invalid("invalid time interval '1S'")],
    hex: 'slept\n',
    inf: 'ETIMEDOUT',
    timeout: ['ETIMEDOUT', true],
    async: [null, 'slept\n', true],
    asyncInvalid: invalid("invalid time interval 'abc'"),
  });
});

test('child_process: a synchronous child killed (its timeout, or its blocked parent killed) takes its own synchronous children with it', { timeout: 60_000 }, async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const out = {};
        let ticks = 0;
        const channel = new BroadcastChannel('ticks');
        channel.onmessage = () => ticks++;
        const count = (then) => setTimeout(() => {
          ticks = 0;
          setTimeout(() => then(ticks), 1000);
        }, 300);
        try {
          cp.execSync('node mid.js', { timeout: 2000 });
        } catch (e) {
          out.timeout = e.code;
        }
        // The ticker ran while this thread waited (its ticks arrive now), and not after the timeout.
        setTimeout(() => {
          out.ticked = ticks > 0;
          count((n) => {
            out.afterTimeout = n;
            const c = cp.spawn(process.execPath, ['mid.js']);
            let seen = 0;
            channel.onmessage = () => {
              ticks++;
              if (++seen !== 3) return;
              c.kill();
              count((n) => {
                out.afterKill = n;
                console.log(JSON.stringify(out));
                process.exit(0);
              });
            };
          });
        }, 50);`,
      'mid.js': `require('child_process').execSync('node ticker.js');`,
      'ticker.js': `const b = new BroadcastChannel('ticks'); setInterval(() => b.postMessage(1), 50);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { timeout: 'ETIMEDOUT', ticked: true, afterTimeout: 0, afterKill: 0 });
});

test('child_process: execSync in a worker thread, and a synchronous child that reads, writes and prints megabytes', async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const fs = require('fs');
        const { Worker } = require('worker_threads');
        const w = new Worker("require('worker_threads').parentPort.postMessage(require('child_process').execSync('node -p 2+3', { encoding: 'utf8' }))", { eval: true });
        w.on('message', (m) => {
          fs.writeFileSync('big.txt', 'x'.repeat(5 << 20));
          const r = cp.spawnSync(process.execPath, ['-e', 'const fs = require("fs"); const s = fs.readFileSync("big.txt", "utf8"); fs.writeFileSync("copy.txt", s + "!"); process.stdout.write(s.slice(0, 3 << 20))'], { maxBuffer: 8 << 20 });
          console.log(JSON.stringify({ thread: m, large: [r.status, r.stdout.length, fs.readFileSync('copy.txt', 'utf8').length] }));
          process.exit(0);
        });`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { thread: '5\n', large: [0, 3 << 20, (5 << 20) + 1] });
});

test('child_process: a numeric killSignal is reported by name, and node without a script runs its input', async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const n = process.execPath;
        const r = cp.spawnSync(n, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1000, killSignal: 9 });
        console.log(JSON.stringify({
          numericSignal: [r.error.code, r.signal],
          inputScript: cp.spawnSync(n, [], { input: 'console.log(6 * 7)', encoding: 'utf8' }).stdout,
          noScript: [cp.spawnSync(n, [], { encoding: 'utf8' }).status, cp.spawnSync(n, [], { encoding: 'utf8' }).stdout],
          execInput: cp.execSync('node', { input: 'console.log(5)', encoding: 'utf8' }),
          dash: cp.spawnSync(n, ['-', 'a'], { input: 'console.log(JSON.stringify(process.argv.slice(1)))', encoding: 'utf8' }).stdout,
          stdinArgv: cp.spawnSync(n, [], { input: 'console.log(JSON.stringify(process.argv.slice(1)))', encoding: 'utf8' }).stdout,
          nullSignal: cp.spawnSync(n, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1000, killSignal: null }).signal,
          badSignal: [{}, true].map((killSignal) => {
            try {
              cp.spawnSync(n, ['-e', '1'], { killSignal });
              return 'ran';
            } catch (e) {
              return [e.name, e.code, e.message];
            }
          }),
          aliasSignal: cp.spawnSync(n, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 1000, killSignal: 'sigiot' }).signal,
          unknownSignal: [99, 0, 'SIGFOO', '15'].map((killSignal) => {
            try {
              cp.spawnSync(n, ['-e', '1'], { killSignal });
              return 'ran';
            } catch (e) {
              return [e.name, e.code, e.message];
            }
          }),
        }));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const unknown = (s: string) => ['TypeError', 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${s}`];
  assert.deepEqual(JSON.parse(out.stdout), {
    numericSignal: ['ETIMEDOUT', 'SIGKILL'],
    inputScript: '42\n',
    noScript: [0, ''],
    execInput: '5\n',
    dash: '["-","a"]\n',
    stdinArgv: '[]\n',
    nullSignal: 'SIGTERM',
    badSignal: [
      ['TypeError', 'ERR_INVALID_ARG_TYPE', 'The "options.killSignal" property must be one of type string or number. Received an instance of Object'],
      ['TypeError', 'ERR_INVALID_ARG_TYPE', 'The "options.killSignal" property must be one of type string or number. Received type boolean (true)'],
    ],
    aliasSignal: 'SIGABRT',
    unknownSignal: [unknown('99'), unknown('0'), unknown('SIGFOO'), unknown('15')],
  });
});

test('child_process: node -v and --version print the version, synchronously and not, whatever else node is given', async () => {
  const out = await h.run(
    {
      'main.js': `
        const cp = require('child_process');
        const n = process.execPath;
        const sync = [
          cp.execSync('node -v', { encoding: 'utf8' }),
          cp.spawnSync(n, ['--version'], { encoding: 'utf8' }).stdout,
          cp.execFileSync(n, ['-v', 'missing.js'], { encoding: 'utf8' }),
          cp.execSync('node -e "console.log(1)" -v', { encoding: 'utf8' }),
        ];
        cp.exec('node --version', (err, stdout) => console.log(JSON.stringify({ version: process.version, sync, async: [err, stdout] })));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const { version, sync, async } = JSON.parse(out.stdout) as { version: string; sync: string[]; async: [unknown, string] };
  assert.deepEqual({ sync, async }, { sync: Array(4).fill(`${version}\n`), async: [null, `${version}\n`] });
});

// The programs below print what Node prints for them (but where noted: a descriptor that is a terminal, a resolver without a network).
test('fs: descriptors 1 and 2 are the process\'s output, 0 an input at its end; writeFile and appendFile to a descriptor write where it is; truncate grows with zeros; a recursive readdir of many entries', async () => {
  const out = await h.run(
    {
      'main.js': `const fs = require('fs');
const out = [];
fs.writeSync(1, 'one\\n');
fs.writeSync(process.stdout.fd, Buffer.from('two\\n'));
const euro = Buffer.from('€\\n');
fs.writeSync(1, euro, 0, 1);
fs.writeSync(1, euro, 1);
fs.writeSync(2, 'to stderr\\n');
fs.appendFileSync(1, 'three\\n');
out.push([0, 1, 2].map((fd) => [fs.fstatSync(fd).isCharacterDevice(), fs.fstatSync(fd).isFile(), fs.fstatSync(fd, { bigint: true }).isCharacterDevice()]));
out.push(fs.readFileSync(0).length, fs.readFileSync(0, 'utf8'), fs.readSync(0, Buffer.alloc(4)));
fs.closeSync(0);

// A descriptor's writes go where it is.
const fd = fs.openSync('log.txt', 'w');
fs.writeSync(fd, 'abcdef');
fs.appendFileSync(fd, 'gh');
fs.writeFileSync(fd, 'ij');
fs.closeSync(fd);
out.push(fs.readFileSync('log.txt', 'utf8'), fs.existsSync(String(fd)));
const again = fs.openSync('log.txt', 'r+');
fs.writeFileSync(again, 'XY');
fs.ftruncateSync(again, 12);
fs.closeSync(again);
const end = fs.openSync('log.txt', 'a');
fs.writeFileSync(end, '!');
fs.closeSync(end);
out.push(fs.readFileSync('log.txt', 'latin1'));
fs.truncateSync('log.txt', 3);
fs.truncateSync('log.txt', 6);
out.push(fs.readFileSync('log.txt').toString('hex'));

// Many entries below one directory.
fs.mkdirSync('tree/deep/er', { recursive: true });
fs.mkdirSync('tree/wide');
fs.writeFileSync('tree/deep/er/leaf.txt', '');
out.push(fs.readdirSync('tree', { recursive: true }).sort());
for (let i = 0; i < 200000; i++) fs.writeFileSync('tree/wide/' + i, '');
out.push(fs.readdirSync('tree', { recursive: true }).length);

fs.write(1, 'four\\n', (err, written) => {
  out.push(err, written);
  const stream = fs.createWriteStream(null, { fd: 1, autoClose: false });
  stream.write('five\\n');
  stream.end(() => console.log(JSON.stringify(out)));
});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.equal(out.stderr, 'to stderr\n');
  const lines = out.stdout.trim().split('\n');
  assert.deepEqual(lines.slice(0, -1), ['one', 'two', '€', 'three', 'four', 'five']);
  // (fstat: as with a terminal on each; under a test runner Node's are pipes.)
  assert.deepEqual(JSON.parse(lines.at(-1)!), [[[true,false,true],[true,false,true],[true,false,true]],0,"",0,"abcdefghij",false,"XYcdefghij\u0000\u0000!","585963000000",["deep","deep/er","deep/er/leaf.txt","wide"],200004,null,5]);
});

test('util.promisify gives the promise forms of setTimeout, setImmediate, fs.exists, exec and execFile; timers/promises timers reject and are cleared when their signal aborts, and need not be ref\'d', async () => {
  const out = await h.run(
    {
      'print.js': `process.stdout.write('out:' + process.argv.slice(2).join(','));
process.stderr.write('err');`,
      'fail.js': `process.stdout.write('partial');
process.stderr.write('bad');
process.exitCode = 3;`,
      'main.js': `const util = require('util');
const fs = require('fs');
const cp = require('child_process');
const tp = require('timers/promises');
const out = [];
const failure = (e) => out.push([e.name, e.code, e.message, e.cause === undefined ? undefined : e.cause.name]);
(async () => {
  out.push(await util.promisify(setTimeout)(5, 'timeout'), await util.promisify(setImmediate)('immediate'));
  out.push(util.promisify(setTimeout) === tp.setTimeout, util.promisify(setImmediate) === tp.setImmediate, util.promisify.custom === Symbol.for('nodejs.util.promisify.custom'));
  out.push(await util.promisify(fs.exists)('main.js'), await util.promisify(fs.exists)('missing.js'));
  out.push(await util.promisify(cp.exec)('node print.js a'), await util.promisify(cp.execFile)('node', ['print.js', 'b', 'c']));
  const running = util.promisify(cp.exec)('node fail.js');
  out.push(typeof running.child.pid);
  await running.catch((e) => out.push([e.code, e.stdout, e.stderr, e.message]));
  const own = (cb) => cb(null, 'callback');
  own[util.promisify.custom] = () => Promise.resolve('custom');
  out.push(await util.promisify(own)(), await util.promisify((cb) => cb(null, 'plain'))());

  // A signal: aborted already, or while the timer waits (a minute: cleared, or the process would wait for it).
  const aborted = new AbortController();
  aborted.abort();
  await tp.setTimeout(60000, 'x', { signal: aborted.signal }).catch(failure);
  await tp.setImmediate('x', { signal: aborted.signal }).catch(failure);
  const later = new AbortController();
  const waiting = tp.setTimeout(60000, 'x', { signal: later.signal });
  const immediate = tp.setImmediate('x', { signal: later.signal });
  later.abort(new Error('enough'));
  await waiting.catch(failure);
  await immediate.catch(failure);
  await tp.setTimeout('soon').catch(failure);
  await tp.setTimeout(1, 'x', { signal: 5 }).catch(failure);
  await tp.setTimeout(1, 'x', { ref: 1 }).catch(failure);
  out.push(await tp.setTimeout(1, 'value', { signal: later.signal.constructor.prototype === AbortSignal.prototype ? new AbortController().signal : undefined }));
  out.push(await tp.setImmediate('now', {}), await tp.scheduler.wait(1));
  console.log(JSON.stringify(out, (k, v) => (v === undefined ? 'undefined' : v)));
  // Not ref'd: the process does not wait for it.
  tp.setTimeout(60000, 'x', { ref: false }).then(() => console.log('fired'));
})();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), ["timeout","immediate",true,true,true,true,false,{"stdout":"out:a","stderr":"err"},{"stdout":"out:b,c","stderr":"err"},"number",[3,"partial","bad","Command failed: node fail.js\nbad"],"custom","plain",["AbortError","ABORT_ERR","The operation was aborted","AbortError"],["AbortError","ABORT_ERR","The operation was aborted","AbortError"],["AbortError","ABORT_ERR","The operation was aborted","Error"],["AbortError","ABORT_ERR","The operation was aborted","Error"],["TypeError","ERR_INVALID_ARG_TYPE","The \"delay\" argument must be of type number. Received type string ('soon')","undefined"],["TypeError","ERR_INVALID_ARG_TYPE","The \"options.signal\" property must be an instance of AbortSignal. Received type number (5)","undefined"],["TypeError","ERR_INVALID_ARG_TYPE","The \"options.ref\" property must be of type boolean. Received type number (1)","undefined"],"value","now","undefined"]);
  assert.equal(out.exit, 0);
});

test('readline: an input\'s lines as events and as an async iterator, a question\'s answer, prompts, close; readline/promises', async () => {
  const out = await h.run(
    {
      'data.jsonl': "{\"n\":1}\r\n{\"n\":\"é€\"}\n\n{\"n\":3}\rlast",
      'main.js': `const readline = require('readline');
const fs = require('fs');
const { once } = require('events');
const { PassThrough } = require('stream');
const out = [];
(async () => {
  const lines = [];
  for await (const line of readline.createInterface({ input: fs.createReadStream('data.jsonl', { highWaterMark: 5 }), crlfDelay: Infinity })) lines.push(line);
  out.push(lines);

  const rl = readline.createInterface({ input: fs.createReadStream('data.jsonl') });
  const seen = [];
  let closes = 0;
  rl.on('line', (line) => seen.push(line)).on('close', () => closes++);
  await once(rl, 'close');
  rl.close();
  out.push(seen.length === lines.length && seen.every((l, i) => l === lines[i]), closes, rl instanceof readline.Interface);

  // A question's answer is the next line; the lines after are 'line' events, until it is closed.
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', (d) => (written += d));
  const asking = readline.createInterface({ input, output });
  const events = [];
  asking.on('line', (line) => {
    events.push('line ' + line);
    if (line === 'stop') asking.close();
  });
  asking.on('close', () => events.push('close'));
  const closed = once(asking, 'close');
  asking.question('name? ', (answer) => events.push('answer ' + answer));
  asking.setPrompt('$ ');
  input.write('Ada\\nsecond\\nsto');
  input.write('p\\nsame chunk\\n');
  input.write('not seen\\n');
  await closed;
  out.push(events, asking.getPrompt());
  try {
    asking.question('more? ', () => {});
  } catch (e) {
    out.push(e.code);
  }

  const input2 = new PassThrough();
  const asking2 = require('readline/promises').createInterface({ input: input2, output });
  const closed2 = once(asking2, 'close');
  const answer = asking2.question('age? ');
  input2.write('36\\n');
  out.push(await answer, asking2 instanceof readline.promises.Interface, readline.promises === require('readline/promises'));
  // A last line without an ending is a 'line' as the input ends, a question waiting or not.
  asking2.question('never? ').then((a) => out.push('answered ' + a));
  asking2.on('line', (line) => out.push('line ' + line));
  input2.end('tail');
  await closed2;
  const prompting = readline.createInterface({ input: new PassThrough(), output, prompt: '# ' });
  prompting.prompt();
  prompting.write('typed\\n');
  prompting.once('line', (line) => out.push(line));
  prompting.write(Buffer.from('more\\n'));
  prompting.close();
  output.end();
  await once(output, 'end');
  out.push(written);
  console.log(JSON.stringify(out));
})();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [["{\"n\":1}","{\"n\":\"é€\"}","","{\"n\":3}","last"],true,1,true,["answer Ada","line second","line stop","close","line same chunk"],"> ","ERR_USE_AFTER_CLOSE","36",true,true,"line tail","more","name? age? never? # "]);
});

test('.env files as Node parses them (util.parseEnv, process.loadEnvFile); process.chdir and cpuUsage; crypto.randomInt; stream/consumers; dns.resolve', async () => {
  const out = await h.run(
    {
      '.env': "# a comment\nPLAIN=value # trailing comment\nexport EXPORTED = spaced out  \nEMPTY=\nPRESET=from file\nSINGLE='single # kept'\nDOUBLE=\"two\\nlines\"\nLITERAL='no\\nexpansion'\nBACKTICK=`back \"tick\"`\nMULTI=\"first\nsecond\"\nHASH=#not a value\n",
      'sub/file.txt': '',
      'main.js': `const util = require('util');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const out = {};
const failure = (fn) => {
  try {
    return fn();
  } catch (e) {
    return [e.name, e.code, e.message.replaceAll(start, '<start>'), e.syscall, typeof e.path === 'string' ? e.path.replaceAll(start, '<start>') : e.path, e.dest];
  }
};
const start = process.cwd();

out.parsed = Object.entries(util.parseEnv(fs.readFileSync('.env', 'utf8')));
out.odd = util.parseEnv('A="unclosed # kept\\n  B = \`x\` trailing\\r\\n\\n=nokey\\nnovalue\\nC=a=b\\nexport D=\\'q\\' # c');
process.env.PRESET = 'mine';
out.loaded = [process.loadEnvFile(), process.env.PLAIN, process.env.PRESET, process.env.EMPTY, process.env.MULTI];
fs.writeFileSync('other.env', 'OTHER=1\\nPLAIN=again');
process.loadEnvFile('other.env');
out.other = [process.env.OTHER, process.env.PLAIN];
out.envErrors = [failure(() => process.loadEnvFile('missing.env')), failure(() => util.parseEnv(5))];

process.chdir('sub/../sub/');
out.cwd = path.relative(start, process.cwd());
out.chdirErrors = [failure(() => process.chdir('missing')), failure(() => process.chdir('file.txt')), failure(() => process.chdir(5))];
process.chdir('..');
out.back = [process.cwd() === start, fs.existsSync('main.js')];

while (process.cpuUsage().user < 50000);
const before = process.cpuUsage();
const since = process.cpuUsage(before);
out.cpu = [since.user >= 0 && since.user < 50000, since.system >= 0 && since.system < 50000];

const draws = Array.from({ length: 3000 }, () => crypto.randomInt(10, 13));
out.random = [
  [...new Set(draws)].sort(),
  crypto.randomInt(1),
  Number.isSafeInteger(crypto.randomInt(2 ** 48 - 1)),
  Array.from({ length: 200 }, () => crypto.randomInt(-5, 2 ** 40)).every((n) => Number.isSafeInteger(n) && n >= -5 && n < 2 ** 40),
  Array.from({ length: 200 }, () => crypto.randomInt(2 ** 47 + 1)).some((n) => n >= 2 ** 32),
];
out.randomErrors = [
  failure(() => crypto.randomInt('a')),
  failure(() => crypto.randomInt(1.5, 3)),
  failure(() => crypto.randomInt(5, 3)),
  failure(() => crypto.randomInt(0)),
  failure(() => crypto.randomInt(2 ** 48)),
  failure(() => crypto.randomInt(-1, 2 ** 48)),
  failure(() => crypto.randomInt(2 ** 53)),
  failure(() => crypto.randomInt(1, 5, 'x')),
].map((e) => e.slice(0, 3));
const called = [];
crypto.randomInt(3, (err, n) => called.push(['max', err === undefined, n >= 0 && n < 3]));
crypto.randomInt(7, 8, (err, n) => called.push(['min, max', err === undefined, n]));
out.randomSync = called.length;

const { Readable } = require('stream');
const consumers = require('stream/consumers');
const resolved = (run) => new Promise((resolve) => run((err, records) => resolve(err ? [err.code, err.syscall, err.hostname] : records)));
(async () => {
  out.randomCalled = called;
  const bytes = await consumers.arrayBuffer(Readable.from([Buffer.from('ab'), Buffer.from('cd')]));
  const blob = await consumers.blob(Readable.from([Buffer.from('hé'), Buffer.from('llo')]));
  out.consumers = [bytes instanceof ArrayBuffer, bytes.byteLength, Buffer.from(bytes).toString(), blob instanceof Blob, blob.size, await blob.text(), await consumers.json(Readable.from(['{"a":', '1}']))];
  const rejected = (e) => [e.code, e.syscall, e.hostname];
  out.dns = [
    await resolved((cb) => dns.resolve('127.0.0.1', cb)),
    await resolved((cb) => dns.resolve('localhost', 'A', cb)),
    await resolved((cb) => dns.resolve4('127.0.0.1', { ttl: true }, cb)),
    await resolved((cb) => dns.resolve6('::1', cb)),
    await resolved((cb) => dns.resolve('example.com', 'MX', cb)),
    await resolved((cb) => dns.resolveTxt('example.com', cb)),
    await dns.promises.resolve4('127.0.0.1').catch(rejected),
    await dns.promises.resolve6('127.0.0.1').catch(rejected),
    await dns.promises.resolve('example.com', 'SRV').catch(rejected),
    failure(() => dns.resolve('127.0.0.1', 'BOGUS', () => {})).slice(0, 3),
  ];
  console.log(JSON.stringify(out));
})();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // (dns: addresses as lookup's, no other records; Node asks a name server.)
  assert.deepEqual(JSON.parse(out.stdout), {
    parsed: [["BACKTICK","back \"tick\""],["DOUBLE","two\nlines"],["EMPTY",""],["EXPORTED","spaced out"],["HASH",""],["LITERAL","no\\nexpansion"],["MULTI","first\nsecond"],["PLAIN","value"],["PRESET","from file"],["SINGLE","single # kept"]],
    odd: {"A":"\"unclosed # kept","B":"x","C":"a=b","D":"q"},
    loaded: [null,"value","mine","","first\nsecond"],
    other: ["1","value"],
    envErrors: [["Error","ENOENT","ENOENT: no such file or directory, open 'missing.env'","open","missing.env",null],["TypeError","ERR_INVALID_ARG_TYPE","The \"content\" argument must be of type string. Received type number (5)",null,null,null]],
    cwd: "sub",
    chdirErrors: [["Error","ENOENT","ENOENT: no such file or directory, chdir '<start>/sub' -> 'missing'","chdir","<start>/sub","missing"],["Error","ENOTDIR","ENOTDIR: not a directory, chdir '<start>/sub' -> 'file.txt'","chdir","<start>/sub","file.txt"],["TypeError","ERR_INVALID_ARG_TYPE","The \"directory\" argument must be of type string. Received type number (5)",null,null,null]],
    back: [true,true],
    cpu: [true,true],
    random: [[10,11,12],0,true,true,true],
    randomErrors: [["TypeError","ERR_INVALID_ARG_TYPE","The \"max\" argument must be a safe integer. Received type string ('a')"],["TypeError","ERR_INVALID_ARG_TYPE","The \"min\" argument must be a safe integer. Received type number (1.5)"],["RangeError","ERR_OUT_OF_RANGE","The value of \"max\" is out of range. It must be greater than the value of \"min\" (5). Received 3"],["RangeError","ERR_OUT_OF_RANGE","The value of \"max\" is out of range. It must be greater than the value of \"min\" (0). Received 0"],["RangeError","ERR_OUT_OF_RANGE","The value of \"max\" is out of range. It must be <= 281474976710655. Received 281_474_976_710_656"],["RangeError","ERR_OUT_OF_RANGE","The value of \"max - min\" is out of range. It must be <= 281474976710655. Received 281_474_976_710_657"],["TypeError","ERR_INVALID_ARG_TYPE","The \"max\" argument must be a safe integer. Received type number (9007199254740992)"],["TypeError","ERR_INVALID_ARG_TYPE","The \"callback\" argument must be of type function. Received type string ('x')"]],
    randomSync: 0,
    randomCalled: [["max",true,true],["min, max",true,7]],
    consumers: [true,4,"abcd",true,6,"héllo",{"a":1}],
    dns: [["127.0.0.1"],["127.0.0.1"],[{"address":"127.0.0.1","ttl":0}],["::1"],["ENODATA","queryMx","example.com"],["ENODATA","queryTxt","example.com"],["127.0.0.1"],["ENODATA","queryAaaa","127.0.0.1"],["ENODATA","querySrv","example.com"],["TypeError","ERR_INVALID_ARG_VALUE","The argument 'rrtype' is invalid. Received 'BOGUS'"]],
  });
});

test('events as Node 24 has them: on (emitters and EventTargets, close, error, abort), errorMonitor, captureRejections (option, static, symbol), get/setMaxListeners, once with a signal', async () => {
  const out = await h.run(
    {
      'main.js': `const events = require('events');
const { EventEmitter, on, once, errorMonitor, captureRejectionSymbol } = events;
const f = (fn) => { try { return fn(); } catch (e) { return [e.name, e.code, e.message]; } };
const out = {};
out.basics = [String(errorMonitor), String(captureRejectionSymbol), captureRejectionSymbol === Symbol.for('nodejs.rejection'), events.captureRejections, events.usingDomains, String(events.kMaxEventTargetListeners), String(events.kMaxEventTargetListenersWarned), events === EventEmitter, events.defaultMaxListeners];
out.errors = [f(() => new EventEmitter({ captureRejections: 'yes' })), f(() => { events.captureRejections = 1; }), f(() => events.getMaxListeners({}))];
const e = new EventEmitter(); e.setMaxListeners(3);
out.max = [events.getMaxListeners(e), events.getMaxListeners(new EventTarget()), events.getMaxListeners(new EventEmitter())];
events.setMaxListeners(7, e); out.max.push(e.getMaxListeners());
const seen = [];
const m = new EventEmitter();
m.on(errorMonitor, (err) => seen.push(['monitor', err.message]));
m.on('error', (err) => seen.push(['error', err.message]));
m.emit('error', new Error('boom'));
const lone = new EventEmitter(); lone.on(errorMonitor, (err) => seen.push(['monitor-lone', err.message]));
seen.push(f(() => lone.emit('error', new Error('uncaught'))));
out.monitor = seen;
(async () => {
  const c = new EventEmitter({ captureRejections: true });
  const got = [];
  c.on('error', (err) => got.push(['error', err.message]));
  c.on('ev', async () => { throw new Error('async fail'); });
  c.emit('ev');
  class Custom extends EventEmitter { constructor() { super({ captureRejections: true }); } [captureRejectionSymbol](err, ev, ...args) { got.push(['custom', err.message, ev, ...args]); } }
  const cu = new Custom(); cu.on('x', async () => { throw new Error('c fail'); }); cu.emit('x', 1, 2);
  await new Promise((r) => setTimeout(r, 10));
  out.capture = got;
  const it = new EventEmitter();
  setTimeout(() => { it.emit('d', 1); it.emit('d', 2, 3); it.emit('end'); }, 1);
  const items = [];
  for await (const v of on(it, 'd', { close: ['end'] })) items.push(v);
  out.on = [items, it.listenerCount('d'), it.listenerCount('end'), it.listenerCount('error')];
  const it2 = new EventEmitter();
  setTimeout(() => it2.emit('error', new Error('it err')), 1);
  try { for await (const v of on(it2, 'd')) void v; } catch (err) { out.onError = [err.message, it2.listenerCount('d')]; }
  const ac = new AbortController();
  const it3 = new EventEmitter();
  setTimeout(() => ac.abort(), 1);
  try { for await (const v of on(it3, 'd', { signal: ac.signal })) void v; } catch (err) { out.onAbort = [err.name, err.code, it3.listenerCount('d')]; }
  const it4 = new EventEmitter();
  const iter = on(it4, 'd');
  it4.emit('d', 'queued');
  out.onQueued = [await iter.next(), await iter.return(), it4.listenerCount('d'), await iter.next()];
  const t = new EventTarget();
  setTimeout(() => { t.dispatchEvent(new Event('ping')); }, 1);
  for await (const [ev] of on(t, 'ping')) { out.onTarget = ev.type; break; }
  out.onceTarget = (await Promise.all([once(t, 'pong'), Promise.resolve().then(() => t.dispatchEvent(new Event('pong')))]))[0][0].type;
  const ac2 = new AbortController(); ac2.abort();
  out.onceAbort = await once(new EventEmitter(), 'x', { signal: ac2.signal }).catch((err) => [err.name, err.code]);
  console.log(JSON.stringify(out));
})();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Expected: what Node 24 prints for main.js.
  assert.deepEqual(JSON.parse(out.stdout), {
    basics: ["Symbol(events.errorMonitor)","Symbol(nodejs.rejection)",true,false,false,"Symbol(events.maxEventTargetListeners)","Symbol(events.maxEventTargetListenersWarned)",true,10],
    errors: [["TypeError","ERR_INVALID_ARG_TYPE","The \"options.captureRejections\" property must be of type boolean. Received type string ('yes')"],["TypeError","ERR_INVALID_ARG_TYPE","The \"EventEmitter.captureRejections\" property must be of type boolean. Received type number (1)"],["TypeError","ERR_INVALID_ARG_TYPE","The \"emitter\" argument must be an instance of EventEmitter or EventTarget. Received an instance of Object"]],
    max: [3,10,10,7],
    monitor: [["monitor","boom"],["error","boom"],["monitor-lone","uncaught"],["Error",null,"uncaught"]],
    capture: [["error","async fail"],["custom","c fail","x",1,2]],
    on: [[[1],[2,3]],0,0,0],
    onError: ["it err",0],
    onAbort: ["AbortError","ABORT_ERR",0],
    onQueued: [{"value":["queued"],"done":false},{"done":true},0,{"done":true}],
    onTarget: "ping",
    onceTarget: "pong",
    onceAbort: ["AbortError","ABORT_ERR"],
  });
});

test('built-ins Node 24 has: util.types.isKeyObject/isCryptoKey/isFloat16Array, process.getBuiltinModule (and sqlite only with node:), punycode, fs.fchmod/fchown/lchown, os and fs constants, querystring.escape/unescape/unescapeBuffer, stream.isDestroyed/isWritable/duplexPair, vm.createScript, url.URLPattern', async () => {
  const out = await h.run(
    {
      'main.js': `const util = require('util');
const fs = require('fs');
const path = require('path');
const stream = require('stream');
const qs = require('querystring');
const punycode = require('punycode');
const { isBuiltin, builtinModules } = require('module');
const failure = (fn) => {
  try {
    const r = fn();
    return r === undefined ? 'ok' : r;
  } catch (e) {
    return [e.name, e.code, e.message];
  }
};
const out = {};

out.types = [util.types.isKeyObject({}), util.types.isKeyObject(Object.assign(Object.create({ [Symbol.toStringTag]: 'KeyObject' }), { type: 'secret' })), util.types.isCryptoKey({}), util.types.isFloat16Array(new Float32Array(1))];

out.builtins = [
  process.getBuiltinModule('fs') === fs,
  process.getBuiltinModule('node:path') === path,
  process.getBuiltinModule('node:sqlite') === require('node:sqlite'),
  process.getBuiltinModule('sqlite'),
  process.getBuiltinModule('left-pad'),
  failure(() => process.getBuiltinModule(5)),
  isBuiltin('sqlite'),
  isBuiltin('node:sqlite'),
  isBuiltin('test'),
  builtinModules.includes('sqlite'),
  builtinModules.includes('node:sqlite'),
  failure(() => require('sqlite'))[1],
];

out.punycode = [punycode.version, punycode.encode('mañana'), punycode.decode('maana-pta'), punycode.toASCII('user@mañana.com'), punycode.toUnicode('xn--maana-pta.xn--bcher-kva.com'), punycode.toASCII('a。b．c'), punycode.ucs2.decode('a😀'), punycode.ucs2.encode([97, 128512]), failure(() => punycode.decode('ü'))];

const file = path.join(process.cwd(), 'perm.txt');
fs.writeFileSync(file, 'x');
const fd = fs.openSync(file, 'r');
out.fs = [
  ['fchmod', 'fchmodSync', 'fchown', 'fchownSync', 'lchmod', 'lchmodSync', 'lchown', 'lchownSync'].map((n) => typeof fs[n]),
  ['lchmod', 'lchown', 'fchmod', 'fchown'].map((n) => typeof fs.promises[n]),
  failure(() => fs.fchmodSync(fd, 0o644)),
  failure(() => fs.fchmodSync(fd, '755')),
  failure(() => fs.fchmodSync(9999, 0o644)),
  failure(() => fs.fchmodSync('x', 0o644)),
  failure(() => fs.fchmodSync(fd, 'zz')),
  failure(() => fs.fchownSync(fd, 0, 0)),
  failure(() => fs.fchownSync(fd, 'a', 0)),
  failure(() => fs.lchownSync(file, 0, 0)),
  failure(() => fs.lchownSync(path.join(process.cwd(), 'missing.txt'), 0, 0))[1],
];
fs.closeSync(fd);

const os = require('os').constants;
out.constants = [os.errno.ENOENT, os.errno.EACCES, Object.keys(os.errno).length, os.priority.PRIORITY_HIGH, os.dlopen.RTLD_NOW, os.UV_UDP_REUSEADDR, fs.constants.S_IFSOCK, fs.constants.O_NOFOLLOW, fs.constants.UV_DIRENT_DIR, Object.keys(fs.constants), require('constants').ENOENT, require('constants').SIGTERM, require('constants').O_DIRECTORY, require('constants').RTLD_LAZY];

out.querystring = [qs.unescape('100%5g'), qs.unescapeBuffer('%4zz').toString(), qs.escape('a b&ü/~*'), qs.escape(5), qs.unescape('a%20b+c%zz%C3%BC'), qs.unescape('a+b', true), qs.unescape('%zz+x', true), qs.unescapeBuffer('a%41+%zz', true).toString(), [...qs.unescapeBuffer('%e2%82%')], failure(() => qs.escape('\\ud800'))];

const r = new stream.Readable({ read() {} });
const w = new stream.Writable({ write(c, e, cb) { cb(); } });
out.stream = [stream.isDestroyed(r), stream.isDestroyed({}), stream.isWritable(w), stream.isWritable(r), stream.isWritable({}), stream.isReadable(r), stream.isReadable({})];
w.end();
r.destroy();
out.stream.push(stream.isWritable(w), stream.isDestroyed(r), stream.isReadable(r));

const vm = require('vm');
out.vm = [typeof vm.createScript, vm.createScript('6 * 7').runInThisContext()];
const { URLPattern } = require('url');
out.urlPattern = [typeof URLPattern, new URLPattern({ pathname: '/users/:id' }).exec('https://x.test/users/42')?.pathname.groups.id];

(async () => {
  const [a, b] = stream.duplexPair();
  const got = [];
  b.on('data', (d) => got.push(d.toString()));
  const ended = new Promise((res) => b.on('end', res));
  a.write('hello');
  a.end(' world');
  await ended;
  out.duplexPair = got.join('');
  out.lchmodPromise = await fs.promises.lchmod(file, 0o644).catch((e) => [e.code, e.message]);
  out.fchmodCallback = await new Promise((res) => fs.fchmod(9999, 0o644, (e) => res(e?.code)));
  fs.unlinkSync(file);
  console.log(JSON.stringify(out));
})();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Expected: what Node 24 prints for main.js.
  assert.deepEqual(JSON.parse(out.stdout), {
    types: [false,false,false,false],
    builtins: [true,true,true,null,null,["TypeError","ERR_INVALID_ARG_TYPE","The \"id\" argument must be of type string. Received type number (5)"],false,true,false,false,true,"MODULE_NOT_FOUND"],
    punycode: ["2.1.0","maana-pta","mañana","user@xn--maana-pta.com","mañana.bücher.com","a.b.c",[97,128512],"a😀",["RangeError",null,"Invalid input"]],
    fs: [["function","function","function","function","undefined","undefined","function","function"],["function","function","undefined","undefined"],"ok","ok",["Error","EBADF","EBADF: bad file descriptor, fchmod"],["TypeError","ERR_INVALID_ARG_TYPE","The \"fd\" argument must be of type number. Received type string ('x')"],["TypeError","ERR_INVALID_ARG_VALUE","The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received 'zz'"],"ok",["TypeError","ERR_INVALID_ARG_TYPE","The \"uid\" argument must be of type number. Received type string ('a')"],"ok","ENOENT"],
    constants: [2,13,79,-14,2,4,49152,131072,2,["UV_FS_SYMLINK_DIR","UV_FS_SYMLINK_JUNCTION","O_RDONLY","O_WRONLY","O_RDWR","UV_DIRENT_UNKNOWN","UV_DIRENT_FILE","UV_DIRENT_DIR","UV_DIRENT_LINK","UV_DIRENT_FIFO","UV_DIRENT_SOCKET","UV_DIRENT_CHAR","UV_DIRENT_BLOCK","S_IFMT","S_IFREG","S_IFDIR","S_IFCHR","S_IFBLK","S_IFIFO","S_IFLNK","S_IFSOCK","O_CREAT","O_EXCL","UV_FS_O_FILEMAP","UV_FS_O_TEMPORARY","UV_FS_O_SHORT_LIVED","UV_FS_O_SEQUENTIAL","UV_FS_O_RANDOM","O_NOCTTY","O_TRUNC","O_APPEND","O_DIRECTORY","O_NOATIME","O_NOFOLLOW","O_SYNC","O_DSYNC","O_DIRECT","O_NONBLOCK","S_IRWXU","S_IRUSR","S_IWUSR","S_IXUSR","S_IRWXG","S_IRGRP","S_IWGRP","S_IXGRP","S_IRWXO","S_IROTH","S_IWOTH","S_IXOTH","F_OK","R_OK","W_OK","X_OK","UV_FS_COPYFILE_EXCL","COPYFILE_EXCL","UV_FS_COPYFILE_FICLONE","COPYFILE_FICLONE","UV_FS_COPYFILE_FICLONE_FORCE","COPYFILE_FICLONE_FORCE"],2,15,65536,1],
    querystring: ["100%5g","%4zz","a%20b%26%C3%BC%2F~*","5","a b+c%zzü","a+b","%zz x","aA %zz",[226,130,37],["URIError","ERR_INVALID_URI","URI malformed"]],
    stream: [false,null,true,null,null,true,null,false,true,false],
    vm: ["function",42],
    urlPattern: ["function","42"],
    duplexPair: "hello world",
    lchmodPromise: ["ERR_METHOD_NOT_IMPLEMENTED","The lchmod() method is not implemented"],
    fchmodCallback: "EBADF",
  });
});

test('stream.duplexPair as Node 24 has it: a write completes when the other side reads it, end waits for its end, destroying a side ends the other (or destroys it, for an error)', async () => {
  const out = await h.run(
    {
      'main.js': `const st = require('stream');
const log = [];
const [a, b] = st.duplexPair();
a.write('one', () => log.push('cb one'));
a.write('', () => log.push('cb empty'));
log.push('after writes');
const [e, f] = st.duplexPair();
f.on('end', () => log.push('f end after e.destroy()'));
f.resume();
e.destroy();
const [g, h] = st.duplexPair();
g.on('error', () => {});
h.on('error', (err) => log.push('h error ' + err.message));
g.destroy(new Error('boom'));
setTimeout(() => {
  log.push('before read', 'f ' + [f.destroyed, f.readableEnded], 'h destroyed ' + h.destroyed);
  b.on('data', (d) => log.push('b data ' + d));
  a.end('two', () => log.push('a end cb'));
  b.on('end', () => log.push('b end'));
  a.on('finish', () => log.push('a finish'));
}, 10);
setTimeout(async () => {
  const [x, y] = st.duplexPair();
  let n = 0;
  y.on('data', (d) => (n += d.length));
  await new Promise((res) => x.end(Buffer.alloc(200000, 1), res));
  log.push('big ' + n);
  const [p, q] = st.duplexPair();
  q.resume();
  await st.promises.pipeline(st.Readable.from(['x', 'y']), p);
  log.push('pipeline done');
  console.log(JSON.stringify(log));
}, 50);`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Expected: what Node 24 prints for main.js.
  assert.deepEqual(JSON.parse(out.stdout), ["after writes","cb one","cb empty","f end after e.destroy()","before read","f false,true","h destroyed true","b data one","b data two","b end","a end cb","a finish","big 200000","pipeline done"]);
});

test('crypto.scrypt and scryptSync (RFC 7914), as Node derives them: password hashes apps seed and check', async () => {
  const out = await h.run(
    {
      'main.js': `const crypto = require('crypto');
const failure = (fn) => {
  try {
    return fn();
  } catch (e) {
    return [e.name, e.code];
  }
};
const out = {};
out.vectors = [
  crypto.scryptSync('', '', 64, { N: 16, r: 1, p: 1 }).toString('hex'),
  crypto.scryptSync('password', 'NaCl', 64, { N: 1024, r: 8, p: 16 }).toString('hex'),
  crypto.scryptSync('pleaseletmein', 'SodiumChloride', 64).toString('hex'),
];
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync('hunter2', salt, 32, { cost: 1024 });
out.verify = [crypto.timingSafeEqual(hash, crypto.scryptSync('hunter2', salt, 32, { N: 1024 })), crypto.scryptSync('x', 'y', 17).length];
out.errors = [failure(() => crypto.scryptSync('a', 'b', 8, { N: 3 })), failure(() => crypto.scryptSync('a', 'b', 8, { N: 2 ** 20 })), failure(() => crypto.scryptSync('a', 'b', 8, { N: 2, cost: 2 }))];
crypto.scrypt('pw', 'salt', 16, { N: 16 }, (err, key) => {
  out.async = [err, key.toString('hex')];
  console.log(JSON.stringify(out));
});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    vectors: [
      '77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442fcd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906',
      'fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640',
      '7023bdcb3afd7348461c06cd81fd38ebfda8fbba904f8e3ea9b543f6545da1f2d5432955613f0fcf62d49705242a9af9e61e85dc0d651e40dfcf017b45575887',
    ],
    verify: [true, 17],
    errors: [['RangeError', 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'], ['RangeError', 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS'], ['TypeError', 'ERR_INCOMPATIBLE_OPTION_PAIR']],
    async: [null, 'c5d06c368e4a07b8a98e9a06773fcf4a'],
  });
});

test('crypto.hkdf and hkdfSync (RFC 5869), timingSafeEqual, the ciphers, hashes and curves listed (each works here) and constants, as Node has them', async () => {
  const out = await h.run(
    {
      'main.js': `const crypto = require('crypto');
const failure = (fn) => {
  try {
    return fn();
  } catch (e) {
    return [e.name, e.code, e.message];
  }
};
const hex = (ab) => Buffer.from(ab).toString('hex');
const out = {};
const keyLength = (c) => {
  const aes = /^aes-?(128|192|256)/.exec(c);
  if (aes) return Number(aes[1]) / 8;
  return /^des(3|-ede3)/.test(c) ? 24 : c.startsWith('des-ede') ? 16 : 8;
};
out.hkdf = [
  hex(crypto.hkdfSync('sha256', 'key', 'salt', 'info', 42)),
  hex(crypto.hkdfSync('sha512', 'key', '', '', 100)),
  hex(crypto.hkdfSync('SHA1', new Uint8Array([1, 2]), Buffer.alloc(0), new ArrayBuffer(3), 30)),
  hex(crypto.hkdfSync('ripemd160', 'k', 's', 'i', 24)),
  crypto.hkdfSync('sha256', 'k', 's', 'i', 255 * 32).byteLength,
];
out.hkdfErrors = [
  failure(() => crypto.hkdfSync('sha256', 'k', 's', 'i', 255 * 32 + 1)),
  failure(() => crypto.hkdfSync('bogus', 'k', 's', 'i', 8)),
  failure(() => crypto.hkdfSync('sha256', 'k', 's', Buffer.alloc(1025), 8)),
  failure(() => crypto.hkdfSync('sha256', 5, 's', 'i', 8)),
  failure(() => crypto.hkdfSync('sha256', 'k', 's', 'i', '8')),
];
out.timingSafeEqual = [
  crypto.timingSafeEqual(Buffer.from('ab'), Buffer.from('ab')),
  crypto.timingSafeEqual(Buffer.from('ab'), Buffer.from('ac')),
  crypto.timingSafeEqual(new Uint16Array([1]), Buffer.from([1, 0])),
  failure(() => crypto.timingSafeEqual(Buffer.from('a'), Buffer.from('ab'))),
  failure(() => crypto.timingSafeEqual('a', 'a')),
];
out.lists = [
  crypto.getCiphers().every((c) => crypto.createCipheriv(c, Buffer.alloc(keyLength(c)), /ecb$|^des-ede3?$/.test(c) ? null : Buffer.alloc(c.endsWith('gcm') ? 12 : c.startsWith('des') ? 8 : 16)).update('x').length >= 0),
  crypto.getHashes().filter((h) => !/[A-Z]/.test(h)).filter((h) => !h.includes('With')).every((h) => crypto.createHash(h).update('x').digest('hex').length > 0),
  crypto.getCurves().every((c) => crypto.createECDH(c).generateKeys().length > 0),
  crypto.constants.RSA_PKCS1_OAEP_PADDING,
  crypto.constants.POINT_CONVERSION_UNCOMPRESSED,
];
crypto.hkdf('sha256', 'key', 'salt', 'info', 16, (err, key) => {
  out.async = [err, key instanceof ArrayBuffer, hex(key)];
  console.log(JSON.stringify(out));
});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    hkdf: ["9ca0d662557439e3b83365f2da4626d35da195c6d9d1779f09838cf9e408966ece99106e2585ace6f083","60ed0b819793aba3c33a17021859ac9708e0644e3b78992e6eae96e16465604a482ad7574d682e6be37dfeffbc79d9619d717ebfa2814128c9cd832791e405733dade3aebc2e2a4c36c7f85a9097a131b2b524ed3504ba113e931ccf4fdd5e0b72eeb565","68efbf21b38bac28f9583319bdbece033af6cadc08551e93307c457bc4cd","e813e2b52c7a890d17de6b58ef90f60d19d7f232d177f591",8160],
    hkdfErrors: [["RangeError","ERR_CRYPTO_INVALID_KEYLEN","Invalid key length"],["TypeError","ERR_CRYPTO_INVALID_DIGEST","Invalid digest: bogus"],["RangeError","ERR_OUT_OF_RANGE","The value of \"info\" is out of range. It must be must not contain more than 1024 bytes. Received 1025"],["TypeError","ERR_INVALID_ARG_TYPE","The \"ikm\" argument must be of type string or an instance of SecretKeyObject, ArrayBuffer, TypedArray, DataView, or Buffer. Received type number (5)"],["TypeError","ERR_INVALID_ARG_TYPE","The \"length\" argument must be of type number. Received type string ('8')"]],
    timingSafeEqual: [true,false,true,["RangeError","ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH","Input buffers must have the same byte length"],["TypeError","ERR_INVALID_ARG_TYPE","The \"buf1\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView."]],
    lists: [true,true,true,4,4],
    async: [null,true,"9ca0d662557439e3b83365f2da4626d3"],
  });
});

// Keys as Node generated them; the expected values are what Node gives for main.js.
const KEYS = {
  rsa: "-----BEGIN RSA PRIVATE KEY-----\nMIICXAIBAAKBgQC1SVymOC40VGSsvlu9pKm8s9QTgoXLKJ/j4uosBwN37Gq1gU7C\nsXXUUjq5vtnqYNCtbuILjJu8p6bBZBli6/61m5ZUxV9AR208fkVeMtFqzEyr9VlF\nnAARw9sT6Disq90YoaLksQRyuc1U7qZqG7VghFRhSNtpSjXsfgLAn9A1UQIDAQAB\nAoGAHrlPNXCCDCZdZZVhcPOOPMfxYlkVmcfJyVJ0w39wzAtKTnaaxY5T3OcOwtog\njoNX+ny3XKO45TE4pr/zOXurkAy5Dg0hlPTCMUJPovvudKlst8zBKh/HBB28V23C\nCUChw31gHpgcNssPRvsbFNkxbkmraRwZrN/KH2eL+3t+uK0CQQDgMNJXwpBe6GFz\nu6Uobbn4b6vhXQLxLF4SoIEMV1RLAZ1yie8lHw1LcYGIFKnvifT+sQDtb7dkAJTB\nbY1RBT33AkEAzwInCVYcTDNPPYAshg7EKwYo6L9G3QvljU8DkFzQ4jp2HC8EbjbI\nZSkkIX3Qk6asJdUY3zGur06Np59u7F709wJAI4g5XkVtAk3MXD5qT70MU47HbCGE\nvNquUj90FJOmvXiVDrlD2NtSDRoBUKMNx/RSiydcoUUqiMP6z6lgU24EQwJAEloM\nf+VkaNT7p2YfjFruxSmsosWiUKJnXVmt5TR1SDkKk4EPkX3F0kINc/KldRGHnWsA\n43iSFfSO1ldqDAZ3DQJBAJEvH8aWPO+JGgj+X1sBxqvhPdAOIsGOMd06J9wz0DvB\nKLBmqpcc4G2GehhAdw//Q2bWSsZmfAeTkXXaZTRtzwM=\n-----END RSA PRIVATE KEY-----\n",
  ec: "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIHQyyjUSwpjQErDHqQuM+lF87hHgVXvswVhkVSGnNdoVoAoGCCqGSM49\nAwEHoUQDQgAEwbvfoJ5OzoffN6mRR/N6EUxxDagdHjXPD0iRiVcvwUagl/gSaaTP\nXd/jCuSV8f9+yj+NuKjuw36mFePne7iajA==\n-----END EC PRIVATE KEY-----\n",
  ed: "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAIeNfDoXYPHoR7OLMl0a1pR5n9FK2en1sCxwgijAAG8\n-----END PRIVATE KEY-----\n",
  nodeSigs: {"ec":"30450221009ece18495d0aade24391fda6a5de8433a70b6e0b3708e5175cef58ee687e7f350220083c7f12ce3efdf93acdea9d9c1cf2ff3a5ad50ea738c10b5d6d469d46f57990","ecP1363":"7cec7cc8f71ba32571fc9ae7279db57194daa36545c7b28059c566237dfab0d21c7bcba3e20c01fa292251c23f066f65dcc923f378d6c554c33a611000a46a71","pss":"3f38d9f0f77b79606d023f9a726a36ba36d381e9bc657b77a307d2599f0dd3f999e27527cf49f56ad216fd3e0a9d03c36d54c8607b34d525fd30f95e2ab46d92d3569a8c72d09743d6a3360cc2a0b10f8912cf0ce6b2725da3c5be00f427914b80b7022289d439d591cbf51e7801933112d37ee7c9bc9abb492181e17d3a9a01"},
};

test('crypto.KeyObject (createSecretKey, createPublicKey, createPrivateKey), sign and verify, createSign and createVerify, as Node has them: RSA, ECDSA and Ed25519 keys and signatures', async () => {
  const out = await h.run(
    {
      'main.js': `const KEYS = ${JSON.stringify(KEYS)};
const crypto = require('crypto');
const { rsa, ec, ed, nodeSigs } = KEYS;
const failure = (fn) => {
  try {
    return fn();
  } catch (e) {
    return [e.name, e.code, e.message];
  }
};
const data = Buffer.from('payload');
const out = {};
const secret = crypto.createSecretKey(Buffer.from('s3cret'));
out.secret = [secret.type, secret.symmetricKeySize, secret instanceof crypto.KeyObject, String(secret), secret.export().toString(), secret.export({ format: 'jwk' }), crypto.createHmac('sha256', secret).update(data).digest('hex')];
const keys = { rsa: crypto.createPrivateKey(rsa), ec: crypto.createPrivateKey(ec), ed: crypto.createPrivateKey(ed) };
out.keys = Object.entries(keys).map(([name, key]) => {
  const pub = crypto.createPublicKey(key);
  const details = key.asymmetricKeyDetails;
  return [name, key.type, key.asymmetricKeyType, typeof details.publicExponent === 'bigint' ? { ...details, publicExponent: String(details.publicExponent) } : details, pub.type, pub.export({ format: 'pem', type: 'spki' }), key.export({ format: 'jwk' }), pub.equals(crypto.createPublicKey({ key: pub.export({ format: 'der', type: 'spki' }), format: 'der', type: 'spki' }))];
});
const pubs = Object.fromEntries(Object.entries(keys).map(([n, k]) => [n, crypto.createPublicKey(k)]));
out.deterministic = [crypto.sign('sha256', data, keys.rsa).toString('hex'), crypto.sign(null, data, ed).toString('hex')];
out.verify = [
  crypto.verify('sha256', data, pubs.rsa, Buffer.from(out.deterministic[0], 'hex')),
  crypto.verify(null, data, pubs.ed, Buffer.from(out.deterministic[1], 'hex')),
  crypto.verify('sha256', data, pubs.ec, crypto.sign('sha256', data, keys.ec)),
  crypto.verify('sha256', data, ec, Buffer.from(nodeSigs.ec, 'hex')),
  crypto.verify('sha256', data, { key: pubs.ec, dsaEncoding: 'ieee-p1363' }, Buffer.from(nodeSigs.ecP1363, 'hex')),
  crypto.verify('sha256', data, { key: rsa, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }, Buffer.from(nodeSigs.pss, 'hex')),
  crypto.verify('sha256', data, { key: pubs.rsa, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }, crypto.sign('sha256', data, { key: keys.rsa, padding: crypto.constants.RSA_PKCS1_PSS_PADDING })),
  crypto.verify('sha256', Buffer.from('tampered'), pubs.ec, Buffer.from(nodeSigs.ec, 'hex')),
];
const signer = crypto.createSign('RSA-SHA256');
signer.write(data.subarray(0, 3));
signer.update(data.subarray(3));
const verifier = crypto.createVerify('sha256');
verifier.update(data);
const encrypted = crypto.publicEncrypt(pubs.rsa, Buffer.from('a secret'));
out.streams = [signer.sign(keys.rsa, 'hex') === out.deterministic[0], verifier.verify(pubs.rsa, out.deterministic[0], 'hex'), crypto.privateDecrypt(keys.rsa, encrypted).toString()];
out.errors = [
  failure(() => crypto.sign('sha256', data, pubs.ec)),
  failure(() => crypto.sign('sha256', data, keys.ed)),
  failure(() => crypto.createPrivateKey('not a key')),
  failure(() => crypto.createPublicKey(pubs.rsa)),
  failure(() => new crypto.KeyObject('secret', {})),
];
crypto.sign(null, data, keys.ed, (err, sig) => {
  out.async = [err, sig.toString('hex') === out.deterministic[1]];
  console.log(JSON.stringify(out));
});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {
    secret: ["secret",6,true,"[object KeyObject]","s3cret",{"kty":"oct","k":"czNjcmV0"},"ca981e262c89fa9bf971f04e7ce6353515a2e00da34add385b8f0e1b86414e3e"],
    keys: [["rsa","private","rsa",{"modulusLength":1024,"publicExponent":"65537"},"public","-----BEGIN PUBLIC KEY-----\nMIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC1SVymOC40VGSsvlu9pKm8s9QT\ngoXLKJ/j4uosBwN37Gq1gU7CsXXUUjq5vtnqYNCtbuILjJu8p6bBZBli6/61m5ZU\nxV9AR208fkVeMtFqzEyr9VlFnAARw9sT6Disq90YoaLksQRyuc1U7qZqG7VghFRh\nSNtpSjXsfgLAn9A1UQIDAQAB\n-----END PUBLIC KEY-----\n",{"kty":"RSA","n":"tUlcpjguNFRkrL5bvaSpvLPUE4KFyyif4-LqLAcDd-xqtYFOwrF11FI6ub7Z6mDQrW7iC4ybvKemwWQZYuv-tZuWVMVfQEdtPH5FXjLRasxMq_VZRZwAEcPbE-g4rKvdGKGi5LEEcrnNVO6mahu1YIRUYUjbaUo17H4CwJ_QNVE","e":"AQAB","d":"HrlPNXCCDCZdZZVhcPOOPMfxYlkVmcfJyVJ0w39wzAtKTnaaxY5T3OcOwtogjoNX-ny3XKO45TE4pr_zOXurkAy5Dg0hlPTCMUJPovvudKlst8zBKh_HBB28V23CCUChw31gHpgcNssPRvsbFNkxbkmraRwZrN_KH2eL-3t-uK0","p":"4DDSV8KQXuhhc7ulKG25-G-r4V0C8SxeEqCBDFdUSwGdconvJR8NS3GBiBSp74n0_rEA7W-3ZACUwW2NUQU99w","q":"zwInCVYcTDNPPYAshg7EKwYo6L9G3QvljU8DkFzQ4jp2HC8EbjbIZSkkIX3Qk6asJdUY3zGur06Np59u7F709w","dp":"I4g5XkVtAk3MXD5qT70MU47HbCGEvNquUj90FJOmvXiVDrlD2NtSDRoBUKMNx_RSiydcoUUqiMP6z6lgU24EQw","dq":"EloMf-VkaNT7p2YfjFruxSmsosWiUKJnXVmt5TR1SDkKk4EPkX3F0kINc_KldRGHnWsA43iSFfSO1ldqDAZ3DQ","qi":"kS8fxpY874kaCP5fWwHGq-E90A4iwY4x3Ton3DPQO8EosGaqlxzgbYZ6GEB3D_9DZtZKxmZ8B5ORddplNG3PAw"},true],["ec","private","ec",{"namedCurve":"prime256v1"},"public","-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEwbvfoJ5OzoffN6mRR/N6EUxxDagd\nHjXPD0iRiVcvwUagl/gSaaTPXd/jCuSV8f9+yj+NuKjuw36mFePne7iajA==\n-----END PUBLIC KEY-----\n",{"kty":"EC","x":"wbvfoJ5OzoffN6mRR_N6EUxxDagdHjXPD0iRiVcvwUY","y":"oJf4Emmkz13f4wrklfH_fso_jbio7sN-phXj53u4mow","crv":"P-256","d":"dDLKNRLCmNASsMepC4z6UXzuEeBVe-zBWGRVIac12hU"},true],["ed","private","ed25519",{},"public","-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAlsl/Zj5y00JqPSwyiXsWqih2+0E15UjsfLMXufvCPUI=\n-----END PUBLIC KEY-----\n",{"kty":"OKP","crv":"Ed25519","x":"lsl_Zj5y00JqPSwyiXsWqih2-0E15UjsfLMXufvCPUI","d":"Ah418Ohdg8ehHs4syXRrWlHmf0UrZ6fWwLHCCKMAAbw"},true]],
    deterministic: ["0cdde6e698d15d226ab962478b0d0dfe7ac1d1e980d8dcc2b54920b6832b5ebbd15239691271c801d2eec9d4eed5e1e179fbe4e66aafe8fc96638691223141f492ab96623f7e82f709298e0d0fbc4a6cba7f6b258962d4cdca89a7fb6e06e1717cf9587b41a47b2a9376b7dd8f77340ac8f2c68123f0c1cd2a5285b8885d7bd2","56e64f735bee1f5e2e047e327f268dc3c40b65a88f35bba0c8c1ba86aa4671097a9181991990972253a5da7998e44b8ddc68b6f1eb35daa7aecaef6518768507"],
    verify: [true,true,true,true,true,true,true,false],
    streams: [true,true,"a secret"],
    errors: [["TypeError","ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE","Invalid key object type public, expected private."],["Error","ERR_OSSL_INVALID_DIGEST","error:1C80007A:Provider routines::invalid digest"],["Error","ERR_OSSL_UNSUPPORTED","error:1E08010C:DECODER routines::unsupported"],["TypeError","ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE","Invalid key object type public, expected private."],["TypeError","ERR_INVALID_ARG_TYPE","The \"handle\" argument must be of type object. Received an instance of Object"]],
    async: [null,true],
  });
});

// Encrypted copies of KEYS' keys (passphrase 'pw') as Node wrote them (PBES2 PKCS#8 and OpenSSL's legacy PEM encryption), and a 512-bit RSA key.
const ENCRYPTED_KEYS = {"pkcs8":"-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIC5TBfBgkqhkiG9w0BBQ0wUjAxBgkqhkiG9w0BBQwwJAQQg/q1qQu3xox8oXt9\nfLszIQICCAAwDAYIKoZIhvcNAgkFADAdBglghkgBZQMEASoEEMz/uiicsur5xzjr\nqhT3YbkEggKAJ/CPXp15nALSGAOuNxazpXIKgYvp+F3/GtSMSLB4f8w4BSuO+qBf\nMrHISLkQXj1ttihFgTrukSicQGneqMHme15+lA00QnI4o4zyrhHL9X1vIDsQ37mz\nn1pHap/eQnNUHm/wb7pTViULtYGnUuQPN4MUq4YeOt5OyioTYsxGJyOOOxfqF9xC\nGlaEGKcD2qRh+XJNwOMwmTt5GgtioQJndTNVqaVFjzFLuDt48nmkiBNs/MCbSeUH\nrz2NhxdV8KH7VXVJSsUfknlKp71IOTw6othSIdLa5P4TUGGvO4ebUtuWLr3a32Wj\nvlfGcI8QaKUCWrLv4y+9EpkxngzDwQF62+kis4O54dAENvEELb1lBIr1U20e6dIe\ngQLUccwIo/gZJ3F6bwlosU8Uttwm0xNx8Gvx/D762lmQpTDV9nVFO6r0qMAJQ8Ro\nYM8zDcMainP47UWMUYosnreZJxif642wZPOIwEnvhZPtAs/UYD1QfvZBASpCbBM3\nvon/UnpnsrstD9LBikW3rPgwqVyFzM4v0eF2SmKx1mDFnSpNboHu9Njpdf8krJIt\nyUA1GBilkhYtHLvW9Hs1HEfeN4/cPvmBR6CIbUQKZTwmmGF89SrMvEOyDXHYFhpa\nM6SRQijzFfq6eqQSU34mTNrJEV6VdqL0lY9bLtwDCb37GbUU9p7nAvkMuak3yAXQ\nnf6iMELLeMLBT3Le2NzDTxUWqG7fOKROdYzwwLNMQTSN7BUfTdinMQCGNN4OKl6J\nUbjAdWhHBu+EUu8h8t5tjIQieaBEEKZ/BmO9vnulFp8j7Cx0kOE+PNfJ3z77ojn7\nWSnG2IwDYFz1eQftDPMvCP1kPPR+5/XywA==\n-----END ENCRYPTED PRIVATE KEY-----\n","legacy":"-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,F8F871D77A7D22321B9DCA075A3F5330\n\ntTp4S4yUnQdUoJ9lVOR6LEcfZZ/w8bipFg/aCWHZtocy+xqxnbwaRt43hbe33Txt\neWNiyNnjSDEeLjbDI7nv3nsSp3ipCNKo2aHefcs2N6oJjfYYDLFA+QFVkyWLXLiZ\njh/soUypBprgeLTgahwzKTwsDHBjCZ5fg5/OEpxN7bjuclOtydw5XaPr0mzNjsu4\nyyUJl96Bs+eYq/+tFrrk+GrImK9LD73FP2aAhNdd/il9U08/p3ai+K5NI17dkhqy\nFB3A0tqObbapY3siGCw7r0Biz+u36kAOj3gwEVZ+6+D0MAN/KHLpPACmwcM+TcTJ\nP+loZudnKADWNp7meJDZxP+LkNMMTaJHXkMR4UKxBaVz5yzeT+g7odsafY0Pi/Dr\nYTtWevWFDM6W7Y3OPdb2NRR2Qj8c1MfhCfoUJzHcf5JpVh8bUYcfMtp2/Fr7iuVK\n6GjaXC7aspJ+l1tRCMgBoy7hjP5zsI4GgPpeMH1UJ832ktkxMLtR0CtXFNEoytbe\nnnilrg9EUxjg/IF7H63/n+Io0HqsoXxbGeO2f178BuM1JuYAQ5ujAnSRuN1oVYfR\neOWYmIoFsjFvc+WnJsH3jPCW5E0AXF9UtCHJuC7VzQ66XdjHhlcvV6sZOD77aHs+\nNgpeQLqed7ybqtUpr5iAVIjQ1+NrEUs9OrBpwfVACti4d2ofYfRdFCSxteAGIS1T\nwwvE8vaY5xt3Bh2pdYg1Nr2JhMzWRy7wq7Je9KQ3X6Mi0cGgalxB/LVkpuXZkzS1\nrDf1wY+vxNE2BdOGaEy3SgiJNY5432Z2SnokbrhfL9iDWikFigE7CEsHBxLd35bQ\n-----END RSA PRIVATE KEY-----\n","legacy3des":"-----BEGIN EC PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: DES-EDE3-CBC,15B073035406F94B\n\nGaocuEkpdp8zF+7XlxYwdUsbkTAgo2swydZU8ufkP3FGEUsSLhrxGEIrqxdTyohz\npofpJYd/x6ihYvqjgUjfmi7lUWsPEwbiYU+cilCOmSLtYOjkHUzzyWPe2cPUcA4J\nB79fEl6sqzs+BueycSL7S0ntqS69DUsi+zbJdX5s/uc=\n-----END EC PRIVATE KEY-----\n","ecDer":"MIH0MF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBAlBHOH7V6Y1JGSIA0Jx3rRAgIIADAMBggqhkiG9w0CCQUAMB0GCWCGSAFlAwQBAgQQLSOScH1JQYxaCClDVk3xaQSBkAh+AKgk221DvQR1K9N2BtUAbHlghfolju7KohIEHDVCKtcjewbMXYkrKbG3STBJkZ+xCwZsAAPuidY5BZBZze1fc8Y74gV/GCsaAGuSXczu0QXAdFCsgh6oVSm/IOiwmzFlqBk57hmL3cmShLZycAsgFhekuWuPV11xSkwWb9Z1OSgZLfCUiqFPT9fMRsyx8g==","edPkcs8":"-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIGjMF8GCSqGSIb3DQEFDTBSMDEGCSqGSIb3DQEFDDAkBBAeWbjwKkeSDRvVf2Xd\nG4TVAgIIADAMBggqhkiG9w0CCQUAMB0GCWCGSAFlAwQBFgQQaMWr2EIWC1Lqv77i\nvNtrRwRAyuNYsqjZlvlys12oPv5XimmlGUxgeY3Q/Ahzl4cBa5u+bqGVYbGDit8S\n3T2KeTt8KeusFRBjM/yjp5UiMXZvoA==\n-----END ENCRYPTED PRIVATE KEY-----\n","rsa512":"-----BEGIN PRIVATE KEY-----\nMIIBUwIBADANBgkqhkiG9w0BAQEFAASCAT0wggE5AgEAAkEAncU8VSm/hmf3XTng\nYb26pwC++B7wkLgFNU7qKHHQReZktSEJl63yybyTQ+DD5Fx3yO7PS57Wglo7ooU+\nqpWe+QIDAQABAkAdFUu+4zhEHYwy6kVbny72NCP/9ywfcVy8a/SsSfa7u6fCYeIR\naBraSO0J8DHTSgxdRZuDoH65Ner6qtXxUjEBAiEAyh9AyUqCE3209OHKMqttYhM9\nkIHnKXrYA+8WMu+de2ECIQDH03D+GMkJAy6k9HyqyfEa79w+sr87wJI2VRPJl5Qi\nmQIgZxqwOr5WQkkSwQRY16YZAzmbYxbQ65jtjnwsz8jphaECIGXksXdAGDLaRoyi\nhndoJeOAb6Qg7VaAqY2+8CoZetXxAiBU6FKCXRiAbsEbpCfQ2i9niPRMdLZlaFsC\nAZptUzabVQ==\n-----END PRIVATE KEY-----\n"};

test('crypto as Node 24 has it where review found differences: IVs (null only for ECB, never empty for GCM), a secret KeyObject as a cipher key, constructible Cipheriv/Sign/Verify, digest aliases, encrypted private keys, EC JWK checks, strict ECDSA DER, PSS salt and scrypt maxmem', async () => {
  const out = await h.run(
    {
      'enc.json': JSON.stringify(ENCRYPTED_KEYS),
      'main.js': `const crypto = require('crypto');
const ENC = JSON.parse(require('fs').readFileSync(__dirname + '/enc.json', 'utf8'));
const failure = (fn) => { try { return fn(); } catch (e) { return [e.name, e.code, e.message]; } };
const data = Buffer.from('payload');
const k16 = Buffer.alloc(16, 1);
const out = {};
out.iv = [
  failure(() => crypto.createCipheriv('aes-128-gcm', k16, null)),
  failure(() => crypto.createCipheriv('aes-128-gcm', k16, Buffer.alloc(0))),
  failure(() => crypto.createCipheriv('aes-128-cbc', k16, undefined)),
  failure(() => crypto.createCipheriv('aes-128-ecb', k16, 'abc')),
  failure(() => crypto.createDecipheriv('aes128', k16, null)),
  crypto.createCipheriv('aes-128-ecb', k16, null).update('0123456789abcdef', 'utf8', 'hex'),
  crypto.createCipheriv('des-ede3', Buffer.alloc(24, 3), null).update('01234567', 'utf8', 'hex'),
  crypto.createCipheriv('aes-128-cbc', crypto.createSecretKey(k16), Buffer.alloc(16)).update('0123456789abcdef', 'utf8', 'hex'),
  failure(() => crypto.createCipheriv('aes-128-cbc', crypto.createPublicKey(ENC.edPkcs8.length ? crypto.createPrivateKey({ key: ENC.edPkcs8, passphrase: 'pw' }) : null), Buffer.alloc(16))),
];
const ctor = (C, ...a) => typeof new C(...a).update;
out.constructible = [ctor(crypto.Cipheriv, 'aes-128-cbc', k16, Buffer.alloc(16)), ctor(crypto.Decipheriv, 'aes-128-cbc', k16, Buffer.alloc(16)), ctor(crypto.Sign, 'sha256'), ctor(crypto.Verify, 'sha256'), crypto.Sign('sha256') instanceof crypto.Sign, crypto.createVerify('sha256') instanceof crypto.Verify];
const HASHES = ['RSA-MD5', 'RSA-RIPEMD160', 'RSA-SHA1', 'RSA-SHA224', 'RSA-SHA256', 'RSA-SHA384', 'RSA-SHA512', 'md5', 'md5WithRSAEncryption', 'ripemd', 'ripemd-160', 'ripemd160', 'ripemd160WithRSA', 'rmd160', 'sha-1', 'sha-224', 'sha-256', 'sha-384', 'sha-512', 'sha1', 'sha1WithRSAEncryption', 'sha224', 'sha224WithRSAEncryption', 'sha256', 'sha256WithRSAEncryption', 'sha384', 'sha384WithRSAEncryption', 'sha512', 'sha512WithRSAEncryption'];
out.hashes = [HASHES.every((h) => crypto.getHashes().includes(h)), HASHES.map((h) => crypto.createHash(h).update('x').digest('hex').slice(0, 8)).join(' '), crypto.createHmac('RSA-RIPEMD160', 'k').update('x').digest('hex')];
const rsa = crypto.createPrivateKey({ key: ENC.pkcs8, passphrase: 'pw' });
out.signAliases = ['ripemd160WithRSA', 'RSA-RIPEMD160', 'sha-256', 'sha1WithRSAEncryption'].map((a) => crypto.createSign(a).update(data).sign(rsa, 'hex').slice(0, 16));
out.encrypted = [
  rsa.export({ format: 'jwk' }).d.slice(0, 12),
  crypto.createPrivateKey({ key: ENC.legacy, passphrase: 'pw' }).export({ format: 'jwk' }).d.slice(0, 12),
  crypto.createPrivateKey({ key: ENC.legacy3des, passphrase: 'pw' }).export({ format: 'jwk' }).d,
  crypto.createPrivateKey({ key: Buffer.from(ENC.ecDer, 'base64'), format: 'der', type: 'pkcs8', passphrase: 'pw' }).export({ format: 'jwk' }).d,
  crypto.createPrivateKey({ key: ENC.edPkcs8, passphrase: Buffer.from('pw') }).export({ format: 'jwk' }).d,
  crypto.createSign('RSA-SHA256').update(data).sign({ key: ENC.pkcs8, passphrase: 'pw' }, 'hex').slice(0, 16),
  crypto.sign('sha256', data, { key: ENC.legacy, passphrase: 'pw' }).toString('hex').slice(0, 16),
  crypto.createPublicKey({ key: ENC.pkcs8, passphrase: 'pw' }).asymmetricKeyType,
  failure(() => crypto.createPrivateKey(ENC.pkcs8))[1],
  failure(() => crypto.createPrivateKey({ key: ENC.pkcs8, passphrase: 'wrong' }))[1],
  failure(() => crypto.createPrivateKey({ key: ENC.legacy, passphrase: 'wrong!' }))[1],
];
const ecJwk = crypto.createPrivateKey({ key: ENC.legacy3des, passphrase: 'pw' }).export({ format: 'jwk' });
const other = crypto.createPrivateKey({ key: Buffer.from(ENC.ecDer, 'base64'), format: 'der', type: 'pkcs8', passphrase: 'pw' }).export({ format: 'jwk' });
out.jwk = [
  failure(() => crypto.createPrivateKey({ key: { ...ecJwk, d: other.d === ecJwk.d ? 'AA' : (() => { const b = Buffer.from(ecJwk.d, 'base64url'); b[31] ^= 1; return b.toString('base64url'); })() }, format: 'jwk' })),
  failure(() => crypto.createPrivateKey({ key: { ...ecJwk, d: Buffer.alloc(32).toString('base64url') }, format: 'jwk' })),
  failure(() => crypto.createPrivateKey({ key: { ...ecJwk, d: Buffer.alloc(32, 0xff).toString('base64url') }, format: 'jwk' })),
  crypto.createPrivateKey({ key: ecJwk, format: 'jwk' }).asymmetricKeyType,
];
const edDer = crypto.createPrivateKey({ key: ENC.edPkcs8, passphrase: 'pw' }).export({ format: 'der', type: 'pkcs8' });
const edKey = crypto.createPrivateKey({ key: edDer, format: 'der', type: 'pkcs8' });
const edPub = crypto.createPublicKey(edKey);
edDer.fill(0);
out.edSeed = crypto.verify(null, data, edPub, crypto.sign(null, data, edKey));
const ec = crypto.createPrivateKey({ key: ENC.legacy3des, passphrase: 'pw' });
const sig = crypto.sign('sha256', data, ec);
const r = sig.subarray(4, 4 + sig[3]);
const s = sig.subarray(4 + sig[3]);
const padded = Buffer.concat([Buffer.from([0x02, r.length + 1, 0]), r]);
out.der = [crypto.verify('sha256', data, ec, sig), crypto.verify('sha256', data, ec, Buffer.concat([Buffer.from([0x30, padded.length + s.length]), padded, s]))];
out.pss = failure(() => crypto.sign('sha512', data, { key: ENC.rsa512, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }));
out.oaep = [
  crypto.privateDecrypt(rsa, crypto.publicEncrypt({ key: crypto.createPublicKey(rsa), oaepHash: 'sha1' }, data)).toString(),
];
out.scrypt = [failure(() => crypto.scryptSync('a', 'b', 8, { N: 2 ** 18, r: 1, p: 1 }))[1], failure(() => crypto.scryptSync('a', 'b', 8, { N: 16, r: 8, p: 65536 }))[1], failure(() => crypto.scryptSync('a', 'b', 8, { N: 2 ** 16, r: 1, p: 1, maxmem: 2 ** 30 }))[1], crypto.scryptSync('a', 'b', 8, { N: 2 ** 10, r: 8, p: 1, maxmem: 128 * 8 * (2 ** 10 + 3) }).length, failure(() => crypto.scryptSync('a', 'b', 8, { N: 2 ** 10, r: 8, p: 1, maxmem: 128 * 8 * (2 ** 10 + 3) - 1 }))[1]];
console.log(JSON.stringify(out));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {"iv":[["TypeError","ERR_CRYPTO_INVALID_IV","Invalid initialization vector"],["TypeError","ERR_CRYPTO_INVALID_IV","Invalid initialization vector"],["TypeError","ERR_INVALID_ARG_TYPE","The \"iv\" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView. Received undefined"],["TypeError","ERR_CRYPTO_INVALID_IV","Invalid initialization vector"],["TypeError","ERR_CRYPTO_INVALID_IV","Invalid initialization vector"],"b716c6f6914fe5848b4f913f2ba0c5ed","fbf110d38696c58b","b716c6f6914fe5848b4f913f2ba0c5ed",["TypeError","ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE","Invalid key object type public, expected secret."]],"constructible":["function","function","function","function",true,true],"hashes":[true,"9dd4e461 11ff33c6 11f6ad8e 54a2f7f9 2d711642 d752c2c5 a4abd444 9dd4e461 9dd4e461 11ff33c6 11ff33c6 11ff33c6 11ff33c6 11ff33c6 11f6ad8e 54a2f7f9 2d711642 d752c2c5 a4abd444 11f6ad8e 11f6ad8e 54a2f7f9 54a2f7f9 2d711642 2d711642 d752c2c5 d752c2c5 a4abd444 a4abd444","3123189442cbedfb0b8f9695da4f685e181111e4"],"signAliases":["3fccf70eeece6b38","3fccf70eeece6b38","0cdde6e698d15d22","84f8a1059ca5a20b"],"encrypted":["HrlPNXCCDCZd","HrlPNXCCDCZd","dDLKNRLCmNASsMepC4z6UXzuEeBVe-zBWGRVIac12hU","dDLKNRLCmNASsMepC4z6UXzuEeBVe-zBWGRVIac12hU","Ah418Ohdg8ehHs4syXRrWlHmf0UrZ6fWwLHCCKMAAbw","0cdde6e698d15d22","0cdde6e698d15d22","rsa","ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED","ERR_OSSL_BAD_DECRYPT","ERR_OSSL_BAD_DECRYPT"],"jwk":[["TypeError","ERR_CRYPTO_INVALID_JWK","Invalid JWK EC key"],["TypeError","ERR_CRYPTO_INVALID_JWK","Invalid JWK EC key"],["TypeError","ERR_CRYPTO_INVALID_JWK","Invalid JWK EC key"],"ec"],"edSeed":true,"der":[true,false],"pss":["Error","ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE","error:0200006E:rsa routines::data too large for key size"],"oaep":["payload"],"scrypt":["ERR_CRYPTO_INVALID_SCRYPT_PARAMS","ERR_CRYPTO_INVALID_SCRYPT_PARAMS","ERR_CRYPTO_INVALID_SCRYPT_PARAMS",8,"ERR_CRYPTO_INVALID_SCRYPT_PARAMS"]});
});

test('require("constants") and os.constants.signals as Node 24 has them (with crypto\'s constants, and defaultCipherList as node:crypto was loaded first); util.types.isKeyObject of a KeyObject', async () => {
  const out = await h.run(
    {
      'main.js': `const crypto = require('crypto');
const util = require('util');
const constants = require('constants');
console.log(JSON.stringify({
  constants: Object.keys(constants),
  values: [constants.ENOENT, constants.SIGCHLD, constants.O_DIRECTORY, constants.RSA_PKCS1_PSS_PADDING, constants.POINT_CONVERSION_HYBRID, 'defaultCipherList' in constants],
  signals: Object.keys(require('os').constants.signals),
  isKeyObject: [util.types.isKeyObject(crypto.createSecretKey(Buffer.from('k'))), util.types.isKeyObject({})],
}));`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Expected: what Node 24 prints for main.js.
  assert.deepEqual(JSON.parse(out.stdout), {
    constants: ["RTLD_LAZY","RTLD_NOW","RTLD_GLOBAL","RTLD_LOCAL","RTLD_DEEPBIND","E2BIG","EACCES","EADDRINUSE","EADDRNOTAVAIL","EAFNOSUPPORT","EAGAIN","EALREADY","EBADF","EBADMSG","EBUSY","ECANCELED","ECHILD","ECONNABORTED","ECONNREFUSED","ECONNRESET","EDEADLK","EDESTADDRREQ","EDOM","EDQUOT","EEXIST","EFAULT","EFBIG","EHOSTUNREACH","EIDRM","EILSEQ","EINPROGRESS","EINTR","EINVAL","EIO","EISCONN","EISDIR","ELOOP","EMFILE","EMLINK","EMSGSIZE","EMULTIHOP","ENAMETOOLONG","ENETDOWN","ENETRESET","ENETUNREACH","ENFILE","ENOBUFS","ENODATA","ENODEV","ENOENT","ENOEXEC","ENOLCK","ENOLINK","ENOMEM","ENOMSG","ENOPROTOOPT","ENOSPC","ENOSR","ENOSTR","ENOSYS","ENOTCONN","ENOTDIR","ENOTEMPTY","ENOTSOCK","ENOTSUP","ENOTTY","ENXIO","EOPNOTSUPP","EOVERFLOW","EPERM","EPIPE","EPROTO","EPROTONOSUPPORT","EPROTOTYPE","ERANGE","EROFS","ESPIPE","ESRCH","ESTALE","ETIME","ETIMEDOUT","ETXTBSY","EWOULDBLOCK","EXDEV","PRIORITY_LOW","PRIORITY_BELOW_NORMAL","PRIORITY_NORMAL","PRIORITY_ABOVE_NORMAL","PRIORITY_HIGH","PRIORITY_HIGHEST","SIGHUP","SIGINT","SIGQUIT","SIGILL","SIGTRAP","SIGABRT","SIGIOT","SIGBUS","SIGFPE","SIGKILL","SIGUSR1","SIGSEGV","SIGUSR2","SIGPIPE","SIGALRM","SIGTERM","SIGCHLD","SIGSTKFLT","SIGCONT","SIGSTOP","SIGTSTP","SIGTTIN","SIGTTOU","SIGURG","SIGXCPU","SIGXFSZ","SIGVTALRM","SIGPROF","SIGWINCH","SIGIO","SIGPOLL","SIGPWR","SIGSYS","UV_FS_SYMLINK_DIR","UV_FS_SYMLINK_JUNCTION","O_RDONLY","O_WRONLY","O_RDWR","UV_DIRENT_UNKNOWN","UV_DIRENT_FILE","UV_DIRENT_DIR","UV_DIRENT_LINK","UV_DIRENT_FIFO","UV_DIRENT_SOCKET","UV_DIRENT_CHAR","UV_DIRENT_BLOCK","S_IFMT","S_IFREG","S_IFDIR","S_IFCHR","S_IFBLK","S_IFIFO","S_IFLNK","S_IFSOCK","O_CREAT","O_EXCL","UV_FS_O_FILEMAP","UV_FS_O_TEMPORARY","UV_FS_O_SHORT_LIVED","UV_FS_O_SEQUENTIAL","UV_FS_O_RANDOM","O_NOCTTY","O_TRUNC","O_APPEND","O_DIRECTORY","O_NOATIME","O_NOFOLLOW","O_SYNC","O_DSYNC","O_DIRECT","O_NONBLOCK","S_IRWXU","S_IRUSR","S_IWUSR","S_IXUSR","S_IRWXG","S_IRGRP","S_IWGRP","S_IXGRP","S_IRWXO","S_IROTH","S_IWOTH","S_IXOTH","F_OK","R_OK","W_OK","X_OK","UV_FS_COPYFILE_EXCL","COPYFILE_EXCL","UV_FS_COPYFILE_FICLONE","COPYFILE_FICLONE","UV_FS_COPYFILE_FICLONE_FORCE","COPYFILE_FICLONE_FORCE","OPENSSL_VERSION_NUMBER","SSL_OP_ALL","SSL_OP_ALLOW_NO_DHE_KEX","SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION","SSL_OP_CIPHER_SERVER_PREFERENCE","SSL_OP_CISCO_ANYCONNECT","SSL_OP_COOKIE_EXCHANGE","SSL_OP_CRYPTOPRO_TLSEXT_BUG","SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS","SSL_OP_LEGACY_SERVER_CONNECT","SSL_OP_NO_COMPRESSION","SSL_OP_NO_ENCRYPT_THEN_MAC","SSL_OP_NO_QUERY_MTU","SSL_OP_NO_RENEGOTIATION","SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION","SSL_OP_NO_SSLv2","SSL_OP_NO_SSLv3","SSL_OP_NO_TICKET","SSL_OP_NO_TLSv1","SSL_OP_NO_TLSv1_1","SSL_OP_NO_TLSv1_2","SSL_OP_NO_TLSv1_3","SSL_OP_PRIORITIZE_CHACHA","SSL_OP_TLS_ROLLBACK_BUG","ENGINE_METHOD_RSA","ENGINE_METHOD_DSA","ENGINE_METHOD_DH","ENGINE_METHOD_RAND","ENGINE_METHOD_EC","ENGINE_METHOD_CIPHERS","ENGINE_METHOD_DIGESTS","ENGINE_METHOD_PKEY_METHS","ENGINE_METHOD_PKEY_ASN1_METHS","ENGINE_METHOD_ALL","ENGINE_METHOD_NONE","DH_CHECK_P_NOT_SAFE_PRIME","DH_CHECK_P_NOT_PRIME","DH_UNABLE_TO_CHECK_GENERATOR","DH_NOT_SUITABLE_GENERATOR","RSA_PKCS1_PADDING","RSA_SSLV23_PADDING","RSA_NO_PADDING","RSA_PKCS1_OAEP_PADDING","RSA_X931_PADDING","RSA_PKCS1_PSS_PADDING","RSA_PSS_SALTLEN_DIGEST","RSA_PSS_SALTLEN_MAX_SIGN","RSA_PSS_SALTLEN_AUTO","defaultCoreCipherList","TLS1_VERSION","TLS1_1_VERSION","TLS1_2_VERSION","TLS1_3_VERSION","POINT_CONVERSION_COMPRESSED","POINT_CONVERSION_UNCOMPRESSED","POINT_CONVERSION_HYBRID","defaultCipherList"],
    values: [2,17,65536,6,6,true],
    signals: ["SIGHUP","SIGINT","SIGQUIT","SIGILL","SIGTRAP","SIGABRT","SIGIOT","SIGBUS","SIGFPE","SIGKILL","SIGUSR1","SIGSEGV","SIGUSR2","SIGPIPE","SIGALRM","SIGTERM","SIGCHLD","SIGSTKFLT","SIGCONT","SIGSTOP","SIGTSTP","SIGTTIN","SIGTTOU","SIGURG","SIGXCPU","SIGXFSZ","SIGVTALRM","SIGPROF","SIGWINCH","SIGIO","SIGPOLL","SIGPWR","SIGSYS"],
    isKeyObject: [true,false],
  });
});

test("node:stream/web as Node's: the streams with their readers, writers and controllers (Next.js's edge primitives re-export them, #173)", async () => {
  const out = await h.run(
    {
      'main.js': `const web = require('stream/web');
const bytes = new web.ReadableStream({ type: 'bytes', start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); } });
const reader = bytes.getReader({ mode: 'byob' });
reader.read(new Uint8Array(8)).then(({ value }) => {
  console.log(JSON.stringify({
    keys: Object.keys(web),
    nullish: Object.keys(web).filter((k) => web[k] == null),
    globals: Object.keys(web).every((k) => web[k] === globalThis[k]),
    byob: reader instanceof web.ReadableStreamBYOBReader,
    writer: new web.WritableStream().getWriter() instanceof web.WritableStreamDefaultWriter,
    read: [...value],
  }));
});`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  // Node 24's, but ReadableStreamTee (an internal function Node exports by accident, not a Web global).
  assert.deepEqual(JSON.parse(out.stdout), {
    keys: ['ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader', 'ReadableStreamBYOBRequest', 'ReadableByteStreamController', 'ReadableStreamDefaultController', 'TransformStream', 'TransformStreamDefaultController', 'WritableStream', 'WritableStreamDefaultWriter', 'WritableStreamDefaultController', 'ByteLengthQueuingStrategy', 'CountQueuingStrategy', 'TextEncoderStream', 'TextDecoderStream', 'CompressionStream', 'DecompressionStream'],
    nullish: [],
    globals: true,
    byob: true,
    writer: true,
    read: [1, 2, 3],
  });
});

test("http.STATUS_CODES is Node's: ws answers a plain request with 426 Upgrade Required (#181)", async () => {
  const out = await h.run({ 'main.js': "console.log(JSON.stringify(require('http').STATUS_CODES));" }, '/app/main.js');
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  const { STATUS_CODES } = await import('node:http');
  assert.deepEqual(JSON.parse(out.stdout.trim()), STATUS_CODES);
});

test("an unref'd worker thread no longer keeps its process alive; a ref'd MessagePort does until it is unref'd or closed, here or by its peer (napi-rs' WebAssembly threads, #187)", async () => {
  const out = await h.run(
    {
      // The issue's: a thread that never ends on its own, unref'd. In Node the process exits at once.
      'unref.js': "const { Worker } = require('worker_threads');\nconst w = new Worker('setInterval(() => {}, 1000);', { eval: true });\nw.unref();\nconsole.log('main done');\n",
      // As emnapi keeps a process alive while async work runs on its unref'd threads.
      'port.js': "const { port1 } = new MessageChannel();\nport1.ref();\nsetTimeout(() => console.log('still here'), 0);\nlet n = 0;\nconst check = () => (++n < 20 ? setImmediate(check) : (console.log('work done'), port1.unref()));\nqueueMicrotask(() => setTimeout(check, 400).unref());\n",
      // A closed port keeps nothing alive, ref'd after or closed by its peer (which closes it too).
      'closed.js': "const { port1 } = new MessageChannel();\nport1.close();\nport1.ref();\nconsole.log('closed then ref');\n",
      'peer.js': "const { port1, port2 } = new MessageChannel();\nport1.ref();\nport1.on('close', () => console.log('port1 close'));\nsetTimeout(() => port2.close(), 100);\n",
      // A ref'd thread still does: it ends the process by ending itself.
      'ref.js': "const { Worker } = require('worker_threads');\nconst w = new Worker('setTimeout(() => process.exit(0), 400);', { eval: true });\nw.unref();\nw.ref();\nw.on('exit', () => console.log('thread exited'));\n",
      'main.js': `
        const { execFile } = require('child_process');
        const run = (file) => new Promise((resolve) => execFile(process.execPath, [file], { timeout: 10000 }, (err, stdout) => resolve([err ? err.code ?? err.signal ?? 'error' : null, stdout.trim()])));
        (async () => console.log(JSON.stringify([await run('unref.js'), await run('port.js'), await run('closed.js'), await run('peer.js'), await run('ref.js')])))();`,
    },
    '/app/main.js',
  );
  assert.equal(out.fatal, null, out.fatal ?? out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim().split('\n').pop()!), [
    [null, 'main done'],
    [null, 'still here\nwork done'],
    [null, 'closed then ref'],
    [null, 'port1 close'],
    [null, 'thread exited'],
  ]);
});
